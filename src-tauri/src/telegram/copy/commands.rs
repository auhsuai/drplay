use std::sync::Arc;

use tauri::ipc::Channel;

use super::run::run_copy_with_tuning;
use super::source::inspect_copy_with;
use super::super::transfer::{system_clock_ms, ClockFn};
use super::super::TelegramState;
use super::types::{
    TelegramCopyConflictInfo, TelegramCopyError, TelegramCopyErrorDto, TelegramCopyInspectRequest,
    TelegramCopyOutcome, TelegramCopyRequest,
};
use crate::file_upload::commands::DownloadTokenAdapter;
use crate::file_upload::{
    signal_upload, HttpUploadTransport, UploadAction, UploadProgress, UploadTuning,
};

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn telegram_copy_start(
    state: tauri::State<'_, TelegramState>,
    request: TelegramCopyRequest,
    on_progress: Channel<UploadProgress>,
) -> Result<TelegramCopyOutcome, TelegramCopyErrorDto> {
    let transfer = state
        .require_transfer_service()
        .await
        .map_err(TelegramCopyErrorDto::from_payload)?;
    let sessions = state
        .copy_sessions()
        .map_err(TelegramCopyErrorDto::from_payload)?;
    let upload_transport = HttpUploadTransport::new()
        .map_err(|error| TelegramCopyErrorDto::from(&TelegramCopyError::Upload(error)))?;
    let token_source = DownloadTokenAdapter;
    let clock: ClockFn = Arc::new(system_clock_ms);
    let mut emit = |event: UploadProgress| {
        // A closed channel (window gone) must not abort the copy.
        let _ = on_progress.send(event);
    };
    run_copy_with_tuning(
        transfer,
        &upload_transport,
        Some(&token_source),
        &sessions,
        request,
        &mut emit,
        &UploadTuning::default(),
        &clock,
    )
    .await
    .map_err(|error| TelegramCopyErrorDto::from(&error))
}

#[tauri::command]
pub async fn telegram_copy_inspect(
    state: tauri::State<'_, TelegramState>,
    request: TelegramCopyInspectRequest,
) -> Result<TelegramCopyConflictInfo, TelegramCopyErrorDto> {
    let transfer = state
        .require_transfer_service()
        .await
        .map_err(TelegramCopyErrorDto::from_payload)?;
    let upload_transport = HttpUploadTransport::new()
        .map_err(|error| TelegramCopyErrorDto::from(&TelegramCopyError::Upload(error)))?;
    inspect_copy_with(&transfer, &upload_transport, &request)
        .await
        .map_err(|error| TelegramCopyErrorDto::from(&error))
}

#[tauri::command]
pub fn telegram_copy_pause(copy_id: String) -> bool {
    signal_upload(&copy_id, UploadAction::Pause)
}

#[tauri::command]
pub fn telegram_copy_resume(copy_id: String) -> bool {
    signal_upload(&copy_id, UploadAction::Resume)
}

#[tauri::command]
pub fn telegram_copy_cancel(copy_id: String) -> bool {
    signal_upload(&copy_id, UploadAction::Cancel)
}

#[tauri::command]
pub async fn telegram_copy_clear_sessions(
    state: tauri::State<'_, TelegramState>,
    account_id: Option<String>,
) -> Result<(), TelegramCopyErrorDto> {
    let sessions = state
        .copy_sessions()
        .map_err(TelegramCopyErrorDto::from_payload)?;
    let result = match account_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        Some(account) => sessions.clear_account(account),
        None => sessions.clear_all(),
    };
    result.map_err(|detail| TelegramCopyErrorDto::from(&TelegramCopyError::SessionStore(detail)))
}
