use super::common::*;
use super::super::RENDER_THREAD_NAME;
use crate::player::engine::Engine;
use crate::player::tests::{
    collector, engine_available, serial, wait_for_named_threads, window_visibility_counts,
    write_test_wav,
};
use std::time::{Duration, Instant};

// --- ENGINE-002 -------------------------------------------------------------

/// Engine creation must produce a live render context (no silent fallback):
/// `render_ready` is true by the time `create` returns and exactly one
/// `libmpv-render` thread owns it.
#[test]
fn engine_002_create_creates_the_render_context() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let (sink, _collected) = collector();
    let engine = Engine::create(sink)
        .expect("ENGINE-002: engine creation must succeed WITH a render context (no silent fallback)");
    assert!(engine.render_ready(), "ENGINE-002: render_ready must be true once create returns");
    assert_eq!(engine.render_frame_count(), 0, "ENGINE-002: no frame before any playback");
    assert!(engine.render_surface().is_some(), "ENGINE-002: the render surface must exist");
    assert_eq!(
        wait_for_named_threads(RENDER_THREAD_NAME, 1, Duration::from_secs(2)),
        1,
        "ENGINE-002: exactly one render thread must be alive"
    );
    engine.destroy(true).expect("cleanup destroy");
    assert_eq!(
        wait_for_named_threads(RENDER_THREAD_NAME, 0, Duration::from_secs(3)),
        0,
        "ENGINE-002: destroy must join the render thread"
    );
}

// --- ENGINE-003 -------------------------------------------------------------

/// Loading real video must make the mpv update callback fire (counted on the
/// shared state; the callback itself only locks + notifies).
#[test]
fn engine_003_update_callback_fires_for_a_loaded_video() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let engine = muted_engine();
    let surface = engine.render_surface().expect("created during setup").clone();
    let baseline = surface.update_notifications();
    assert_eq!(load(&engine, &media), 1, "ENGINE-003: the loadfile reply bumps the epoch");

    assert!(
        wait_until(Duration::from_secs(10), || surface.update_notifications() > baseline),
        "ENGINE-003: the update callback must fire after loading {} (baseline {baseline}, now {})",
        media.display(),
        surface.update_notifications()
    );
    eprintln!(
        "ENGINE-003: {} update callback(s) after loading {}",
        surface.update_notifications() - baseline,
        media.display()
    );
    engine.destroy(true).expect("cleanup destroy");
}

// --- ENGINE-004 -------------------------------------------------------------

/// Frames must be rendered for real: the counter grows and at least one of
/// five sampled frames has a channel above the non-black threshold.
#[test]
fn engine_004_render_thread_renders_frames_into_the_fbo() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let engine = muted_engine();
    let surface = engine.render_surface().expect("created during setup").clone();
    load(&engine, &media);
    if let Err(short) = wait_for_frames(&engine, 5, Duration::from_secs(10)) {
        panic!("ENGINE-004: {short} after loading {}", media.display());
    }

    let mut passing: Vec<usize> = Vec::new();
    for index in 0..5 {
        std::thread::sleep(Duration::from_millis(200));
        let sample = surface
            .sample_pixels(Duration::from_secs(5))
            .expect("ENGINE-004: the FBO readback must succeed");
        let peak = peak_channel(&sample);
        eprintln!(
            "ENGINE-004 sample {index}: frames={} size={}x{} peak-channel={peak}",
            engine.render_frame_count(),
            sample.width,
            sample.height
        );
        if peak > NON_BLACK_CHANNEL_THRESHOLD {
            passing.push(index);
        }
    }
    assert!(
        !passing.is_empty(),
        "ENGINE-004: at least one of the 5 sampled frames must have a channel > {NON_BLACK_CHANNEL_THRESHOLD} (none did; peaks logged above)"
    );
    eprintln!("ENGINE-004: non-black samples: {passing:?} of 0..5");
    engine.destroy(true).expect("cleanup destroy");
}

// --- ENGINE-005 -------------------------------------------------------------

