use super::common::*;

#[tokio::test]
async fn fake_client_budgets_free_vs_premium() {
    let mut free = Harness::new("{}", false).await;
    free.ramp_aimd(2, 4).await;
    let before = free.client.requests().len();
    for i in 0..4 {
        free.scheduler
            .enqueue(bulk(&format!("f{i}"), MIB as u32, Priority::P2, 10 * MIB), free.now_ms)
            .unwrap();
    }
    let results = free.pump(50).await;
    assert_eq!(results.len(), 2);
    let recorded = free.client.requests()[before..].to_vec();
    assert_eq!(
        recorded.iter().map(|r| r.limit as u64).sum::<u64>(),
        FREE_MAX_IN_FLIGHT_BYTES_PER_DC
    );
    assert!(recorded.iter().all(|r| r.dc_id == 2 && r.media_only && r.address == "10.0.0.12"));

    let mut premium = Harness::new("{}", true).await;
    premium.ramp_aimd(2, PREMIUM_MAX_CONNECTIONS_PER_DC).await;
    let before = premium.client.requests().len();
    for i in 0..8 {
        premium
            .scheduler
            .enqueue(
                request(
                    "p",
                    2,
                    i * 512 * KIB,
                    512 * KIB as u32,
                    Priority::P2,
                    RequestKind::Bulk,
                    0,
                    10 * MIB,
                ),
                premium.now_ms,
            )
            .unwrap();
    }
    let results = premium.pump(50).await;
    assert_eq!(results.len(), 8);
    assert_eq!(
        premium.client.requests()[before..]
            .iter()
            .map(|r| r.limit as u64)
            .sum::<u64>(),
        4 * MIB
    );
}

#[tokio::test]
async fn fake_client_p0_reservation_keeps_downloads_off_reserved_budget() {
    let mut h = Harness::new("{}", false).await;
    h.ramp_aimd(2, 4).await;
    let before = h.client.requests().len();
    h.scheduler.set_playback("track", 2, 5_000_000);
    h.scheduler.note_buffer_ahead_secs(45.0);

    let big_dl = h
        .scheduler
        .enqueue(bulk("dl-big", MIB as u32, Priority::P2, 100 * MIB), h.now_ms)
        .unwrap();
    let no = h.pump(0).await;
    assert!(no.is_empty());
    assert_eq!(h.client.requests().len(), before);

    let small_dl = h
        .scheduler
        .enqueue(bulk("dl-small", 512 * KIB as u32, Priority::P2, 100 * MIB), h.now_ms)
        .unwrap();
    let got = h.pump(50).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, small_dl);
    assert_eq!(h.client.requests().len(), before + 1);

    let p0 = h
        .scheduler
        .enqueue(
            request("track", 2, 0, 512 * KIB as u32, Priority::P0, RequestKind::Stream, 5_000_000, 100 * MIB),
            h.now_ms,
        )
        .unwrap();
    let got = h.pump(50).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, p0);
    let recorded = h.client.requests()[before..].to_vec();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[1].kind, RequestKind::Stream);
    assert!(!h.scheduler.in_flight().contains(&big_dl), "big download still queued");
}

