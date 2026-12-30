//! Tauri commands for Drive -> Telegram copy.

use std::sync::Arc;

use tauri::ipc::Channel;

use super::super::transfer::{system_clock_ms, ClockFn};
use super::super::TelegramState;
use super::drive::HttpDriveMediaSource;
use super::engine::run_drive_telegram_copy;
use super::grammers_sender::{map_connect_error, GrammersMediaSender};
use super::types::{
    DriveTelegramCopyError, DriveTelegramCopyErrorDto, DriveTelegramCopyOutcome,
    DriveTelegramCopyProgress, DriveTelegramCopyRequest, DriveTelegramCopyTuning, TokioSleeper,
};
use crate::file_upload::{signal_upload, UploadAction};

#[tauri::command]
pub async fn drive_telegram_copy_start(
    state: tauri::State<'_, TelegramState>,
    request: DriveTelegramCopyRequest,
    on_progress: Channel<DriveTelegramCopyProgress>,
) -> Result<DriveTelegramCopyOutcome, DriveTelegramCopyErrorDto> {
    let sessions = state
        .drive_telegram_sessions()
        .map_err(DriveTelegramCopyErrorDto::from_payload)?;
    let (config, session) = state
        .require_send_session()
        .await
        .map_err(DriveTelegramCopyErrorDto::from_payload)?;
    let sender = GrammersMediaSender::connect(&config, session).map_err(|error| {
        DriveTelegramCopyErrorDto::from(&map_connect_error(error))
    })?;
    let source = HttpDriveMediaSource::new(request.token.clone())
        .map_err(|error| DriveTelegramCopyErrorDto::from(&error))?;
    let clock: ClockFn = Arc::new(system_clock_ms);
    let mut emit = |event: DriveTelegramCopyProgress| {
        // A closed channel (window gone) must not abort the copy.
        let _ = on_progress.send(event);
    };
    run_drive_telegram_copy(
        &source,
        &sender,
        sessions.as_ref(),
        request,
        &mut emit,
        &DriveTelegramCopyTuning::default(),
        &TokioSleeper,
        &clock,
    )
    .await
    .map_err(|error| DriveTelegramCopyErrorDto::from(&error))
}

#[tauri::command]
pub fn drive_telegram_copy_pause(copy_id: String) -> bool {
    signal_upload(&copy_id, UploadAction::Pause)
}

#[tauri::command]
pub fn drive_telegram_copy_resume(copy_id: String) -> bool {
    signal_upload(&copy_id, UploadAction::Resume)
}

#[tauri::command]
pub fn drive_telegram_copy_cancel(copy_id: String) -> bool {
    signal_upload(&copy_id, UploadAction::Cancel)
}

#[tauri::command]
pub async fn drive_telegram_copy_clear_sessions(
    state: tauri::State<'_, TelegramState>,
    account_id: Option<String>,
) -> Result<(), DriveTelegramCopyErrorDto> {
    let sessions = state
        .drive_telegram_sessions()
        .map_err(DriveTelegramCopyErrorDto::from_payload)?;
    let result = match account_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        Some(account) => sessions.clear_account(account),
        None => sessions.clear_all(),
    };
    result.map_err(|detail| {
        DriveTelegramCopyErrorDto::from(&DriveTelegramCopyError::SessionStore(detail))
    })
}
