use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};

use super::config::{
    parse_dc_options_json, select_dc_routes, select_dc_routes_with, AccountBudget, DcOptionInfo,
    RuntimeLimits, SchedulerConfig, DEFAULT_LARGE_QUEUE_MAX_ACTIVE,
    DEFAULT_PREMIUM_SPEEDUP_NOTIFY_PERIOD_SECS, DEFAULT_SMALL_QUEUE_MAX_ACTIVE,
    FREE_MAX_CONNECTIONS_PER_DC, FREE_MAX_IN_FLIGHT_BYTES_PER_DC,
    PREMIUM_MAX_CONNECTIONS_PER_DC, PREMIUM_MAX_IN_FLIGHT_BYTES_PER_DC,
};
use super::core::{
    ErrorAction, Priority, RequestId, RequestKind, Scheduler, SchedulerError, TransferRequest,
    AIMD_INITIAL_CONNECTIONS, CIRCUIT_BREAKER_COOLDOWN_MS, FAR_SEEK_THRESHOLD_BYTES,
    FLOOD_JITTER_MAX_MS, MAX_REQUEST_ATTEMPTS, PLAYBACK_MIN_RESERVATION_BYTES_PER_SEC,
};
use super::plan::{
    is_valid_file_request, plan_chunk_requests, validate_part_size, ChunkRequest, PlanError,
    BULK_PART_SIZE_BYTES, FILE_CHUNK_BOUNDARY_BYTES, FILE_OFFSET_ALIGNMENT_BYTES,
    LARGE_FILE_THRESHOLD_BYTES, STREAM_PART_SIZE_BYTES,
};
use super::transport::{
    BoxFut, TransportError, UploadError, UploadFileRequest, UploadTransport,
};

const KIB: u64 = 1024;
const MIB: u64 = 1024 * 1024;
const JITTER_MS: u64 = 100;

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

#[test]
fn plan_constants_match_telegram_rules() {
    assert_eq!(FILE_OFFSET_ALIGNMENT_BYTES, 4 * KIB);
    assert_eq!(FILE_CHUNK_BOUNDARY_BYTES, MIB);
    assert_eq!(STREAM_PART_SIZE_BYTES, 128 * KIB);
    assert_eq!(BULK_PART_SIZE_BYTES, 512 * KIB);
    assert_eq!(LARGE_FILE_THRESHOLD_BYTES, 20 * MIB);
}

#[test]
fn plan_validates_requests_and_part_sizes() {
    assert!(is_valid_file_request(0, 4096));
    assert!(is_valid_file_request(0, 512 * 1024));
    assert!(is_valid_file_request(0, 1024 * 1024));
    assert!(is_valid_file_request(1024 * 1024 - 4096, 4096));

    assert!(!is_valid_file_request(1, 4096));
    assert!(!is_valid_file_request(0, 0));
    assert!(!is_valid_file_request(0, 5000));
    assert!(!is_valid_file_request(0, 12 * 4096));
    assert!(!is_valid_file_request(1024 * 1024 - 4096, 8192));

    for part in [4096, 64 * KIB, 128 * KIB, 512 * KIB, MIB] {
        assert!(validate_part_size(part).is_ok(), "part {part}");
    }
    for part in [0, 1000, 12 * 4096, 96 * KIB, 2 * MIB] {
        assert_eq!(
            validate_part_size(part),
            Err(PlanError::InvalidPartSize(part))
        );
    }
}

#[test]
fn plan_splits_at_part_grid_and_never_straddles_one_mib() {
    let plan = plan_chunk_requests(0, 3 * MIB + 999, BULK_PART_SIZE_BYTES, 3 * MIB + 999).unwrap();
    assert_eq!(plan.len(), 7);
    for (i, chunk) in plan.iter().enumerate() {
        assert_eq!(chunk.offset, i as u64 * BULK_PART_SIZE_BYTES);
        assert_eq!(chunk.limit, BULK_PART_SIZE_BYTES as u32);
        assert!(is_valid_file_request(chunk.offset, chunk.limit));
        assert!(chunk.offset < 3 * MIB + 999);
    }

    let stream = plan_chunk_requests(0, 2 * MIB, STREAM_PART_SIZE_BYTES, 2 * MIB).unwrap();
    assert_eq!(stream.len(), 16);
    assert!(stream
        .iter()
        .all(|c| c.limit == STREAM_PART_SIZE_BYTES as u32 && is_valid_file_request(c.offset, c.limit)));
}