#[tokio::test]
async fn fake_client_buffer_freeze_and_surplus_release() {
    let mut h = Harness::new("{}", false).await;
    h.ramp_aimd(2, 4).await;
    let before = h.client.requests().len();
    h.scheduler.set_playback("track", 2, 5_000_000);
    h.scheduler.note_buffer_ahead_secs(9.0);

    h.scheduler.enqueue(bulk("p2", 512 * KIB as u32, Priority::P2, 100 * MIB), h.now_ms).unwrap();
    h.scheduler
        .enqueue(
            request("p3", 2, 0, 64 * KIB as u32, Priority::P3, RequestKind::Scan, 0, MIB),
            h.now_ms,
        )
        .unwrap();
    assert!(h.pump(0).await.is_empty());
    h.scheduler.note_buffer_ahead_secs(30.0);
    assert!(h.pump(0).await.is_empty(), "still frozen at exactly 30s");
    assert_eq!(h.client.requests().len(), before);
    h.scheduler.note_buffer_ahead_secs(31.0);
    assert_eq!(h.pump(50).await.len(), 2);
    assert_eq!(h.client.requests().len(), before + 2);

    let mut release = Harness::new("{}", false).await;
    release.ramp_aimd(2, 4).await;
    let before = release.client.requests().len();
    release.scheduler.set_playback("track", 2, 5_000_000);
    release.scheduler.note_buffer_ahead_secs(60.0);
    release
        .scheduler
        .enqueue(bulk("big", MIB as u32, Priority::P2, 100 * MIB), release.now_ms)
        .unwrap();
    assert!(release.pump(0).await.is_empty());
    release.scheduler.note_buffer_ahead_secs(61.0);
    assert_eq!(release.pump(50).await.len(), 1);
    assert_eq!(release.client.requests().len(), before + 1);
}

#[tokio::test]
async fn fake_client_seek_preemption_keeps_downloads() {
    let mut h = Harness::new("{}", false).await;
    h.ramp_aimd(2, 4).await;
    h.scheduler.set_playback("track", 2, 1_000_000);
    h.scheduler.note_buffer_ahead_secs(45.0);
    h.scheduler.note_playback_position(0);

    let mut downloads = Vec::new();
    for i in 0..3 {
        downloads.push(
            h.scheduler
                .enqueue(
                    request("movie", 2, i * 512 * KIB, 512 * KIB as u32, Priority::P2, RequestKind::Bulk, 0, 100 * MIB),
                    h.now_ms,
                )
                .unwrap(),
        );
    }
    let stream = h
        .scheduler
        .enqueue(
            request("track", 2, 0, 512 * KIB as u32, Priority::P0, RequestKind::Stream, 1_000_000, 100 * MIB),
            h.now_ms,
        )
        .unwrap();
    let before = h.client.requests().len();
    let dispatched = h.dispatch().await;
    assert_eq!(dispatched.len(), 4);
    assert_eq!(h.client.requests().len(), before + 4);
    let queued_old = h
        .scheduler
        .enqueue(
            request("track", 2, MIB, 128 * KIB as u32, Priority::P1, RequestKind::Stream, 1_000_000, 100 * MIB),
            h.now_ms,
        )
        .unwrap();
    assert!(h.dispatch().await.is_empty(), "P1 stale stream queued behind full budget");

    let target = 4 * MIB;
    let outcome = h.scheduler.far_seek("track", target, h.now_ms);
    assert!(outcome.is_far);
    assert!(outcome.cancelled.contains(&stream));
    assert!(outcome.cancelled.contains(&queued_old));
    for dl in &downloads {
        assert!(!outcome.cancelled.contains(dl));
        assert!(h.scheduler.in_flight().contains(dl));
    }

    let seek_chunk = h
        .scheduler
        .enqueue(
            request("track", 2, target, 128 * KIB as u32, Priority::P1, RequestKind::Stream, 1_000_000, 100 * MIB),
            h.now_ms,
        )
        .unwrap();
    let queued_p2 = h
        .scheduler
        .enqueue(
            request("other", 2, 0, 128 * KIB as u32, Priority::P2, RequestKind::Bulk, 0, MIB),
            h.now_ms,
        )
        .unwrap();
    let got = h.dispatch().await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, seek_chunk);
    let recorded = h.client.requests();
    assert_eq!(recorded.last().unwrap().offset, target);
    assert_eq!(recorded.last().unwrap().kind, RequestKind::Stream);
    assert!(!h.scheduler.in_flight().contains(&queued_p2));
    for dl in &downloads {
        assert!(h.scheduler.in_flight().contains(dl));
    }
}

