use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tauri::ipc::Channel;
use tauri::{Emitter, Manager as _};

use crate::file_download::{FileDownloadProgress, FileDownloadResult};
use crate::telegram::client::GrammersFactory;
use crate::telegram::config::TelegramConfig;
use crate::telegram::error::{TelegramError, TelegramErrorPayload};
use crate::telegram::library::{
    ManifestDeleteOutcome, ManifestOperationErrorDto, TelegramManifestPage,
};
use crate::telegram::scheduler::{
    FarSeekOutcome, PremiumLimitNotice, TransportError, UploadError,
};
use crate::telegram::service::TelegramService;
use crate::telegram::transfer::{
    parse_transfer_peer_id, system_clock_ms, TelegramDownloadRequest, TelegramTransferMetadata,
    TelegramTransferService, TransferError, TransferService,
};
use crate::telegram::transport::GrammersTransferClient;
use crate::telegram::types::{
    TelegramAudioPage, TelegramChat, TelegramCodeRequestResult, TelegramForumTopic,
    TelegramSignInResult, TelegramStatus,
};

mod client;
mod config;
pub(crate) mod copy;
mod error;
pub(crate) mod library;
pub(crate) mod manifest_range;
pub(crate) mod manifest_transfer;
pub(crate) mod scheduler;
pub(crate) mod send;
mod service;
mod storage;
pub(crate) mod transfer;
mod transport;
mod types;

#[cfg(test)]
mod tests;

const TELEGRAM_CACHE_DIR_NAME: &str = "cache";
/// Global Tauri event emitted at most once per
/// `upload_premium_speedup_notify_period` when a free account hits a
/// premium-only flood wait. Payload: [`PremiumLimitNotice`] serialized as
/// `{ "retryAfterSecs": <u64>, "periodSecs": <u64> }`.
pub const TELEGRAM_PREMIUM_LIMIT_NOTICE_EVENT: &str = "telegram_premium_limit_notice";

pub struct TelegramState {
    inner: Option<Arc<TelegramService<GrammersFactory>>>,
    transfer: Option<Arc<TelegramTransferService<GrammersTransferClient>>>,
    copy_store: Option<Arc<copy::CopySessionStore>>,
    send_store: Option<Arc<send::DriveTelegramSessionStore>>,
}

impl TelegramState {
    pub fn init(app: tauri::AppHandle, telegram_root: PathBuf) -> Self {
        let config = TelegramConfig::from_build();
        let cache_root = telegram_root.join(TELEGRAM_CACHE_DIR_NAME);
        let copy_store = Some(Arc::new(copy::CopySessionStore::new(
            telegram_root.join(copy::COPY_SESSION_DIR_NAME),
        )));
        let send_store = Some(Arc::new(send::DriveTelegramSessionStore::new(
            telegram_root.join(send::DRIVE_TO_TELEGRAM_SESSION_DIR_NAME),
        )));
        let service = TelegramService::new(config, telegram_root, GrammersFactory);
        let notice_app = app.clone();
        let notice_sink: crate::telegram::transfer::PremiumNoticeSink =
            Arc::new(move |notice: PremiumLimitNotice| {
                if let Err(err) =
                    notice_app.emit(TELEGRAM_PREMIUM_LIMIT_NOTICE_EVENT, notice)
                {
                    log::warn!(
                        "[telegram][transfer] premium limit notice event emit failed: {err}"
                    );
                }
            });
        let transfer = TelegramTransferService::new_with_notice_sink(
            cache_root,
            GrammersTransferClient::connect,
            Arc::new(system_clock_ms),
            notice_sink,
        );
        Self {
            inner: Some(Arc::new(service)),
            transfer: Some(Arc::new(transfer)),
            copy_store,
            send_store,
        }
    }

    /// Adapter handed to the localhost stream proxy. `None` when Telegram is
    /// unavailable in this build; the proxy route then answers 503. The source
    /// resolves (lazily `ensure`s) the real transfer service per call, so the
    /// proxy does not connect until a Telegram stream is actually requested.
    pub(crate) fn stream_proxy_source(
        &self,
    ) -> Option<Arc<dyn crate::stream_proxy::TelegramStreamSource>> {
        let service = self.inner.as_ref()?;
        let transfer = self.transfer.as_ref()?;
        Some(Arc::new(TelegramStreamAdapter {
            service: Arc::clone(service),
            transfer: Arc::clone(transfer),
        }))
    }

