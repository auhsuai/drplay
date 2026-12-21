use super::common::*;

#[test]
fn flood_wait_waits_exact_x_plus_clamped_jitter_then_p0_retries_first() {
    let mut sched = Scheduler::new(config(RuntimeLimits::default()), false, 1000)
        .with_jitter(|| 9999);
    let p2 = sched
        .enqueue(bulk("p2", 512 * KIB as u32, Priority::P2, 10 * MIB), 1000)
        .unwrap();
    let p0 = sched
        .enqueue(
            request("p0", 2, 0, 512 * KIB as u32, Priority::P0, RequestKind::Bulk, 0, 10 * MIB),
            1000,
        )
        .unwrap();
    let until = sched.on_flood_wait(2, 10, 1000).unwrap();
    assert_eq!(until, 1000 + 10_000 + FLOOD_JITTER_MAX_MS);
    assert_eq!(sched.flood_until(2), Some(until));
    assert_eq!(sched.aimd_connections(2), 1, "flood halves AIMD connections");
    assert!(sched.poll(until - 1).is_empty());
    let grants = sched.poll(until);
    assert_eq!(grants.len(), 1, "1 AIMD connection after flood");
    assert_eq!(grants[0].id, p0);
    assert!(!sched.in_flight().contains(&p2));
    sched.on_complete(p0, until + 50, 512 * 1024).unwrap();
    let next = sched.poll(until + 50);
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].id, p2, "lower priority retries only after P0 cleared");
}

#[test]
fn premium_flood_wait_freezes_free_account_coalesces_notice_and_restricts_streams() {
    let limits = RuntimeLimits {
        small_queue_max_active: 5,
        large_queue_max_active: 2,
        premium_speedup_notify_period_secs: 600,
    };
    let mut sched = scheduler(limits);
    ramp_aimd(&mut sched, 2, 4);
    sched.set_playback("track", 2, 1_000_000);
    sched.note_buffer_ahead_secs(45.0);
    sched
        .enqueue(bulk("dl", 64 * KIB as u32, Priority::P2, MIB), 0)
        .unwrap();
    let p0 = sched
        .enqueue(
            request("track", 2, 0, 512 * KIB as u32, Priority::P0, RequestKind::Stream, 1_000_000, 100 * MIB),
            0,
        )
        .unwrap();

    let first = sched.on_premium_flood_wait(2, 30, 1000).unwrap();
    assert!(first.applied);
    assert!(first.show_notice);
    let until = 1000 + 30_000 + JITTER_MS;
    assert_eq!(first.wait_until_ms, Some(until));
    assert_eq!(sched.premium_wait_until(2), Some(until));
    assert!(sched.poll(until - 1).is_empty());

    let grants = sched.poll(until);
    assert!(grants.iter().any(|g| g.id == p0), "P0 stream resumes at deadline");
    assert!(
        grants.iter().any(|g| g.request.priority == Priority::P2),
        "P2 unfreezes after wait using leftover budget"
    );
    assert!(sched.premium_restricted(2));

    // After wait only the playback reservation is available to streams.
    let second_p0 = sched
        .enqueue(
            request("track", 2, 512 * KIB, 128 * KIB as u32, Priority::P0, RequestKind::Stream, 1_000_000, 100 * MIB),
            until,
        )
        .unwrap();
    sched.note_buffer_ahead_secs(61.0); // surplus release must not bypass premium restriction
    assert!(sched.poll(until).is_empty(), "stream capped to reservation");
    sched.cancel(p0, until).unwrap();
    let resumed = sched.poll(until);
    assert!(resumed.iter().any(|g| g.id == second_p0));

    // Notice coalescing: false within period, true after period.
    let second = sched.on_premium_flood_wait(2, 1, 2000).unwrap();
    assert!(second.applied);
    assert!(!second.show_notice);
    let third = sched
        .on_premium_flood_wait(2, 1, 1000 + 600_000)
        .unwrap();
    assert!(third.applied);
    assert!(third.show_notice);

    // Premium accounts ignore FLOOD_PREMIUM_WAIT_X.
    let mut premium = premium_scheduler(RuntimeLimits::default());
    let ignored = premium.on_premium_flood_wait(2, 30, 1000).unwrap();
    assert!(!ignored.applied);
    assert!(!ignored.show_notice);
    assert_eq!(ignored.wait_until_ms, None);
    assert_eq!(premium.premium_wait_until(2), None);

    // Upgrading to premium clears restriction and wait.
    sched.set_premium(true);
    assert!(!sched.premium_restricted(2));
    assert_eq!(sched.premium_wait_until(2), None);
}

