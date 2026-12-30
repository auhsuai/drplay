use super::common::*;

#[tokio::test]
async fn transfer_premium_notice_sink_emits_once_per_period_on_free_account() {
    let data = pattern_bytes(300_000, 51);
    let fake = FakeTransferTransport::new(data.clone());
    fake.set_app_config(r#"{"appConfig":{"upload_premium_speedup_notify_period":60}}"#);
    let (clock_slot, clock) = manual_clock(1_000);
    let notices = Arc::new(Mutex::new(Vec::<PremiumLimitNotice>::new()));
    let sink_notices = Arc::clone(&notices);
    let cache_root = temp_dir("notice_cache");
    let service = TransferService::start_with_notice_sink(
        Arc::new(fake.clone()),
        cache_root,
        clock,
        Arc::new(move |notice| lock(&sink_notices).push(notice)),
    )
    .await
    .unwrap();

    fake.push_failure(0, FakeFailure::PremiumFloodWait(30));
    service.request_stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    service.pump().await.unwrap();
    assert_eq!(
        lock(&notices).as_slice(),
        &[PremiumLimitNotice {
            retry_after_secs: 30,
            period_secs: 60,
        }]
    );
    let until1 = service.premium_wait_until_ms(2).expect("premium wait deadline");

    // Another premium flood inside the notify period is suppressed.
    clock_slot.store(until1, Ordering::SeqCst);
    fake.push_failure(0, FakeFailure::PremiumFloodWait(5));
    service.pump().await.unwrap();
    assert_eq!(lock(&notices).len(), 1, "suppressed within period");
    let until2 = service.premium_wait_until_ms(2).expect("second deadline");

    // After periodSecs the notice is emitted again.
    let after_period = 1_000 + 60_000;
    clock_slot.store(until2.max(after_period), Ordering::SeqCst);
    fake.push_failure(0, FakeFailure::PremiumFloodWait(5));
    service.pump().await.unwrap();
    assert_eq!(
        lock(&notices).as_slice(),
        &[
            PremiumLimitNotice {
                retry_after_secs: 30,
                period_secs: 60,
            },
            PremiumLimitNotice {
                retry_after_secs: 5,
                period_secs: 60,
            },
        ]
    );
    let until3 = service.premium_wait_until_ms(2).expect("third deadline");
    clock_slot.store(until3, Ordering::SeqCst);
    let read = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(read, data[..CHUNK as usize]);
    assert_eq!(lock(&notices).len(), 2);

    // Premium accounts never emit the free-account notice.
    let premium_fake = FakeTransferTransport::new(pattern_bytes(CHUNK as usize, 52));
    premium_fake.set_premium(true);
    premium_fake.push_failure(0, FakeFailure::PremiumFloodWait(30));
    let premium_notices = Arc::new(Mutex::new(Vec::<PremiumLimitNotice>::new()));
    let premium_sink = Arc::clone(&premium_notices);
    let premium_service = TransferService::start_with_notice_sink(
        Arc::new(premium_fake.clone()),
        temp_dir("notice_premium_cache"),
        Arc::new(move || 1_000),
        Arc::new(move |notice| lock(&premium_sink).push(notice)),
    )
    .await
    .unwrap();
    premium_service
        .request_stream_range(PEER, MSG, 0, CHUNK)
        .await
        .unwrap();
    premium_service.pump().await.unwrap();
    assert!(lock(&premium_notices).is_empty());
    assert_eq!(
        serde_json::to_value(PremiumLimitNotice {
            retry_after_secs: 30,
            period_secs: 60,
        })
        .unwrap(),
        serde_json::json!({"retryAfterSecs": 30, "periodSecs": 60})
    );
}

#[tokio::test]
async fn transfer_without_media_only_capability_uses_regular_lower_caps() {
    let data = pattern_bytes(CHUNK as usize, 53);
    let fake = FakeTransferTransport::new(data.clone());
    fake.set_supports_media_only(false);
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    assert!(!service.is_premium());
    assert_eq!(service.effective_byte_cap(2), MB);
    assert_eq!(service.effective_connection_cap(2), 2);
    let read = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(read, data);
    let requests = fake.upload_requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].dc_id, 2);
    assert!(!requests[0].media_only, "regular fallback route");
    assert_eq!(requests[0].address, "10.0.0.2");
}

#[tokio::test]
async fn transfer_file_migrate_updates_playback_dc_and_set_playback_uses_override() {
    let data = pattern_bytes(CHUNK as usize, 54);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    service.prepare_transfer(PEER, MSG).await.unwrap();
    service.set_playback(PEER, MSG).await.unwrap();
    assert_eq!(service.playback_dc(), Some(2));
    fake.push_failure(0, FakeFailure::FileMigrate(4));
    let read = service.stream_range(PEER, MSG, 0, CHUNK).await.unwrap();
    assert_eq!(read, data);
    assert_eq!(
        service.file_dc_override(&transfer_file_key(PEER, MSG)),
        Some(4)
    );
    assert_eq!(
        service.playback_dc(),
        Some(4),
        "active playback follows FILE_MIGRATE"
    );
    service.set_playback(PEER, MSG).await.unwrap();
    assert_eq!(
        service.playback_dc(),
        Some(4),
        "set_playback uses the scheduler file DC override"
    );
}

#[tokio::test]
async fn transfer_download_failure_cancels_remaining_owned_bulk_requests() {
    let size = 2 * MB;
    let fake = FakeTransferTransport::new(pattern_bytes(size as usize, 40));
    fake.push_failure(0, FakeFailure::Fatal);
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let root = temp_dir("failure_cleanup");
    let dest = root.join("failed.mp3");
    let request = TelegramDownloadRequest {
        download_id: "dl-fail".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: Some(size),
    };
    let err = service.run_download(request, |_| {}).await.unwrap_err();
    assert_eq!(err.code(), "transfer_failed");
    assert!(!dest.exists());
    let requests = fake.upload_requests();
    assert_eq!(
        requests.len(),
        2,
        "failure must cancel queued bulk groups instead of draining them"
    );
    let offsets: Vec<u64> = requests.iter().map(|r| r.offset).collect();
    assert_eq!(offsets, vec![0, BULK_PART_SIZE_BYTES]);
}

#[tokio::test]
async fn transfer_manager_is_lazy_reuses_transport_and_resets() {
    let fake = FakeTransferTransport::new(pattern_bytes(1024, 41));
    let calls = Arc::new(AtomicUsize::new(0));
    let cache_root = temp_dir("manager_cache");
    let (_clock_slot, clock) = manual_clock(1_000);
    let factory_fake = fake.clone();
    let factory_calls = Arc::clone(&calls);
    let manager = TelegramTransferService::<FakeTransferTransport>::new(
        cache_root,
        move |_config, _session| {
            factory_calls.fetch_add(1, Ordering::SeqCst);
            Ok(factory_fake.clone())
        },
        clock,
    );
    assert!(manager.current().await.is_none());
    let config = TelegramConfig::test_enabled();
    let session = Arc::new(FileSession::fresh(temp_dir("manager_session").join("session.json")));

    let first = manager.ensure(&config, session.clone()).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(fake.premium_calls(), 1);
    let meta = first.prepare_transfer(PEER, MSG).await.unwrap();
    assert_eq!(meta.size, 1024);
    let second = manager.ensure(&config, session.clone()).await.unwrap();
    assert!(Arc::ptr_eq(&first, &second));
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    manager.reset().await;
    assert!(manager.current().await.is_none());
    let third = manager.ensure(&config, session).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert!(!Arc::ptr_eq(&first, &third));
}