    pub fn unavailable() -> Self {
        Self {
            inner: None,
            transfer: None,
            copy_store: None,
            send_store: None,
        }
    }

    fn copy_sessions(
        &self,
    ) -> Result<Arc<copy::CopySessionStore>, TelegramErrorPayload> {
        self.copy_store
            .clone()
            .ok_or_else(|| TelegramErrorPayload::from(error::TelegramError::NotConfigured))
    }

    fn drive_telegram_sessions(
        &self,
    ) -> Result<Arc<send::DriveTelegramSessionStore>, TelegramErrorPayload> {
        self.send_store
            .clone()
            .ok_or_else(|| TelegramErrorPayload::from(error::TelegramError::NotConfigured))
    }

    async fn require_send_session(
        &self,
    ) -> Result<(TelegramConfig, Arc<storage::FileSession>), TelegramErrorPayload> {
        let service = self.require_service()?;
        service
            .transfer_session()
            .await
            .map_err(TelegramErrorPayload::from)
    }

    async fn require_transfer_service(
        &self,
    ) -> Result<Arc<TransferService<GrammersTransferClient>>, TelegramErrorPayload> {
        let service = self.require_service()?;
        let (config, session) = service
            .transfer_session()
            .await
            .map_err(TelegramErrorPayload::from)?;
        let transfer = self
            .transfer
            .as_ref()
            .ok_or_else(|| TelegramErrorPayload::from(error::TelegramError::NotConfigured))?;
        transfer
            .ensure(&config, session)
            .await
            .map_err(|err| err.to_payload())
    }

    async fn current_transfer_service(
        &self,
    ) -> Option<Arc<TransferService<GrammersTransferClient>>> {
        match &self.transfer {
            Some(transfer) => transfer.current().await,
            None => None,
        }
    }

    async fn reset_transfer(&self) {
        if let Some(transfer) = &self.transfer {
            transfer.reset().await;
        }
    }

    fn service(&self) -> Option<Arc<TelegramService<GrammersFactory>>> {
        self.inner.clone()
    }

    fn require_service(
        &self,
    ) -> Result<Arc<TelegramService<GrammersFactory>>, TelegramErrorPayload> {
        self.service()
            .ok_or_else(|| TelegramErrorPayload::from(error::TelegramError::NotConfigured))
    }

    fn status(&self) -> TelegramStatus {
        match &self.inner {
            Some(service) => service.status(),
            None => TelegramStatus {
                available: false,
                connected: false,
                profile: None,
            },
        }
    }
}

struct TelegramStreamAdapter {
    service: Arc<TelegramService<GrammersFactory>>,
    transfer: Arc<TelegramTransferService<GrammersTransferClient>>,
}

impl TelegramStreamAdapter {
    async fn resolved_service(
        &self,
    ) -> Result<Arc<TransferService<GrammersTransferClient>>, TransferError> {
        let (config, session) = self
            .service
            .transfer_session()
            .await
            .map_err(map_transfer_session_error)?;
        self.transfer.ensure(&config, session).await
    }
}

fn map_transfer_session_error(error: TelegramError) -> TransferError {
    match error {
        TelegramError::NotConfigured | TelegramError::RestartRequired => {
            TransferError::NotConfigured
        }
        TelegramError::Network => TransferError::Transport(TransportError::Network),
        TelegramError::FloodWait { retry_after_secs } => {
            TransferError::Upload(UploadError::FloodWait {
                seconds: retry_after_secs,
            })
        }
        TelegramError::PremiumFloodWait { retry_after_secs } => {
            TransferError::Upload(UploadError::PremiumFloodWait {
                seconds: retry_after_secs,
            })
        }
        _ => TransferError::Transport(TransportError::Unavailable),
    }
}