#[test]
fn aimd_additive_increase_multiplicative_decrease_and_tier_bound() {
    let mut sched = scheduler(RuntimeLimits::default());
    assert_eq!(sched.aimd_connections(2), AIMD_INITIAL_CONNECTIONS);
    ramp_aimd(&mut sched, 2, 4);
    // Extra successes stay bounded by the free media route cap (4).
    for _ in 0..3 {
        let id = sched.enqueue(bulk("extra", 4096, Priority::P2, MIB), 0).unwrap();
        assert!(sched.poll(0).iter().any(|g| g.id == id));
        sched.on_complete(id, 100, 4096).unwrap();
    }
    assert_eq!(sched.aimd_connections(2), FREE_MAX_CONNECTIONS_PER_DC);
    assert_eq!(sched.measured_throughput_bps(2), Some(4096 * 10));

    sched.on_flood_wait(2, 1, 1000).unwrap();
    assert_eq!(sched.aimd_connections(2), 2);

    let mut premium = premium_scheduler(RuntimeLimits::default());
    ramp_aimd(&mut premium, 2, PREMIUM_MAX_CONNECTIONS_PER_DC);
    assert_eq!(premium.aimd_connections(2), 8);
    let id = premium.enqueue(bulk("err", 4096, Priority::P2, MIB), 0).unwrap();
    assert!(premium.poll(0).iter().any(|g| g.id == id));
    assert_eq!(
        premium.on_error(id, 100, UploadError::Retryable),
        Ok(ErrorAction::Requeued)
    );
    assert_eq!(premium.aimd_connections(2), 4);
}

#[test]
fn circuit_breaker_halves_budget_after_repeated_errors_and_recovers_gradually() {
    let mut sched = scheduler(RuntimeLimits::default());
    ramp_aimd(&mut sched, 2, 4);
    assert_eq!(sched.effective_byte_cap(2), 2 * MIB);

    let mut now = 0;
    let err_id = sched.enqueue(bulk("err", 4096, Priority::P2, MIB), now).unwrap();
    for _ in 0..3 {
        assert!(sched.poll(now).iter().any(|g| g.id == err_id));
        assert_eq!(
            sched.on_error(err_id, now, UploadError::Retryable),
            Ok(ErrorAction::Requeued)
        );
        now += 1;
    }
    sched.cancel(err_id, now).unwrap();
    assert!(sched.circuit_halved(2));
    assert_eq!(sched.effective_byte_cap(2), MIB);
    assert_eq!(sched.effective_connection_cap(2), 1);

    // While halved, at most the halved byte budget is admitted.
    let a = sched.enqueue(bulk("ha", MIB as u32, Priority::P2, 10 * MIB), now).unwrap();
    let b = sched.enqueue(bulk("hb", MIB as u32, Priority::P2, 10 * MIB), now).unwrap();
    let g = sched.poll(now);
    assert_eq!(g.len(), 1);
    assert_eq!(g[0].id, a);
    assert!(sched.poll(now).is_empty(), "B must wait while A holds halved budget");
    sched.cancel(a, now).unwrap();
    sched.cancel(b, now).unwrap();

    // Successes before cooldown increase AIMD but do not restore the breaker.
    for i in 0..3 {
        let id = sched.enqueue(bulk("heal", 4096, Priority::P2, MIB), now).unwrap();
        assert!(sched.poll(now).iter().any(|g| g.id == id));
        sched.on_complete(id, now + 100 + i, 4096).unwrap();
    }
    assert!(sched.circuit_halved(2));
    assert_eq!(sched.effective_connection_cap(2), 2);

    // After cooldown, recovery needs two consecutive successes.
    let after_cooldown = now + CIRCUIT_BREAKER_COOLDOWN_MS;
    let id = sched.enqueue(bulk("recover1", 4096, Priority::P2, MIB), after_cooldown).unwrap();
    assert!(sched.poll(after_cooldown).iter().any(|g| g.id == id));
    sched.on_complete(id, after_cooldown + 10, 4096).unwrap();
    assert!(sched.circuit_halved(2), "one success after cooldown not enough");
    let id = sched.enqueue(bulk("recover2", 4096, Priority::P2, MIB), after_cooldown + 20).unwrap();
    assert!(sched.poll(after_cooldown + 20).iter().any(|g| g.id == id));
    sched.on_complete(id, after_cooldown + 30, 4096).unwrap();
    assert!(!sched.circuit_halved(2));
    assert_eq!(sched.effective_byte_cap(2), 2 * MIB);
}

#[test]
fn circuit_breaker_error_streak_resets_on_success() {
    let mut sched = scheduler(RuntimeLimits::default());
    let err = sched.enqueue(bulk("err", 4096, Priority::P2, MIB), 0).unwrap();
    for _ in 0..2 {
        assert!(sched.poll(0).iter().any(|g| g.id == err));
        sched.on_error(err, 100, UploadError::Retryable).unwrap();
    }
    sched.cancel(err, 0).unwrap();
    assert!(!sched.circuit_halved(2));
    let ok = sched.enqueue(bulk("ok", 4096, Priority::P2, MIB), 0).unwrap();
    assert!(sched.poll(0).iter().any(|g| g.id == ok));
    sched.on_complete(ok, 100, 4096).unwrap();
    let err2 = sched.enqueue(bulk("err2", 4096, Priority::P2, MIB), 0).unwrap();
    for _ in 0..2 {
        assert!(sched.poll(0).iter().any(|g| g.id == err2));
        sched.on_error(err2, 100, UploadError::Retryable).unwrap();
    }
    assert!(!sched.circuit_halved(2), "streak reset by success");
}