/// Destroy while video is rendering: no hang, the render thread is joined by
/// the time destroy returns.
#[test]
fn engine_005_destroy_during_render_stops_the_render_thread() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let engine = muted_engine();
    assert_eq!(
        wait_for_named_threads(RENDER_THREAD_NAME, 1, Duration::from_secs(2)),
        1,
        "ENGINE-005: the render thread must be alive before destroy"
    );
    load(&engine, &media);
    if let Err(short) = wait_for_frames(&engine, 2, Duration::from_secs(10)) {
        panic!("ENGINE-005: {short} after loading {}", media.display());
    }

    let started = Instant::now();
    engine.destroy(true).expect("ENGINE-005: destroy during rendering must succeed");
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(5),
        "ENGINE-005: destroy took {elapsed:?} (>= 5s): the render thread join hung"
    );
    assert_eq!(
        wait_for_named_threads(RENDER_THREAD_NAME, 0, Duration::from_secs(3)),
        0,
        "ENGINE-005: the render thread must be gone after destroy"
    );
    eprintln!("ENGINE-005: destroy while rendering completed in {elapsed:?}");
}

// --- HWDEC ------------------------------------------------------------------

/// Hardware decode evidence (spec §20): `hwdec=auto-safe` must resolve to
/// nvdec (CUDA-GL interop) on this machine for HEVC Main10, HEVC 8-bit and
/// H264 4K. A software-decode fallback on any file is a FAIL.
#[test]
fn hwdec_uses_nvdec_for_hevc10_hevc8_and_h264_4k() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let cases = [
        ("hevc10-1080p", FIXTURE_HEVC10),
        ("hevc8-1080p", FIXTURE_HEVC8),
        ("h264-2160p", REAL_H264_4K),
    ];
    let engine = muted_engine();
    let surface = engine.render_surface().expect("created during setup").clone();

    let mut rows: Vec<(&str, String, String)> = Vec::new();
    for (name, path) in cases {
        let Some(media) = media_or_skip(path) else {
            continue;
        };
        let milestone = surface.frame_count();
        load(&engine, &media);
        if let Err(short) = wait_for_frames(&engine, milestone + 2, Duration::from_secs(15)) {
            panic!("HWDEC {name}: {short} after loading {}", media.display());
        }
        let hwdec = wait_for_property_string(&engine, "hwdec-current", Duration::from_secs(10))
            .unwrap_or_else(|| panic!("HWDEC {name}: hwdec-current never became available"));
        let pixelformat =
            wait_for_property_string(&engine, "video-params/pixelformat", Duration::from_secs(10))
                .unwrap_or_else(|| {
                    panic!("HWDEC {name}: video-params/pixelformat never became available")
                });
        eprintln!(
            "HWDEC {name} ({}): hwdec-current={hwdec:?} pixelformat={pixelformat:?}",
            media.display()
        );
        rows.push((name, hwdec, pixelformat));
    }
    engine.destroy(true).expect("cleanup destroy");

    if rows.is_empty() {
        eprintln!("SKIP: HWDEC matrix needs hevc10/hevc8/h264 fixture files; none present");
        return;
    }
    for (name, hwdec, pixelformat) in &rows {
        assert!(hwdec.starts_with("nvdec"), "HWDEC {name}: expected nvdec decoding, got {hwdec:?}");
        assert!(
            pixelformat.contains("cuda"),
            "HWDEC {name}: expected a cuda interop pixelformat, got {pixelformat:?}"
        );
    }
}

// --- NO-WINDOW invariant ----------------------------------------------------

/// The render anchor window must never be visible: the VISIBLE top-level
/// window count stays at its baseline through create, playback and destroy.
/// The hidden count is logged for transparency (the anchor adds exactly one
/// hidden window while the engine is alive; other tests running in parallel
/// may add transient windows, so only the visible count is asserted).
#[test]
fn no_window_is_ever_visible_across_the_render_lifecycle() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let (visible_before, hidden_before) = window_visibility_counts();

    let engine = muted_engine();
    let (visible_create, hidden_create) = window_visibility_counts();
    assert_eq!(
        visible_create, visible_before,
        "NO-WINDOW: create must not show a window (visible {visible_before} -> {visible_create})"
    );

    load(&engine, &media);
    if let Err(short) = wait_for_frames(&engine, 3, Duration::from_secs(10)) {
        panic!("NO-WINDOW: {short}");
    }
    let (visible_playing, hidden_playing) = window_visibility_counts();
    assert_eq!(
        visible_playing, visible_before,
        "NO-WINDOW: playback must not show a window (visible {visible_before} -> {visible_playing})"
    );

    engine.destroy(true).expect("cleanup destroy");
    let (visible_after, hidden_after) = window_visibility_counts();
    assert_eq!(
        visible_after, visible_before,
        "NO-WINDOW: destroy must not leave a visible window (visible {visible_before} -> {visible_after})"
    );
    eprintln!(
        "NO-WINDOW: visible stable at {visible_before}; hidden {hidden_before} -> {hidden_create} (create) -> {hidden_playing} (playing) -> {hidden_after} (destroyed)"
    );
}

