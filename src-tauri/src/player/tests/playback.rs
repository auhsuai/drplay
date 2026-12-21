use super::*;

// --- Playback smoke ---------------------------------------------------------

/// Real playback end to end: load a generated WAV, watch the observed
/// properties flow with the right epoch/conn, pause, seek, stop — then a
/// commanded shutdown that stays silent on the wire.
#[tokio::test]
#[allow(clippy::await_holding_lock)] // intentional: serializes against the other engine tests
async fn playback_smoke_load_pause_seek_stop_and_wire_events() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let (visible_before, hidden_before) = window_visibility_counts();
    let (sink, collected) = collector();
    let engine = Engine::create(sink).expect("engine must create");
    let conn = engine.conn();

    // Keep the smoke silent: the tone exists for the engine, not the user.
    engine
        .send_command(&command(&["set_property", "volume", "0"]))
        .expect("volume must be settable");

    let wav = std::env::temp_dir().join(format!("drplay-s1-smoke-{}.wav", std::process::id()));
    write_test_wav(&wav);
    let wav_path = wav.to_string_lossy().into_owned();

    let reply = engine
        .send_command(&command(&["loadfile", wav_path.as_str(), "replace"]))
        .expect("loadfile must be accepted");
    assert_eq!(reply.load_epoch, 1, "the loadfile reply carries the bumped epoch");
    assert!(
        reply.data["playlist_entry_id"].as_u64().is_some(),
        "loadfile data must be the playlist entry node, got {:?}",
        reply.data
    );

    let loaded = wait_for(&collected, Duration::from_secs(10), |(message, _, _)| {
        is_event(message, "file-loaded")
    })
    .expect("file-loaded must arrive within 10s");
    assert_eq!(loaded.1, 1, "events after the loadfile reply carry the new epoch");
    assert_eq!(loaded.2, conn, "events carry the engine identity");

    // The playback chain must announce itself: `playback-restart` is the only
    // proof that mpv is actually playing, and the frontend gates its startup
    // loader AND its time-pos watchdog on it.
    let restarted = wait_for(&collected, Duration::from_secs(10), |(message, _, _)| {
        is_event(message, "playback-restart")
    })
    .expect("playback-restart must arrive within 10s");
    assert_eq!(restarted.1, 1, "the restart event carries the current epoch");
    assert_eq!(restarted.2, conn, "the restart event carries the engine identity");

    let position = wait_for(&collected, Duration::from_secs(10), |(message, _, _)| {
        property_number(message, "time-pos").map(|value| value > 0.0).unwrap_or(false)
    })
    .expect("time-pos must advance past 0");
    assert_eq!(position.1, 1, "observed property events carry the current epoch");
    let (visible_playing, hidden_playing) = window_visibility_counts();
    assert_eq!(
        visible_playing, visible_before,
        "no VISIBLE window may appear while playback runs (S2: the render anchor is hidden; visible {visible_before} -> {visible_playing}, hidden {hidden_before} -> {hidden_playing})"
    );

    engine
        .send_command(&command(&["set_property", "pause", "yes"]))
        .expect("pause must be accepted");
    let paused_event = wait_for(&collected, Duration::from_secs(5), |(message, _, _)| {
        matches!(message, IpcMessage::PropertyChange { name, data } if name == "pause" && *data == Value::Bool(true))
    });
    if paused_event.is_none() {
        // Property events can coalesce under load; fall back to a direct read
        // exactly like the frontend's watchdog does.
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut paused = false;
        while Instant::now() < deadline {
            if engine.get_property("pause").ok() == Some(Value::Bool(true)) {
                paused = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(paused, "pause must be observable via event or property read");
    }

    engine
        .send_command(&command(&["seek", "0.2", "absolute"]))
        .expect("seek must be accepted");
    std::thread::sleep(Duration::from_millis(300));
    engine.send_command(&command(&["stop"])).expect("stop must be accepted");

    let ended = wait_for(&collected, Duration::from_secs(5), |(message, _, _)| {
        end_file_fields(message).is_some()
    })
    .expect("end-file must arrive after stop");
    let (reason, error) = end_file_fields(&ended.0).expect("checked above");
    assert_eq!(reason.as_deref(), Some("stop"), "stop must map to end-file reason=stop");
    assert_eq!(error, None, "a clean stop carries no error");

    let (visible_audio, hidden_audio) = window_visibility_counts();
    assert_eq!(
        visible_audio, visible_before,
        "no VISIBLE window may ever appear in libmpv mode (audio-only fixture; hidden {hidden_before} -> {hidden_audio})"
    );

    engine.destroy(true).expect("commanded shutdown must succeed");
    assert!(!engine.is_alive());
    assert_eq!(close_event_count(&collected), 0, "a commanded shutdown must not emit ipc-closed");
    let (visible_after, hidden_after) = window_visibility_counts();
    assert_eq!(
        visible_after, visible_before,
        "no VISIBLE window may outlive the engine either (hidden {hidden_after})"
    );
    let _ = std::fs::remove_file(&wav);
}

// --- End-file error mapping (real DLL) --------------------------------------

/// A failing load must surface as `end-file {reason: "error", error:
/// <mpv_error_string>}` — the exact legacy `file_error` value.
#[tokio::test]
#[allow(clippy::await_holding_lock)] // intentional: serializes against the other engine tests
async fn failing_load_reports_end_file_error_from_mpv_error_string() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let (sink, collected) = collector();
    let engine = Engine::create(sink).expect("engine must create");
    let missing = std::env::temp_dir().join(format!("drplay-s1-missing-{}.wav", std::process::id()));
    let _ = std::fs::remove_file(&missing);
    let missing_path = missing.to_string_lossy().into_owned();
    let reply = engine
        .send_command(&command(&["loadfile", missing_path.as_str(), "replace"]))
        .expect("loadfile itself is accepted; the failure surfaces as end-file");
    assert_eq!(reply.load_epoch, 1);

    let ended = wait_for(&collected, Duration::from_secs(10), |(message, _, _)| {
        end_file_fields(message).is_some()
    })
    .expect("end-file must arrive for a missing file");
    let (reason, error) = end_file_fields(&ended.0).expect("checked above");
    assert_eq!(reason.as_deref(), Some("error"));
    assert_eq!(
        error.as_deref(),
        Some("loading failed"),
        "mpv_error_string(MPV_ERROR_LOADING_FAILED) is the legacy file_error value"
    );
    engine.destroy(true).expect("cleanup destroy");
}

