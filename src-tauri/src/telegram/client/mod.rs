use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use grammers_client::client::PasswordToken;
use grammers_client::sender::{ConnectionParams, NoRetries};
use grammers_client::session::types::PeerId;
use grammers_client::session::Session as _;
use grammers_client::tl;
use grammers_client::{Client, InvocationError, SenderPool};

use super::config::TelegramConfig;
use super::error::TelegramError;
use super::storage::FileSession;
use super::library::{
    ManifestOperationError, ManifestPartMessageInfo, ResolvedManifestDocument, TelegramManifestPage,
};
use super::types::{
    BasicProfile, DialogEntry, FetchedProfile, SentCodeInfo, TelegramAudioPage,
    TelegramForumTopic,
};

use login::map_invocation_error;

mod forum;
mod login;
mod manifests;
mod tracks;

#[cfg(test)]
mod tests;

// Keep crate-visible paths from the pre-split `client.rs` module stable.
#[allow(unused_imports)]
pub(crate) use forum::{
    build_forum_topics_request, forum_topics_page_from_response, ForumTopicsOffset, ForumTopicsPage,
};
#[allow(unused_imports)]
pub(crate) use tracks::{
    audio_page_from_messages, audio_page_from_response, build_audio_search_request,
    document_media_tracks_from_messages, is_video_media,
};
#[allow(unused_imports)]
pub(crate) use manifests::{
    build_document_search_request, manifest_candidate_from_message, part_message_info_from_message,
};


const MAX_AVATAR_BYTES: usize = 5 * 1024 * 1024;
const AUDIO_PAGE_LIMIT: i32 = 100;
const FORUM_TOPICS_PAGE_LIMIT: i32 = 100;
const FORUM_TOPICS_MAX_PAGES: usize = 100;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub enum AuthOutcome<Token> {
    Connected { profile: BasicProfile },
    PasswordRequired { hint: Option<String>, token: Token },
}

pub enum PasswordOutcome {
    Connected { profile: BasicProfile },
    InvalidPassword { hint: Option<String> },
}

/// Abstract Telegram operations used by the login state machine. Tests provide
/// a scripted fake; production uses [`GrammersClient`].
pub trait LoginClient: Send + Sync + 'static {
    type PasswordToken: Send + Sync + 'static;

    fn request_code<'a>(
        &'a self,
        phone: &'a str,
    ) -> BoxFut<'a, Result<SentCodeInfo, TelegramError>>;

    fn resend_code<'a>(
        &'a self,
        phone: &'a str,
        phone_code_hash: &'a str,
    ) -> BoxFut<'a, Result<SentCodeInfo, TelegramError>>;

    fn sign_in<'a>(
        &'a self,
        phone: &'a str,
        phone_code_hash: &'a str,
        code: &'a str,
    ) -> BoxFut<'a, Result<AuthOutcome<Self::PasswordToken>, TelegramError>>;

    fn check_password<'a>(
        &'a self,
        token: &'a mut Option<Self::PasswordToken>,
        password: &'a str,
    ) -> BoxFut<'a, Result<PasswordOutcome, TelegramError>>;

    fn fetch_profile<'a>(&'a self) -> BoxFut<'a, Result<FetchedProfile, TelegramError>>;

    fn is_authorized(&self) -> BoxFut<'_, Result<bool, TelegramError>>;

    fn server_logout(&self) -> BoxFut<'_, Result<(), TelegramError>>;

    fn list_dialogs(&self) -> BoxFut<'_, Result<Vec<DialogEntry>, TelegramError>>;

    fn list_forum_topics<'a>(
        &'a self,
        peer_id: &'a str,
    ) -> BoxFut<'a, Result<Vec<TelegramForumTopic>, TelegramError>>;

    fn fetch_audio_page<'a>(
        &'a self,
        peer_id: &'a str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
        topic_id: Option<i32>,
    ) -> BoxFut<'a, Result<TelegramAudioPage, TelegramError>>;

    fn fetch_manifest_page<'a>(
        &'a self,
        peer_id: &'a str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
        topic_id: Option<i32>,
    ) -> BoxFut<'a, Result<TelegramManifestPage, TelegramError>>;

    /// Reads and validates the manifest document referenced by peer+message id.
    fn read_manifest_document<'a>(
        &'a self,
        _peer_id: &'a str,
        _message_id: i32,
    ) -> BoxFut<'a, Result<ResolvedManifestDocument, ManifestOperationError>> {
        Box::pin(async {
            Err(ManifestOperationError::InvalidRequest(
                "manifest operations are not supported by this client".to_string(),
            ))
        })
    }

    /// Fetches document shape/topic facts for a list of message ids.
    fn fetch_message_infos<'a>(
        &'a self,
        _peer_id: &'a str,
        _message_ids: &'a [i32],
    ) -> BoxFut<'a, Result<std::collections::HashMap<i32, ManifestPartMessageInfo>, ManifestOperationError>>
    {
        Box::pin(async {
            Err(ManifestOperationError::InvalidRequest(
                "manifest operations are not supported by this client".to_string(),
            ))
        })
    }

    /// Deletes the given message ids in one peer. Channel peers use
    /// channels.deleteMessages; Saved Messages/private/chat use
    /// messages.deleteMessages with revoke=true.
    fn delete_messages_batch<'a>(
        &'a self,
        _peer_id: &'a str,
        _message_ids: &'a [i32],
    ) -> BoxFut<'a, Result<(), ManifestOperationError>> {
        Box::pin(async {
            Err(ManifestOperationError::InvalidRequest(
                "manifest operations are not supported by this client".to_string(),
            ))
        })
    }
}

