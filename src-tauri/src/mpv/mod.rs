//! mpv sidecar engine: process lifecycle + JSON IPC exposed as Tauri commands.
//!
//! Events emitted to the frontend:
//! - `mpv-property` → `{ name: String, data: Value, epoch: u64, conn: u64 }` (mpv `property-change`)
//! - `mpv-event`    → `{ event: String, reason: Option<String>, error: Option<String>, epoch: u64, conn: u64 }`
//!   (`end-file`, `shutdown`, ...) plus `ipc-closed` when the pipe ends
//!
//! `epoch` is additive: the load epoch current when the message was
//! dispatched. It increments once per dispatched `loadfile` reply (see
//! `ipc.rs`), letting the frontend drop events that predate the latest
//! requested load. `conn` is additive too: the identity of the connection
//! (one per spawned sidecar, monotonic process-wide), letting the frontend
//! drop every event of a replaced connection — the per-connection epoch base
//! resets on respawn, so it alone cannot tell the old connection's events
//! apart (B1/RC-1). Consumers that ignore the fields keep working.

mod handle;
mod command_order;
mod ipc;
mod job;
mod process;
mod property_throttle;

use serde_json::{json, Value};
use std::sync::Arc;
use tauri::Manager;
use tokio::sync::Mutex;

use command_order::CommandOrder;

/// One process-wide FIFO gate for mpv commands (libmpv and legacy share it):
/// the frontend's sequential `mpv_command` invokes can otherwise execute out
/// of order on the blocking pool / writer lock, flipping the final loadfile.
static COMMAND_ORDER: CommandOrder = CommandOrder::new();

use handle::{
    mpv_state, running_ipc_from_state, sidecar_status_from_state, take_labelled, MpvHandle,
};
use property_throttle::{PendingProperty, PropertyThrottleSink};
pub(crate) use handle::mpv_kill_sync_best_effort;
// Wire types shared with the in-process libmpv engine dispatcher
// (src/player): both engines must emit the same message shapes through the
// same sink type — single source of truth for the frozen contract.
pub(crate) use ipc::{EventSink, IpcMessage};
use ipc::MpvIpc;

/// Properties observed right after spawn as `(observe id, mpv property name)`.
/// The ids are stable handles chosen by us; the names map 1:1 to mpv properties.
/// Shared with the libmpv engine (src/player/engine.rs), which observes the
/// same set so both engines emit identical property-change events.
///
/// (6) `vo-configured` is the honest "a video output is live right now"
/// signal (mpv manual) — the frontend's video-output watchdog reads it to
/// tell "audio playing with no picture" from healthy playback. There is no
/// mpv property named `video-out`; do not add one. (7) `current-vo` is the
/// live VO driver name (null while no VO is active), kept for diagnosis.
/// Both are new push events: the frontend's property dispatch ignores
/// unknown names, so older consumers keep working.
/// (8) `seeking` is mpv's boolean seek/resync-in-progress flag; the frontend
/// acks a seek on its true -> false edge so keyframe landings outside ±1s
/// still settle the clock instead of waiting for the 4s failsafe.
/// (9) `current-ao` is the live audio output driver name (null while no AO is
/// active); the frontend uses it to detect explicit audio-device loss during
/// active playback. (10) `audio-device-list` is observed so a selected explicit
/// device disappearing from the OS device list can be detected as well.
pub(crate) const OBSERVED_PROPERTIES: &[(u64, &str)] = &[
    (1, "time-pos"),
    (2, "duration"),
    (3, "pause"),
    (4, "paused-for-cache"),
    (5, "demuxer-cache-state"),
    (6, "vo-configured"),
    (7, "current-vo"),
    (8, "seeking"),
    (9, "current-ao"),
    (10, "audio-device-list"),
];

/// Shared slot holding the running mpv instance (`None` = not spawned).
type SharedMpv = Arc<Mutex<Option<MpvHandle>>>;

/// Commands without an `AppHandle` parameter (per contract) resolve the app
/// through the global handle captured at startup.
fn app_handle() -> Result<&'static tauri::AppHandle, String> {
    crate::APP_HANDLE.get().ok_or_else(|| "mpv: app handle not initialized yet".to_string())
}

