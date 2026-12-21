use super::common::*;
use super::super::shared::Request;
use super::super::thread::requests::coalesce_requests;
use super::super::{failure_outcome, needs_size_sync, RollbackResult};
use crate::player::surface::RetargetOutcome;
use crate::player::tests::command;

// --- S4b: the rect/size sync contract and the solid-fill diagnostic ---------

/// `needs_size_sync` decides whether a rect request rebuilds the GL FBO, the
/// interop registration and the DComp surface together. The whole S4b
/// ENGINE-B hypothesis (CopyResource pairing mismatched textures) reduces to
/// this predicate, so it is pinned directly instead of only through the
/// GPU-backed S3-05 test — a mistake here must fail without a window, a GPU or
/// a media fixture.
#[test]
fn size_sync_rebuilds_exactly_when_the_target_size_changes() {
    // A real change rebuilds — this is the 1000x639 -> 1024x703 case.
    assert!(needs_size_sync((1000, 639), (1024, 703)));
    // Same size must NOT rebuild: rebuilding reallocates the registered GL
    // texture and the DComp surface on every frontend rect push (dragging,
    // resize storms) for nothing.
    assert!(!needs_size_sync((1024, 703), (1024, 703)));
    // A collapsed rect must never rebuild — there is no target to build, and
    // Composition::set_rect leaves the surface alone for exactly this case.
    assert!(!needs_size_sync((1024, 703), (0, 0)));
    assert!(!needs_size_sync((1024, 703), (1024, 0)));
    assert!(!needs_size_sync((1024, 703), (0, 703)));
    // The initial 1280x720 headless target: an identical first rect must not
    // rebuild, a different one must.
    assert!(!needs_size_sync((1280, 720), (1280, 720)));
    assert!(needs_size_sync((1280, 720), (1000, 639)));
}

// --- Coalescing contract ----------------------------------------------------
//
// `coalesce_requests` decides which of a drained request batch survives before
// the batch is applied on the render thread. It had no direct test: the only
// indirect coverage is S3-10, which skips without the mpv DLL + HEVC fixture,
// so a silent semantics change would go unnoticed. These are CHARACTERIZATION
// tests: they pin the behaviour that exists today (they pass before any
// refactor) so a move/extraction cannot alter it. `Request` has no `Debug` or
// `PartialEq`, so every case asserts both the count and the variant + payload.

fn set_rect(x: i32, y: i32, w: u32, h: u32) -> Request {
    Request::SetRect { x, y, w, h }
}

fn set_visible(visible: bool) -> Request {
    Request::SetVisible { visible }
}

fn sample_request() -> Request {
    let (reply, _rx) = std::sync::mpsc::channel();
    Request::Sample { reply }
}

fn retarget_request(hwnd: usize) -> Request {
    let (reply, _rx) = std::sync::mpsc::channel();
    Request::Retarget { hwnd, reply }
}

#[test]
fn coalesce_requests_keeps_an_empty_batch_empty() {
    assert!(coalesce_requests(Vec::new()).is_empty());
}

#[test]
fn coalesce_requests_keeps_only_the_last_of_consecutive_rects() {
    let out = coalesce_requests(vec![
        set_rect(0, 0, 100, 100),
        set_rect(0, 0, 640, 360),
        set_rect(10, 20, 1280, 720),
    ]);
    assert_eq!(out.len(), 1, "a drag must collapse to ONE rebuild");
    assert!(
        matches!(out[0], Request::SetRect { x: 10, y: 20, w: 1280, h: 720 }),
        "the surviving rect must be the LAST one queued"
    );
}

#[test]
fn coalesce_requests_keeps_only_the_last_of_consecutive_visibilities() {
    let out = coalesce_requests(vec![set_visible(false), set_visible(true), set_visible(false)]);
    assert_eq!(out.len(), 1);
    assert!(
        matches!(out[0], Request::SetVisible { visible: false }),
        "the surviving visibility must be the LAST one queued"
    );
}

#[test]
fn coalesce_requests_keeps_rects_on_both_sides_of_a_retarget() {
    let out = coalesce_requests(vec![
        set_rect(0, 0, 100, 100),
        retarget_request(0x1234),
        set_rect(0, 0, 200, 200),
    ]);
    assert_eq!(out.len(), 3, "Retarget is a barrier: nothing across it may be dropped");
    assert!(matches!(out[0], Request::SetRect { w: 100, h: 100, .. }));
    assert!(matches!(out[1], Request::Retarget { hwnd: 0x1234, .. }));
    assert!(matches!(out[2], Request::SetRect { w: 200, h: 200, .. }));
}

#[test]
fn coalesce_requests_keeps_rects_on_both_sides_of_a_resize() {
    let out = coalesce_requests(vec![
        set_rect(0, 0, 100, 100),
        Request::Resize { width: 640, height: 360 },
        set_rect(0, 0, 200, 200),
    ]);
    assert_eq!(out.len(), 3, "Resize reallocates the FBO: the rect before it must apply first");
    assert!(matches!(out[0], Request::SetRect { w: 100, h: 100, .. }));
    assert!(matches!(out[1], Request::Resize { width: 640, height: 360 }));
    assert!(matches!(out[2], Request::SetRect { w: 200, h: 200, .. }));
}

#[test]
fn coalesce_requests_keeps_rects_on_both_sides_of_a_sample() {
    let out = coalesce_requests(vec![
        set_rect(0, 0, 100, 100),
        sample_request(),
        set_rect(0, 0, 200, 200),
    ]);
    assert_eq!(out.len(), 3, "Sample reads the FBO back: the rect before it must apply first");
    assert!(matches!(out[0], Request::SetRect { w: 100, h: 100, .. }));
    assert!(matches!(out[1], Request::Sample { .. }));
    assert!(matches!(out[2], Request::SetRect { w: 200, h: 200, .. }));
}