impl crate::stream_proxy::TelegramStreamSource for TelegramStreamAdapter {
    fn prepare<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<TelegramTransferMetadata, TransferError>> + Send + 'a,
        >,
    > {
        Box::pin(async move {
            let transfer = self.resolved_service().await?;
            transfer.prepare_transfer(peer_id, message_id).await
        })
    }

    fn next_slice<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        end: u64,
        wait_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, TransferError>> + Send + 'a>> {
        Box::pin(async move {
            let transfer = self.resolved_service().await?;
            transfer
                .next_stream_slice_wait(peer_id, message_id, offset, end, wait_timeout)
                .await
        })
    }

    fn far_seek<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
        new_offset: u64,
    ) -> Pin<Box<dyn Future<Output = Result<FarSeekOutcome, TransferError>> + Send + 'a>> {
        Box::pin(async move {
            let transfer = self.resolved_service().await?;
            transfer.far_seek(peer_id, message_id, new_offset).await
        })
    }

    fn cache_root(&self) -> Option<PathBuf> {
        Some(self.transfer.cache_root().to_path_buf())
    }
}

#[tauri::command]
pub async fn telegram_status(app: tauri::AppHandle) -> TelegramStatus {
    app.state::<TelegramState>().status()
}

#[tauri::command]
pub async fn telegram_request_code(
    state: tauri::State<'_, TelegramState>,
    phone: String,
) -> Result<TelegramCodeRequestResult, TelegramErrorPayload> {
    let service = state.require_service()?;
    service
        .request_code(&phone)
        .await
        .map_err(TelegramErrorPayload::from)
}

#[tauri::command]
pub async fn telegram_resend_code(
    state: tauri::State<'_, TelegramState>,
    flow_id: String,
) -> Result<TelegramCodeRequestResult, TelegramErrorPayload> {
    let service = state.require_service()?;
    service
        .resend_code(&flow_id)
        .await
        .map_err(TelegramErrorPayload::from)
}

#[tauri::command]
pub async fn telegram_sign_in(
    state: tauri::State<'_, TelegramState>,
    flow_id: String,
    code: String,
) -> Result<TelegramSignInResult, TelegramErrorPayload> {
    let service = state.require_service()?;
    service
        .sign_in(&flow_id, &code)
        .await
        .map_err(TelegramErrorPayload::from)
}

#[tauri::command]
pub async fn telegram_check_password(
    state: tauri::State<'_, TelegramState>,
    flow_id: String,
    password: String,
) -> Result<TelegramSignInResult, TelegramErrorPayload> {
    let service = state.require_service()?;
    service
        .check_password(&flow_id, &password)
        .await
        .map_err(TelegramErrorPayload::from)
}

