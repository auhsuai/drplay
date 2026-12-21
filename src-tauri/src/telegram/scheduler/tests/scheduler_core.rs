use super::common::*;

#[test]
fn enqueue_validates_telegram_rules_and_route() {
    let mut sched = scheduler(RuntimeLimits::default());
    assert_eq!(
        sched.enqueue(bulk("f", 5000, Priority::P2, MIB), 0),
        Err(SchedulerError::InvalidRequest("invalid limit or 1 MiB straddle"))
    );
    let mut bad_limit = bulk("f", 4096, Priority::P2, MIB);
    bad_limit.offset = 1;
    assert_eq!(
        sched.enqueue(bad_limit, 0),
        Err(SchedulerError::InvalidRequest("unaligned offset"))
    );
    let mut straddle = bulk("f", 8192, Priority::P2, MIB);
    straddle.offset = MIB - 4096;
    assert!(matches!(
        sched.enqueue(straddle, 0),
        Err(SchedulerError::InvalidRequest(_))
    ));
    let mut unknown_dc = bulk("f", 4096, Priority::P2, MIB);
    unknown_dc.dc_id = 99;
    assert_eq!(
        sched.enqueue(unknown_dc, 0),
        Err(SchedulerError::UnknownDc(99))
    );
    assert_eq!(sched.enqueue(bulk("f", 4096, Priority::P2, MIB), 0), Ok(1));
}

#[test]
fn priority_order_p0_p1_p2_p3_under_scarce_budget() {
    let mut sched = scheduler(RuntimeLimits::default());
    let filler = sched.enqueue(bulk("filler", MIB as u32, Priority::P2, 10 * MIB), 0).unwrap();
    // Free media: 2 MiB byte cap; filler consumes half, one 1 MiB grant remains.
    let g = sched.poll(0);
    assert_eq!(g.len(), 1);
    assert_eq!(g[0].id, filler);

    let p3 = sched
        .enqueue(
            request("p3", 2, 0, MIB as u32, Priority::P3, RequestKind::Scan, 0, 10 * MIB),
            0,
        )
        .unwrap();
    let p2 = sched
        .enqueue(bulk("p2", MIB as u32, Priority::P2, 10 * MIB), 0)
        .unwrap();
    let p1 = sched
        .enqueue(
            request("p1", 2, 0, MIB as u32, Priority::P1, RequestKind::Bulk, 0, 10 * MIB),
            0,
        )
        .unwrap();
    let p0 = sched
        .enqueue(
            request("p0", 2, 0, MIB as u32, Priority::P0, RequestKind::Bulk, 0, 10 * MIB),
            0,
        )
        .unwrap();

    let first = sched.poll(0);
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].id, p0);
    sched.cancel(p0, 0).unwrap();
    assert_eq!(sched.poll(0)[0].id, p1);
    sched.cancel(p1, 0).unwrap();
    assert_eq!(sched.poll(0)[0].id, p2);
    sched.cancel(p2, 0).unwrap();
    assert_eq!(sched.poll(0)[0].id, p3);
    assert!(sched.in_flight().contains(&filler));
    assert_ne!(p3, p2);
}

#[test]
fn free_budget_never_exceeds_connection_or_byte_caps() {
    let mut sched = scheduler(RuntimeLimits::default());
    ramp_aimd(&mut sched, 2, FREE_MAX_CONNECTIONS_PER_DC);

    let mut ids = Vec::new();
    for i in 0..5 {
        ids.push(
            sched
                .enqueue(bulk(&format!("f{i}"), 512 * KIB as u32, Priority::P2, 10 * MIB), 0)
                .unwrap(),
        );
    }
    let grants = sched.poll(0);
    assert_eq!(grants.len(), FREE_MAX_CONNECTIONS_PER_DC);
    let bytes: u64 = grants.iter().map(|g| g.request.limit as u64).sum();
    assert_eq!(bytes, FREE_MAX_IN_FLIGHT_BYTES_PER_DC);
    assert_eq!(sched.poll(0), Vec::new());
    for g in &grants {
        sched.cancel(g.id, 0).unwrap();
    }
    sched.cancel(ids[4], 0).unwrap();

    // Byte cap binds before 4 x 1 MiB connections do (2 MiB cap).
    let mut big_ids = Vec::new();
    for i in 0..4 {
        big_ids.push(
            sched
                .enqueue(bulk(&format!("big{i}"), MIB as u32, Priority::P2, 10 * MIB), 0)
                .unwrap(),
        );
    }
    let big_grants = sched.poll(0);
    assert_eq!(big_grants.len(), 2);
    assert_eq!(
        big_grants.iter().map(|g| g.request.limit as u64).sum::<u64>(),
        FREE_MAX_IN_FLIGHT_BYTES_PER_DC
    );
    assert_eq!(sched.in_flight_stats(2).connections, 2);
}