#[test]
fn coalesce_requests_drops_the_hide_that_a_later_show_supersedes() {
    // Exactly the S3-10 batch: a resize while hidden. The `false` is dead
    // because `true` follows in the same segment and the batch is applied
    // completely before the pump, so the surface is never presented hidden.
    let out = coalesce_requests(vec![set_visible(false), set_rect(0, 0, 1280, 720), set_visible(true)]);
    assert_eq!(out.len(), 2, "the superseded hide is dropped, the rect and the show survive");
    assert!(matches!(out[0], Request::SetRect { w: 1280, h: 720, .. }));
    assert!(matches!(out[1], Request::SetVisible { visible: true }));
}

#[test]
fn coalesce_requests_keeps_a_rect_and_a_visibility_side_by_side() {
    // Different variants never coalesce into each other: the rect and the
    // visibility are independent state and both must reach the handler.
    let out = coalesce_requests(vec![set_rect(0, 0, 640, 360), set_visible(true)]);
    assert_eq!(out.len(), 2);
    assert!(matches!(out[0], Request::SetRect { w: 640, h: 360, .. }));
    assert!(matches!(out[1], Request::SetVisible { visible: true }));

    let out = coalesce_requests(vec![set_visible(false), set_rect(0, 0, 640, 360)]);
    assert_eq!(out.len(), 2);
    assert!(matches!(out[0], Request::SetVisible { visible: false }));
    assert!(matches!(out[1], Request::SetRect { w: 640, h: 360, .. }));
}

#[test]
fn coalesce_requests_keeps_one_visibility_per_segment_around_a_retarget() {
    let out = coalesce_requests(vec![
        set_visible(true),
        set_visible(false),
        retarget_request(0x5678),
        set_visible(true),
        set_visible(true),
    ]);
    assert_eq!(out.len(), 3, "one visibility per segment, plus the retarget");
    assert!(matches!(out[0], Request::SetVisible { visible: false }));
    assert!(matches!(out[1], Request::Retarget { hwnd: 0x5678, .. }));
    assert!(matches!(out[2], Request::SetVisible { visible: true }));
}

/// The one-shot first-frame signal (visual polish). The frontend can only keep
/// an empty video rect opaque if it knows "a frame of THIS item is on screen",
/// and the only honest source is the presented-frame counter on the render
/// thread. This pins the two halves of that contract that are testable without
/// a GPU: a fresh surface is ARMED, and `rearm_first_frame` disarms it again so
/// the next media item cannot be satisfied by the previous one's frame.
#[test]
fn the_first_frame_signal_is_armed_per_media_load() {
    let engine = muted_engine();
    let surface = engine
        .render_surface()
        .expect("engine must own a render surface");
    assert!(
        !surface.first_frame_emitted(),
        "a fresh surface must be armed: nothing has been presented for this load yet"
    );

    // What the render thread does on its first successful present.
    surface.mark_first_frame_emitted();
    assert!(
        surface.first_frame_emitted(),
        "the first present must disarm the signal"
    );

    // `loadfile` for the next item (engine.rs) re-arms it, so the next present
    // signals again instead of being swallowed by the previous item's signal.
    engine
        .send_command(&command(&["loadfile", "does-not-need-to-exist.mkv", "replace"]))
        .expect("loadfile must be accepted");
    assert!(
        !surface.first_frame_emitted(),
        "a new load must re-arm the one-shot, or the next item never gets a signal"
    );

    engine.destroy(false).ok();
}

// --- Retarget outcome contract (pure: no GPU, no window, no mpv) ---

/// The retarget reply is what lets the frontend decide whether the hand-off
/// happened. Three native end states, and only `Retargeted` is a success: a
/// rebuilt old target still owns the window (`RolledBack`), while no target at
/// all means the video output is gone (`Detached`).
#[test]
fn retarget_failure_outcome_distinguishes_rollback_from_detached() {
    assert_eq!(
        failure_outcome(0x1234, RollbackResult::Restored),
        RetargetOutcome::RolledBack,
        "a rebuilt old HWND is a rollback, not a detach"
    );
    assert_eq!(
        failure_outcome(0x1234, RollbackResult::Failed),
        RetargetOutcome::Detached,
        "a failed rollback leaves no pipeline at all"
    );
    assert_eq!(
        failure_outcome(0, RollbackResult::Restored),
        RetargetOutcome::Detached,
        "there is nothing to restore without a previous HWND"
    );
    assert_eq!(
        failure_outcome(0, RollbackResult::Failed),
        RetargetOutcome::Detached,
        "the no-previous-target path is always detached"
    );
}

/// The wire shape is the contract the frontend switches on: a rename or a
/// differently-cased variant would silently degrade every retarget to
/// "not retargeted" instead of failing loudly.
#[test]
fn retarget_outcome_wire_shape_is_pinned() {
    assert_eq!(
        serde_json::to_string(&RetargetOutcome::Retargeted).expect("outcome must serialize"),
        "\"retargeted\""
    );
    assert_eq!(
        serde_json::to_string(&RetargetOutcome::RolledBack).expect("outcome must serialize"),
        "\"rolled_back\""
    );
    assert_eq!(
        serde_json::to_string(&RetargetOutcome::Detached).expect("outcome must serialize"),
        "\"detached\""
    );
}
