use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use uuid::Uuid;

use super::super::client::{AuthOutcome, BoxFut, ClientFactory, LoginClient, PasswordOutcome};
use super::super::config::TelegramConfig;
use super::super::error::TelegramError;
use super::super::library::{
    ManifestOperationError, ManifestPartMessageInfo, ResolvedManifestDocument, TelegramManifestPage,
};
use super::super::service::TelegramService;
use super::super::storage::FileSession;
use super::super::types::{
    BasicProfile, DialogEntry, FetchedProfile, SentCodeInfo, TelegramAudioPage,
    TelegramForumTopic, TelegramProfile, TelegramSignInResult,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct FakeToken(u32);

pub(super) type LastAudioCall = (String, Option<i32>, Option<i32>, Option<i32>);

pub(super) struct FakeServerState {
    pub(super) profile: BasicProfile,
    pub(super) avatar: Option<Vec<u8>>,
    pub(super) avatar_error: bool,
    pub(super) profile_fetch_error: bool,
    pub(super) valid_code: String,
    pub(super) next_valid_code: Option<String>,
    pub(super) code_expired: bool,
    pub(super) current_hash: String,
    pub(super) hash_counter: u32,
    pub(super) send_code_error: Option<TelegramError>,
    pub(super) resend_error: Option<TelegramError>,
    pub(super) sign_in_error: Option<TelegramError>,
    pub(super) password_check_error: Option<TelegramError>,
    pub(super) password: Option<String>,
    pub(super) password_hint: Option<String>,
    pub(super) token_version: u32,
    pub(super) authorized: bool,
    pub(super) logout_calls: u32,
    pub(super) logout_error: bool,
    pub(super) resend_calls: u32,
    pub(super) is_authorized_error: bool,
    pub(super) last_phone: Option<String>,
    pub(super) last_sign_in_hash: Option<String>,
    pub(super) dialogs: Vec<DialogEntry>,
    pub(super) dialogs_error: Option<TelegramError>,
    pub(super) dialogs_calls: u32,
    pub(super) audio_page: TelegramAudioPage,
    pub(super) audio_topic_pages: Vec<(Option<i32>, TelegramAudioPage)>,
    pub(super) audio_error: Option<TelegramError>,
    pub(super) audio_calls: u32,
    pub(super) last_audio_call: Option<LastAudioCall>,
    pub(super) forum_topics: Vec<TelegramForumTopic>,
    pub(super) forum_topics_error: Option<TelegramError>,
    pub(super) forum_topics_calls: u32,
    pub(super) last_forum_topics_peer: Option<String>,
    pub(super) manifest_page: TelegramManifestPage,
    pub(super) manifest_error: Option<TelegramError>,
    pub(super) manifest_calls: u32,
    pub(super) last_manifest_call: Option<LastAudioCall>,
    pub(super) manifest_document:
        Option<Result<ResolvedManifestDocument, ManifestOperationError>>,
    pub(super) manifest_infos: std::collections::HashMap<i32, ManifestPartMessageInfo>,
    pub(super) manifest_infos_error: Option<ManifestOperationError>,
    pub(super) delete_error: Option<ManifestOperationError>,
    pub(super) deleted_batches: Vec<Vec<i32>>,
}

#[derive(Clone)]
pub(super) struct FakeServer {
    pub(super) state: Arc<Mutex<FakeServerState>>,
}

impl FakeServer {
    pub(super) fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(FakeServerState {
                profile: BasicProfile {
                    id: 42,
                    first_name: Some("Ada".to_string()),
                    last_name: Some("Lovelace".to_string()),
                    full_name: "Ada Lovelace".to_string(),
                    username: Some("ada".to_string()),
                },
                avatar: Some(vec![0xff, 0xd8, 0xff, 0xd9]),
                avatar_error: false,
                profile_fetch_error: false,
                valid_code: "12345".to_string(),
                next_valid_code: None,
                code_expired: false,
                current_hash: "hash-0".to_string(),
                hash_counter: 0,
                send_code_error: None,
                resend_error: None,
                sign_in_error: None,
                password_check_error: None,
                password: None,
                password_hint: None,
                token_version: 0,
                authorized: false,
                logout_calls: 0,
                logout_error: false,
                resend_calls: 0,
                is_authorized_error: false,
                last_phone: None,
                last_sign_in_hash: None,
                dialogs: Vec::new(),
                dialogs_error: None,
                dialogs_calls: 0,
                audio_page: TelegramAudioPage {
                    tracks: Vec::new(),
                    next_offset_id: None,
                },
                audio_topic_pages: Vec::new(),
                audio_error: None,
                audio_calls: 0,
                last_audio_call: None,
                forum_topics: Vec::new(),
                forum_topics_error: None,
                forum_topics_calls: 0,
                last_forum_topics_peer: None,
                manifest_page: TelegramManifestPage::default(),
                manifest_error: None,
                manifest_calls: 0,
                last_manifest_call: None,
                manifest_document: None,
                manifest_infos: std::collections::HashMap::new(),
                manifest_infos_error: None,
                delete_error: None,
                deleted_batches: Vec::new(),
            })),
        }
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, FakeServerState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub(super) fn set_password(&self, password: &str, hint: Option<&str>) {
        let mut state = self.lock();
        state.password = Some(password.to_string());
        state.password_hint = hint.map(str::to_string);
    }

    pub(super) fn set_next_code(&self, code: &str) {
        self.lock().next_valid_code = Some(code.to_string());
    }

    pub(super) fn set_avatar_error(&self, value: bool) {
        self.lock().avatar_error = value;
    }

    pub(super) fn set_profile_fetch_error(&self, value: bool) {
        self.lock().profile_fetch_error = value;
    }

    pub(super) fn set_send_code_error(&self, error: TelegramError) {
        self.lock().send_code_error = Some(error);
    }

    pub(super) fn set_sign_in_error(&self, error: TelegramError) {
        self.lock().sign_in_error = Some(error);
    }

    pub(super) fn set_logout_error(&self, value: bool) {
        self.lock().logout_error = value;
    }

    pub(super) fn set_is_authorized_error(&self, value: bool) {
        self.lock().is_authorized_error = value;
    }
}

