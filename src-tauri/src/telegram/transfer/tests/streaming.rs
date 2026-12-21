use super::common::*;

#[tokio::test]
async fn transfer_stream_range_reads_exact_bytes_and_reuses_cache() {
    let data = pattern_bytes(300_000, 7);
    let fake = FakeTransferTransport::new(data.clone());
    fake.set_app_config(
        r#"{"appConfig":{
            "small_queue_max_active_operations_count":7,
            "large_queue_max_active_operations_count":3,
            "upload_premium_speedup_notify_period":111
        }}"#,
    );
    let (_clock_slot, clock) = manual_clock(1000);
    let (service, _cache) = make_service(&fake, clock).await;

    let limits = service.runtime_limits();
    assert_eq!(limits.small_queue_max_active, 7);
    assert_eq!(limits.large_queue_max_active, 3);
    assert_eq!(limits.premium_speedup_notify_period_secs, 111);

    let meta = service.prepare_transfer(PEER, MSG).await.unwrap();
    assert_eq!(meta.peer_id, PEER);
    assert_eq!(meta.message_id, MSG);
    assert_eq!(meta.size, 300_000);
    assert_eq!(meta.file_name, "song.mp3");
    assert_eq!(meta.mime_type, "audio/mpeg");
    assert_eq!(meta.duration_secs, 120);
    assert_eq!(meta.bitrate_bps, 300_000 * 8 / 120);
    assert_eq!(fake.metadata_calls(), 1);
    assert_eq!(fake.fetch_calls(), 1);

    let read = service.stream_range(PEER, MSG, 0, 300_000).await.unwrap();
    assert_eq!(read, data);
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].offset, 0);
    assert_eq!(requests[1].offset, CHUNK);
    assert_eq!(requests[2].offset, 2 * CHUNK);
    assert!(requests
        .iter()
        .all(|r| r.limit == STREAM_PART_SIZE_BYTES as u32));
    assert!(requests
        .iter()
        .all(|r| r.kind == RequestKind::Stream && r.dc_id == 2));
    assert!(requests.iter().all(|r| r.file_reference.is_some()));

    // Second read and a range crossing a chunk boundary must not refetch.
    assert_eq!(
        service.stream_range(PEER, MSG, 0, 300_000).await.unwrap(),
        data
    );
    let cross = service
        .stream_range(PEER, MSG, CHUNK - 5, 10)
        .await
        .unwrap();
    assert_eq!(cross, data[(CHUNK - 5) as usize..(CHUNK + 5) as usize]);
    assert_eq!(fake.upload_requests().len(), 3);
    assert_eq!(
        fake.metadata_calls(),
        1,
        "prepared metadata is cached per file"
    );
}

#[tokio::test]
async fn transfer_seek_cancels_stale_chunks_and_prioritizes_seek() {
    let data = pattern_bytes(MB as usize, 11);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1000);
    let (service, _cache) = make_service(&fake, clock).await;

    assert_eq!(parse_transfer_peer_id(&PEER.to_string()), Some(PEER));

    // Queue bulk prefetch for all 8 chunks, then request the first two as P0.
    let prefetched = service.prefetch_track(PEER, MSG).await.unwrap();
    assert_eq!(prefetched, 8);
    service
        .set_playback(PEER, MSG)
        .await
        .expect("set playback");
    service.report_buffer_ahead_secs(40.0);
    service.request_stream_range(PEER, MSG, 0, 2 * CHUNK).await.unwrap();

    // Far seek (>= 512 KiB) to 600_000 (inside chunk 4) cancels the two
    // queued P0 stream chunks and upgrades chunk 4 to P1.
    let outcome = service.far_seek(PEER, MSG, 600_000).await.unwrap();
    assert!(outcome.is_far);
    assert_eq!(outcome.cancelled.len(), 2);

    service.pump().await.unwrap();
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 6, "2 stale + 1 seek upgrade removed");
    assert!(
        requests.iter().all(|r| r.offset != 0 && r.offset != CHUNK),
        "stale stream chunks must be cancelled"
    );
    assert_eq!(requests[0].offset, 4 * CHUNK, "P1 seek chunk first");
    assert_eq!(requests[0].kind, RequestKind::Stream);
    assert!(service.chunk_cached(&transfer_file_key(PEER, MSG), 4));
}

#[tokio::test]
async fn transfer_flood_and_premium_wait_drive_scheduler_accounting() {
    let data = pattern_bytes(CHUNK as usize, 3);
    let fake = FakeTransferTransport::new(data.clone());
    fake.push_failure(0, FakeFailure::FloodWait(5));
    let (clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    service.request_stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    service.pump().await.unwrap();
    let until = service.flood_until_ms(2).expect("flood deadline");
    assert!((1_000 + 5_000..=1_000 + 5_000 + 250).contains(&until));
    assert!(!service.chunk_cached(&transfer_file_key(PEER, MSG), 0));

    // While blocked, another pump must not call the transport.
    let before = fake.upload_requests().len();
    service.pump().await.unwrap();
    assert_eq!(fake.upload_requests().len(), before);

    clock_slot.store(until, Ordering::SeqCst);
    let read = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(read, data);
    assert_eq!(fake.upload_requests().len(), 2);

    // Premium flood wait restricts free playback until upgraded.
    let fake2 = FakeTransferTransport::new(pattern_bytes(CHUNK as usize, 4));
    fake2.push_failure(0, FakeFailure::PremiumFloodWait(7));
    let (clock_slot2, clock2) = manual_clock(5_000);
    let (service2, _cache2) = make_service(&fake2, clock2).await;
    service2
        .request_stream_range(PEER, MSG, 0, CHUNK)
        .await
        .unwrap();
    service2.pump().await.unwrap();
    let prem_until = service2
        .premium_wait_until_ms(2)
        .expect("premium wait deadline");
    assert!(prem_until >= 5_000 + 7_000);
    assert!(service2.premium_restricted(2));
    service2.set_premium(true);
    assert!(service2.is_premium());
    assert!(!service2.premium_restricted(2));
    assert!(service2.premium_wait_until_ms(2).is_none());
    clock_slot2.store(prem_until, Ordering::SeqCst);
    service2.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
}

#[tokio::test]
async fn transfer_file_migrate_requeues_to_target_dc() {
    let data = pattern_bytes(CHUNK as usize, 5);
    let fake = FakeTransferTransport::new(data.clone());
    fake.push_failure(0, FakeFailure::FileMigrate(4));
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    let read = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(read, data);
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].dc_id, 2);
    assert_eq!(requests[1].dc_id, 4, "migrated request targets DC 4");
    assert_eq!(
        service.file_dc_override(&transfer_file_key(PEER, MSG)),
        Some(4)
    );
}