#[test]
fn premium_budget_reaches_higher_caps_and_toggle_clamps_both_directions() {
    let mut premium = premium_scheduler(RuntimeLimits::default());
    ramp_aimd(&mut premium, 2, PREMIUM_MAX_CONNECTIONS_PER_DC);
    let mut premium_ids = Vec::new();
    for i in 0..9 {
        premium_ids.push(
            premium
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
                    0,
                )
                .unwrap(),
        );
    }
    let grants = premium.poll(0);
    assert_eq!(grants.len(), PREMIUM_MAX_CONNECTIONS_PER_DC);
    assert_eq!(
        grants.iter().map(|g| g.request.limit as u64).sum::<u64>(),
        4 * MIB
    );
    assert!(grants.iter().map(|g| g.request.limit as u64).sum::<u64>() > 2 * MIB);
    assert_eq!(
        premium.route_budget(2, true).unwrap(),
        AccountBudget {
            max_connections: PREMIUM_MAX_CONNECTIONS_PER_DC,
            max_in_flight_bytes: PREMIUM_MAX_IN_FLIGHT_BYTES_PER_DC,
        }
    );

    // Live premium -> free: in-flight stays, new admissions clamp to free caps.
    for g in &grants {
        premium.cancel(g.id, 0).unwrap();
    }
    premium.cancel(premium_ids[8], 0).unwrap();
    let mut active = Vec::new();
    for i in 0..3 {
        let id = premium
            .enqueue(bulk(&format!("live{i}"), MIB as u32, Priority::P2, 10 * MIB), 0)
            .unwrap();
        active.push(id);
    }
    let three = premium.poll(0);
    assert_eq!(three.len(), 3);
    assert_eq!(three.iter().map(|g| g.request.limit as u64).sum::<u64>(), 3 * MIB);
    premium.set_premium(false);
    assert_eq!(
        premium.route_budget(2, false).unwrap(),
        AccountBudget {
            max_connections: FREE_MAX_CONNECTIONS_PER_DC,
            max_in_flight_bytes: FREE_MAX_IN_FLIGHT_BYTES_PER_DC,
        }
    );
    let extra = premium
        .enqueue(bulk("after-downgrade", 512 * KIB as u32, Priority::P2, 10 * MIB), 0)
        .unwrap();
    assert!(premium.poll(0).is_empty(), "3 MiB in flight > free 2 MiB cap");
    premium.cancel(three[0].id, 0).unwrap();
    // 2 MiB in flight: 512 KiB extra still exceeds free 2 MiB cap.
    assert!(premium.poll(0).is_empty());
    premium.cancel(three[1].id, 0).unwrap();
    let after = premium.poll(0);
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].id, extra);
    assert!(!active.is_empty());

    // Live free -> premium: same in-flight state immediately gains room.
    let mut free = scheduler(RuntimeLimits::default());
    ramp_aimd(&mut free, 2, 4);
    free.enqueue(bulk("a", MIB as u32, Priority::P2, 10 * MIB), 0).unwrap();
    free.enqueue(bulk("b", MIB as u32, Priority::P2, 10 * MIB), 0).unwrap();
    assert_eq!(free.poll(0).len(), 2);
    let third = free.enqueue(bulk("c", MIB as u32, Priority::P2, 10 * MIB), 0).unwrap();
    assert!(free.poll(0).is_empty());
    free.set_premium(true);
    let upgraded = free.poll(0);
    assert_eq!(upgraded.len(), 1);
    assert_eq!(upgraded[0].id, third);
}
#[test]
fn multi_dc_global_caps_are_twice_single_dc_budget() {
    let mut sched = Scheduler::new(
        SchedulerConfig {
            runtime_limits: RuntimeLimits::default(),
            dc_routes: select_dc_routes(&three_dc_options()),
        },
        false,
        0,
    )
    .with_jitter(|| JITTER_MS);
    ramp_aimd(&mut sched, 2, 4);
    ramp_aimd(&mut sched, 4, 2);

    // Fill DC2 (2 MiB) and DC4 (2 MiB) = global 4 MiB.
    for dc in [2, 4] {
        for i in 0..2 {
            sched
                .enqueue(
                    request(
                        &format!("d{dc}-{i}"),
                        dc,
                        0,
                        MIB as u32,
                        Priority::P2,
                        RequestKind::Bulk,
                        0,
                        10 * MIB,
                    ),
                    0,
                )
                .unwrap();
        }
    }
    let granted = sched.poll(0);
    assert_eq!(granted.len(), 4);
    assert_eq!(granted.iter().map(|g| g.request.limit as u64).sum::<u64>(), 4 * MIB);

    // DC1 has room per-DC but global cap is exhausted.
    let dc1 = sched
        .enqueue(
            request("d1", 1, 0, 512 * KIB as u32, Priority::P2, RequestKind::Bulk, 0, 10 * MIB),
            0,
        )
        .unwrap();
    assert!(sched.poll(0).is_empty());
    sched.cancel(granted[0].id, 0).unwrap();
    let admitted = sched.poll(0);
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0].id, dc1);

    // Global connection cap = 8: fill DC2 + DC4 with tiny 4 KiB requests.
    let mut conn_sched = Scheduler::new(
        SchedulerConfig {
            runtime_limits: RuntimeLimits::default(),
            dc_routes: select_dc_routes(&three_dc_options()),
        },
        false,
        0,
    );
    ramp_aimd(&mut conn_sched, 2, 4);
    ramp_aimd(&mut conn_sched, 4, 4);
    for dc in [2, 4] {
        for i in 0..4 {
            conn_sched
                .enqueue(
                    request(
                        &format!("c{dc}-{i}"),
                        dc,
                        0,
                        4096,
                        Priority::P2,
                        RequestKind::Bulk,
                        0,
                        10 * MIB,
                    ),
                    0,
                )
                .unwrap();
        }
    }
    assert_eq!(conn_sched.poll(0).len(), 8);
    conn_sched
        .enqueue(
            request("c1", 1, 0, 4096, Priority::P2, RequestKind::Bulk, 0, 10 * MIB),
            0,
        )
        .unwrap();
    assert!(conn_sched.poll(0).is_empty());
}

