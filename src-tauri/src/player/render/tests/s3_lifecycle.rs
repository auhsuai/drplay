use super::common::*;
use super::super::RENDER_THREAD_NAME;
use crate::player::engine::Engine;
use crate::player::tests::{
    collector, engine_available, serial, wait_for_named_threads, window_visibility_counts,
};
use std::time::{Duration, Instant};

// --- S3-02 ------------------------------------------------------------------

/// The NV_DX_interop2 capability on THIS machine: opening the interop device
/// during engine creation must succeed on the target NVIDIA GPU. A missing
/// extension skips loudly (non-NVIDIA is a documented non-goal of S3); any
/// other creation failure is a real failure.
#[test]
fn s3_02_interop_capability_is_available_on_this_machine() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let window = HiddenTestWindow::create();
    let (sink, _collected) = collector();
    match Engine::create_with_window(sink, Some(window.hwnd())) {
        Ok(engine) => {
            assert!(engine.render_ready(), "S3-02: the render context must be ready");
            engine.destroy(true).expect("cleanup destroy");
            eprintln!("S3-02: NV_DX_interop2 device opened, composition pipeline ready");
        }
        Err(create_error) => {
            let text = create_error.to_string();
            if text.contains("NV_DX_interop2 unavailable") {
                eprintln!("SKIP: S3-02: this machine has no NV_DX_interop2: {text}");
                return;
            }
            panic!("S3-02: composition engine creation failed: {text}");
        }
    }
}

// --- S3-03 ------------------------------------------------------------------

/// Frame flow through the whole bridge on a hidden window: DComp target
/// (topmost=FALSE) + surface 640x360, visible content, real HEVC10 media;
/// at least 5 GPU-presented frames land while the render thread keeps
/// producing frames (presented <= rendered).
#[test]
fn s3_03_presents_frames_through_dcomp_while_visible() {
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

    surface.set_rect(0, 0, 640, 360).expect("S3-03: set_rect must be accepted");
    surface.set_visible(true).expect("S3-03: set_visible must be accepted");
    load(&engine, &media);

    if let Err(short) = wait_for_presented(&surface, 5, Duration::from_secs(15)) {
        panic!("S3-03: {short} after loading {}", media.display());
    }
    let rendered = engine.render_frame_count();
    let presented = surface.presented_frame_count();
    assert!(
        rendered >= presented,
        "S3-03: rendered ({rendered}) must be >= presented ({presented})"
    );
    eprintln!("S3-03: presented={presented} rendered={rendered}");
    engine.destroy(true).expect("cleanup destroy");
}

// --- S3-04 ------------------------------------------------------------------

/// Hiding must stop presentation WITHOUT stalling playback: presented frames
/// freeze, the render thread keeps producing timed frames (SKIP_RENDERING),
/// time-pos keeps advancing; showing again resumes presentation.
#[test]
fn s3_04_hidden_freezes_presentation_but_not_playback() {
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
    surface.set_rect(0, 0, 640, 360).expect("S3-04: set_rect");
    surface.set_visible(true).expect("S3-04: set_visible(true)");
    load(&engine, &media);
    if let Err(short) = wait_for_presented(&surface, 3, Duration::from_secs(15)) {
        panic!("S3-04: {short} before hiding");
    }

    surface.set_visible(false).expect("S3-04: set_visible(false)");
    std::thread::sleep(Duration::from_millis(400)); // let in-flight presents land
    let presented_hidden = surface.presented_frame_count();
    let rendered_hidden = engine.render_frame_count();
    let position_hidden = time_pos(&engine);
    std::thread::sleep(Duration::from_millis(1200));

    let presented_after = surface.presented_frame_count();
    let rendered_after = engine.render_frame_count();
    let position_after = time_pos(&engine);
    assert_eq!(
        presented_after, presented_hidden,
        "S3-04: hidden content must stop presenting ({presented_hidden} -> {presented_after})"
    );
    assert!(
        rendered_after > rendered_hidden,
        "S3-04: the render thread must keep producing timed frames while hidden ({rendered_hidden} -> {rendered_after})"
    );
    assert!(
        position_after > position_hidden,
        "S3-04: playback must keep advancing while hidden ({position_hidden} -> {position_after})"
    );

    surface.set_visible(true).expect("S3-04: set_visible(true) again");
    if let Err(short) = wait_for_presented(&surface, presented_after + 2, Duration::from_secs(10)) {
        panic!("S3-04: presentation must resume after showing again: {short}");
    }
    eprintln!(
        "S3-04: presented {presented_hidden} (hidden) -> resumed; rendered {rendered_hidden} -> {rendered_after}; time-pos {position_hidden:.2} -> {position_after:.2}"
    );
    engine.destroy(true).expect("cleanup destroy");
}

