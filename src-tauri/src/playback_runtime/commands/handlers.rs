//! Tauri command handlers and event forwarding for the fallback-engine IPC.

use std::path::PathBuf;

use tauri::{AppHandle, Emitter, Manager};

use super::super::error::FallbackError;
use super::super::install::{install_fallback, remove_installed, status_for, try_acquire_install_slot};
use super::super::status::{FallbackProgress, FallbackStatus};
use super::mapping::{install_error_message, progress_dto, status_dto};
use super::types::{
    FallbackStatusDto, MPV_FALLBACK_CHANGED_EVENT, MPV_FALLBACK_PROGRESS_EVENT,
};
use crate::player::engine_state;

/// `<app_local_data_dir>`, or the same code-prefixed error the install path
/// would produce. Never panics: without this directory there is nowhere to
/// install and nothing to report.
fn local_data_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_local_data_dir().map_err(|path_error| {
        log::error!("[playback_runtime] app_local_data_dir unavailable: {path_error}");
        install_error_message(&FallbackError::PathUnavailable)
    })
}

/// Forwards one progress step to the frontend.
///
/// An emit failure is logged and swallowed: it must never abort an install that
/// is otherwise succeeding (and during app shutdown emit failures are normal).
///
/// NOTE: no terminal "success" stage is ever emitted from here. The command's
/// return value is the authority for completion, so Slice 5 must not treat an
/// event as "done" nor double-handle success.
fn emit_progress(app: &AppHandle, progress: &FallbackProgress) {
    let payload = progress_dto(progress);
    if let Err(emit_error) = app.emit(MPV_FALLBACK_PROGRESS_EVENT, payload) {
        log::debug!(
            "[playback_runtime] fallback progress event dropped at {:?}: {emit_error}",
            payload.stage
        );
    }
}

/// Announces a settled on-disk change (install or removal) with the DTO that is
/// about to be returned to the caller.
///
/// Success-only and best-effort: a dropped event leaves other windows with a
/// stale row until they next mount, which is strictly better than failing an
/// operation that already changed the disk.
fn emit_changed(app: &AppHandle, status: &FallbackStatusDto) {
    if let Err(emit_error) = app.emit(MPV_FALLBACK_CHANGED_EVENT, status) {
        log::debug!(
            "[playback_runtime] fallback changed event dropped at {:?}: {emit_error}",
            status.stage
        );
    }
}

/// Settled fallback status plus the engine facts for this process.
#[tauri::command]
pub async fn get_mpv_fallback_status(app: AppHandle) -> Result<FallbackStatusDto, String> {
    let root = local_data_root(&app)?;
    // Read-only: `status_for` re-runs the size gate and the Windows version
    // read, so an unrelated file at the target path is `invalid`, never
    // `installed`.
    Ok(status_dto(&status_for(&root), &engine_state()))
}

/// Installs the pinned fallback build, streaming progress to the frontend.
///
/// The only path that may download. Re-entrant-safe through Slice 1's
/// process-wide install slot: a second concurrent call fails fast with
/// `already_in_progress` instead of racing the same staging directory.
#[tauri::command]
pub async fn install_mpv_fallback(app: AppHandle) -> Result<FallbackStatusDto, String> {
    let root = local_data_root(&app)?;

    // `install_fallback` is async for download/verify but extracts
    // synchronously (CPU-bound, 7z), as documented in `playback_runtime/mod.rs`.
    // Keep that off the async workers: run it on the blocking pool and drive the
    // future with `block_on`, which a blocking-pool thread is allowed to do.
    // `block_on` is also what lets the `&mut dyn FnMut` progress callback stay
    // un-`Send` -- doing the same work on an async task would require a `Send`
    // future it cannot provide.
    // Two clones: one for the progress callback, one for the install call
    // itself, so `app` stays usable for the settled-change announcement after
    // the blocking task joins.
    let progress_app = app.clone();
    let install_app = app.clone();
    let install_result = tauri::async_runtime::spawn_blocking(move || {
        let mut on_progress = move |progress: FallbackProgress| {
            emit_progress(&progress_app, &progress);
        };
        tauri::async_runtime::block_on(install_fallback(&install_app, &mut on_progress))
    })
    .await
    .map_err(|join_error| format!("install task failed: {join_error}"))?;

    install_result.map_err(|install_error| {
        // `is_retryable` is the "offer Retry" bit; it is logged here so the
        // support log explains why the UI will/will not show one.
        log::warn!(
            "[playback_runtime] fallback install failed ({}, retryable={}): {install_error}",
            install_error.code(),
            install_error.is_retryable()
        );
        install_error_message(&install_error)
    })?;

    // Re-query rather than trusting the installer's own verdict: the settled
    // state is whatever the same validation the read command performs says.
    let dto = status_dto(&status_for(&root), &engine_state());
    emit_changed(&app, &dto);
    Ok(dto)
}

/// Removes the installed fallback engine (the whole pinned version directory).
///
/// Shares the process-wide install slot with [`install_mpv_fallback`]: a remove
/// during a download loses to `already_in_progress` instead of deleting the
/// staging/version directory out from under it. The guard is released by its
/// `Drop` impl, so an early return or a panic cannot wedge future installs.
///
/// Idempotent: removing when nothing is installed succeeds and returns the
/// re-derived `notInstalled` status.
#[tauri::command]
pub async fn remove_mpv_fallback(app: AppHandle) -> Result<FallbackStatusDto, String> {
    let root = local_data_root(&app)?;

    let removal = tauri::async_runtime::spawn_blocking(move || remove_with_slot(&root))
        .await
        .map_err(|join_error| format!("remove task failed: {join_error}"))?;

    let status = removal.map_err(|remove_error| {
        log::warn!(
            "[playback_runtime] fallback removal failed ({}): {remove_error}",
            remove_error.code()
        );
        install_error_message(&remove_error)
    })?;

    // Re-query instead of trusting `remove_installed`'s own re-derivation: the
    // DTO must reflect the same validation the read command performs.
    let dto = status_dto(&status, &engine_state());
    emit_changed(&app, &dto);
    Ok(dto)
}

/// The slot-guarded removal the command runs on the blocking pool.
///
/// Split out so the mutual exclusion with installs is testable without a Tauri
/// `AppHandle`: the guard is taken here (not inside `remove_installed`, which
/// stays a pure filesystem function) and released on every exit path.
pub(super) fn remove_with_slot(local_data_root: &std::path::Path) -> Result<FallbackStatus, FallbackError> {
    let _slot = try_acquire_install_slot().ok_or(FallbackError::AlreadyInProgress)?;
    remove_installed(local_data_root)
}
