use super::*;

// --- ENGINE-001 -------------------------------------------------------------

/// The adopted DLL loads, resolves every symbol and reports client API 2.6
/// (131078); the minimum accepted is 2.1 (131073).
#[test]
fn engine_001_dll_loads_and_reports_the_expected_api_version() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let dll = ffi::resolve_libmpv_dll().expect("resolved above");
    let api = ffi::Api::load(&dll).expect("the DLL must load and resolve every symbol");
    // SAFETY: plain extern getter, no preconditions.
    let version = unsafe { (api.client_api_version)() };
    eprintln!(
        "ENGINE-001: libmpv client API version = {version} (expected {})",
        ffi::API_VERSION_EXPECTED
    );
    assert_eq!(version, ffi::API_VERSION_EXPECTED, "the fetched DLL reports client API 2.6");
    assert!(version >= ffi::API_VERSION_MIN);
}

// --- ENGINE-006 / 007 -------------------------------------------------------

/// Create -> destroy -> create again, twice, with no event-thread
/// accumulation: exactly one named event thread exists while an engine is
/// alive, and destroy joins it before returning.
#[test]
fn engine_006_007_create_destroy_recreate_without_thread_leak() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let event_thread = super::super::engine::EVENT_THREAD_NAME;
    assert_eq!(
        wait_for_named_threads(event_thread, 0, Duration::from_secs(1)),
        0,
        "no engine event thread may exist before the first create"
    );

    for cycle in 0..2 {
        let (sink, _collected) = collector();
        let engine = Engine::create(sink).expect("ENGINE-006/007: recreate must succeed");
        assert!(engine.is_alive());
        assert_eq!(
            wait_for_named_threads(event_thread, 1, Duration::from_secs(2)),
            1,
            "cycle {cycle}: a live engine owns exactly one event thread"
        );
        engine.destroy(true).expect("destroy must succeed");
        assert!(!engine.is_alive(), "a destroyed engine must reject further use");
        assert_eq!(
            wait_for_named_threads(event_thread, 0, Duration::from_secs(3)),
            0,
            "cycle {cycle}: the event thread must be joined by destroy"
        );
    }
}

// --- ENGINE-021 -------------------------------------------------------------

/// `mpv_spawn` semantics: a second spawn on a live engine replies with the
/// same `conn`; after a destroy the next spawn creates a NEW engine with a
/// strictly greater `conn` (process-wide monotonic identity).
#[tokio::test]
#[allow(clippy::await_holding_lock)] // intentional: serializes against the other engine tests
async fn engine_021_spawn_is_idempotent_and_replaces_a_destroyed_engine() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let slot: EngineSlot = tokio::sync::Mutex::new(None);
    let (sink, _collected) = collector();
    let first = ensure_spawned(&slot, sink.clone()).await.expect("first spawn must succeed");
    let second = ensure_spawned(&slot, sink).await.expect("second spawn must succeed");
    assert_eq!(first["conn"], second["conn"], "a live engine must be reused");
    let first_conn = first["conn"].as_u64().expect("conn must be numeric");
    assert!(first_conn >= 1, "connection ids start at 1, got {first_conn}");

    // Take the engine out and destroy it: the next spawn must replace it.
    let engine = slot.lock().await.take().expect("the slot must hold the engine");
    engine.destroy(true).expect("cleanup destroy");
    let (sink, _collected) = collector();
    let third = ensure_spawned(&slot, sink).await.expect("respawn after destroy must succeed");
    let third_conn = third["conn"].as_u64().expect("conn must be numeric");
    assert!(
        third_conn > first_conn,
        "a replaced engine must get a strictly greater conn ({first_conn} -> {third_conn})"
    );

    let engine = slot.lock().await.take().expect("the slot must hold the engine");
    engine.destroy(true).expect("cleanup destroy");
}

// --- engine status (hot-reload rehydration #1) -----------------------------

/// Read-only status probe: empty slot = not running; a live libmpv engine =
/// running with its adopted connection id, without spawning or changing it.
#[tokio::test]
#[allow(clippy::await_holding_lock)] // intentional: serializes against the other engine tests
async fn engine_status_reports_empty_slot_and_live_engine_connection() {
    let _serial = serial();
    let slot: EngineSlot = tokio::sync::Mutex::new(None);
    let empty = status_from_slot(&slot).await;
    assert_eq!(empty["running"], false);
    assert!(empty["conn"].is_null());

    if !engine_available() {
        return;
    }
    let (sink, _collected) = collector();
    let spawned = ensure_spawned(&slot, sink).await.expect("spawn must succeed");
    let conn = spawned["conn"].as_u64().expect("spawn reply carries conn");
    let status = status_from_slot(&slot).await;
    assert_eq!(status["running"], true);
    assert_eq!(status["conn"].as_u64(), Some(conn));

    let engine = slot.lock().await.take().expect("the slot must hold the engine");
    engine.destroy(true).expect("cleanup destroy");
}

// --- ENGINE-024 -------------------------------------------------------------

/// libmpv mode must never spawn an mpv process: the sidecar stays untouched.
#[test]
fn engine_024_libmpv_mode_spawns_no_mpv_processes() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let before = mpv_process_ids();
    let (sink, _collected) = collector();
    let engine = Engine::create(sink).expect("engine must create");
    engine.destroy(true).expect("engine must destroy");
    let after = mpv_process_ids();
    let new_processes: Vec<&u32> = after.difference(&before).collect();
    assert!(
        new_processes.is_empty(),
        "libmpv mode must not spawn mpv*.exe (new pids: {new_processes:?})"
    );
}
