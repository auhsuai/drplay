use std::path::PathBuf;
use std::sync::Arc;

use tauri::Manager as _;

use crate::telegram::client::GrammersFactory;
use crate::telegram::config::TelegramConfig;
use crate::telegram::error::TelegramErrorPayload;
use crate::telegram::service::TelegramService;
use crate::telegram::types::{
    TelegramAudioPage, TelegramChat, TelegramCodeRequestResult, TelegramSignInResult,
    TelegramStatus,
};

mod client;
mod config;
mod error;
pub(crate) mod scheduler;
mod service;
mod storage;
mod types;

#[cfg(test)]
mod tests;

pub struct TelegramState {
    inner: Option<Arc<TelegramService<GrammersFactory>>>,
}

impl TelegramState {
    pub fn init(telegram_root: PathBuf) -> Self {
        let config = TelegramConfig::from_build();
        let service = TelegramService::new(config, telegram_root, GrammersFactory);
        Self {
            inner: Some(Arc::new(service)),
        }
    }

    pub fn unavailable() -> Self {
        Self { inner: None }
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
pub async fn telegram_fetch_audio_page(
    state: tauri::State<'_, TelegramState>,
    peer_id: String,
    offset_id: Option<i32>,
    min_id: Option<i32>,
) -> Result<TelegramAudioPage, TelegramErrorPayload> {
    let service = state.require_service()?;
    service
        .fetch_audio_page(&peer_id, offset_id, min_id)
        .await
        .map_err(TelegramErrorPayload::from)
}

#[tauri::command]
pub async fn telegram_logout(app: tauri::AppHandle) -> TelegramStatus {
    let service = app.state::<TelegramState>().service();
    match service {
        Some(service) => service.logout().await,
        None => app.state::<TelegramState>().status(),
    }
}
