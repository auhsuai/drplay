use super::*;

type Collected = Arc<Mutex<Vec<(IpcMessage, u64, u64)>>>;

fn collector() -> (EventSink, Collected) {
    let collected: Collected = Arc::new(Mutex::new(Vec::new()));
    let sink: EventSink = {
        let collected = Arc::clone(&collected);
        Arc::new(move |message, epoch, conn| {
            collected.lock().unwrap().push((message, epoch, conn))
        })
    };
    (sink, collected)
}

#[test]
fn loadfile_reply_bumps_the_load_epoch_exactly_once() {
    let (sink, _collected) = collector();
    let core = WireState::new(sink);
    assert_eq!(core.load_epoch(), 0, "a fresh engine starts at epoch 0");

    assert_eq!(
        core.note_command_reply(LOADFILE_COMMAND),
        1,
        "a dispatched loadfile reply must bump the epoch"
    );
    assert_eq!(core.load_epoch(), 1);

    // One synchronous call = one reply = one bump; a second loadfile is a
    // second load and bumps again (mirrors the per-request bumping).
    assert_eq!(core.note_command_reply(LOADFILE_COMMAND), 2);
    assert_eq!(core.load_epoch(), 2);
}

#[test]
fn non_loadfile_reply_does_not_bump_the_load_epoch() {
    let (sink, _collected) = collector();
    let core = WireState::new(sink);
    for command in ["get_property", "set_property", "seek", "stop", "observe_property"] {
        assert_eq!(
            core.note_command_reply(command),
            0,
            "only loadfile replies may bump the epoch"
        );
    }
    assert_eq!(core.load_epoch(), 0);
}

#[test]
fn events_carry_the_epoch_current_at_dispatch_time() {
    let (sink, collected) = collector();
    let core = WireState::new(sink);

    // Event of the old track, before the new loadfile's reply is handled.
    core.emit(IpcMessage::MpvEvent {
        event: "end-file".to_string(),
        reason: Some("eof".to_string()),
        error: None,
    });

    core.note_command_reply(LOADFILE_COMMAND);

    // Event of the new track, dispatched after the loadfile reply.
    core.emit(IpcMessage::MpvEvent {
        event: "file-loaded".to_string(),
        reason: None,
        error: None,
    });

    let epochs: Vec<u64> =
        collected.lock().unwrap().iter().map(|(_, epoch, _)| *epoch).collect();
    assert_eq!(
        epochs,
        [0, 1],
        "an event before the loadfile reply carries the old epoch, one after carries the new"
    );
}

#[test]
fn events_carry_the_connection_id_of_their_engine() {
    let (sink, collected) = collector();
    let core = WireState::new(sink);
    core.emit(IpcMessage::PropertyChange {
        name: "time-pos".to_string(),
        data: serde_json::json!(1.0),
    });
    core.emit(IpcMessage::MpvEvent {
        event: "file-loaded".to_string(),
        reason: None,
        error: None,
    });
    let conns: Vec<u64> = collected.lock().unwrap().iter().map(|(_, _, conn)| *conn).collect();
    assert_eq!(conns, [core.conn(), core.conn()], "every event must carry its engine's identity");
}

#[test]
fn connection_ids_are_monotonic_and_never_repeat() {
    let (sink_a, _a) = collector();
    let (sink_b, _b) = collector();
    let first = WireState::new(sink_a);
    let second = WireState::new(sink_b);
    assert!(first.conn() >= 1, "ids start at 1, got {}", first.conn());
    assert!(
        second.conn() > first.conn(),
        "a newer engine must get a strictly greater id ({} -> {})",
        first.conn(),
        second.conn()
    );
}

#[test]
fn commanded_shutdown_makes_close_emission_silent() {
    let (sink, collected) = collector();
    let core = WireState::new(sink);
    core.mark_shutdown_requested();
    assert!(core.is_shutdown_requested());
    assert!(!core.emit_close_once(), "a commanded teardown must not report engine loss");
    let closes = collected
        .lock()
        .unwrap()
        .iter()
        .filter(|(message, _, _)| matches!(message, IpcMessage::ConnectionClosed { .. }))
        .count();
    assert_eq!(closes, 0, "a commanded shutdown must stay silent on the wire");
}