#[test]
fn plan_aligns_unaligned_inputs_and_clamps_to_file_size() {
    let file_size = 1_000_000;
    let plan = plan_chunk_requests(5_000, 999_999, STREAM_PART_SIZE_BYTES, file_size).unwrap();
    assert_eq!(plan[0].offset, 0);
    assert!(plan.iter().all(|c| is_valid_file_request(c.offset, c.limit)));
    assert!(plan.iter().all(|c| c.offset < file_size));
    let last = plan.last().unwrap();
    assert!(last.offset + last.limit as u64 >= file_size);

    // Tail after unaligned start and beyond the requested end still stays valid.
    let straddle_target = plan_chunk_requests(
        MIB + 4 * KIB,
        MIB + 130 * KIB,
        BULK_PART_SIZE_BYTES,
        10 * MIB,
    )
    .unwrap();
    assert_eq!(
        straddle_target,
        vec![ChunkRequest {
            offset: MIB,
            limit: BULK_PART_SIZE_BYTES as u32
        }]
    );

    assert!(plan_chunk_requests(0, 100, 128 * KIB, 0).unwrap().is_empty());
    assert!(plan_chunk_requests(10 * MIB, 11 * MIB, 128 * KIB, 10 * MIB)
        .unwrap()
        .is_empty());
    assert!(matches!(
        plan_chunk_requests(100, 50, 128 * KIB, 10 * MIB),
        Err(PlanError::InvalidRange { .. })
    ));
    assert_eq!(
        plan_chunk_requests(0, 100, 0, 100),
        Err(PlanError::InvalidPartSize(0))
    );
}

// ---------------------------------------------------------------------------
// Config / routes
// ---------------------------------------------------------------------------

#[test]
fn runtime_limits_parse_from_app_config_with_defaults() {
    let parsed = RuntimeLimits::from_app_config_json(
        r#"{"appConfig":{"small_queue_max_active_operations_count":3,"large_queue_max_active_operations_count":1,"upload_premium_speedup_notify_period":600}}"#,
    );
    assert_eq!(parsed.small_queue_max_active, 3);
    assert_eq!(parsed.large_queue_max_active, 1);
    assert_eq!(parsed.premium_speedup_notify_period_secs, 600);

    let flat = RuntimeLimits::from_app_config_json(
        r#"{"small_queue_max_active_operations_count":7,"large_queue_max_active_operations_count":4}"#,
    );
    assert_eq!(flat.small_queue_max_active, 7);
    assert_eq!(flat.large_queue_max_active, 4);
    assert_eq!(
        flat.premium_speedup_notify_period_secs,
        DEFAULT_PREMIUM_SPEEDUP_NOTIFY_PERIOD_SECS
    );

    let defaults = RuntimeLimits::from_app_config_json("{}");
    assert_eq!(defaults.small_queue_max_active, DEFAULT_SMALL_QUEUE_MAX_ACTIVE);
    assert_eq!(defaults.large_queue_max_active, DEFAULT_LARGE_QUEUE_MAX_ACTIVE);

    let invalid = RuntimeLimits::from_app_config_json(
        r#"{"appConfig":{"small_queue_max_active_operations_count":0,"large_queue_max_active_operations_count":"bogus","upload_premium_speedup_notify_period":-5}}"#,
    );
    assert_eq!(invalid, RuntimeLimits::default());
    assert_eq!(RuntimeLimits::from_app_config_json("not json"), RuntimeLimits::default());

    let limits = RuntimeLimits::default();
    assert_eq!(limits.queue_limit_for_file(19 * MIB), 5);
    assert_eq!(limits.queue_limit_for_file(20 * MIB), 2);
    assert_eq!(limits.queue_limit_for_file(21 * MIB), 2);
}