#[tauri::command]
pub async fn telegram_cancel_login(
    state: tauri::State<'_, TelegramState>,
    flow_id: String,
) -> Result<(), TelegramErrorPayload> {
    if let Some(service) = state.service() {
        service.cancel_login(&flow_id).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn telegram_refresh_profile(app: tauri::AppHandle) -> TelegramStatus {
    let service = app.state::<TelegramState>().service();
    match service {
        Some(service) => service.refresh_profile().await,
        None => app.state::<TelegramState>().status(),
    }
}

#[tauri::command]
pub async fn telegram_list_joined_chats(
    state: tauri::State<'_, TelegramState>,
) -> Result<Vec<TelegramChat>, TelegramErrorPayload> {
    let service = state.require_service()?;
    service
        .list_joined_chats()
        .await
        .map_err(TelegramErrorPayload::from)
}

#[tauri::command]
pub async fn telegram_list_forum_topics(
    state: tauri::State<'_, TelegramState>,
    peer_id: String,
) -> Result<Vec<TelegramForumTopic>, TelegramErrorPayload> {
    let service = state.require_service()?;
    service
        .list_forum_topics(&peer_id)
        .await
        .map_err(TelegramErrorPayload::from)
}

#[tauri::command]
pub async fn telegram_fetch_audio_page(
    state: tauri::State<'_, TelegramState>,
    peer_id: String,
    offset_id: Option<i32>,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> Result<TelegramAudioPage, TelegramErrorPayload> {
    let service = state.require_service()?;
    service
        .fetch_audio_page(&peer_id, offset_id, min_id, topic_id)
        .await
        .map_err(TelegramErrorPayload::from)
}

#[tauri::command]
pub async fn telegram_fetch_manifest_page(
    state: tauri::State<'_, TelegramState>,
    peer_id: String,
    offset_id: Option<i32>,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> Result<TelegramManifestPage, TelegramErrorPayload> {
    let service = state.require_service()?;
    service
        .fetch_manifest_page(&peer_id, offset_id, min_id, topic_id)
        .await
        .map_err(TelegramErrorPayload::from)
}

#[tauri::command]
pub async fn telegram_transfer_prepare(
    state: tauri::State<'_, TelegramState>,
    peer_id: String,
    message_id: i32,
) -> Result<TelegramTransferMetadata, TelegramErrorPayload> {
    let peer = parse_transfer_peer_id(&peer_id)
        .ok_or_else(|| TransferError::InvalidPeer.to_payload())?;
    let transfer = state.require_transfer_service().await?;
    transfer
        .prepare_transfer(peer, message_id)
        .await
        .map_err(|err| err.to_payload())
}

#[tauri::command]
pub async fn telegram_set_premium(
    state: tauri::State<'_, TelegramState>,
    premium: bool,
) -> Result<(), TelegramErrorPayload> {
    let transfer = state.require_transfer_service().await?;
    transfer.set_premium(premium);
    Ok(())
}

#[tauri::command]
pub async fn telegram_set_playback(
    state: tauri::State<'_, TelegramState>,
    peer_id: String,
    message_id: i32,
) -> Result<(), TelegramErrorPayload> {
    let peer = parse_transfer_peer_id(&peer_id)
        .ok_or_else(|| TransferError::InvalidPeer.to_payload())?;
    let transfer = state.require_transfer_service().await?;
    transfer
        .set_playback(peer, message_id)
        .await
        .map_err(|err| err.to_payload())
}

#[tauri::command]
pub async fn telegram_clear_playback(
    state: tauri::State<'_, TelegramState>,
) -> Result<(), TelegramErrorPayload> {
    if let Some(transfer) = state.current_transfer_service().await {
        transfer.clear_playback();
    }
    Ok(())
}

#[tauri::command]
pub async fn telegram_report_buffer(
    state: tauri::State<'_, TelegramState>,
    buffer_ahead_secs: f64,
) -> Result<(), TelegramErrorPayload> {
    if let Some(transfer) = state.current_transfer_service().await {
        transfer.report_buffer_ahead_secs(buffer_ahead_secs);
    }
    Ok(())
}

#[tauri::command]
pub async fn telegram_prefetch_track(
    state: tauri::State<'_, TelegramState>,
    peer_id: String,
    message_id: i32,
) -> Result<(), TelegramErrorPayload> {
    let peer = parse_transfer_peer_id(&peer_id)
        .ok_or_else(|| TransferError::InvalidPeer.to_payload())?;
    let transfer = state.require_transfer_service().await?;
    transfer
        .prefetch_track(peer, message_id)
        .await
        .map_err(|err| err.to_payload())?;
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelegramManifestPrepareResult {
    pub peer_id: String,
    pub message_id: i32,
    pub original_name: String,
    pub total_size: u64,
    pub mime_type: String,
    pub part_count: usize,
}

fn transfer_error_dto(err: TransferError) -> ManifestOperationErrorDto {
    let code = err.code().to_string();
    let retry_after_secs = err.to_payload().retry_after_secs;
    ManifestOperationErrorDto {
        message: format!("{code}: {err}"),
        code,
        retry_after_secs,
    }
}

fn payload_dto(payload: TelegramErrorPayload) -> ManifestOperationErrorDto {
    ManifestOperationErrorDto {
        message: format!("{}: Telegram is not ready", payload.code),
        code: payload.code,
        retry_after_secs: payload.retry_after_secs,
    }
}

#[tauri::command]
pub async fn telegram_prepare_manifest(
    state: tauri::State<'_, TelegramState>,
    peer_id: String,
    manifest_message_id: i32,
) -> Result<TelegramManifestPrepareResult, ManifestOperationErrorDto> {
    let service = state.require_service().map_err(payload_dto)?;
    let resolved = service
        .resolve_manifest(&peer_id, manifest_message_id)
        .await
        .map_err(|error| error.to_dto())?;
    Ok(TelegramManifestPrepareResult {
        peer_id,
        message_id: manifest_message_id,
        original_name: resolved.manifest.original_name,
        total_size: resolved.manifest.total_size,
        mime_type: resolved.manifest.mime_type,
        part_count: resolved.manifest.parts.len(),
    })
}

#[tauri::command]
pub async fn telegram_delete_manifest(
    state: tauri::State<'_, TelegramState>,
    peer_id: String,
    manifest_message_id: i32,
) -> Result<ManifestDeleteOutcome, ManifestOperationErrorDto> {
    let service = state.require_service().map_err(payload_dto)?;
    service
        .delete_manifest(&peer_id, manifest_message_id)
        .await
        .map_err(|error| error.to_dto())
}

#[tauri::command]
pub async fn telegram_start_download(
    state: tauri::State<'_, TelegramState>,
    request: TelegramDownloadRequest,
    on_progress: Channel<FileDownloadProgress>,
) -> Result<FileDownloadResult, ManifestOperationErrorDto> {
    let transfer = state
        .require_transfer_service()
        .await
        .map_err(payload_dto)?;
    match request.manifest_message_id {
        Some(manifest_message_id) => {
            let service = state.require_service().map_err(payload_dto)?;
            let resolved = service
                .resolve_manifest(&request.peer_id, manifest_message_id)
                .await
                .map_err(|error| error.to_dto())?;
            transfer
                .run_manifest_download(request, &resolved.manifest, move |progress| {
                    if let Err(err) = on_progress.send(progress) {
                        log::warn!(
                            "[telegram][transfer] manifest download progress send failed: {err}"
                        );
                    }
                })
                .await
                .map_err(transfer_error_dto)
        }
        None => transfer
            .run_download(request, move |progress| {
                if let Err(err) = on_progress.send(progress) {
                    log::warn!("[telegram][transfer] download progress send failed: {err}");
                }
            })
            .await
            .map_err(transfer_error_dto),
    }
}

#[tauri::command]
pub async fn telegram_pause_download(
    state: tauri::State<'_, TelegramState>,
    download_id: String,
) -> Result<(), TelegramErrorPayload> {
    let transfer = state
        .current_transfer_service()
        .await
        .ok_or_else(|| TransferError::UnknownDownload.to_payload())?;
    transfer
        .pause_download(&download_id)
        .map_err(|err| err.to_payload())
}

#[tauri::command]
pub async fn telegram_resume_download(
    state: tauri::State<'_, TelegramState>,
    download_id: String,
) -> Result<(), TelegramErrorPayload> {
    let transfer = state
        .current_transfer_service()
        .await
        .ok_or_else(|| TransferError::UnknownDownload.to_payload())?;
    transfer
        .resume_download(&download_id)
        .map_err(|err| err.to_payload())
}

#[tauri::command]
pub async fn telegram_cancel_download(
    state: tauri::State<'_, TelegramState>,
    download_id: String,
) -> Result<(), TelegramErrorPayload> {
    let transfer = state
        .current_transfer_service()
        .await
        .ok_or_else(|| TransferError::UnknownDownload.to_payload())?;
    transfer
        .cancel_download(&download_id)
        .map_err(|err| err.to_payload())
}

#[tauri::command]
pub async fn telegram_logout(app: tauri::AppHandle) -> TelegramStatus {
    let state = app.state::<TelegramState>();
    let service = state.service();
    let status = match service {
        Some(service) => service.logout().await,
        None => state.status(),
    };
    state.reset_transfer().await;
    // Copy sessions are keyed to the Telegram account (track peer/message); a
    // Telegram logout must not leave another account's resumable session URIs
    // on disk.
    if let Some(store) = state.copy_store.as_ref() {
        if let Err(err) = store.clear_all() {
            log::warn!("[telegram][copy] session store clear failed during logout: {err}");
        }
    }
    if let Some(store) = state.send_store.as_ref() {
        if let Err(err) = store.clear_all() {
            log::warn!("[telegram][send] session store clear failed during logout: {err}");
        }
    }
    status
}