#[test]
fn playback_reservation_shields_budget_for_p0_while_downloads_use_leftover() {
    let mut sched = scheduler(RuntimeLimits::default());
    ramp_aimd(&mut sched, 2, 4);
    sched.set_playback("track", 2, 5_000_000);
    sched.note_buffer_ahead_secs(45.0);
    // rate = max(2*5M/8, 512 KiB/s) = 1,250,000 B/s -> reserved 1,250,000 bytes.
    assert_eq!(sched.playback_reserved_bytes(), 1_250_000);
    // cap 2,097,152 - 1,250,000 = 847,152 leftover.
    let big_download = sched
        .enqueue(bulk("dl-big", MIB as u32, Priority::P2, 100 * MIB), 0)
        .unwrap();
    assert!(sched.poll(0).is_empty(), "1 MiB download must not eat reservation");

    let small_download = sched
        .enqueue(bulk("dl-small", 512 * KIB as u32, Priority::P2, 100 * MIB), 0)
        .unwrap();
    let g = sched.poll(0);
    assert_eq!(g.len(), 1);
    assert_eq!(g[0].id, small_download);
    assert!(!sched.in_flight().contains(&big_download));

    let p0 = sched
        .enqueue(
            request("track", 2, 0, MIB as u32, Priority::P0, RequestKind::Stream, 5_000_000, 100 * MIB),
            0,
        )
        .unwrap();
    let g = sched.poll(0);
    assert_eq!(g.len(), 1);
    assert_eq!(g[0].id, p0, "P0 admitted from reserved budget");
    assert_eq!(sched.in_flight_stats(2).bytes, 512 * KIB + MIB);
    assert!(!sched.in_flight().contains(&big_download));
    assert!(sched.in_flight().contains(&small_download));

    // Huge bitrate clamps reservation to the hard cap: no leftover for downloads.
    let mut heavy = scheduler(RuntimeLimits::default());
    ramp_aimd(&mut heavy, 2, 4);
    heavy.set_playback("huge", 2, 40_000_000);
    heavy.note_buffer_ahead_secs(45.0);
    assert_eq!(heavy.playback_reserved_bytes(), FREE_MAX_IN_FLIGHT_BYTES_PER_DC);
    heavy.enqueue(bulk("dl", 4096, Priority::P2, 100 * MIB), 0).unwrap();
    assert!(heavy.poll(0).is_empty());
    let p0 = heavy
        .enqueue(
            request("huge", 2, 0, 512 * KIB as u32, Priority::P0, RequestKind::Stream, 40_000_000, 100 * MIB),
            0,
        )
        .unwrap();
    let g = heavy.poll(0);
    assert_eq!(g.len(), 1);
    assert_eq!(g[0].id, p0);
}