#[tokio::test]
async fn fake_client_scripts_retryable_and_fatal_errors() {
    let mut h = Harness::new("{}", false).await;
    let id = h
        .scheduler
        .enqueue(bulk("errfile", 4096, Priority::P2, MIB), h.now_ms)
        .unwrap();
    h.client.push(FakeResponse::Retryable);
    let got = h.pump(10).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, id);
    assert!(matches!(got[0].1, Err(UploadError::Retryable)));
    assert_eq!(h.scheduler.queued_count(), 1);

    h.client.push(FakeResponse::Fatal);
    let got = h.pump(10).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, id);
    assert!(matches!(got[0].1, Err(UploadError::Fatal)));
    assert_eq!(h.scheduler.queued_count(), 0);
    assert!(h.scheduler.in_flight().is_empty());

    assert!(!TransportError::Protocol("bad".into()).to_string().is_empty());
    assert!(!TransportError::Unavailable.to_string().is_empty());
}

#[tokio::test]
async fn fake_client_flood_wait_and_premium_flood_wait() {
    let mut flood = Harness::new("{}", false).await;
    flood.ramp_aimd(2, 4).await;
    let p0 = flood
        .scheduler
        .enqueue(
            request("track", 2, 0, 512 * KIB as u32, Priority::P0, RequestKind::Stream, 1_000_000, 100 * MIB),
            flood.now_ms,
        )
        .unwrap();
    let p2 = flood
        .scheduler
        .enqueue(bulk("dl", 512 * KIB as u32, Priority::P2, 100 * MIB), flood.now_ms)
        .unwrap();
    flood.scheduler.note_buffer_ahead_secs(45.0);
    let started = flood.now_ms;
    flood.client.push(FakeResponse::FloodWait(10));
    let got = flood.pump(50).await;
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].0, p0);
    assert!(matches!(got[0].1, Err(UploadError::FloodWait { seconds: 10 })));
    assert_eq!(got[1].0, p2);
    let until = started + 50 + 10_000 + JITTER_MS;
    assert_eq!(flood.scheduler.flood_until(2), Some(until));
    assert!(flood.scheduler.poll(until - 1).is_empty());
    let before = flood.client.requests().len();
    flood.now_ms = until;
    let got = flood.pump(50).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, p0, "P0 retries first at exact boundary");
    assert_eq!(flood.client.requests().len(), before + 1);

    // FLOOD_PREMIUM_WAIT_X freezes free account P2/P3 and coalesces notices.
    let cfg_json = r#"{"appConfig":{"small_queue_max_active_operations_count":5,"large_queue_max_active_operations_count":2,"upload_premium_speedup_notify_period":600}}"#;
    let mut prem = Harness::new(cfg_json, false).await;
    prem.ramp_aimd(2, 4).await;
    prem.scheduler.set_playback("track", 2, 1_000_000);
    prem.scheduler.note_buffer_ahead_secs(45.0);
    let p2 = prem
        .scheduler
        .enqueue(bulk("dl", 64 * KIB as u32, Priority::P2, MIB), prem.now_ms)
        .unwrap();
    let started = prem.now_ms;
    prem.client.push(FakeResponse::PremiumFloodWait(30));
    let got = prem.pump(50).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, p2);
    let until = started + 50 + 30_000 + JITTER_MS;
    assert_eq!(prem.scheduler.premium_wait_until(2), Some(until));
    assert!(prem.scheduler.poll(until - 1).is_empty());
    prem.now_ms = until;
    let got = prem.pump(1).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, p2);
    let notice1 = prem.scheduler.on_premium_flood_wait(2, 1, until).unwrap();
    assert!(!notice1.show_notice, "already shown by on_error within period");
    let notice2 = prem
        .scheduler
        .on_premium_flood_wait(2, 1, until + 600_000)
        .unwrap();
    assert!(notice2.show_notice);
}