// --- S3-05 ------------------------------------------------------------------

/// Resizing the rect while presenting: the GL FBO, the interop registration
/// and the DComp surface are all recreated; presentation continues and the
/// FBO still holds a non-black frame afterwards.
#[test]
fn s3_05_resize_recreates_surface_and_keeps_presenting() {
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
    surface.set_rect(0, 0, 640, 360).expect("S3-05: set_rect");
    surface.set_visible(true).expect("S3-05: set_visible(true)");
    load(&engine, &media);
    if let Err(short) = wait_for_presented(&surface, 3, Duration::from_secs(15)) {
        panic!("S3-05: {short} before the resize");
    }

    let before = surface.presented_frame_count();
    surface.set_rect(0, 0, 1280, 720).expect("S3-05: resize must be accepted");
    if let Err(short) = wait_for_presented(&surface, before + 3, Duration::from_secs(10)) {
        panic!("S3-05: presentation must continue after the resize: {short}");
    }
    assert!(
        wait_until(Duration::from_secs(5), || {
            surface.present_surface_size() == Some((1280, 720))
        }),
        "S3-05: the DComp surface must be recreated at 1280x720, got {:?}",
        surface.present_surface_size()
    );
    let sample = surface
        .sample_pixels(Duration::from_secs(5))
        .expect("S3-05: the FBO readback must succeed after the resize");
    assert_eq!((sample.width, sample.height), (1280, 720));
    let peak = peak_channel(&sample);
    assert!(
        peak > NON_BLACK_CHANNEL_THRESHOLD,
        "S3-05: the frame after the resize must be non-black, peak={peak}"
    );
    eprintln!("S3-05: presented {before} -> {}; peak={peak}", surface.presented_frame_count());
    engine.destroy(true).expect("cleanup destroy");
}

// --- S3-06 ------------------------------------------------------------------

/// The visual rect must be the physical rect converted to DIP with the
/// window's scale (`GetDpiForWindow/96`), no rounding. This machine runs at
/// 100% (scale 1.0), so the assertion is written scale-aware to also pin the
/// formula; the scale != 1 path carries a documented debt (no scaled monitor
/// available).
#[test]
fn s3_06_visual_rect_is_dip_correct_for_this_monitor_scale() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let window = HiddenTestWindow::create();
    let engine = engine_with_window(window.hwnd());
    let surface = engine.render_surface().expect("created during setup").clone();

    surface.set_rect(100, 50, 640, 360).expect("S3-06: set_rect");
    surface.set_visible(true).expect("S3-06: set_visible(true)");
    assert!(
        wait_until(Duration::from_secs(5), || surface.last_visual_rect_dip().is_some()),
        "S3-06: the render thread must report the converted rect"
    );
    let (x, y, w, h) = surface.last_visual_rect_dip().expect("checked above");
    let scale = surface.present_scale().expect("S3-06: the scale must be reported");
    assert!(scale > 0.0, "S3-06: DPI scale must be positive, got {scale}");
    let close = |actual: f32, expected: f32| (actual - expected).abs() < 0.01;
    assert!(close(x, 100.0 / scale), "S3-06: x DIP {x} != {}", 100.0 / scale);
    assert!(close(y, 50.0 / scale), "S3-06: y DIP {y} != {}", 50.0 / scale);
    assert!(close(w, 640.0 / scale), "S3-06: w DIP {w} != {}", 640.0 / scale);
    assert!(close(h, 360.0 / scale), "S3-06: h DIP {h} != {}", 360.0 / scale);
    eprintln!(
        "S3-06: scale={scale} (this machine is expected at 100%; scale != 1 is a documented debt) -> rect_dip=({x}, {y}, {w}, {h})"
    );
    engine.destroy(true).expect("cleanup destroy");
}