fn account_a_options() -> Vec<DcOptionInfo> {
    vec![
        DcOptionInfo {
            id: 2,
            address: "10.0.0.2".into(),
            port: 443,
            media_only: false,
            is_static: true,
        },
        DcOptionInfo {
            id: 2,
            address: "10.0.0.12".into(),
            port: 443,
            media_only: true,
            is_static: false,
        },
        DcOptionInfo {
            id: 4,
            address: "10.0.0.4".into(),
            port: 443,
            media_only: false,
            is_static: true,
        },
    ]
}

fn account_b_options() -> Vec<DcOptionInfo> {
    vec![
        DcOptionInfo {
            id: 2,
            address: "10.0.1.2".into(),
            port: 443,
            media_only: false,
            is_static: true,
        },
        DcOptionInfo {
            id: 4,
            address: "10.0.1.4".into(),
            port: 443,
            media_only: false,
            is_static: true,
        },
        DcOptionInfo {
            id: 4,
            address: "10.0.1.14".into(),
            port: 443,
            media_only: true,
            is_static: false,
        },
    ]
}

#[test]
fn dc_routes_prefer_media_only_else_regular_with_lower_caps() {
    let routes = select_dc_routes(&account_a_options());
    assert_eq!(routes.len(), 2);
    assert_eq!(routes[0].dc_id, 2);
    assert!(routes[0].media_only);
    assert_eq!(routes[0].address, "10.0.0.12");
    assert_eq!(routes[1].dc_id, 4);
    assert!(!routes[1].media_only);
    assert_eq!(routes[1].address, "10.0.0.4");

    assert_eq!(
        routes[0].budget(false),
        AccountBudget {
            max_connections: FREE_MAX_CONNECTIONS_PER_DC,
            max_in_flight_bytes: FREE_MAX_IN_FLIGHT_BYTES_PER_DC,
        }
    );
    assert_eq!(
        routes[0].budget(true),
        AccountBudget {
            max_connections: PREMIUM_MAX_CONNECTIONS_PER_DC,
            max_in_flight_bytes: PREMIUM_MAX_IN_FLIGHT_BYTES_PER_DC,
        }
    );
    assert_eq!(
        routes[1].budget(false),
        AccountBudget {
            max_connections: FREE_MAX_CONNECTIONS_PER_DC / 2,
            max_in_flight_bytes: FREE_MAX_IN_FLIGHT_BYTES_PER_DC / 2,
        }
    );
    assert_eq!(
        routes[1].budget(true),
        AccountBudget {
            max_connections: PREMIUM_MAX_CONNECTIONS_PER_DC / 2,
            max_in_flight_bytes: PREMIUM_MAX_IN_FLIGHT_BYTES_PER_DC / 2,
        }
    );
    assert_eq!(
        AccountBudget::global(false),
        AccountBudget {
            max_connections: 2 * FREE_MAX_CONNECTIONS_PER_DC,
            max_in_flight_bytes: 2 * FREE_MAX_IN_FLIGHT_BYTES_PER_DC,
        }
    );
    assert_eq!(
        AccountBudget::global(true),
        AccountBudget {
            max_connections: 2 * PREMIUM_MAX_CONNECTIONS_PER_DC,
            max_in_flight_bytes: 2 * PREMIUM_MAX_IN_FLIGHT_BYTES_PER_DC,
        }
    );
}