#[test]
fn playback_min_reservation_floor_is_512_kib_per_sec() {
    let mut sched = scheduler(RuntimeLimits::default());
    sched.set_playback("low", 2, 320_000);
    // 2*320k/8 = 80k < 512 KiB/s floor.
    assert_eq!(sched.playback_reserved_bytes(), PLAYBACK_MIN_RESERVATION_BYTES_PER_SEC);
    assert!(sched.downloads_frozen(), "initial buffer 0s < 10s freezes downloads");
}

#[test]
fn buffer_freeze_hysteresis_and_surplus_release() {
    let mut sched = scheduler(RuntimeLimits::default());
    ramp_aimd(&mut sched, 2, 4);
    sched.set_playback("track", 2, 5_000_000);
    assert!(sched.downloads_frozen(), "initial buffer 0s freezes downloads");
    sched.note_buffer_ahead_secs(30.01);
    assert!(!sched.downloads_frozen());

    sched.note_buffer_ahead_secs(10.0);
    assert!(!sched.downloads_frozen(), "10.0s is not below the freeze threshold");
    sched.note_buffer_ahead_secs(9.99);
    assert!(sched.downloads_frozen());
    let frozen_p2 = sched.enqueue(bulk("p2", 64 * KIB as u32, Priority::P2, MIB), 0).unwrap();
    sched
        .enqueue(
            request("p3", 2, 0, 64 * KIB as u32, Priority::P3, RequestKind::Scan, 0, MIB),
            0,
        )
        .unwrap();
    assert!(sched.poll(0).is_empty());

    sched.note_buffer_ahead_secs(30.0);
    assert!(sched.downloads_frozen(), "stays frozen at exactly 30s");
    assert!(sched.poll(0).is_empty());
    sched.note_buffer_ahead_secs(30.01);
    assert!(!sched.downloads_frozen());
    let grants = sched.poll(0);
    assert_eq!(grants.len(), 2);
    for g in &grants {
        sched.cancel(g.id, 0).unwrap();
    }
    assert!(!sched.in_flight().contains(&frozen_p2));

    // >60s buffer: reservation surplus is released to downloads.
    sched.note_buffer_ahead_secs(60.0);
    assert_eq!(sched.playback_reserved_bytes(), 1_250_000);
    let big = sched.enqueue(bulk("big-dl", MIB as u32, Priority::P2, 100 * MIB), 0).unwrap();
    assert!(sched.poll(0).is_empty());
    sched.note_buffer_ahead_secs(60.01);
    assert_eq!(sched.playback_reserved_bytes(), 0);
    let grants = sched.poll(0);
    assert_eq!(grants.len(), 1);
    assert_eq!(grants[0].id, big);
}

