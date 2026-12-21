use super::common::*;
use super::super::RenderSurface;
use crate::player::engine::Engine;
use crate::player::tests::{command, engine_available, serial, write_test_wav};
use std::time::{Duration, Instant};

// --- S3-09 / S3-10: repaint after a size rebuild while no frames flow --------

/// Two equal presented-frame readings 400 ms apart mean no frame is in flight
/// (playback is really paused); returns the stable count. Panics on timeout so
/// a pause that never sticks fails loudly instead of faking the assertions.
fn wait_for_presentation_stall(surface: &RenderSurface, timeout: Duration) -> u64 {
    let deadline = Instant::now() + timeout;
    loop {
        let first = surface.presented_frame_count();
        std::thread::sleep(Duration::from_millis(400));
        let second = surface.presented_frame_count();
        if first == second {
            return second;
        }
        assert!(
            Instant::now() < deadline,
            "presented frames never stalled ({first} -> {second} within 400ms); is playback paused?"
        );
    }
}

/// Pause playback and wait until the presented counter provably stalls.
fn pause_and_stall(engine: &Engine, surface: &RenderSurface) -> u64 {
    engine
        .send_command(&command(&["set_property", "pause", "yes"]))
        .expect("pause must be accepted");
    assert!(
        wait_until(Duration::from_secs(5), || {
            engine.get_property("pause").ok() == Some(serde_json::Value::Bool(true))
        }),
        "the pause property must read back true"
    );
    wait_for_presentation_stall(surface, Duration::from_secs(10))
}

/// The paused-resize bug: with playback paused, a size change rebuilds the GL
/// FBO, the interop registration and the DComp surface (content empty) while
/// no MPV_RENDER_UPDATE_FRAME flag will ever arrive, so nothing repaints the
/// new surface and the video area stays black until playback resumes. After
/// the resize the pipeline must run one repaint present even without a new
/// frame (render.h: the renderer reconfigures on a target-size change and
/// redraws the previous frame when no new frame is available).
#[test]
fn s3_09_resize_while_paused_repaints_instead_of_going_black() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let window = HiddenTestWindow::create();
    let engine = engine_with_window(window.hwnd());
    let surface = engine.render_surface().expect("created during setup").clone();

    surface.set_rect(0, 0, 640, 360).expect("S3-09: set_rect");
    surface.set_visible(true).expect("S3-09: set_visible(true)");
    load(&engine, &media);
    if let Err(short) = wait_for_presented(&surface, 3, Duration::from_secs(15)) {
        panic!("S3-09: {short} before pausing");
    }
    let paused_at = pause_and_stall(&engine, &surface);

    surface.set_rect(0, 0, 1280, 720).expect("S3-09: the resize must be accepted");
    if let Err(short) = wait_for_presented(&surface, paused_at + 1, Duration::from_secs(3)) {
        panic!("S3-09: the rebuild must trigger a repaint even while paused: {short}");
    }
    let sample = surface
        .sample_pixels(Duration::from_secs(5))
        .expect("S3-09: the FBO readback must succeed after the resize");
    assert_eq!(
        (sample.width, sample.height),
        (1280, 720),
        "S3-09: the FBO must be reallocated to the new size"
    );
    let peak = peak_channel(&sample);
    assert!(
        peak > NON_BLACK_CHANNEL_THRESHOLD,
        "S3-09: the repainted frozen frame must be non-black, peak={peak}"
    );
    eprintln!("S3-09: paused at {paused_at} presents; repainted after resize; peak={peak}");
    engine.destroy(true).expect("cleanup destroy");
}

