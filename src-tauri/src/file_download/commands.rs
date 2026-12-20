use std::path::PathBuf;

use tauri::ipc::Channel;

use super::control::{signal_download, try_register, unregister, DownloadAction};
use super::paths::{download_root, validate_download_destination, validate_download_directory};
use super::resume::free_space_available;
use super::single::download_file;
use super::transport::{HttpFileTransport, ProductionTokenRefresher};
use super::types::{
    download_error_message, FileDownloadError, FileDownloadProgress, FileDownloadRequest,
    FileDownloadResult,
};

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Starts a streaming download of one Drive file.
///
/// The command resolves only when the file is on disk (or the download
/// fails / is cancelled); progress arrives over `on_progress` while it
/// runs. The `download_id` is frontend-generated (`crypto.randomUUID()`)
/// and is what pause/resume/cancel address. A second start with an id that
/// is already running fails fast with `already_in_progress` instead of
/// racing the same `.part` file.
#[tauri::command]
pub async fn start_file_download(
    mut request: FileDownloadRequest,
    on_progress: Channel<FileDownloadProgress>,
) -> Result<FileDownloadResult, String> {
    let download_id = request.download_id.clone();
    // Claim the id first: a second start with an id that is already running
    // fails fast with `already_in_progress` instead of racing the same
    // `.part` file.
    let Some(control) = try_register(&download_id) else {
        return Err(download_error_message(
            &FileDownloadError::AlreadyInProgress,
        ));
    };
    // The destination comes from the webview, so it is confined to the folder
    // the user registered before `download_file` creates anything. The claim
    // above must be released by hand on this early return: nothing else would
    // unregister an id whose download never started.
    match validate_download_destination(&request.dest_path, download_root().as_deref()) {
        Ok(validated) => {
            request.dest_path = validated.to_string_lossy().into_owned();
        }
        Err(error) => {
            unregister(&download_id);
            return Err(download_error_message(&error));
        }
    }
    let transport = HttpFileTransport::new().map_err(|e| download_error_message(&e))?;
    let token_source = ProductionTokenRefresher;
    let result = download_file(
        &transport,
        &token_source,
        &request,
        &control,
        &mut |progress| {
            let _ = on_progress.send(progress);
        },
    )
    .await;
    unregister(&download_id);
    result.map_err(|e| download_error_message(&e))
}

/// Pauses a running download (the worker flushes the `.part` file and waits;
/// nothing is deleted). Returns `true` when a download with this id was
/// running. Resuming is [`resume_file_download`].
#[tauri::command]
pub fn pause_file_download(download_id: String) -> Result<bool, String> {
    Ok(signal_download(&download_id, DownloadAction::Pause))
}

/// Resumes a paused download. Returns `true` when a download with this id
/// was running.
#[tauri::command]
pub fn resume_file_download(download_id: String) -> Result<bool, String> {
    Ok(signal_download(&download_id, DownloadAction::Resume))
}

/// Cancels a running download. The `.part` file and its sidecar are kept so
/// a later start with the same destination resumes instead of restarting.
/// Returns `true` when a download with this id was running.
#[tauri::command]
pub fn cancel_file_download(download_id: String) -> Result<bool, String> {
    Ok(signal_download(&download_id, DownloadAction::Cancel))
}

/// Free bytes on the volume holding `dir`, or `null` when the platform
/// cannot answer. The frontend uses it for the pre-flight warning in the
/// download dialog; the start command re-checks the same value itself, so
/// a race between the dialog and the start can only make the warning
/// stale, never the download wrong.
#[tauri::command]
pub fn file_download_free_space(dir: String) -> Result<Option<u64>, String> {
    let path = PathBuf::from(&dir);
    if !path.is_dir() {
        return Err(format!("not a directory: \"{dir}\""));
    }
    Ok(free_space_available(&path))
}

/// Create the destination directory tree for a folder download
/// (`create_dir_all`, so nested subfolders are created in one call).
/// Deliberately a Rust command, not the frontend fs plugin: the
/// capabilities file grants no `fs:allow-mkdir`, and the single-file
/// download already creates its parent the same way inside
/// `download_file`. The root folder is created even when every file in
/// it is skipped, so the user still sees the (empty) folder.
#[tauri::command]
pub fn ensure_download_directory(path: String) -> Result<(), String> {
    let dir = validate_download_directory(&path, download_root().as_deref())?;
    if !dir.is_dir() {
        return Err(format!("the destination is not a directory: \"{path}\""));
    }
    Ok(())
}