#[test]
fn dc_routes_without_media_only_capability_use_regular_fallback_caps() {
    let routes = select_dc_routes_with(&account_a_options(), false);
    assert_eq!(routes.len(), 2);
    assert!(!routes[0].media_only);
    assert_eq!(routes[0].address, "10.0.0.2");
    assert!(!routes[1].media_only);
    assert_eq!(routes[1].address, "10.0.0.4");
    for route in &routes {
        assert_eq!(
            route.budget(false),
            AccountBudget {
                max_connections: FREE_MAX_CONNECTIONS_PER_DC / 2,
                max_in_flight_bytes: FREE_MAX_IN_FLIGHT_BYTES_PER_DC / 2,
            }
        );
    }
    let only_media = vec![DcOptionInfo {
        id: 2,
        address: "10.0.0.12".into(),
        port: 443,
        media_only: true,
        is_static: false,
    }];
    let fallback = select_dc_routes_with(&only_media, false);
    assert_eq!(fallback.len(), 1);
    assert!(!fallback[0].media_only);
    assert_eq!(
        fallback[0].budget(false),
        AccountBudget {
            max_connections: FREE_MAX_CONNECTIONS_PER_DC / 2,
            max_in_flight_bytes: FREE_MAX_IN_FLIGHT_BYTES_PER_DC / 2,
        }
    );
}

#[test]
fn dc_route_selection_is_per_account_without_shared_state() {
    let a = select_dc_routes(&account_a_options());
    let b = select_dc_routes(&account_b_options());
    assert_ne!(a, b);
    assert!(a[0].media_only && a[0].address == "10.0.0.12");
    assert!(!b[0].media_only && b[0].address == "10.0.1.2");
    assert!(b[1].media_only && b[1].address == "10.0.1.14");
    // Calling again does not leak account A into account B.
    assert_eq!(select_dc_routes(&account_b_options()), b);
    assert_eq!(select_dc_routes(&account_a_options()), a);
}

#[test]
fn parse_dc_options_json_skips_unsupported_or_invalid_entries() {
    let json = r#"{
        "dc_options": [
            {"id": 2, "ip_address": "10.0.0.2", "port": 443, "media_only": false, "static": true},
            {"id": 2, "ip_address": "10.0.0.12", "port": 443, "media_only": true, "static": false},
            {"id": 4, "ip_address": "10.0.0.44", "port": 443, "cdn": true},
            {"id": 1, "ip_address": "10.0.0.1", "port": 443, "tcpo_only": true},
            {"id": "bad", "ip_address": "x", "port": 1},
            {"id": 5, "ip_address": "10.0.0.5", "port": 443}
        ]
    }"#;
    let parsed = parse_dc_options_json(json);
    assert_eq!(parsed.len(), 3);
    assert_eq!(parsed[0].id, 2);
    assert!(!parsed[0].media_only);
    assert_eq!(parsed[1].address, "10.0.0.12");
    assert!(parsed[1].media_only);
    assert_eq!(parsed[2].id, 5);
    assert!(parse_dc_options_json("not json").is_empty());
}

// ---------------------------------------------------------------------------
// Core scheduler
// ---------------------------------------------------------------------------

fn config(limits: RuntimeLimits) -> SchedulerConfig {
    SchedulerConfig {
        runtime_limits: limits,
        dc_routes: select_dc_routes(&account_a_options()),
    }
}

fn scheduler(limits: RuntimeLimits) -> Scheduler {
    Scheduler::new(config(limits), false, 0).with_jitter(|| JITTER_MS)
}

fn premium_scheduler(limits: RuntimeLimits) -> Scheduler {
    Scheduler::new(config(limits), true, 0).with_jitter(|| JITTER_MS)
}

#[allow(clippy::too_many_arguments)] // test helper mirrors TransferRequest's fields 1:1
fn request(
    file_key: &str,
    dc_id: i32,
    offset: u64,
    limit: u32,
    priority: Priority,
    kind: RequestKind,
    file_bitrate_bps: u64,
    file_size: u64,
) -> TransferRequest {
    TransferRequest {
        file_key: file_key.to_string(),
        dc_id,
        offset,
        limit,
        priority,
        kind,
        file_bitrate_bps,
        file_size,
    }
}