#[test]
fn uncommanded_close_is_emitted_exactly_once_with_the_eof_cause() {
    let (sink, collected) = collector();
    let core = WireState::new(sink);
    assert!(core.emit_close_once(), "an un-commanded teardown must report engine loss");
    assert!(!core.emit_close_once(), "engine loss must be reported at most once");
    let closes: Vec<(IpcMessage, u64, u64)> = collected
        .lock()
        .unwrap()
        .iter()
        .filter(|(message, _, _)| matches!(message, IpcMessage::ConnectionClosed { .. }))
        .cloned()
        .collect();
    assert_eq!(closes.len(), 1, "exactly one ipc-closed signal");
    assert_eq!(
        closes[0].0,
        IpcMessage::ConnectionClosed { cause: "eof".to_string() },
        "the close cause mirrors the wire's pipe-eof vocabulary"
    );
    assert_eq!(closes[0].2, core.conn(), "the close event carries the engine identity");
}

#[test]
fn playback_restart_reaches_the_wire_as_a_named_event() {
    // client.h: MPV_EVENT_PLAYBACK_RESTART = 21. The frontend treats this
    // event as the only proof that mpv's playback chain is up.
    assert_eq!(ffi::MPV_EVENT_PLAYBACK_RESTART, 21);

    // The wire shape is the same one the legacy IPC produces for a verbatim
    // event name, so both engines speak one vocabulary.
    assert_eq!(
        events::named_event_message("playback-restart".to_string()),
        IpcMessage::MpvEvent {
            event: "playback-restart".to_string(),
            reason: None,
            error: None,
        }
    );
    assert_eq!(
        events::named_event_message("file-loaded".to_string()),
        IpcMessage::MpvEvent {
            event: "file-loaded".to_string(),
            reason: None,
            error: None,
        }
    );
}

const FFMPEG_DEMUXER_PREFIX: &str = "ffmpeg/demuxer";
const APE_ATTACHMENT_WARNING: &str =
    "ape: Could not find codec parameters for stream 1 (Attachment: none): unknown codec";
const PROBE_HINT: &str = "Consider increasing analyzeduration (0) and probesize (5000000)";

#[test]
fn log_filter_suppresses_only_the_benign_ape_attachment_warning_pair() {
    let mut filter = events::LogFilter::default();
    assert!(
        filter.should_suppress(ffi::MPV_LOG_LEVEL_WARN, FFMPEG_DEMUXER_PREFIX, APE_ATTACHMENT_WARNING),
        "the APE binary-tag attachment warning is benign and must be filtered"
    );
    assert!(
        filter.should_suppress(ffi::MPV_LOG_LEVEL_WARN, FFMPEG_DEMUXER_PREFIX, PROBE_HINT),
        "its follow-up analyzeduration/probesize hint must be filtered with it"
    );
    assert!(
        !filter.should_suppress(
            ffi::MPV_LOG_LEVEL_WARN,
            FFMPEG_DEMUXER_PREFIX,
            "ape: Invalid APE tag key 'x'."
        ),
        "other APE demuxer warnings must still reach the log"
    );
}

