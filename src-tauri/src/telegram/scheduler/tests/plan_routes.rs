use super::common::*;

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