/// The frozen command vocabulary must keep working through the engine: the
/// sidecar's IPC special-cases `set_property`/`get_property` via the client
/// API (input/ipc.c:194-246), and mpv v0.41's command parser renamed the
/// underscore forms away — this pins the parity for the exact commands the
/// frontend sends (set_property is what volume/pause/video use).
#[tokio::test]
#[allow(clippy::await_holding_lock)] // intentional: serializes against the other engine tests
async fn command_vocabulary_set_and_get_property_parity() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let (sink, collected) = collector();
    let engine = Engine::create(sink).expect("engine must create");

    // set_property: exactly what mpvAudio.ts sends for volume/pause/video.
    let reply = engine
        .send_command(&command(&["set_property", "volume", "0"]))
        .expect("set_property must be accepted (IPC special-case parity)");
    assert_eq!(reply.data, Value::Null, "set_property reply data is null on the wire");
    assert_eq!(reply.load_epoch, 0, "set_property must not bump the load epoch");
    engine
        .send_command(&command(&["set_property", "pause", "yes"]))
        .expect("set_property pause yes must parse like the sidecar's");
    assert_eq!(
        engine.get_property("pause").expect("read back"),
        Value::Bool(true),
        "the string value must take effect exactly like the sidecar's"
    );

    // get_property through mpv_command shares the dedicated read path.
    let reply = engine
        .send_command(&command(&["get_property", "pause"]))
        .expect("get_property must be accepted (IPC special-case parity)");
    assert_eq!(reply.data, Value::Bool(true));
    assert_eq!(reply.load_epoch, 0);

    // A missing property keeps the legacy error string.
    let error = engine
        .send_command(&command(&["get_property", "no-such-property-xyz"]))
        .expect_err("an unknown property must be rejected");
    assert_eq!(error.wire_message(), "mpv error: property not found");

    // Wrong arity mirrors the IPC special-case rejection (-4).
    engine
        .send_command(&command(&["set_property", "volume"]))
        .expect_err("set_property with 2 arguments must be rejected");

    // The new-name `set` goes through the real parser, same as the sidecar.
    engine
        .send_command(&command(&["set", "volume", "0"]))
        .expect("the parser's `set` command must work too");

    engine.destroy(true).expect("cleanup destroy");
    assert_eq!(close_event_count(&collected), 0);
}
