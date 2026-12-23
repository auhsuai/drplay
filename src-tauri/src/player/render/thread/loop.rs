use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::super::super::engine::EngineError;
use super::super::shared::{on_render_update, PixelSample, RenderHost, Request, SharedState};
use super::present::{apply_retarget, apply_set_rect, apply_set_visible, RenderThreadState};

/// Idle wait between wakeups. The update callback wakes the thread
/// immediately; the timeout only re-checks the stop flag and doubles as a
/// safety-net `update()` cadence.
const RENDER_WAIT_TIMEOUT: Duration = Duration::from_millis(250);

/// Frontend event: "the render thread has handed its first frame of the current
/// media load to DirectComposition". ONE-SHOT per media load (re-armed by
/// `RenderSurface::rearm_first_frame`, which `engine.rs` calls on `loadfile`,
/// and by construction on every surface (re)creation).
///
/// Why the frontend needs it: `shouldShowVideoHost` flips as soon as a track is
/// SELECTED, and the page drops its background over the video rect from that
/// moment. Without a real "a frame is on screen" signal the app cannot tell
/// "track selected, nothing decoded yet" from "video is rendering", and the
/// shell behind the overlay shows through an empty video rect. "the renderer
/// initialised" and "a Present call happened" are NOT that signal — only the
/// presented-frame counter is.
const FIRST_FRAME_EVENT: &str = "video-first-frame";

/// Emit [`FIRST_FRAME_EVENT`] once, best-effort. Never fails the render loop: a
/// missing app handle (very early startup) or a closed webview only costs the
/// signal, never a frame.
fn emit_first_frame() {
    let Some(app) = crate::APP_HANDLE.get() else {
        log::debug!("[player] first-frame signal skipped: the app handle is not initialized");
        return;
    };
    if let Err(emit_error) = tauri::Emitter::emit(app, FIRST_FRAME_EVENT, ()) {
        log::warn!("[player] cannot emit '{FIRST_FRAME_EVENT}': {emit_error}");
    }
}

pub(in crate::player::render) fn join_thread(
    thread: JoinHandle<()>,
    timeout: Duration,
) -> Result<(), EngineError> {
    let deadline = Instant::now() + timeout;
    while !thread.is_finished() {
        if Instant::now() >= deadline {
            return Err(EngineError::RenderThread {
                message: format!(
                    "did not stop within {timeout:?} after wakeup (handles intentionally kept alive, spec §18)"
                ),
            });
        }
        thread::sleep(Duration::from_millis(10));
    }
    thread.join().map_err(|_panic| EngineError::RenderThread {
        message: "panicked during teardown".to_string(),
    })
}

