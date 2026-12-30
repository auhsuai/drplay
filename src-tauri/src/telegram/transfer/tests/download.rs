use super::common::*;

#[tokio::test]
async fn transfer_download_writes_verified_file_and_emits_progress() {
    let data = pattern_bytes(300_000, 21);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let root = temp_dir("download");
    let dest = root.join("track.mp3");
    let progress = Arc::new(Mutex::new(Vec::<FileDownloadProgress>::new()));
    let sink = Arc::clone(&progress);

    let request = TelegramDownloadRequest {
        download_id: "dl-1".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: Some(300_000),
    };
    let result = service
        .run_download(request, move |item| lock(&sink).push(item))
        .await
        .unwrap();
    assert_eq!(PathBuf::from(&result.path), std::fs::canonicalize(&dest).unwrap());
    assert_eq!(result.size, 300_000);
    assert!(!result.resumed);
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    assert!(!crate::file_download::part_path_for(&dest).exists());

    let events = lock(&progress).clone();
    assert!(!events.is_empty());
    assert!(events.iter().any(|event| matches!(
        event,
        FileDownloadProgress::Downloading {
            download_id,
            total: Some(300_000),
            ..
        } if download_id == "dl-1"
    )));
    let last = events.last().unwrap();
    assert_eq!(
        last,
        &FileDownloadProgress::Verifying {
            download_id: "dl-1".to_string(),
            downloaded: 300_000,
            total: Some(300_000),
        }
    );

    // Validation reuses file_download barriers: traversal, size mismatch and
    // existing destination are rejected before writing.
    let traversal = TelegramDownloadRequest {
        download_id: "dl-bad".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: root.join("..").join("escape.mp3").to_string_lossy().into_owned(),
        expected_size: None,
    };
    let err = service.run_download(traversal, |_| {}).await.unwrap_err();
    assert_eq!(err.code(), "invalid_path");

    let mismatch = TelegramDownloadRequest {
        download_id: "dl-size".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: root.join("mismatch.mp3").to_string_lossy().into_owned(),
        expected_size: Some(123),
    };
    let err = service.run_download(mismatch, |_| {}).await.unwrap_err();
    assert_eq!(err.code(), "size_mismatch");

    std::fs::write(&dest, b"existing").unwrap();
    let exists = TelegramDownloadRequest {
        download_id: "dl-exists".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: None,
    };
    let err = service.run_download(exists, |_| {}).await.unwrap_err();
    assert_eq!(err.code(), "already_exists");
    let _ = root;
}

#[tokio::test]
async fn transfer_download_resumes_from_persisted_cache_after_restart() {
    // 8 full chunks (2 x 512 KiB bulk groups) + one short tail group.
    let size = MB + 300_000;
    let data = pattern_bytes(size as usize, 23);
    let fake1 = FakeTransferTransport::new(data.clone());
    fake1.push_failure(MB, FakeFailure::Fatal);
    let (_clock_slot, clock) = manual_clock(1_000);
    let cache_root = temp_dir("resume_cache");
    let service1 = TransferService::start(Arc::new(fake1.clone()), cache_root.clone(), clock.clone())
        .await
        .unwrap();
    let root = temp_dir("resume_dest");
    let dest = root.join("resume.mp3");
    let request = TelegramDownloadRequest {
        download_id: "dl-resume".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: Some(size),
    };
    let err = service1.run_download(request.clone(), |_| {}).await.unwrap_err();
    assert_eq!(err.code(), "transfer_failed");
    assert!(!dest.exists());
    let key = transfer_file_key(PEER, MSG);
    assert!(service1.chunk_cached(&key, 0));
    assert!(service1.chunk_cached(&key, 7));
    assert!(!service1.chunk_cached(&key, 8));
    assert_eq!(fake1.upload_requests().len(), 3);
    drop(service1);

    let fake2 = FakeTransferTransport::new(data.clone());
    let service2 = TransferService::start(Arc::new(fake2.clone()), cache_root, clock)
        .await
        .unwrap();
    let result = service2.run_download(request, |_| {}).await.unwrap();
    assert!(result.resumed);
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    let requests = fake2.upload_requests();
    assert_eq!(requests.len(), 1, "only the missing 512 KiB group is fetched");
    assert_eq!(requests[0].offset, MB);
    assert_eq!(requests[0].limit as u64, BULK_PART_SIZE_BYTES);
    let _ = root;
}