#[test]
fn frozen_buffer_blocks_p2_p3_but_not_p0_p1() {
    let mut sched = scheduler(RuntimeLimits::default());
    ramp_aimd(&mut sched, 2, 4);
    sched.set_playback("track", 2, 1_000_000);
    sched.note_buffer_ahead_secs(5.0);
    assert!(sched.downloads_frozen());
    for (file, prio, kind, bitrate) in [
        ("p0", Priority::P0, RequestKind::Stream, 1_000_000),
        ("p1", Priority::P1, RequestKind::Stream, 1_000_000),
        ("p2", Priority::P2, RequestKind::Bulk, 0),
        ("p3", Priority::P3, RequestKind::Scan, 0),
    ] {
        sched
            .enqueue(
                request(file, 2, 0, 128 * KIB as u32, prio, kind, bitrate, 10 * MIB),
                0,
            )
            .unwrap();
    }
    let grants = sched.poll(0);
    let priorities: Vec<_> = grants.iter().map(|g| g.request.priority).collect();
    assert_eq!(priorities, vec![Priority::P0, Priority::P1]);
    assert_eq!(sched.queued_count(), 2);
}

#[test]
fn far_seek_cancels_stale_streams_keeps_downloads_and_p1_wins() {
    let mut sched = scheduler(RuntimeLimits::default());
    ramp_aimd(&mut sched, 2, 4);
    sched.set_playback("track", 2, 1_000_000);
    sched.note_buffer_ahead_secs(45.0);
    sched.note_playback_position(0);

    let mut downloads = Vec::new();
    for i in 0..3 {
        downloads.push(
            sched
                .enqueue(
                    request("movie", 2, i * 512 * KIB, 512 * KIB as u32, Priority::P2, RequestKind::Bulk, 0, 100 * MIB),
                    0,
                )
                .unwrap(),
        );
    }
    let first = sched
        .enqueue(
            request("track", 2, 0, 512 * KIB as u32, Priority::P0, RequestKind::Stream, 1_000_000, 100 * MIB),
            0,
        )
        .unwrap();
    let grants = sched.poll(0);
    assert_eq!(grants.len(), 4, "3 downloads + P0 fill all 4 conns/2 MiB");
    assert!(grants.iter().any(|g| g.id == first));
    let queued_old = sched
        .enqueue(
            request("track", 2, MIB, 128 * KIB as u32, Priority::P1, RequestKind::Stream, 1_000_000, 100 * MIB),
            0,
        )
        .unwrap();
    assert!(sched.poll(0).is_empty(), "P1 stale stream queued behind full budget");

    let target = 4 * MIB;
    let outcome = sched.far_seek("track", target, 1000);
    assert!(outcome.is_far);
    assert_eq!(outcome.cancelled.len(), 2);
    assert!(outcome.cancelled.contains(&first));
    assert!(outcome.cancelled.contains(&queued_old));
    for dl in &downloads {
        assert!(!outcome.cancelled.contains(dl));
        assert!(sched.in_flight().contains(dl), "P2 download not cancelled");
    }
    assert_eq!(sched.in_flight_stats(2).connections, 3);

    let seek_chunk = sched
        .enqueue(
            request("track", 2, target, 128 * KIB as u32, Priority::P1, RequestKind::Stream, 1_000_000, 100 * MIB),
            0,
        )
        .unwrap();
    let queued_p2 = sched
        .enqueue(
            request("other", 2, 0, 128 * KIB as u32, Priority::P2, RequestKind::Bulk, 0, MIB),
            0,
        )
        .unwrap();
    let grants = sched.poll(1000);
    assert_eq!(grants.len(), 1);
    assert_eq!(grants[0].id, seek_chunk);
    assert_eq!(grants[0].request.priority, Priority::P1);
    assert!(!sched.in_flight().contains(&queued_p2));
    assert_eq!(sched.queued_count(), 1);

    // Near seek below the threshold keeps stream requests untouched.
    let mut near = scheduler(RuntimeLimits::default());
    ramp_aimd(&mut near, 2, 4);
    near.set_playback("track", 2, 1_000_000);
    near.note_buffer_ahead_secs(45.0);
    near.note_playback_position(0);
    let keep = near
        .enqueue(
            request("track", 2, 0, 128 * KIB as u32, Priority::P0, RequestKind::Stream, 1_000_000, 100 * MIB),
            0,
        )
        .unwrap();
    assert_eq!(near.poll(0).len(), 1);
    let outcome = near.far_seek("track", FAR_SEEK_THRESHOLD_BYTES - 1, 1000);
    assert!(!outcome.is_far);
    assert!(outcome.cancelled.is_empty());
    assert!(near.in_flight().contains(&keep));
}