/// The render thread's whole life: init (GL + mpv render context + update
/// callback + composition pipeline when a window is attached), the
/// wait/update/render/present loop, then spec §18 teardown.
pub(in crate::player::render) fn render_thread_main(
    host: RenderHost,
    dll_path: PathBuf,
    width: u32,
    height: u32,
    hwnd: Option<usize>,
    shared: Arc<SharedState>,
) {
    let mut state = match RenderThreadState::init(host, &dll_path, width, height, hwnd) {
        Ok(state) => state,
        Err(message) => {
            shared.lock().init_error = Some(message);
            shared.wake.notify_all();
            return;
        }
    };
    // ADVANCED_CONTROL requires the callback to be set "soon enough" after
    // create; this is the very next call, on the same thread. The callback
    // may fire immediately — the shared state already exists, and a wakeup
    // landing before the loop starts is preserved by the counters/condvar.
    let callback_ctx = Arc::as_ptr(&shared) as *mut c_void;
    // SAFETY: ctx points at `shared`, alive and untouched until the render
    // context is freed below; the callback only locks + notifies.
    unsafe {
        (state.api.set_update_callback)(state.render_ctx, Some(on_render_update), callback_ctx);
    }
    shared.lock().ready = true;
    shared.wake.notify_all();
    log::info!("[player] render context created ({width}x{height})");

    loop {
        let requests = {
            let mut inner = shared.lock();
            if inner.stop {
                break;
            }
            // Wait only when there is no pending work: a pending request or
            // an unserviced callback means the update/render step below is
            // due right away (timeouts fall through to re-check stop + run
            // the safety-net update).
            if inner.pending.is_empty() && inner.notifications <= inner.serviced {
                let (guard, _timeout) = shared
                    .wake
                    .wait_timeout(inner, RENDER_WAIT_TIMEOUT)
                    .unwrap_or_else(|poison| poison.into_inner());
                inner = guard;
                if inner.stop {
                    break;
                }
            }
            // This upcoming `update()` services every callback observed so
            // far; anything arriving after this point re-arms the loop.
            inner.serviced = inner.notifications;
            inner.pending.drain(..).collect::<Vec<Request>>()
        };

        for request in super::requests::coalesce_requests(requests) {
            match request {
                Request::Resize { width, height } => {
                    if let Err(message) = state.gl_context.resize(width, height) {
                        log::error!("[player] render resize to {width}x{height} failed: {message}");
                    }
                }
                Request::Sample { reply } => {
                    let width = state.gl_context.width();
                    let height = state.gl_context.height();
                    let native = state
                        .present
                        .as_ref()
                        .map(|present| present.is_native())
                        .unwrap_or(false);
                    let result = if native {
                        state.sample_pixels_native()
                    } else {
                        // With the interop bridge live, GL may only touch the
                        // registered texture while it is locked (NV_DX_interop):
                        // bracket the readback like any other GL access.
                        let lock_result = match state.present.as_ref() {
                            Some(present) => present.lock(),
                            None => Ok(()),
                        };
                        match lock_result {
                            Ok(()) => {
                                let read = state
                                    .gl_context
                                    .read_pixels()
                                    .map(|pixels| PixelSample { width, height, pixels });
                                if let Some(present) = state.present.as_ref() {
                                    if let Err(unlock_error) = present.unlock() {
                                        log::warn!("[player] interop unlock after readback failed: {unlock_error}");
                                    }
                                }
                                read
                            }
                            Err(lock_error) => Err(lock_error),
                        }
                    };
                    let _ = reply.send(result);
                }
                Request::SetRect { x, y, w, h } => {
                    apply_set_rect(&mut state, x, y, w, h, &shared);
                }
                Request::SetVisible { visible } => {
                    apply_set_visible(&mut state, visible);
                }
                Request::Retarget { hwnd, reply } => {
                    apply_retarget(&mut state, hwnd, reply, &shared);
                }
            }
        }

        // The only mpv API this thread ever calls: mpv_render_* on its own
        // context, with the GL context current (render.h threading rules).
        // The first-frame signal is the pump's "a frame was already presented
        // for this load" fact: until it flips, a hidden frame is held rather
        // than skip-rendered (see pump_frames), so the first picture of a
        // video is not consumed before its surface is presentable.
        let first_frame_presented = shared.first_frame_emitted.load(Ordering::SeqCst);
        let outcome = state.pump_frames(first_frame_presented);
        if outcome.rendered {
            shared.frames.fetch_add(1, Ordering::SeqCst);
        }
        if outcome.presented {
            shared.presented.fetch_add(1, Ordering::SeqCst);
            // One-shot per media load. `swap` is the whole guard: the render
            // thread is the only writer, so no frame is ever signalled twice and
            // a lost signal is impossible unless no frame is presented at all.
            if shared.take_first_frame_signal() {
                log::info!("[player] first frame presented; signalling the frontend");
                emit_first_frame();
            }
        }
    }

    drop(state); // frees render context -> present pipeline -> GL/WGL -> anchor
    shared.finished.store(true, Ordering::SeqCst);
    shared.wake.notify_all();
    log::info!("[player] render thread stopped");
}