pub(super) struct FakeClient {
    pub(super) server: FakeServer,
    _session: Arc<FileSession>,
}

impl LoginClient for FakeClient {
    type PasswordToken = FakeToken;

    fn request_code<'a>(
        &'a self,
        phone: &'a str,
    ) -> BoxFut<'a, Result<SentCodeInfo, TelegramError>> {
        let server = self.server.clone();
        let phone = phone.to_string();
        Box::pin(async move {
            let mut state = server.lock();
            if let Some(err) = state.send_code_error.take() {
                return Err(err);
            }
            state.last_phone = Some(phone);
            state.hash_counter += 1;
            state.current_hash = format!("hash-{}", state.hash_counter);
            Ok(SentCodeInfo {
                phone_code_hash: state.current_hash.clone(),
                code_type: "sms".to_string(),
                code_length: 5,
                timeout_secs: 60,
                next_code_type: Some("sms".to_string()),
                email_pattern: None,
            })
        })
    }

    fn resend_code<'a>(
        &'a self,
        _phone: &'a str,
        phone_code_hash: &'a str,
    ) -> BoxFut<'a, Result<SentCodeInfo, TelegramError>> {
        let server = self.server.clone();
        let phone_code_hash = phone_code_hash.to_string();
        Box::pin(async move {
            let mut state = server.lock();
            if let Some(err) = state.resend_error.take() {
                return Err(err);
            }
            state.resend_calls += 1;
            if phone_code_hash != state.current_hash {
                return Err(TelegramError::RestartRequired);
            }
            state.hash_counter += 1;
            state.current_hash = format!("hash-{}", state.hash_counter);
            state.code_expired = false;
            if let Some(next_code) = state.next_valid_code.take() {
                state.valid_code = next_code;
            }
            Ok(SentCodeInfo {
                phone_code_hash: state.current_hash.clone(),
                code_type: "call".to_string(),
                code_length: 5,
                timeout_secs: 30,
                next_code_type: Some("sms".to_string()),
                email_pattern: None,
            })
        })
    }

    fn sign_in<'a>(
        &'a self,
        _phone: &'a str,
        phone_code_hash: &'a str,
        code: &'a str,
    ) -> BoxFut<'a, Result<AuthOutcome<Self::PasswordToken>, TelegramError>> {
        let server = self.server.clone();
        let phone_code_hash = phone_code_hash.to_string();
        let code = code.to_string();
        Box::pin(async move {
            let mut state = server.lock();
            state.last_sign_in_hash = Some(phone_code_hash.clone());
            if let Some(err) = state.sign_in_error.take() {
                return Err(err);
            }
            if phone_code_hash != state.current_hash {
                return Err(TelegramError::RestartRequired);
            }
            if state.code_expired {
                return Err(TelegramError::CodeExpired);
            }
            if code != state.valid_code {
                return Err(TelegramError::InvalidCode);
            }
            if state.password.is_some() {
                state.token_version += 1;
                return Ok(AuthOutcome::PasswordRequired {
                    hint: state.password_hint.clone(),
                    token: FakeToken(state.token_version),
                });
            }
            state.authorized = true;
            Ok(AuthOutcome::Connected {
                profile: state.profile.clone(),
            })
        })
    }

    fn check_password<'a>(
        &'a self,
        token: &'a mut Option<Self::PasswordToken>,
        password: &'a str,
    ) -> BoxFut<'a, Result<PasswordOutcome, TelegramError>> {
        let server = self.server.clone();
        let password = password.to_string();
        Box::pin(async move {
            let mut state = server.lock();
            let Some(current) = token.take() else {
                return Err(TelegramError::RestartRequired);
            };
            if let Some(err) = state.password_check_error.take() {
                *token = Some(current);
                return Err(err);
            }
            let Some(expected) = state.password.clone() else {
                return Err(TelegramError::RestartRequired);
            };
            if current.0 != state.token_version {
                return Err(TelegramError::RestartRequired);
            }
            if password != expected {
                state.token_version += 1;
                *token = Some(FakeToken(state.token_version));
                return Ok(PasswordOutcome::InvalidPassword {
                    hint: state.password_hint.clone(),
                });
            }
            state.authorized = true;
            Ok(PasswordOutcome::Connected {
                profile: state.profile.clone(),
            })
        })
    }

    fn fetch_profile<'a>(&'a self) -> BoxFut<'a, Result<FetchedProfile, TelegramError>> {
        let server = self.server.clone();
        Box::pin(async move {
            let state = server.lock();
            if state.profile_fetch_error {
                return Err(TelegramError::Network);
            }
            Ok(FetchedProfile {
                basic: state.profile.clone(),
                avatar_bytes: if state.avatar_error {
                    None
                } else {
                    state.avatar.clone()
                },
            })
        })
    }

    fn is_authorized(&self) -> BoxFut<'_, Result<bool, TelegramError>> {
        let server = self.server.clone();
        Box::pin(async move {
            let state = server.lock();
            if state.is_authorized_error {
                return Err(TelegramError::Network);
            }
            Ok(state.authorized)
        })
    }

    fn server_logout(&self) -> BoxFut<'_, Result<(), TelegramError>> {
        let server = self.server.clone();
        Box::pin(async move {
            let mut state = server.lock();
            state.logout_calls += 1;
            if state.logout_error {
                return Err(TelegramError::Network);
            }
            state.authorized = false;
            Ok(())
        })
    }

    fn list_dialogs(&self) -> BoxFut<'_, Result<Vec<DialogEntry>, TelegramError>> {
        let server = self.server.clone();
        Box::pin(async move {
            let mut state = server.lock();
            state.dialogs_calls += 1;
            if let Some(err) = state.dialogs_error.take() {
                return Err(err);
            }
            Ok(state.dialogs.clone())
        })
    }

    fn list_forum_topics<'a>(
        &'a self,
        peer_id: &'a str,
    ) -> BoxFut<'a, Result<Vec<TelegramForumTopic>, TelegramError>> {
        let server = self.server.clone();
        let peer_id = peer_id.to_string();
        Box::pin(async move {
            let mut state = server.lock();
            state.forum_topics_calls += 1;
            state.last_forum_topics_peer = Some(peer_id);
            if let Some(err) = state.forum_topics_error.take() {
                return Err(err);
            }
            Ok(state.forum_topics.clone())
        })
    }

    fn fetch_audio_page<'a>(
        &'a self,
        peer_id: &'a str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
        topic_id: Option<i32>,
    ) -> BoxFut<'a, Result<TelegramAudioPage, TelegramError>> {
        let server = self.server.clone();
        let peer_id = peer_id.to_string();
        Box::pin(async move {
            let mut state = server.lock();
            state.audio_calls += 1;
            state.last_audio_call = Some((peer_id, offset_id, min_id, topic_id));
            if let Some(err) = state.audio_error.take() {
                return Err(err);
            }
            if let Some((_, page)) = state
                .audio_topic_pages
                .iter()
                .find(|(topic, _)| *topic == topic_id)
            {
                return Ok(page.clone());
            }
            Ok(state.audio_page.clone())
        })
    }

    fn fetch_manifest_page<'a>(
        &'a self,
        peer_id: &'a str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
        topic_id: Option<i32>,
    ) -> BoxFut<'a, Result<TelegramManifestPage, TelegramError>> {
        let server = self.server.clone();
        let peer_id = peer_id.to_string();
        Box::pin(async move {
            let mut state = server.lock();
            state.manifest_calls += 1;
            state.last_manifest_call = Some((peer_id, offset_id, min_id, topic_id));
            if let Some(err) = state.manifest_error.take() {
                return Err(err);
            }
            Ok(state.manifest_page.clone())
        })
    }

    fn read_manifest_document<'a>(
        &'a self,
        _peer_id: &'a str,
        _message_id: i32,
    ) -> BoxFut<'a, Result<ResolvedManifestDocument, ManifestOperationError>> {
        let server = self.server.clone();
        Box::pin(async move {
            let state = server.lock();
            match state.manifest_document.clone() {
                Some(result) => result,
                None => Err(ManifestOperationError::manifest(
                    "manifest_not_found",
                    "no scripted manifest document",
                )),
            }
        })
    }

    fn fetch_message_infos<'a>(
        &'a self,
        _peer_id: &'a str,
        message_ids: &'a [i32],
    ) -> BoxFut<
        'a,
        Result<std::collections::HashMap<i32, ManifestPartMessageInfo>, ManifestOperationError>,
    > {
        let server = self.server.clone();
        let ids = message_ids.to_vec();
        Box::pin(async move {
            let state = server.lock();
            if let Some(error) = state.manifest_infos_error.clone() {
                return Err(error);
            }
            let mut out = std::collections::HashMap::new();
            for id in ids {
                if let Some(info) = state.manifest_infos.get(&id) {
                    out.insert(id, info.clone());
                }
            }
            Ok(out)
        })
    }

    fn delete_messages_batch<'a>(
        &'a self,
        _peer_id: &'a str,
        message_ids: &'a [i32],
    ) -> BoxFut<'a, Result<(), ManifestOperationError>> {
        let server = self.server.clone();
        let ids = message_ids.to_vec();
        Box::pin(async move {
            let mut state = server.lock();
            if let Some(error) = state.delete_error.clone() {
                return Err(error);
            }
            state.deleted_batches.push(ids.clone());
            for id in ids {
                state.manifest_infos.remove(&id);
            }
            Ok(())
        })
    }
}