fn bulk(file_key: &str, limit: u32, priority: Priority, file_size: u64) -> TransferRequest {
    request(
        file_key,
        2,
        0,
        limit,
        priority,
        RequestKind::Bulk,
        0,
        file_size,
    )
}

fn ramp_aimd(sched: &mut Scheduler, dc_id: i32, target: usize) {
    let mut guard = 0;
    while sched.aimd_connections(dc_id) < target && guard < 32 {
        let id = sched
            .enqueue(
                TransferRequest {
                    file_key: "ramp".into(),
                    dc_id,
                    offset: 0,
                    limit: 4096,
                    priority: Priority::P2,
                    kind: RequestKind::Bulk,
                    file_bitrate_bps: 0,
                    file_size: 4096,
                },
                0,
            )
            .unwrap();
        let grants = sched.poll(0);
        assert!(grants.iter().any(|g| g.id == id), "ramp grant expected");
        sched.on_complete(id, 100, 4096).unwrap();
        guard += 1;
    }
    assert_eq!(sched.aimd_connections(dc_id), target);
}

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

fn three_dc_options() -> Vec<DcOptionInfo> {
    let mut options = account_a_options();
    options.push(DcOptionInfo {
        id: 4,
        address: "10.0.0.14".into(),
        port: 443,
        media_only: true,
        is_static: false,
    });
    options.push(DcOptionInfo {
        id: 1,
        address: "10.0.0.11".into(),
        port: 443,
        media_only: true,
        is_static: false,
    });
    options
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
        Some(super::core::PremiumLimitNotice {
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

// ---------------------------------------------------------------------------
// Fake transport harness
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum FakeResponse {
    Bytes(Vec<u8>),
    FloodWait(u64),
    PremiumFloodWait(u64),
    Retryable,
    Fatal,
    FileMigrate(i32),
}

struct FakeState {
    script: VecDeque<FakeResponse>,
    requests: Vec<UploadFileRequest>,
    app_config_json: String,
    dc_config_json: String,
    fail_limits: bool,
    fail_dc_options: bool,
}

#[derive(Clone)]
struct FakeUploadClient {
    state: Arc<Mutex<FakeState>>,
}

impl FakeUploadClient {
    fn new(app_config_json: &str, dc_config_json: &str) -> Self {
        Self {
            state: Arc::new(Mutex::new(FakeState {
                script: VecDeque::new(),
                requests: Vec::new(),
                app_config_json: app_config_json.to_string(),
                dc_config_json: dc_config_json.to_string(),
                fail_limits: false,
                fail_dc_options: false,
            })),
        }
    }

    fn lock(&self) -> MutexGuard<'_, FakeState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn push(&self, response: FakeResponse) {
        self.lock().script.push_back(response);
    }

    fn requests(&self) -> Vec<UploadFileRequest> {
        self.lock().requests.clone()
    }

    fn set_fail_limits(&self, fail: bool) {
        self.lock().fail_limits = fail;
    }
}

impl UploadTransport for FakeUploadClient {
    fn upload_get_file<'a>(
        &'a self,
        request: UploadFileRequest,
    ) -> BoxFut<'a, Result<Vec<u8>, UploadError>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let mut data = state.lock().unwrap_or_else(|p| p.into_inner());
            data.requests.push(request);
            match data.script.pop_front().unwrap_or(FakeResponse::Bytes(vec![0u8; 16])) {
                FakeResponse::Bytes(bytes) => Ok(bytes),
                FakeResponse::FloodWait(seconds) => Err(UploadError::FloodWait { seconds }),
                FakeResponse::PremiumFloodWait(seconds) => {
                    Err(UploadError::PremiumFloodWait { seconds })
                }
                FakeResponse::Retryable => Err(UploadError::Retryable),
                FakeResponse::Fatal => Err(UploadError::Fatal),
                FakeResponse::FileMigrate(dc_id) => Err(UploadError::FileMigrate { dc_id }),
            }
        })
    }

    fn fetch_runtime_limits(&self) -> BoxFut<'_, Result<RuntimeLimits, TransportError>> {
        Box::pin(async move {
            let state = self.lock();
            if state.fail_limits {
                return Err(TransportError::Timeout);
            }
            Ok(RuntimeLimits::from_app_config_json(&state.app_config_json))
        })
    }

    fn fetch_dc_options(&self) -> BoxFut<'_, Result<Vec<DcOptionInfo>, TransportError>> {
        Box::pin(async move {
            let state = self.lock();
            if state.fail_dc_options {
                return Err(TransportError::Network);
            }
            Ok(parse_dc_options_json(&state.dc_config_json))
        })
    }
}