// --- RESIZE (ENGINE-019 partial) --------------------------------------------

/// Resizing while playing: up to 1920x1080 and back to 1280x720, without a
/// crash, with rendering continuing and non-black frames after each resize.
#[test]
fn resize_during_playback_keeps_rendering_and_reallocates_the_fbo() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let engine = muted_engine();
    let surface = engine.render_surface().expect("created during setup").clone();
    load(&engine, &media);
    if let Err(short) = wait_for_frames(&engine, 3, Duration::from_secs(10)) {
        panic!("RESIZE: {short} before the first resize");
    }

    let before_up = engine.render_frame_count();
    surface.resize(1920, 1080).expect("RESIZE: resize up must be accepted");
    if let Err(short) = wait_for_frames(&engine, before_up + 3, Duration::from_secs(10)) {
        panic!("RESIZE: rendering must continue after 1920x1080: {short}");
    }
    let sample_up =
        surface.sample_pixels(Duration::from_secs(5)).expect("RESIZE: readback after resize up");
    assert_eq!(
        (sample_up.width, sample_up.height),
        (1920, 1080),
        "RESIZE: the FBO must be reallocated to 1920x1080"
    );
    let peak_up = peak_channel(&sample_up);
    assert!(
        peak_up > NON_BLACK_CHANNEL_THRESHOLD,
        "RESIZE: the frame after resize up must be non-black, peak={peak_up}"
    );

    let before_down = engine.render_frame_count();
    surface.resize(1280, 720).expect("RESIZE: resize down must be accepted");
    if let Err(short) = wait_for_frames(&engine, before_down + 3, Duration::from_secs(10)) {
        panic!("RESIZE: rendering must continue after 1280x720: {short}");
    }
    let sample_down =
        surface.sample_pixels(Duration::from_secs(5)).expect("RESIZE: readback after resize down");
    assert_eq!(
        (sample_down.width, sample_down.height),
        (1280, 720),
        "RESIZE: the FBO must be back to 1280x720"
    );
    let peak_down = peak_channel(&sample_down);
    assert!(
        peak_down > NON_BLACK_CHANNEL_THRESHOLD,
        "RESIZE: the frame after resize down must be non-black, peak={peak_down}"
    );
    eprintln!("RESIZE: peaks {peak_up} (1920x1080) / {peak_down} (1280x720)");
    engine.destroy(true).expect("cleanup destroy");
}

// --- Audio-only idle --------------------------------------------------------

/// Audio-only playback must keep the render thread idle: it may not spin and
/// must render zero frames. A generated WAV is used (no video track).
#[test]
fn audio_only_playback_keeps_the_render_thread_idle() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let engine = muted_engine();
    let surface = engine.render_surface().expect("created during setup").clone();
    let wav = std::env::temp_dir().join(format!("drplay-s2-audio-only-{}.wav", std::process::id()));
    write_test_wav(&wav);
    load(&engine, &wav);

    assert!(
        wait_until(Duration::from_secs(10), || {
            engine
                .get_property("time-pos")
                .ok()
                .and_then(|value| value.as_f64())
                .map(|position| position > 0.0)
                .unwrap_or(false)
        }),
        "AUDIO-ONLY: playback must actually run (time-pos never advanced)"
    );

    let cpu_before = process_cpu_time();
    std::thread::sleep(Duration::from_secs(2));
    let cpu_after = process_cpu_time();
    let frames = engine.render_frame_count();
    assert_eq!(frames, 0, "AUDIO-ONLY: the render thread must render no frames (got {frames})");
    eprintln!(
        "AUDIO-ONLY: frames=0, notifications={}, process-wide CPU delta over 2s idle = {:?} (includes every other test thread; informational only)",
        surface.update_notifications(),
        cpu_after.zip(cpu_before).map(|(after, before)| after.saturating_sub(before))
    );

    engine.destroy(true).expect("cleanup destroy");
    let _ = std::fs::remove_file(&wav);
}