pub(super) struct FakeFactory {
    pub(super) server: FakeServer,
}

impl ClientFactory for FakeFactory {
    type Client = FakeClient;

    fn create(
        &self,
        _config: &TelegramConfig,
        session: Arc<FileSession>,
    ) -> Result<Self::Client, TelegramError> {
        Ok(FakeClient {
            server: self.server.clone(),
            _session: session,
        })
    }
}

pub(super) fn enabled_config() -> TelegramConfig {
    // Tests must run with Telegram enabled even when the build has no real
    // credentials.
    TelegramConfig::test_enabled()
}

pub(super) fn temp_root(tag: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "drplay_telegram_{}_{}_{}",
        std::process::id(),
        tag,
        Uuid::new_v4()
    ));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("temp root");
    root
}

pub(super) fn make_service(
    tag: &str,
    config: TelegramConfig,
    server: &FakeServer,
) -> (TelegramService<FakeFactory>, PathBuf) {
    let root = temp_root(tag);
    let service = TelegramService::new(
        config,
        root.clone(),
        FakeFactory {
            server: server.clone(),
        },
    );
    (service, root)
}

pub(super) fn expect_connected(result: TelegramSignInResult) -> TelegramProfile {
    match result {
        TelegramSignInResult::Connected { profile } => profile,
        TelegramSignInResult::PasswordRequired { .. } => panic!("expected connected result"),
    }
}

pub(super) async fn login_service(service: &TelegramService<FakeFactory>) {
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();
}