#[test]
fn file_migrate_requeues_on_target_dc_route() {
    let mut sched = scheduler(RuntimeLimits::default());
    let id = sched.enqueue(bulk("migrating", 512 * KIB as u32, Priority::P2, 10 * MIB), 0).unwrap();
    let grants = sched.poll(0);
    assert_eq!(grants[0].request.dc_id, 2);
    assert_eq!(grants[0].route.address, "10.0.0.12");
    assert!(grants[0].route.media_only);
    assert_eq!(
        sched.on_error(id, 100, UploadError::FileMigrate { dc_id: 4 }),
        Ok(ErrorAction::Requeued)
    );
    assert_eq!(sched.file_dc("migrating"), Some(4));
    assert_eq!(sched.in_flight_stats(2).connections, 0);
    let grants = sched.poll(100);
    assert_eq!(grants.len(), 1);
    assert_eq!(grants[0].id, id);
    assert_eq!(grants[0].request.dc_id, 4);
    assert_eq!(grants[0].route.address, "10.0.0.4");
    assert!(!grants[0].route.media_only);
}

#[test]
fn file_migrate_updates_active_playback_dc_for_the_migrated_file() {
    let mut sched = scheduler(RuntimeLimits::default());
    sched.set_playback("track", 2, 1_000_000);
    sched.note_buffer_ahead_secs(45.0);
    assert_eq!(sched.playback_dc(), Some(2));

    let id = sched.enqueue(bulk("other", 4096, Priority::P2, MIB), 0).unwrap();
    assert!(sched.poll(0).iter().any(|grant| grant.id == id));
    assert_eq!(
        sched.on_error(id, 100, UploadError::FileMigrate { dc_id: 4 }),
        Ok(ErrorAction::Requeued)
    );
    assert_eq!(sched.playback_dc(), Some(2), "unrelated file leaves playback DC");

    let track = sched
        .enqueue(bulk("track", 4096, Priority::P2, MIB), 0)
        .unwrap();
    assert!(sched.poll(0).iter().any(|grant| grant.id == track));
    assert_eq!(
        sched.on_error(track, 100, UploadError::FileMigrate { dc_id: 4 }),
        Ok(ErrorAction::Requeued)
    );
    assert_eq!(sched.file_dc("track"), Some(4));
    assert_eq!(sched.playback_dc(), Some(4));
}

#[test]
fn premium_notice_is_drained_once_by_scheduler() {
    let limits = RuntimeLimits {
        premium_speedup_notify_period_secs: 60,
        ..RuntimeLimits::default()
    };
    let mut sched = scheduler(limits);
    let first = sched.on_premium_flood_wait(2, 30, 1_000).unwrap();
    assert!(first.show_notice);
    assert_eq!(
        sched.take_premium_notice(),
        Some(super::super::core::PremiumLimitNotice {
            retry_after_secs: 30,
            period_secs: 60,
        })
    );
    assert_eq!(sched.take_premium_notice(), None);
    let second = sched.on_premium_flood_wait(2, 1, 2_000).unwrap();
    assert!(!second.show_notice);
    assert_eq!(sched.take_premium_notice(), None);
}

#[test]
fn errors_are_bounded_fatal_drops_and_cancel_works() {
    let mut sched = scheduler(RuntimeLimits::default());
    let id = sched.enqueue(bulk("retry", 4096, Priority::P2, MIB), 0).unwrap();
    for attempt in 1..=MAX_REQUEST_ATTEMPTS {
        assert!(sched.poll(0).iter().any(|g| g.id == id));
        let action = sched.on_error(id, 10, UploadError::Retryable).unwrap();
        if attempt == MAX_REQUEST_ATTEMPTS {
            assert_eq!(action, ErrorAction::Dropped);
        } else {
            assert_eq!(action, ErrorAction::Requeued);
        }
    }
    assert_eq!(sched.queued_count(), 0);
    assert!(!sched.in_flight().contains(&id));

    let fatal = sched.enqueue(bulk("fatal", 4096, Priority::P2, MIB), 0).unwrap();
    assert!(sched.poll(0).iter().any(|g| g.id == fatal));
    assert_eq!(
        sched.on_error(fatal, 10, UploadError::Fatal),
        Ok(ErrorAction::Dropped)
    );

    let queued = sched.enqueue(bulk("queued", 4096, Priority::P2, MIB), 0).unwrap();
    sched.cancel(queued, 0).unwrap();
    assert!(sched.poll(0).is_empty());

    let active = sched.enqueue(bulk("active", 4096, Priority::P2, MIB), 0).unwrap();
    assert_eq!(sched.poll(0)[0].id, active);
    sched.cancel(active, 0).unwrap();
    assert_eq!(sched.in_flight_stats(2).connections, 0);
    assert_eq!(sched.cancel(active, 0), Err(SchedulerError::UnknownRequest(active)));
    assert_eq!(
        sched.on_complete(9999, 0, 0),
        Err(SchedulerError::UnknownRequest(9999))
    );
}
