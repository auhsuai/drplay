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

// --- BUGFIX ticket 37: playback pacing options -------------------------------

/// The libmpv build accepts the pacing options, a headless engine (no window)
/// never assumes a display rate and falls back to audio with no override, and
/// a runtime fractional override + display-resample are accepted and readable.
#[test]
fn pacing_options_are_effective_in_libmpv_and_fallback_to_audio_without_a_window() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let (sink, _collected) = collector();
    let engine = Engine::create(sink).expect("engine must create with a render context");
    assert_eq!(
        engine.get_property("video-sync").expect("video-sync readable"),
        Value::String("audio".to_string()),
        "no window/display must fall back to video-sync=audio, never a fixed refresh"
    );
    assert_eq!(
        crate::player::pacing::normalize_mpv_choice(
            &engine.get_property("interpolation").expect("interpolation readable")
        )
        .as_deref(),
        Some("no"),
        "interpolation must stay explicitly off"
    );
    assert_eq!(
        crate::player::pacing::normalize_mpv_choice(
            &engine
                .get_property("audio-pitch-correction")
                .expect("audio-pitch-correction readable")
        )
        .as_deref(),
        Some("yes"),
        "audio pitch correction must stay explicitly on"
    );
    let cleared = engine
        .get_property("display-fps-override")
        .expect("display-fps-override readable");
    assert!(
        cleared.as_f64().unwrap_or(0.0).abs() < 0.001,
        "fallback must clear display-fps-override, got {cleared:?}"
    );

    engine
        .set_property_string("display-fps-override", "59.94")
        .expect("libmpv must accept display-fps-override");
    engine
        .set_property_string("video-sync", "display-resample")
        .expect("libmpv must accept video-sync=display-resample");
    assert_eq!(
        engine.get_property("video-sync").expect("video-sync readable"),
        Value::String("display-resample".to_string())
    );
    let applied = engine
        .get_property("display-fps-override")
        .expect("overridden fps readable")
        .as_f64()
        .expect("overridden fps numeric");
    assert!(
        (applied - 59.94).abs() <= crate::player::pacing::REFRESH_EPSILON_HZ,
        "fractional override must round-trip, got {applied}"
    );

    engine.destroy(true).expect("cleanup destroy");
}

// --- BUGFIX ticket 37 (Phase 3): hwdec fallback + decode stats properties ---

/// The bundled libmpv accepts `hwdec-software-fallback=yes` at init (engine
/// creation applies ENGINE_OPTIONS and fails on any rejected option), keeps
/// `hwdec=auto-safe` as the policy, and exposes every decode-stats property we
/// poll (either a live value or at most "property unavailable" when idle —
/// never "property not found"). This pins the runtime seam used by
/// `player::engine::events::maybe_poll_stats`.
#[test]
fn hwdec_software_fallback_option_and_decode_stats_properties_are_readable() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let (sink, _collected) = collector();
    let engine = Engine::create(sink).expect("engine must accept hwdec-software-fallback=yes");
    let fallback = engine
        .get_property("hwdec-software-fallback")
        .expect("hwdec-software-fallback property must be readable");
    eprintln!("hwdec-software-fallback={fallback:?}");
    assert!(
        fallback == Value::String("yes".to_string()) || fallback == Value::Bool(true),
        "effective fallback must be yes/true, got {fallback:?}"
    );
    let hwdec = engine.get_property("hwdec").expect("hwdec readable");
    let hwdec_has_auto_safe = hwdec == Value::String("auto-safe".to_string())
        || hwdec
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v == "auto-safe"));
    assert!(
        hwdec_has_auto_safe,
        "hwdec policy must stay auto-safe (no global hardware disable), got {hwdec:?}"
    );
    for property in [
        "vo-configured",
        "pause",
        "frame-drop-count",
        "decoder-frame-drop-count",
        "mistimed-frame-count",
        "vo-delayed-frame-count",
        "display-sync-active",
        "estimated-display-fps",
        "hwdec-current",
    ] {
        match engine.get_property(property) {
            Ok(value) => eprintln!("stats property {property}={value:?}"),
            Err(error) => {
                let message = error.to_string();
                eprintln!("stats property {property} unavailable: {message}");
                assert!(
                    message.contains("unavailable"),
                    "stats property {property} must be a known mpv property, got: {message}"
                );
            }
        }
    }
    engine.destroy(true).expect("cleanup destroy");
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