#[tokio::test]
async fn transfer_download_pause_resume_and_cancel_are_controlled_by_id() {
    // 8 chunks = 1 MiB -> free media-only DC allows 4 connections per batch.
    let data = pattern_bytes(MB as usize, 29);
    let fake = FakeTransferTransport::new(data.clone());
    fake.close_gate();
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let root = temp_dir("pause");
    let dest = root.join("paused.mp3");
    let progress = Arc::new(Mutex::new(Vec::<FileDownloadProgress>::new()));
    let sink = Arc::clone(&progress);
    let svc = Arc::new(service);
    let request = TelegramDownloadRequest {
        download_id: "dl-pause".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: None,
    };
    let run = {
        let svc = Arc::clone(&svc);
        tokio::spawn(async move {
            svc.run_download(request, move |item| lock(&sink).push(item))
                .await
        })
    };
    // AIMD starts at 2 connections, so the first batch is 2 chunks.
    wait_until(|| fake.upload_requests().len() == 2).await;
    svc.pause_download("dl-pause").unwrap();
    fake.open_gate();
    wait_until(|| {
        lock(&progress)
            .iter()
            .any(|p| matches!(p, FileDownloadProgress::Downloading { paused: true, .. }))
    })
    .await;
    assert_eq!(fake.upload_requests().len(), 2, "paused before next batch");
    assert!(!run.is_finished());
    svc.resume_download("dl-pause").unwrap();
    let result = run.await.unwrap().unwrap();
    assert_eq!(result.size, MB);
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 4, "2 cancelled initial groups + 2 on resume");
    assert!(requests.iter().all(|r| r.limit as u64 == BULK_PART_SIZE_BYTES));

    // Cancel while the first batch is in flight: no final file is published.
    let fake_cancel = FakeTransferTransport::new(pattern_bytes(MB as usize, 31));
    fake_cancel.close_gate();
    let (_clock2, clock2) = manual_clock(1_000);
    let (cancel_service, _cache2) = make_service(&fake_cancel, clock2).await;
    let cancel_service = Arc::new(cancel_service);
    let cancel_dest = root.join("cancelled.mp3");
    let request = TelegramDownloadRequest {
        download_id: "dl-cancel".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: cancel_dest.to_string_lossy().into_owned(),
        expected_size: None,
    };
    let run = {
        let svc = Arc::clone(&cancel_service);
        tokio::spawn(async move { svc.run_download(request, |_| {}).await })
    };
    wait_until(|| fake_cancel.upload_requests().len() == 2).await;
    cancel_service.cancel_download("dl-cancel").unwrap();
    fake_cancel.open_gate();
    let err = run.await.unwrap().unwrap_err();
    assert_eq!(err.code(), "cancelled");
    assert!(!cancel_dest.exists());
    assert_eq!(fake_cancel.upload_requests().len(), 2);
    assert_eq!(
        cancel_service
            .pause_download("missing")
            .unwrap_err()
            .code(),
        "unknown_download"
    );
}

#[tokio::test]
async fn transfer_bulk_download_requests_512k_parts_aligned_and_assembles_bytes() {
    let size = 1_400_000u64;
    let data = pattern_bytes(size as usize, 27);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let root = temp_dir("bulk512");
    let dest = root.join("bulk.mp3");
    let request = TelegramDownloadRequest {
        download_id: "dl-bulk".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: Some(size),
    };
    let result = service.run_download(request, |_| {}).await.unwrap();
    assert_eq!(result.size, size);
    assert_eq!(std::fs::read(&dest).unwrap(), data);

    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 3, "11 cache chunks -> 3 bulk groups");
    let offsets: Vec<u64> = requests.iter().map(|r| r.offset).collect();
    assert_eq!(offsets, vec![0, BULK_PART_SIZE_BYTES, 2 * BULK_PART_SIZE_BYTES]);
    for req in &requests {
        assert_eq!(req.kind, RequestKind::Bulk);
        assert_eq!(req.limit as u64, BULK_PART_SIZE_BYTES);
        assert_eq!(req.offset % BULK_PART_SIZE_BYTES, 0);
        assert!(
            is_valid_file_request(req.offset, req.limit),
            "bulk request must satisfy 4 KiB grid, divide 1 MiB, no straddle: {req:?}"
        );
    }
    let key = transfer_file_key(PEER, MSG);
    for index in 0..11 {
        assert!(service.chunk_cached(&key, index), "chunk {index} cached");
    }
}

