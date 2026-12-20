//! Tauri boundary for the resumable upload engine (P2).
//!
//! This module is plumbing only: [`super::engine`] owns the protocol, and
//! everything here exists so the webview can start a worker, address it by the
//! frontend-generated `upload_id`, watch it over a [`Channel`], and widen the fs
//! read scope for the file the user picked.
//!
//! Two rules shape the code below:
//!
//! * [`UploadError`] never crosses the IPC boundary. It carries server-supplied
//!   `detail` (a redacted body, but still someone else's prose), so it is mapped
//!   to [`UploadErrorDto`] — the same "stable slug + user-safe prose" contract
//!   `file_download` already gives the frontend.
//! * The registry entry is claimed before the first `await` and returned by a
//!   drop guard, so an error, a cancellation, or the webview tearing down the
//!   channel mid-upload all give the id back. A leaked entry would make every
//!   later start with that id answer `already_in_progress` for the process
//!   lifetime.

use std::path::PathBuf;

use futures_util::future::BoxFuture;
use serde::Serialize;
use tauri::ipc::Channel;

use super::control::{release, signal_upload, try_register, UploadAction};
use super::engine::upload_file_with_tuning;
use super::retry::UploadTuning;
use super::transport::{HttpUploadTransport, UploadTokenSource, UploadTransport};
use super::tree::{scan_with_limits, TreeLimits, UploadTree};
use super::types::{
    upload_error_message, UploadError, UploadProgress, UploadRequest, UploadResult,
};
use crate::path_scope::validate_path_for_scope;

/// A command-level slug (not an engine variant): a second start with a live id.
const ALREADY_IN_PROGRESS_CODE: &str = "already_in_progress";

// ---------------------------------------------------------------------------
// Error shape
// ---------------------------------------------------------------------------

/// What the frontend receives in the `Err` position: a stable slug plus a
/// message it can show verbatim.
///
/// `message` is [`upload_error_message`] unchanged, so a UI that only shows text
/// behaves exactly like it did against the engine's own `Display`; `code` lets a
/// UI switch on the slug without splitting the string. Splitting it out also
/// keeps the slug a compile-time value only the Rust side owns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadErrorDto {
    /// `UploadError::code()` — stable snake_case, see the variant table.
    pub code: String,
    /// `"<code>: <prose>"`, identical to `upload_error_message`.
    pub message: String,
    /// `Retry-After` seconds when Drive named one, so the UI can count down.
    pub retry_after_secs: Option<u64>,
}

impl From<&UploadError> for UploadErrorDto {
    fn from(error: &UploadError) -> Self {
        Self {
            code: error.code().to_string(),
            message: upload_error_message(error),
            retry_after_secs: error.retry_after_secs(),
        }
    }
}

impl UploadErrorDto {
    /// The id is already claimed by a running worker. Kept outside
    /// [`UploadError`] because it is a property of this registry, not of the
    /// upload protocol (mirrors `FileDownloadError::AlreadyInProgress`).
    fn already_in_progress() -> Self {
        Self {
            code: ALREADY_IN_PROGRESS_CODE.to_string(),
            message: format!(
                "{ALREADY_IN_PROGRESS_CODE}: an upload with this id is already running"
            ),
            retry_after_secs: None,
        }
    }
}

// ---------------------------------------------------------------------------
// Production token source
// ---------------------------------------------------------------------------

/// Upload-side [`UploadTokenSource`].
///
/// The vault read + `auth::refresh_google_token` mint already exists as
/// `file_download::ProductionTokenRefresher`, so this is an adapter over it, not
/// a second copy: one place mints tokens, one place persists the rotation.
pub(crate) struct DownloadTokenAdapter;