pub trait ClientFactory: Send + Sync + 'static {
    type Client: LoginClient;

    fn create(
        &self,
        config: &TelegramConfig,
        session: Arc<FileSession>,
    ) -> Result<Self::Client, TelegramError>;
}

pub struct GrammersClient {
    client: Client,
    runner: tokio::task::JoinHandle<()>,
    session: Arc<FileSession>,
    api_id: i32,
    api_hash: String,
}

impl Drop for GrammersClient {
    fn drop(&mut self) {
        self.client.disconnect();
        self.runner.abort();
    }
}

impl GrammersClient {
    async fn invoke_with_migration<R: tl::RemoteCall>(
        &self,
        request: &R,
    ) -> Result<R::Return, InvocationError> {
        match self.client.invoke(request).await {
            Err(InvocationError::Rpc(err)) if err.code == 303 => {
                let Some(dc_value) = err.value else {
                    return Err(InvocationError::Rpc(err));
                };
                self.session
                    .set_home_dc_id(dc_value as i32)
                    .await
                    .map_err(|err| InvocationError::Session(Box::new(err)))?;
                self.client.invoke(request).await
            }
            other => other,
        }
    }

    async fn fetch_password_token(&self) -> Result<PasswordToken, TelegramError> {
        let request = tl::functions::account::GetPassword {};
        match self.client.invoke(&request).await {
            Ok(password) => {
                let password: tl::types::account::Password = password.into();
                Ok(PasswordToken::new(password))
            }
            Err(err) => Err(map_invocation_error(err)),
        }
    }

    async fn download_avatar(&self) -> Result<Option<Vec<u8>>, TelegramError> {
        let peer_ref = PeerId::self_user().to_ambient_ref();
        let mut photos = self.client.iter_profile_photos(peer_ref);
        let photo = match photos.next().await.map_err(map_invocation_error)? {
            Some(photo) => photo,
            None => return Ok(None),
        };
        let mut downloader = self.client.iter_download(&photo);
        let mut bytes = Vec::new();
        while let Some(chunk) = downloader.next().await.map_err(map_invocation_error)? {
            if bytes.len().saturating_add(chunk.len()) > MAX_AVATAR_BYTES {
                log::warn!("[telegram] profile avatar exceeds size limit; ignoring avatar");
                return Ok(None);
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            Ok(None)
        } else {
            Ok(Some(bytes))
        }
    }

    async fn resolve_input_peer(
        &self,
        peer_id: &str,
        operation: &str,
    ) -> Result<tl::enums::InputPeer, TelegramError> {
        let peer = parse_peer_id(peer_id).ok_or_else(|| {
            log::warn!("[telegram] {operation} requested with invalid peer id");
            TelegramError::ServerError
        })?;
        match self.session.peer_ref(peer).await {
            Ok(Some(peer_ref)) => Ok(tl::enums::InputPeer::from(&peer_ref)),
            Ok(None) => {
                // Access hashes are cached in session.json when dialogs are listed.
                log::warn!("[telegram] {operation} requested for uncached peer");
                Err(TelegramError::ServerError)
            }
            Err(err) => {
                log::warn!("[telegram] session peer lookup failed: {err}");
                Err(TelegramError::IoError)
            }
        }
    }
}

pub struct GrammersFactory;

impl ClientFactory for GrammersFactory {
    type Client = GrammersClient;

    fn create(
        &self,
        config: &TelegramConfig,
        session: Arc<FileSession>,
    ) -> Result<Self::Client, TelegramError> {
        if !config.is_configured() {
            return Err(TelegramError::NotConfigured);
        }
        // Flood waits must surface to the app as `flood_wait` so it can show a
        // countdown and retry deliberately instead of sleeping inside the client.
        let params = ConnectionParams {
            retry_policy: Box::new(NoRetries),
            ..Default::default()
        };
        let SenderPool {
            runner,
            handle,
            updates: _updates,
        } = SenderPool::with_configuration(Arc::clone(&session), config.api_id(), params);
        let client = Client::new(handle);
        let runner = tokio::spawn(runner.run());
        Ok(GrammersClient {
            client,
            runner,
            session,
            api_id: config.api_id(),
            api_hash: config.api_hash().to_string(),
        })
    }
}

pub(crate) fn parse_peer_id(raw: &str) -> Option<PeerId> {
    raw.parse::<i64>()
        .ok()
        .and_then(PeerId::from_bot_api_dialog_id)
}