/// Map IPC messages to the frontend event names fixed by the contract.
/// Shared with the libmpv engine dispatcher (src/player): one mapper keeps
/// both engines byte-identical on the wire.
///
/// `mpv-property` passes through `PropertyThrottleSink`: high-frequency
/// properties are coalesced (with a trailing emit) before `app.emit`, which
/// on Windows evaluates a WebView2 script per event and leaks renderer memory
/// (tauri-apps/tauri#12724). Everything else keeps immediate emission.
pub(crate) fn event_sink(app: tauri::AppHandle) -> EventSink {
    use tauri::Emitter;
    let property_app = app.clone();
    let property_sink = PropertyThrottleSink::new(Box::new(move |message: PendingProperty| {
        if let Err(emit_error) = property_app.emit(
            "mpv-property",
            json!({
                "name": message.name,
                "data": message.data,
                "epoch": message.epoch,
                "conn": message.conn,
            }),
        ) {
            log::warn!(
                "[mpv] failed to emit mpv-property {} (conn {}): {emit_error}",
                message.name,
                message.conn
            );
        }
    }));
    Arc::new(move |message: IpcMessage, epoch: u64, conn: u64| match message {
        IpcMessage::PropertyChange { name, data } => {
            property_sink.submit(PendingProperty { name, data, epoch, conn });
        }
        IpcMessage::MpvEvent { event, reason, error } => {
            // Flush pending property values first so a trailing value never
            // arrives after the event that ends the playback/connection.
            property_sink.flush_pending_now();
            if let Err(emit_error) = app.emit(
                "mpv-event",
                json!({ "event": event, "reason": reason, "error": error, "epoch": epoch, "conn": conn }),
            ) {
                log::warn!("[mpv] failed to emit mpv-event {event} (conn {conn}): {emit_error}");
            }
        }
        IpcMessage::ConnectionClosed { cause } => {
            property_sink.flush_pending_now();
            if let Err(emit_error) = app.emit(
                "mpv-event",
                json!({ "event": "ipc-closed", "reason": cause, "error": null, "epoch": epoch, "conn": conn }),
            ) {
                log::warn!("[mpv] failed to emit mpv-event ipc-closed (conn {conn}): {emit_error}");
            }
        }
    })
}

/// Resolve the sidecar executable the same way `mpv_spawn` will, for the
/// engine-selection probe in `player::engine_mode`. Read-only: no process is
/// started. Returns the same actionable error `mpv_spawn` would.
pub(crate) fn resolve_sidecar_exe(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    process::resolve_mpv_exe_for(app)
}

/// Spawn the mpv sidecar, connect the JSON IPC pipe and start observing the
/// default property set. Idempotent: a healthy running sidecar makes this a
/// no-op; a crashed one is reaped and replaced. The reply carries the
/// connection identity (`{ "conn": u64 }`) the frontend filters engine events
/// by — including the no-op path, which answers with the running handle's id.
#[tauri::command]
pub async fn mpv_spawn(app: tauri::AppHandle) -> Result<Value, String> {
    // Engine selection is a runtime decision (startup probe + spawn fallback):
    // libmpv is the default; a failed spawn hands over to the legacy sidecar
    // after reconstructing the native video host it needs -- but ONLY when that
    // sidecar is actually installed. With the installer no longer shipping
    // mpv.exe, falling back blindly meant launching a missing exe.
    if crate::player::is_libmpv_active() {
        match crate::player::spawn(&app).await {
            Ok(value) => return Ok(value),
            Err(error) => {
                // A failed/ongoing native teardown means the old libmpv engine
                // may still be alive. Falling back would start a second engine
                // (mpv.exe) that plays over it — refuse instead.
                if crate::player::has_unresolved_engine_failure() {
                    log::error!(
                        "[mpv] refusing the legacy sidecar fallback: the libmpv lifecycle is unresolved ({error})"
                    );
                    return Err(format!(
                        "libmpv engine is still shutting down or failed to tear down; refusing to start a second engine: {error}"
                    ));
                }
                // Never launch what is not there: resolve BEFORE recording
                // `Legacy`, so the engine state never claims a sidecar that
                // cannot start.
                let sidecar_exe = match process::resolve_mpv_exe_for(&app) {
                    Ok(exe) => exe,
                    Err(resolve_error) => {
                        // Record the honest state: libmpv just failed and there
                        // is no sidecar, so NOTHING can play. Leaving the
                        // decision on `Libmpv` would route every later control
                        // call to a dead engine instead of the actionable error.
                        log::error!(
                            "[mpv] libmpv failed ({error}) and the fallback sidecar is not usable; \
                             refusing to spawn: {resolve_error}"
                        );
                        crate::player::set_active_engine(crate::player::ActiveEngine::Unavailable(
                            crate::player::UnavailableReason::LibmpvFailedNoSidecar,
                        ));
                        return Err(resolve_error);
                    }
                };
                log::error!(
                    "[mpv] libmpv engine failed to start, falling back to the legacy sidecar: {error}"
                );
                crate::player::set_active_engine(crate::player::ActiveEngine::Legacy);
                crate::player::replay_surface_after_fallback(&app).await;
                return spawn_sidecar(&app, &sidecar_exe).await;
            }
        }
    }
    let sidecar_exe = process::resolve_mpv_exe_for(&app)?;
    spawn_sidecar(&app, &sidecar_exe).await
}