impl UploadTokenSource for DownloadTokenAdapter {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, UploadError>> {
        use crate::file_download::{
            download_error_message, ProductionTokenRefresher, TokenRefresher,
        };
        Box::pin(async move {
            ProductionTokenRefresher
                .refresh()
                .await
                // A failed mint is terminal for the upload: the engine already
                // tried once, and repeating it with the same stored token can
                // only repeat the same answer.
                .map_err(|e| UploadError::Auth {
                    detail: Some(download_error_message(&e)),
                })
        })
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Uploads one file to Drive, reporting progress over `on_progress`.
///
/// Resolves only when the file is accepted (or the upload fails / is cancelled).
/// `request.upload_id` is frontend-generated (`crypto.randomUUID()`); a second
/// start with an id that is still running fails fast with
/// `already_in_progress` instead of racing the same registry slot.
#[tauri::command]
pub async fn start_file_upload(
    request: UploadRequest,
    on_progress: Channel<UploadProgress>,
) -> Result<UploadResult, UploadErrorDto> {
    let transport = HttpUploadTransport::new().map_err(|e| UploadErrorDto::from(&e))?;
    let token_source = DownloadTokenAdapter;
    run_upload_with(&transport, Some(&token_source), request, &mut |event| {
        // A closed channel (window gone) must not abort the upload: the
        // bytes are still wanted, only the progress display is not.
        let _ = on_progress.send(event);
    })
    .await
}

/// Pauses a running upload: the worker stops before the next chunk and keeps its
/// session URI + offset, so [`resume_upload`] continues exactly where it stopped.
/// Returns `true` when an upload with this id was registered.
#[tauri::command]
pub fn pause_upload(upload_id: String) -> bool {
    signal_upload(&upload_id, UploadAction::Pause)
}

/// Resumes a paused upload. Returns `true` when an upload with this id was
/// registered.
#[tauri::command]
pub fn resume_upload(upload_id: String) -> bool {
    signal_upload(&upload_id, UploadAction::Resume)
}

/// Cancels a running upload. Nothing is deleted on Drive: an unfinished
/// resumable session is garbage-collected by Google. Returns `true` when an
/// upload with this id was registered.
#[tauri::command]
pub fn cancel_upload(upload_id: String) -> bool {
    signal_upload(&upload_id, UploadAction::Cancel)
}

/// What a validated path needs from the fs scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScopeTarget {
    /// A folder the user picked: allowed recursively so a folder walk works.
    Directory,
    /// A single file the user picked: allowed by exact path only.
    File,
}

/// Validates and classifies the path before the scope is widened.
///
/// Split out of the command so the "dir vs file" rule and every rejection rule
/// stay testable without an `AppHandle`. The classification is decided on the
/// canonical path, so a symlink to a directory is still registered recursively.
pub(crate) fn scope_target_for(path: &str) -> Result<(PathBuf, ScopeTarget), String> {
    let canonical = validate_path_for_scope(path)?;
    let target = if canonical.is_dir() {
        ScopeTarget::Directory
    } else {
        // `validate_path_for_scope` already rejected anything that is neither.
        ScopeTarget::File
    };
    Ok((canonical, target))
}

/// Extends the webview fs read scope for the path the user just picked in the
/// dialog (single file or folder).
///
/// The scope is widened by exactly one entry — never a parent — because
/// `validate_path_for_scope` rejects roots, system directories and anything that
/// does not exist (a canonicalize failure is also the existence check). The
/// *original* string is registered, not the canonical one: tauri-plugin-fs v2
/// checks scope membership against the literal path the webview passes.
///
/// `(async)` like `register_download_path`: canonicalize can hit a network path,
/// and that must not block the UI thread.
#[tauri::command(async)]
pub fn register_upload_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_fs::FsExt;
    let (_, target) = scope_target_for(&path)?;
    let scope = app.fs_scope();
    match target {
        ScopeTarget::Directory => scope
            .allow_directory(path.as_str(), true)
            .map_err(|e| format!("failed to extend fs scope for upload dir: {e}"))?,
        ScopeTarget::File => scope
            .allow_file(path.as_str())
            .map_err(|e| format!("failed to extend fs scope for upload file: {e}"))?,
    }
    Ok(())
}

/// Scans the folder the user picked for a folder upload (P12a).
///
/// Returns the directories and files to create/upload on Drive; it does not
/// touch Drive itself. `(async)` like `register_upload_path`: a non-async
/// command marked `async` is dispatched off the IPC thread (Tauri calls it a
/// `sync_threadpool` command), which is what a walk that may hit a spun-down
/// drive or a UNC share needs — the main thread must not sit in `read_dir`.
///
/// `truncated` / `skipped` are part of the answer on purpose: a folder upload
/// that silently uploaded less than the user picked is worse than one that says
/// what it left out.
#[tauri::command(async)]
pub fn scan_upload_tree(path: String) -> Result<UploadTree, String> {
    scan_with_limits(&path, TreeLimits::default())
}

/// Local MD5 of an upload source file, lowercase hex (Slice 2).
///
/// Reuses the download verifier's chunked hasher (`file_download`) so there is
/// only one hashing implementation. The path passes the same validation as the
/// upload scope commands; a directory or missing path is a clear error, never a
/// panic. Async I/O keeps the main thread free.
#[tauri::command]
pub async fn hash_upload_file(path: String) -> Result<String, String> {
    hash_upload_file_for(&path).await
}

/// Testable core of [`hash_upload_file`] (no Tauri command wrapper).
pub(crate) async fn hash_upload_file_for(path: &str) -> Result<String, String> {
    let (canonical, target) = scope_target_for(path)?;
    if target != ScopeTarget::File {
        return Err(format!("hash_upload_file: \"{path}\" is not a file"));
    }
    crate::file_download::hash_file_md5_hex(&canonical)
        .await
        .map_err(|error| match error {
            crate::file_download::HashFileError::Open(e) => {
                format!("hash_upload_file: cannot open upload file: {e}")
            }
            crate::file_download::HashFileError::Read(e) => {
                format!("hash_upload_file: cannot read upload file: {e}")
            }
        })
}

// ---------------------------------------------------------------------------
// The runnable core (no `AppHandle`, no `Channel`: both are testable at this seam)
// ---------------------------------------------------------------------------

/// Returns the registry slot when dropped, on every exit path — error, cancel,
/// success, or the whole future being dropped when the webview goes away.
struct RegistrationGuard {
    upload_id: String,
}

impl Drop for RegistrationGuard {
    fn drop(&mut self) {
        release(&self.upload_id);
    }
}

/// Claims the id, runs the engine, and always gives the id back.
///
/// `pub(crate)` so the tests can drive it with a scripted transport instead of
/// the network; `start_file_upload` is the only production caller.
pub(crate) async fn run_upload_with(
    transport: &dyn UploadTransport,
    token_source: Option<&dyn UploadTokenSource>,
    request: UploadRequest,
    emit: &mut (dyn FnMut(UploadProgress) + Send),
) -> Result<UploadResult, UploadErrorDto> {
    // Claim the id first: two workers on one id would share a control block, so
    // a pause would stop the wrong upload and both would write the same file.
    let Some(control) = try_register(&request.upload_id) else {
        return Err(UploadErrorDto::already_in_progress());
    };
    // Declared after the claim, before the first `.await`: from here on the id
    // is released whatever happens to this future.
    let _registration = RegistrationGuard {
        upload_id: request.upload_id.clone(),
    };
    upload_file_with_tuning(
        transport,
        token_source,
        &request,
        &control,
        emit,
        &UploadTuning::default(),
    )
    .await
    .map_err(|e| UploadErrorDto::from(&e))
}