// --- S3-07 ------------------------------------------------------------------

/// Teardown while presenting joins the render thread promptly (interop
/// unregister + DComp release included), and a second engine on the same
/// window creates and presents again (no COM/GL residue).
#[test]
fn s3_07_teardown_joins_quickly_and_recreate_presents_again() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let window = HiddenTestWindow::create();

    for cycle in 0..2 {
        let engine = engine_with_window(window.hwnd());
        let surface = engine.render_surface().expect("created during setup").clone();
        surface.set_rect(0, 0, 640, 360).expect("S3-07: set_rect");
        surface.set_visible(true).expect("S3-07: set_visible(true)");
        load(&engine, &media);
        if let Err(short) = wait_for_presented(&surface, 2, Duration::from_secs(15)) {
            panic!("S3-07 cycle {cycle}: {short}");
        }
        let started = Instant::now();
        engine.destroy(true).expect("S3-07: destroy while presenting must succeed");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(5),
            "S3-07 cycle {cycle}: destroy took {elapsed:?} (>= 5s)"
        );
        assert_eq!(
            wait_for_named_threads(RENDER_THREAD_NAME, 0, Duration::from_secs(3)),
            0,
            "S3-07 cycle {cycle}: the render thread must be gone after destroy"
        );
        eprintln!("S3-07 cycle {cycle}: destroy while presenting took {elapsed:?}");
    }
}

// --- S3-08 ------------------------------------------------------------------

/// The composition lifecycle must not add a single VISIBLE window: the
/// visible top-level count stays at its baseline through create, presentation,
/// resize and destroy (the hidden test window and anchor only move the hidden
/// count, which is logged).
#[test]
fn s3_08_no_visible_window_across_the_composition_lifecycle() {
    let _serial = serial();
    if !engine_available() {
        return;
    }
    let Some(media) = media_or_skip(FIXTURE_HEVC10) else {
        return;
    };
    let (visible_before, hidden_before) = window_visibility_counts();
    let window = HiddenTestWindow::create();
    let (visible_window, hidden_window) = window_visibility_counts();
    assert_eq!(
        visible_window, visible_before,
        "S3-08: the hidden test window must never be visible"
    );

    let engine = engine_with_window(window.hwnd());
    let surface = engine.render_surface().expect("created during setup").clone();
    surface.set_rect(0, 0, 640, 360).expect("S3-08: set_rect");
    surface.set_visible(true).expect("S3-08: set_visible(true)");
    load(&engine, &media);
    if let Err(short) = wait_for_presented(&surface, 3, Duration::from_secs(15)) {
        panic!("S3-08: {short}");
    }
    surface.set_rect(0, 0, 1280, 720).expect("S3-08: resize");
    if let Err(short) = wait_for_presented(&surface, 5, Duration::from_secs(10)) {
        panic!("S3-08: presentation after resize: {short}");
    }
    let (visible_presenting, hidden_presenting) = window_visibility_counts();
    assert_eq!(
        visible_presenting, visible_before,
        "S3-08: presenting must not show a window (visible {visible_before} -> {visible_presenting})"
    );

    engine.destroy(true).expect("cleanup destroy");
    let (visible_after, hidden_after) = window_visibility_counts();
    assert_eq!(
        visible_after, visible_before,
        "S3-08: destroy must not leave a visible window (visible {visible_before} -> {visible_after})"
    );
    eprintln!(
        "S3-08: visible stable at {visible_before}; hidden {hidden_before} -> {hidden_window} (test window) -> {hidden_presenting} (presenting) -> {hidden_after} (destroyed)"
    );
}