/// The legacy path proper: one resolved, validated exe -> running sidecar.
/// Split out so the libmpv fallback can hand over the exe it already probed
/// (one resolution, no re-stat between the check and the launch).
async fn spawn_sidecar(app: &tauri::AppHandle, sidecar_exe: &std::path::Path) -> Result<Value, String> {
    let state = mpv_state(app);
    let mut slot = state.lock().await;

    if let Some(handle) = slot.as_mut() {
        let pid = handle.child.id().unwrap_or_default();
        match handle.child.try_wait() {
            // Still alive → already spawned, nothing to do.
            Ok(None) => return Ok(handle.spawn_reply()),
            // Log the observed death where it is observed (pid + status), not
            // only "previous sidecar exited" — the pid is what ties the death
            // to the job that pinned it.
            Ok(Some(status)) => log::info!("[mpv] sidecar exited (pid {pid}, {status}); respawning"),
            Err(poll_error) => {
                log::warn!("[mpv] failed to poll previous sidecar: {poll_error}; respawning")
            }
        }
    }
    // Release the previous handle, if any: dropping it closes its job, and that
    // close IS the kill, so it is labelled with the path that closed it.
    drop(take_labelled(&mut slot, "mpv_spawn_respawn"));

    let pipe_name = process::new_pipe_name();
    // Sidecar log (F2, 2026-09-17 freeze report): with stdout/stderr null a
    // wedged playback chain leaves zero evidence. The log lives next to the
    // app log; spawn_mpv rotates the previous session to `mpv.1` first.
    let mpv_log = app
        .path()
        .app_log_dir()
        .ok()
        .map(|dir| dir.join(process::MPV_LOG_FILE_NAME));
    if mpv_log.is_none() {
        log::warn!("[mpv] app log dir unavailable — the sidecar will run without its own log");
    }
    let spawned = process::spawn_mpv(sidecar_exe, &pipe_name, mpv_log.as_deref())?;
    let mut child = spawned.child;
    let mut job = spawned.job;
    let client = match process::connect_pipe(&pipe_name).await {
        Ok(client) => client,
        Err(connect_error) => {
            // A dead child is the difference between "slow start" and "failed
            // to start" — surface its exit status instead of a blind timeout.
            let early_exit = child.try_wait().ok().flatten();
            if let Some(status) = &early_exit {
                log::error!("[mpv] sidecar exited early: {status}");
            }
            if let Err(kill_error) = child.start_kill() {
                log::error!("[mpv] failed to kill sidecar after pipe connect failure: {kill_error}");
            }
            // `job` drops on the way out and closes the (still-killed) job.
            job.mark_teardown("mpv_spawn_pipe_connect_failed");
            return Err(match &early_exit {
                Some(status) => format!("{connect_error} (mpv exited early: {status})"),
                None => connect_error,
            });
        }
    };

    let ipc = MpvIpc::new(client, event_sink(app.clone()));
    for &(observe_id, property) in OBSERVED_PROPERTIES {
        if let Err(observe_error) = ipc
            .send_command(vec![
                json!("observe_property"),
                json!(observe_id),
                json!(property),
            ])
            .await
        {
            // A fresh pipe failing immediately means mpv died at startup.
            let _ = child.start_kill();
            job.mark_teardown("mpv_spawn_observe_failed");
            return Err(format!("mpv spawn failed while observing {property}: {observe_error}"));
        }
    }

    log::info!("[mpv] sidecar ready (pipe: {pipe_name})");
    let handle = MpvHandle { ipc: Arc::new(ipc), child, job, pipe_name };
    let reply = handle.spawn_reply();
    *slot = Some(handle);
    Ok(reply)
}

/// Refuse the legacy commands while no engine can run, with the same
/// actionable error the spawn path gives. Without this, a user whose libmpv is
/// broken and who never installed the fallback would see a bare "no sidecar has
/// been spawned yet" from every control call.
fn require_legacy_engine() -> Result<(), String> {
    match crate::player::active_engine() {
        crate::player::ActiveEngine::Unavailable(_) => Err(format!(
            "{}: no playback engine is available. Install the optional fallback engine from \
             Settings > Playback > Fallback engine, or (advanced) point {} at an mpv.exe you \
             already have.",
            process::FALLBACK_NOT_INSTALLED_SLUG, process::MPV_EXE_ENV
        )),
        _ => Ok(()),
    }
}