#[tokio::test]
async fn fake_client_runtime_queue_limits_are_never_exceeded() {
    let cfg_json = r#"{"appConfig":{"small_queue_max_active_operations_count":3,"large_queue_max_active_operations_count":1,"upload_premium_speedup_notify_period":600}}"#;
    let mut h = Harness::new(cfg_json, false).await;
    assert_eq!(h.scheduler.runtime_limits().small_queue_max_active, 3);
    assert_eq!(h.scheduler.runtime_limits().large_queue_max_active, 1);
    h.ramp_aimd(2, 4).await;

    let large_a = h
        .scheduler
        .enqueue(bulk("largeA", 64 * KIB as u32, Priority::P2, 21 * MIB), h.now_ms)
        .unwrap();
    let large_b = h
        .scheduler
        .enqueue(bulk("largeB", 64 * KIB as u32, Priority::P2, 21 * MIB), h.now_ms)
        .unwrap();
    let got = h.dispatch().await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, large_a);
    assert!(h.scheduler.in_flight().contains(&large_a));
    assert!(!h.scheduler.in_flight().contains(&large_b));
    assert_eq!(h.scheduler.queue_active_files(2), (0, 1));

    // Complete largeA; next dispatch admits largeB and queue never exceeds 1 large file.
    h.finish(&got, 50);
    let got = h.dispatch().await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, large_b);
    assert_eq!(h.scheduler.queue_active_files(2), (0, 1));
    h.finish(&got, 50);

    // Small files: 3 active max, 4th waits; completed one lets the 4th in.
    for i in 0..4 {
        h.scheduler
            .enqueue(
                request(&format!("small{i}"), 2, 0, 64 * KIB as u32, Priority::P2, RequestKind::Bulk, 0, 10 * MIB),
                h.now_ms,
            )
            .unwrap();
    }
    let got = h.dispatch().await;
    assert_eq!(got.len(), 3, "small queue limit is 3");
    assert_eq!(h.scheduler.queue_active_files(2), (3, 0));
    h.finish(&got, 50);
    let got = h.dispatch().await;
    assert_eq!(got.len(), 1);
    assert_eq!(h.scheduler.queue_active_files(2), (1, 0));
    assert!(h.scheduler.queue_active_files(2).0 <= 3);
    assert!(h.scheduler.queue_active_files(2).1 <= 1);
    h.finish(&got, 50);
}

#[tokio::test]
async fn fake_client_migrate_and_config_fetch_errors_are_classified() {
    let client = FakeUploadClient::new("{}", dc_config_json());
    client.set_fail_limits(true);
    assert_eq!(client.fetch_runtime_limits().await, Err(TransportError::Timeout));
    let options = client.fetch_dc_options().await.expect("dc options");
    assert_eq!(options.len(), 4);

    let mut h = Harness::new("{}", false).await;
    let id = h
        .scheduler
        .enqueue(bulk("migrating", 512 * KIB as u32, Priority::P2, 10 * MIB), h.now_ms)
        .unwrap();
    h.client.push(FakeResponse::FileMigrate(4));
    let got = h.pump(50).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, id);
    assert_eq!(h.scheduler.file_dc("migrating"), Some(4));
    let got = h.pump(50).await;
    assert_eq!(got.len(), 1);
    let recorded = h.client.requests();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[1].dc_id, 4);
    assert_eq!(recorded[1].address, "10.0.0.14");
    assert!(recorded[1].media_only);
}