#[test]
fn log_filter_keeps_other_formats_errors_and_orphan_probe_hints() {
    let mut filter = events::LogFilter::default();
    assert!(
        !filter.should_suppress(
            ffi::MPV_LOG_LEVEL_WARN,
            FFMPEG_DEMUXER_PREFIX,
            "matroska,webm: Could not find codec parameters for stream 1 (Attachment: none): unknown codec",
        ),
        "the same warning from another demuxer must stay visible"
    );
    assert!(
        events::LogFilter::default().should_suppress(
            ffi::MPV_LOG_LEVEL_WARN,
            FFMPEG_DEMUXER_PREFIX,
            "ape: Could not find codec parameters for stream 12 (Attachment: none): unknown codec",
        ),
        "any attachment stream index in an APE file is the same benign case"
    );

    let mut filter = events::LogFilter::default();
    assert!(
        !filter.should_suppress(ffi::MPV_LOG_LEVEL_ERROR, FFMPEG_DEMUXER_PREFIX, APE_ATTACHMENT_WARNING),
        "errors must never be suppressed even if the text matches"
    );

    let mut filter = events::LogFilter::default();
    assert!(
        !filter.should_suppress(ffi::MPV_LOG_LEVEL_WARN, "ffmpeg", APE_ATTACHMENT_WARNING),
        "only the ffmpeg/demuxer prefix is the demuxer warning"
    );

    let mut filter = events::LogFilter::default();
    assert!(
        !filter.should_suppress(ffi::MPV_LOG_LEVEL_WARN, FFMPEG_DEMUXER_PREFIX, PROBE_HINT),
        "an orphan probe hint without the preceding APE warning must stay visible"
    );

    let mut filter = events::LogFilter::default();
    assert!(filter.should_suppress(ffi::MPV_LOG_LEVEL_WARN, FFMPEG_DEMUXER_PREFIX, APE_ATTACHMENT_WARNING));
    assert!(
        filter.should_suppress(
            ffi::MPV_LOG_LEVEL_WARN,
            FFMPEG_DEMUXER_PREFIX,
            "Consider increasing the value for the 'analyzeduration' (0) and 'probesize' (5000000) options",
        ),
        "the older FFmpeg probe-hint wording belongs to the same suppressed pair"
    );
}

const FFMPEG_VIDEO_PREFIX: &str = "ffmpeg/video";
const AV1_UNSUPPORTED: &str =
    "av1: Your platform doesn't support hardware accelerated AV1 decoding.";

#[test]
fn log_filter_aggregates_hwdec_failures_and_emits_one_summary_per_load() {
    let mut filter = events::LogFilter::default();
    let failures = [
        (ffi::MPV_LOG_LEVEL_ERROR, FFMPEG_VIDEO_PREFIX, AV1_UNSUPPORTED),
        (ffi::MPV_LOG_LEVEL_ERROR, FFMPEG_VIDEO_PREFIX, "Failed to get pixel format."),
        (
            ffi::MPV_LOG_LEVEL_WARN,
            FFMPEG_VIDEO_PREFIX,
            "Failed setup for format cuda: hwaccel initialisation returned error.",
        ),
        (ffi::MPV_LOG_LEVEL_WARN, "vd", "Failed to allocate hw frames"),
        (
            ffi::MPV_LOG_LEVEL_ERROR,
            "vd",
            "Error while decoding frame (hardware decoding)!",
        ),
        (
            ffi::MPV_LOG_LEVEL_WARN,
            "vd",
            "Attempting next decoding method after failure of nvdec (av1 10-bit).",
        ),
        (ffi::MPV_LOG_LEVEL_WARN, "vd", "Falling back to software decoding."),
    ];
    for (level, prefix, text) in failures {
        assert!(
            filter.should_suppress(level, prefix, text),
            "hardware-decode failure line must be suppressed: {text}"
        );
    }
    let summary = filter
        .on_load_boundary(events::LoadBoundary::FileLoaded)
        .expect("one summary after the hardware-decode failure burst");
    for expected in [
        "module=player::decode",
        "hwdec=\"fallback to software\"",
        "codec=av1",
        "suppressed=7",
        &format!("reason=\"{AV1_UNSUPPORTED}\""),
    ] {
        assert!(summary.contains(expected), "summary={summary} expected {expected}");
    }
    assert!(
        filter.on_load_boundary(events::LoadBoundary::EndFile).is_none(),
        "at most one summary line per media load"
    );
}