#[tokio::test]
async fn transfer_file_reference_expired_refreshes_single_flight_once() {
    let data = pattern_bytes((2 * CHUNK) as usize, 9);
    let fake = FakeTransferTransport::new(data.clone());
    let v1 = FileReference {
        document_id: 9001,
        access_hash: 12,
        file_reference: b"ref-1".to_vec(),
        dc_id: 2,
    };
    let v2 = FileReference {
        document_id: 9001,
        access_hash: 12,
        file_reference: b"ref-2".to_vec(),
        dc_id: 2,
    };
    fake.set_references(vec![v1.clone(), v2.clone()]);
    fake.set_required_reference(Some(b"ref-2"));
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    let meta = service.prepare_transfer(PEER, MSG).await.unwrap();
    assert_eq!(meta.peer_id, PEER);
    assert_eq!(fake.metadata_calls(), 1);
    assert_eq!(fake.fetch_calls(), 1);

    let read = service
        .stream_range(PEER, MSG, 0, 2 * CHUNK)
        .await
        .unwrap();
    assert_eq!(read, data);
    assert_eq!(
        fake.fetch_calls(),
        2,
        "two concurrent expiries share one refresh fetch"
    );
    assert_eq!(fake.metadata_calls(), 1);
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(
        requests[0].file_reference.as_ref().unwrap().file_reference,
        b"ref-1"
    );
    assert_eq!(
        requests[2].file_reference.as_ref().unwrap().file_reference,
        b"ref-2"
    );
}

#[tokio::test]
async fn transfer_cdn_redirect_decrypts_verifies_caches_and_reuses_redirect() {
    let data = pattern_bytes(300_000, 13);
    let fake = FakeTransferTransport::new(data.clone());
    fake.enable_cdn(FakeCdn {
        token: b"cdn-token".to_vec(),
        key: [0x42; 32],
        iv: [0x24; 16],
        cdn_dc_id: 203,
        tamper: false,
    });
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    // First chunk: regular upload returns fileCdnRedirect, then CDN serves it.
    let first = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(first, data[..CHUNK as usize]);
    assert_eq!(fake.upload_requests().len(), 1);
    assert_eq!(fake.cdn_get_calls().len(), 1);
    assert_eq!(fake.cdn_get_calls()[0].0, 203, "CDN dc from redirect");

    // Remaining chunks reuse the cached redirect without another uplink.
    let rest = service
        .stream_range(PEER, MSG, CHUNK, 300_000 - CHUNK)
        .await
        .unwrap();
    assert_eq!(rest, data[CHUNK as usize..]);
    assert_eq!(fake.upload_requests().len(), 1);
    assert_eq!(fake.cdn_get_calls().len(), 3);
    assert_eq!(fake.cdn_hash_calls(), 0);
    assert_eq!(
        service.stream_range(PEER, MSG, 0, 300_000).await.unwrap(),
        data
    );
    assert_eq!(fake.cdn_get_calls().len(), 3);

    // Tampered CDN data fails verification and is never cached.
    let bad_data = pattern_bytes(CHUNK as usize, 17);
    let bad = FakeTransferTransport::new(bad_data);
    bad.enable_cdn(FakeCdn {
        token: b"bad-token".to_vec(),
        key: [0x11; 32],
        iv: [0x22; 16],
        cdn_dc_id: 203,
        tamper: true,
    });
    let (_clock_slot2, clock2) = manual_clock(1_000);
    let (bad_service, _bad_cache) = make_service(&bad, clock2).await;
    let err = bad_service
        .stream_range(PEER, MSG, 0, CHUNK)
        .await
        .unwrap_err();
    assert_eq!(err.code(), "cdn_verify_failed");
    assert!(matches!(err, TransferError::Cdn(CdnError::HashMismatch { .. })));
    assert!(!bad_service.chunk_cached(&transfer_file_key(PEER, MSG), 0));
}

#[tokio::test]
async fn transfer_premium_detected_at_start_and_set_changes_budget() {
    let fake = FakeTransferTransport::new(pattern_bytes(1024, 1));
    fake.set_premium(true);
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;

    assert_eq!(fake.premium_calls(), 1);
    assert!(service.is_premium());
    assert_eq!(service.effective_byte_cap(2), 16 * MB);

    service.set_premium(false);
    assert!(!service.is_premium());
    assert_eq!(service.effective_byte_cap(2), 2 * MB);
}