#[test]
fn scheduler_requeues_file_reference_and_cdn_redirect_errors_without_penalty() {
    let mut sched = scheduler(RuntimeLimits::default());
    for err in [
        UploadError::FileReferenceExpired,
        UploadError::FileReferenceInvalid,
        UploadError::CdnRedirect { dc_id: 203 },
    ] {
        let id = sched
            .enqueue(bulk("ref", 4096, Priority::P2, MIB), 0)
            .unwrap();
        assert_eq!(sched.next_grant(0).unwrap().id, id);
        assert_eq!(
            sched.on_error(id, 10, err.clone()),
            Ok(ErrorAction::Requeued)
        );
        assert_eq!(sched.aimd_connections(2), AIMD_INITIAL_CONNECTIONS);
        assert_eq!(sched.queued_count(), 1);
        sched.cancel(id, 10).unwrap();
    }
    assert_eq!(
        UploadError::FileReferenceExpired.to_string(),
        "FILE_REFERENCE_EXPIRED"
    );
    assert_eq!(
        UploadError::FileReferenceInvalid.to_string(),
        "FILE_REFERENCE_INVALID"
    );
    assert_eq!(
        UploadError::CdnRedirect { dc_id: 203 }.to_string(),
        "CDN_REDIRECT_203"
    );
}

#[test]
fn core_uncovered_state_methods_are_characterized() {
    let mut sched = Scheduler::new(config(RuntimeLimits::default()), false, 0)
        .with_jitter(|| JITTER_MS)
        .with_media_only_supported(false);
    assert_eq!(
        sched.enqueue(bulk("", 4096, Priority::P2, MIB), 0),
        Err(SchedulerError::InvalidRequest("empty file_key"))
    );
    sched.update_dc_options(&account_a_options());
    let granted = sched
        .enqueue(
            request("u", 2, 0, 4096, Priority::P2, RequestKind::Bulk, 0, MIB),
            0,
        )
        .unwrap();
    let first = sched.next_grant(0).unwrap();
    assert_eq!(first.id, granted);
    assert_eq!(first.route.address, "10.0.0.2");
    assert!(!first.route.media_only);
    let large = sched
        .enqueue(bulk("big", 4096, Priority::P2, 30 * MIB), 0)
        .unwrap();
    assert_eq!(sched.next_grant(0).unwrap().id, large);
    assert_eq!(sched.queue_active_files(2), (1, 1));
    sched.on_complete(granted, 100, 4096).unwrap();
    assert_eq!(sched.measured_throughput_bps(2), Some(40_960));
    assert_eq!(sched.global_budget(true), AccountBudget::global(true));
    assert_eq!(sched.global_budget(false), AccountBudget::global(false));

    let mut playback = scheduler(RuntimeLimits::default());
    let p1 = playback
        .enqueue(
            request("f", 2, 0, 4096, Priority::P1, RequestKind::Stream, 1_000_000, MIB),
            0,
        )
        .unwrap();
    assert_eq!(playback.playback_dc(), None);
    playback.cancel(p1, 0).unwrap();
    playback
        .enqueue(
            request("f", 2, 0, 4096, Priority::P0, RequestKind::Stream, 1_000_000, MIB),
            0,
        )
        .unwrap();
    assert_eq!(playback.playback_dc(), Some(2));
    playback.clear_playback();
    assert_eq!(playback.playback_dc(), None);
    assert!(!playback.downloads_frozen());

    let mut floods = scheduler(RuntimeLimits::default());
    let deadline = floods.on_flood_wait(2, 2, 1000).unwrap();
    assert_eq!(deadline, 1000 + 2000 + JITTER_MS);
    assert_eq!(floods.flood_until(2), Some(deadline));
    assert_eq!(
        floods.on_flood_wait(99, 1, 0),
        Err(SchedulerError::UnknownDc(99))
    );
    assert_eq!(
        floods.on_premium_flood_wait(99, 1, 0),
        Err(SchedulerError::UnknownDc(99))
    );
    assert!(!floods.premium_restricted(2));
    assert!(floods.on_premium_flood_wait(2, 1, 0).unwrap().applied);
    assert!(floods.premium_restricted(2));
    floods.clear_premium_restriction(2);
    assert!(!floods.premium_restricted(2));

    let pre = premium_scheduler(RuntimeLimits::default());
    assert!(!pre.premium_restricted(2));
    assert_eq!(pre.global_budget(true), AccountBudget::global(true));
}