#[test]
fn log_filter_resets_hwdec_aggregation_at_media_load_boundaries() {
    let mut filter = events::LogFilter::default();
    assert!(filter.on_load_boundary(events::LoadBoundary::StartFile).is_none());
    assert!(filter.should_suppress(
        ffi::MPV_LOG_LEVEL_ERROR,
        FFMPEG_VIDEO_PREFIX,
        AV1_UNSUPPORTED
    ));
    assert!(filter.should_suppress(
        ffi::MPV_LOG_LEVEL_ERROR,
        FFMPEG_VIDEO_PREFIX,
        AV1_UNSUPPORTED
    ));
    let first = filter
        .on_load_boundary(events::LoadBoundary::EndFile)
        .expect("first load summary");
    assert!(first.contains("codec=av1") && first.contains("suppressed=2"), "first={first}");

    assert!(filter.on_load_boundary(events::LoadBoundary::StartFile).is_none());
    assert!(filter.should_suppress(
        ffi::MPV_LOG_LEVEL_WARN,
        "vd",
        "Attempting next decoding method after failure of d3d11va (hevc 10-bit)."
    ));
    let second = filter
        .on_load_boundary(events::LoadBoundary::FileLoaded)
        .expect("second load summary");
    assert!(second.contains("codec=hevc") && second.contains("suppressed=1"), "second={second}");
    assert!(
        !second.contains("av1"),
        "previous load's codec/state must not leak into the next load: {second}"
    );
}

#[test]
fn log_filter_summarizes_startup_hwdec_failure_once_at_first_boundary() {
    let mut filter = events::LogFilter::default();
    assert!(filter.should_suppress(
        ffi::MPV_LOG_LEVEL_ERROR,
        FFMPEG_VIDEO_PREFIX,
        "vp9: Failed to get pixel format."
    ));
    let summary = filter
        .on_load_boundary(events::LoadBoundary::StartFile)
        .expect("startup failure is still summarized once");
    assert!(summary.contains("codec=vp9"), "summary={summary}");
    assert!(filter.on_load_boundary(events::LoadBoundary::EndFile).is_none());
}

#[test]
fn log_filter_keeps_genuine_non_hwdec_and_software_errors_visible() {
    let mut filter = events::LogFilter::default();
    let genuine = [
        (
            ffi::MPV_LOG_LEVEL_ERROR,
            FFMPEG_VIDEO_PREFIX,
            "Error while decoding frame!",
        ),
        (
            ffi::MPV_LOG_LEVEL_ERROR,
            FFMPEG_VIDEO_PREFIX,
            "Failed to open codec for stream.",
        ),
        (
            ffi::MPV_LOG_LEVEL_WARN,
            FFMPEG_VIDEO_PREFIX,
            "av1: Failed to parse packet header.",
        ),
        (
            ffi::MPV_LOG_LEVEL_ERROR,
            FFMPEG_DEMUXER_PREFIX,
            "Invalid data found when processing input",
        ),
    ];
    for (level, prefix, text) in genuine {
        assert!(
            !filter.should_suppress(level, prefix, text),
            "genuine non-hwdec log must stay visible: {text}"
        );
    }
    assert!(
        filter.on_load_boundary(events::LoadBoundary::EndFile).is_none(),
        "non-hwdec lines must not create an hwdec fallback summary"
    );
}

#[test]
fn log_filter_resets_the_pair_when_another_log_line_intervenes() {
    let mut filter = events::LogFilter::default();
    assert!(filter.should_suppress(ffi::MPV_LOG_LEVEL_WARN, FFMPEG_DEMUXER_PREFIX, APE_ATTACHMENT_WARNING));
    assert!(
        !filter.should_suppress(
            ffi::MPV_LOG_LEVEL_WARN,
            FFMPEG_DEMUXER_PREFIX,
            "ape: Invalid APE tag key 'x'."
        )
    );
    assert!(
        !filter.should_suppress(ffi::MPV_LOG_LEVEL_WARN, FFMPEG_DEMUXER_PREFIX, PROBE_HINT),
        "a hint after an intervening warning is no longer tied to the suppressed APE warning"
    );
}