fn dc_config_json() -> &'static str {
    r#"{"dc_options":[
        {"id":2,"ip_address":"10.0.0.2","port":443,"media_only":false,"static":true},
        {"id":2,"ip_address":"10.0.0.12","port":443,"media_only":true,"static":false},
        {"id":4,"ip_address":"10.0.0.4","port":443,"media_only":false,"static":true},
        {"id":4,"ip_address":"10.0.0.14","port":443,"media_only":true,"static":false}
    ]}"#
}

struct Harness {
    scheduler: Scheduler,
    client: FakeUploadClient,
    now_ms: u64,
}

impl Harness {
    async fn new(app_config_json: &str, premium: bool) -> Self {
        let client = FakeUploadClient::new(app_config_json, dc_config_json());
        let limits = client.fetch_runtime_limits().await.expect("limits");
        let options = client.fetch_dc_options().await.expect("dc options");
        let config = SchedulerConfig {
            runtime_limits: limits,
            dc_routes: select_dc_routes(&options),
        };
        Self {
            scheduler: Scheduler::new(config, premium, 0).with_jitter(|| JITTER_MS),
            client,
            now_ms: 0,
        }
    }

    /// Polls grants and sends them through the fake transport without feeding
    /// completion callbacks (keeps requests in-flight until `finish`).
    async fn dispatch(&mut self) -> Vec<(RequestId, Result<Vec<u8>, UploadError>)> {
        let grants = self.scheduler.poll(self.now_ms);
        let mut results = Vec::new();
        for grant in grants {
            let request = self.scheduler.to_upload_request(&grant);
            let result = self.client.upload_get_file(request).await;
            results.push((grant.id, result));
        }
        results
    }

    fn finish(&mut self, results: &[(RequestId, Result<Vec<u8>, UploadError>)], complete_after_ms: u64) {
        let finished_at = self.now_ms + complete_after_ms;
        for (id, result) in results {
            match result {
                Ok(bytes) => {
                    self.scheduler
                        .on_complete(*id, finished_at, bytes.len() as u64)
                        .unwrap();
                }
                Err(err) => {
                    self.scheduler
                        .on_error(*id, finished_at, err.clone())
                        .unwrap();
                }
            }
        }
        self.now_ms = finished_at;
    }

    async fn pump(&mut self, complete_after_ms: u64) -> Vec<(RequestId, Result<Vec<u8>, UploadError>)> {
        let results = self.dispatch().await;
        self.finish(&results, complete_after_ms);
        results
    }

    async fn ramp_aimd(&mut self, dc_id: i32, target: usize) {
        let mut guard = 0;
        while self.scheduler.aimd_connections(dc_id) < target && guard < 32 {
            self.scheduler
                .enqueue(
                    request("ramp", dc_id, 0, 4096, Priority::P2, RequestKind::Bulk, 0, MIB),
                    self.now_ms,
                )
                .unwrap();
            let results = self.pump(100).await;
            assert_eq!(results.len(), 1, "ramp grant");
            guard += 1;
        }
        assert_eq!(self.scheduler.aimd_connections(dc_id), target);
    }
}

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

    let mut pre = premium_scheduler(RuntimeLimits::default());
    assert!(!pre.premium_restricted(2));
    assert_eq!(pre.global_budget(true), AccountBudget::global(true));
}