/// Same root cause through the hidden path: hiding stops presentation but a
/// resize while hidden still rebuilds the empty surface, and showing again
/// must repaint it immediately even though playback is paused (no frame flag
/// will arrive to do it).
#[test]
fn s3_10_resize_while_hidden_repaints_when_shown_again() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let window = HiddenTestWindow::create();
    let engine = engine_with_window(window.hwnd());
    let surface = engine.render_surface().expect("created during setup").clone();

    surface.set_rect(0, 0, 640, 360).expect("S3-10: set_rect");
    surface.set_visible(true).expect("S3-10: set_visible(true)");
    load(&engine, &media);
    if let Err(short) = wait_for_presented(&surface, 3, Duration::from_secs(15)) {
        panic!("S3-10: {short} before pausing");
    }
    let paused_at = pause_and_stall(&engine, &surface);

    surface.set_visible(false).expect("S3-10: hide");
    surface.set_rect(0, 0, 1280, 720).expect("S3-10: resize while hidden");
    surface.set_visible(true).expect("S3-10: show again");
    if let Err(short) = wait_for_presented(&surface, paused_at + 1, Duration::from_secs(3)) {
        panic!("S3-10: showing again after a hidden resize must repaint: {short}");
    }
    let sample = surface
        .sample_pixels(Duration::from_secs(5))
        .expect("S3-10: the FBO readback must succeed after the resize");
    assert_eq!(
        (sample.width, sample.height),
        (1280, 720),
        "S3-10: the FBO must be reallocated to the new size"
    );
    let peak = peak_channel(&sample);
    assert!(
        peak > NON_BLACK_CHANNEL_THRESHOLD,
        "S3-10: the repainted frozen frame must be non-black, peak={peak}"
    );
    eprintln!("S3-10: paused at {paused_at} presents; repainted on show; peak={peak}");
    engine.destroy(true).expect("cleanup destroy");
}

/// Audio -> video on the same engine (the reported black-screen bug): an
/// audio-only load tears the VO down (`video=no`), and the first video after
/// it must recreate the VO and present a non-black first frame — even when
/// the frame arrives while the surface is still hidden, as it does on the
/// real audio -> video switch (the surface only mounts once the track
/// commits, after the loadfile is already in flight).
///
/// Windows/GPU-gated like the other S3 tests: it early-returns when the
/// libmpv DLL is absent and skips loudly when the media fixture is missing,
/// so it cannot run on a headless Linux VM — run it on the Windows target
/// machine. The non-GPU half of the fix (vid=auto + the video-output
/// watchdog) is covered by the TypeScript tests instead.
#[test]
fn s3_11_audio_then_video_presents_a_non_black_first_frame() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let window = HiddenTestWindow::create();
    let engine = engine_with_window(window.hwnd());
    let surface = engine.render_surface().expect("created during setup").clone();

    // 1. Audio first, exactly like the app does it: `video=no`, surface
    //    never shown. Playback must actually run (time-pos advances) while
    //    nothing is ever presented.
    let wav = std::env::temp_dir().join(format!("drplay-s3-11-audio-{}.wav", std::process::id()));
    write_test_wav(&wav);
    engine
        .send_command(&command(&["set_property", "video", "no"]))
        .expect("S3-11: video=no must be accepted");
    load(&engine, &wav);
    assert!(
        wait_until(Duration::from_secs(10), || time_pos(&engine) > 0.0),
        "S3-11: audio playback must actually run (time-pos never advanced)"
    );
    assert_eq!(
        surface.presented_frame_count(),
        0,
        "S3-11: audio-only playback must present no frames"
    );

    // 2. First video after audio, surface still hidden while the load starts:
    //    `video=auto` (not a numeric track id) + loadfile. Frames arriving
    //    now must NOT be skip-rendered away — the first frame is held until
    //    the surface can present it.
    engine
        .send_command(&command(&["set_property", "video", "auto"]))
        .expect("S3-11: video=auto must be accepted");
    load(&engine, &media);
    // Let frames arrive while hidden (the race window of the bug).
    std::thread::sleep(Duration::from_secs(1));
    assert!(
        engine
            .get_property("vo-configured")
            .ok()
            .and_then(|value| value.as_bool())
            .unwrap_or(false),
        "S3-11: vo-configured must be true after the video load (the VO was recreated)"
    );

    // 3. Show the surface (the real switch mounts it now) and require a
    //    presented, non-black first frame.
    surface.set_rect(0, 0, 640, 360).expect("S3-11: set_rect");
    surface.set_visible(true).expect("S3-11: set_visible(true)");
    if let Err(short) = wait_for_presented(&surface, 1, Duration::from_secs(15)) {
        panic!("S3-11: the first video after audio must present a frame: {short}");
    }
    let sample = surface
        .sample_pixels(Duration::from_secs(5))
        .expect("S3-11: the FBO readback must succeed after the first present");
    let peak = peak_channel(&sample);
    assert!(
        peak > NON_BLACK_CHANNEL_THRESHOLD,
        "S3-11: the first presented frame after audio must be non-black, peak={peak}"
    );
    eprintln!("S3-11: audio -> video presented a non-black first frame; peak={peak}");
    engine.destroy(true).expect("cleanup destroy");
    let _ = std::fs::remove_file(&wav);
}