/// Run one mpv IPC command, e.g. `["loadfile", url, "replace"]` or
/// `["seek", "42", "absolute"]`. Returns `{ "data": <mpv data>, "load_epoch":
/// <u64> }`: `data` keeps mpv's payload (unchanged), `load_epoch` is the
/// additive identity tag the frontend reads to stamp engine events
/// (`ipc.rs`). For a `loadfile` the epoch already includes that load's bump
/// by the time this resolves.
#[tauri::command]
pub async fn mpv_command(cmd: Vec<String>, seq: Option<u64>) -> Result<Value, String> {
    let Some(_order) = COMMAND_ORDER.acquire(seq).await else {
        // Superseded track-setup command: the newer batch owns mpv state.
        // Log only the command name (loadfile URLs carry the proxy capability).
        log::debug!(
            "[mpv] dropped superseded command {} (seq={seq:?})",
            cmd.first().map(String::as_str).unwrap_or("")
        );
        return Ok(json!({ "data": Value::Null, "load_epoch": 0 }));
    };
    if crate::player::is_libmpv_active() {
        return crate::player::command(cmd).await;
    }
    require_legacy_engine()?;
    let args: Vec<Value> = cmd.into_iter().map(Value::String).collect();
    let ipc = running_ipc().await?;
    let data = ipc.send_command(args).await?;
    Ok(json!({ "data": data, "load_epoch": ipc.current_epoch() }))
}

/// Read-only engine status for WebView boot rehydration: `{running, conn}`.
/// Never spawns an engine or changes the video surface; `mpv_spawn` stays
/// idempotent and remains the only creation path.
#[tauri::command]
pub async fn mpv_engine_status(app: tauri::AppHandle) -> Result<Value, String> {
    if crate::player::is_libmpv_active() {
        return Ok(crate::player::engine_status().await);
    }
    // Legacy/unavailable: inspect the sidecar slot without creating one when
    // the app state has not been initialized yet.
    if let Some(state) = app.try_state::<SharedMpv>() {
        return Ok(sidecar_status_from_state(state.inner()).await);
    }
    Ok(json!({ "running": false, "conn": Value::Null }))
}

/// Read one mpv property, e.g. `time-pos`. Returns the property value.
#[tauri::command]
pub async fn mpv_get_property(prop: String) -> Result<Value, String> {
    if crate::player::is_libmpv_active() {
        return crate::player::get_property(prop).await;
    }
    require_legacy_engine()?;
    let ipc = running_ipc().await?;
    ipc.send_command(vec![json!("get_property"), json!(prop)]).await
}

/// Stop the sidecar. Safe to call when nothing is running.
#[tauri::command]
pub async fn mpv_shutdown() -> Result<(), String> {
    if crate::player::is_libmpv_active() {
        return crate::player::shutdown().await;
    }
    let app = app_handle()?;
    let state = mpv_state(app);
    let mut slot = state.lock().await;
    let Some(mut handle) = take_labelled(&mut slot, "mpv_shutdown") else {
        return Ok(());
    };
    // The pipe close that follows is commanded, not an engine failure: tell
    // the reader so the frontend does not see `ipc-closed` (the load-deadline
    // sidecar restart keeps its listeners and state across this swap).
    handle.ipc.mark_shutdown_requested();
    // mpv keeps no persistent state here (cache is in-memory), so a hard kill
    // is the reliable shutdown path; watch-later is not configured.
    if let Err(kill_error) = handle.child.start_kill() {
        match handle.child.try_wait() {
            Ok(Some(_)) => log::info!("[mpv] sidecar already exited before kill"),
            _ => return Err(format!("mpv shutdown: failed to kill sidecar: {kill_error}")),
        }
    }
    let _ = handle.child.wait().await; // reap the child either way
    log::info!("[mpv] sidecar shut down (pipe: {})", handle.pipe_name);
    Ok(())
}

/// Clone the running sidecar's IPC handle (releasing the state lock before
/// any round-trip) and reject the call when no sidecar has been spawned yet.
/// Holding the lock across a command round-trip used to stall the control
/// paths (`mpv_spawn` / `mpv_shutdown`) that take the same lock for up to
/// `IPC_COMMAND_TIMEOUT_SECS`; the Arc keeps this connection alive for the
/// round-trip even if the slot is swapped underneath.
async fn running_ipc() -> Result<Arc<MpvIpc>, String> {
    let app = app_handle()?;
    let state = mpv_state(app);
    running_ipc_from_state(&state).await
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod video_lifecycle;