#[tokio::test]
async fn transfer_download_reuses_streamed_cached_chunks_without_refetch() {
    let size = 1_400_000u64;
    let data = pattern_bytes(size as usize, 28);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let first = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(first, data[..CHUNK as usize]);
    let streamed = fake.upload_requests();
    assert_eq!(streamed.len(), 1);
    assert_eq!(streamed[0].kind, RequestKind::Stream);
    assert_eq!(streamed[0].offset, 0);
    assert_eq!(streamed[0].limit as u64, STREAM_PART_SIZE_BYTES);
    service.report_buffer_ahead_secs(45.0);

    let root = temp_dir("reuse_streamed");
    let dest = root.join("reuse.mp3");
    let request = TelegramDownloadRequest {
        download_id: "dl-reuse".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: Some(size),
    };
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        service.run_download(request, |_| {}),
    )
    .await
    .expect("download timed out")
    .unwrap();
    assert!(result.resumed);
    assert_eq!(std::fs::read(&dest).unwrap(), data);

    let all = fake.upload_requests();
    let after_stream = &all[1..];
    assert_eq!(
        after_stream.iter().filter(|r| r.offset == 0).count(),
        0,
        "streamed chunk must not be fetched again by the download"
    );
    assert!(
        after_stream
            .iter()
            .all(|r| r.kind == RequestKind::Bulk && r.offset >= CHUNK),
        "only missing cache chunks after the streamed chunk are requested"
    );
    assert!(
        after_stream
            .iter()
            .filter(|r| r.offset >= BULK_PART_SIZE_BYTES)
            .all(|r| r.limit as u64 == BULK_PART_SIZE_BYTES),
        "full missing 512 KiB groups still use 512 KiB parts"
    );
    let key = transfer_file_key(PEER, MSG);
    for index in 0..11 {
        assert!(service.chunk_cached(&key, index), "chunk {index} cached");
    }
}

#[tokio::test]
async fn transfer_worker_pause_and_cancel_stop_bulk_fetches_and_resume_continues() {
    let size = 2 * MB;
    let data = pattern_bytes(size as usize, 37);
    let fake = FakeTransferTransport::new(data.clone());
    fake.close_gate();
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let service = Arc::new(service);
    service.start_worker();
    let root = temp_dir("worker_pause");
    let dest = root.join("worker-paused.mp3");
    let progress = Arc::new(Mutex::new(Vec::<FileDownloadProgress>::new()));
    let sink = Arc::clone(&progress);
    let request = TelegramDownloadRequest {
        download_id: "dl-worker-pause".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: Some(size),
    };
    let run = {
        let svc = Arc::clone(&service);
        tokio::spawn(async move {
            svc.run_download(request, move |item| lock(&sink).push(item))
                .await
        })
    };
    wait_until(|| fake.upload_requests().len() == 2).await;
    service.pause_download("dl-worker-pause").unwrap();
    fake.open_gate();
    wait_until(|| {
        lock(&progress)
            .iter()
            .any(|p| matches!(p, FileDownloadProgress::Downloading { paused: true, .. }))
    })
    .await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(
        fake.upload_requests().len(),
        2,
        "worker must not drain queued bulk groups while paused"
    );
    service.resume_download("dl-worker-pause").unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("paused download resumed in time")
        .expect("download task")
        .expect("download result");
    assert_eq!(result.size, size);
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    let paused_requests = fake.upload_requests();
    assert_eq!(
        paused_requests.len(),
        6,
        "2 cancelled initial groups + 4 resumed groups"
    );
    assert!(paused_requests
        .iter()
        .all(|r| r.limit as u64 == BULK_PART_SIZE_BYTES && r.kind == RequestKind::Bulk));

    // Cancel via the production worker path: queued groups must not drain.
    let fake_cancel = FakeTransferTransport::new(pattern_bytes(size as usize, 39));
    fake_cancel.close_gate();
    let (_clock2, clock2) = manual_clock(1_000);
    let (cancel_service, _cache2) = make_service(&fake_cancel, clock2).await;
    let cancel_service = Arc::new(cancel_service);
    cancel_service.start_worker();
    let cancel_dest = root.join("worker-cancelled.mp3");
    let request = TelegramDownloadRequest {
        download_id: "dl-worker-cancel".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: cancel_dest.to_string_lossy().into_owned(),
        expected_size: Some(size),
    };
    let run = {
        let svc = Arc::clone(&cancel_service);
        tokio::spawn(async move { svc.run_download(request, |_| {}).await })
    };
    wait_until(|| fake_cancel.upload_requests().len() == 2).await;
    cancel_service.cancel_download("dl-worker-cancel").unwrap();
    fake_cancel.open_gate();
    let err = tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("cancelled download returned in time")
        .expect("download task")
        .unwrap_err();
    assert_eq!(err.code(), "cancelled");
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(
        fake_cancel.upload_requests().len(),
        2,
        "worker must not drain queued bulk groups after cancel"
    );
    assert!(!cancel_dest.exists());
}
