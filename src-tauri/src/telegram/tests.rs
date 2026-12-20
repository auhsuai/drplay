use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use uuid::Uuid;

use super::client::{AuthOutcome, BoxFut, ClientFactory, LoginClient, PasswordOutcome};
use super::config::TelegramConfig;
use super::error::{TelegramError, TelegramErrorPayload};
use super::service::TelegramService;
use super::storage::FileSession;
use super::types::{
    BasicProfile, DialogEntry, DialogPeerKind, FetchedProfile, SentCodeInfo, TelegramAudioPage,
    TelegramAudioTrack, TelegramChat, TelegramCodeRequestResult, TelegramForumTopic,
    TelegramProfile, TelegramSignInResult, TelegramStatus,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FakeToken(u32);

type LastAudioCall = (String, Option<i32>, Option<i32>, Option<i32>);

struct FakeServerState {
    profile: BasicProfile,
    avatar: Option<Vec<u8>>,
    avatar_error: bool,
    profile_fetch_error: bool,
    valid_code: String,
    next_valid_code: Option<String>,
    code_expired: bool,
    current_hash: String,
    hash_counter: u32,
    send_code_error: Option<TelegramError>,
    resend_error: Option<TelegramError>,
    sign_in_error: Option<TelegramError>,
    password_check_error: Option<TelegramError>,
    password: Option<String>,
    password_hint: Option<String>,
    token_version: u32,
    authorized: bool,
    logout_calls: u32,
    logout_error: bool,
    resend_calls: u32,
    is_authorized_error: bool,
    last_phone: Option<String>,
    last_sign_in_hash: Option<String>,
    dialogs: Vec<DialogEntry>,
    dialogs_error: Option<TelegramError>,
    dialogs_calls: u32,
    audio_page: TelegramAudioPage,
    audio_topic_pages: Vec<(Option<i32>, TelegramAudioPage)>,
    audio_error: Option<TelegramError>,
    audio_calls: u32,
    last_audio_call: Option<LastAudioCall>,
    forum_topics: Vec<TelegramForumTopic>,
    forum_topics_error: Option<TelegramError>,
    forum_topics_calls: u32,
    last_forum_topics_peer: Option<String>,
}

#[derive(Clone)]
struct FakeServer {
    state: Arc<Mutex<FakeServerState>>,
}

impl FakeServer {
    fn new() -> Self {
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
            })),
        }
    }

    fn lock(&self) -> MutexGuard<'_, FakeServerState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn set_password(&self, password: &str, hint: Option<&str>) {
        let mut state = self.lock();
        state.password = Some(password.to_string());
        state.password_hint = hint.map(str::to_string);
    }

    fn set_next_code(&self, code: &str) {
        self.lock().next_valid_code = Some(code.to_string());
    }

    fn set_avatar_error(&self, value: bool) {
        self.lock().avatar_error = value;
    }

    fn set_profile_fetch_error(&self, value: bool) {
        self.lock().profile_fetch_error = value;
    }

    fn set_send_code_error(&self, error: TelegramError) {
        self.lock().send_code_error = Some(error);
    }

    fn set_sign_in_error(&self, error: TelegramError) {
        self.lock().sign_in_error = Some(error);
    }

    fn set_logout_error(&self, value: bool) {
        self.lock().logout_error = value;
    }

    fn set_is_authorized_error(&self, value: bool) {
        self.lock().is_authorized_error = value;
    }
}

struct FakeClient {
    server: FakeServer,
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
}

struct FakeFactory {
    server: FakeServer,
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

fn enabled_config() -> TelegramConfig {
    // Tests must run with Telegram enabled even when the build has no real
    // credentials.
    TelegramConfig::test_enabled()
}

fn temp_root(tag: &str) -> PathBuf {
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

fn make_service(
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

fn expect_connected(result: TelegramSignInResult) -> TelegramProfile {
    match result {
        TelegramSignInResult::Connected { profile } => profile,
        TelegramSignInResult::PasswordRequired { .. } => panic!("expected connected result"),
    }
}

#[tokio::test]
async fn phone_code_two_factor_reaches_connected() {
    let server = FakeServer::new();
    server.set_password("s3cret", Some("pet"));
    let (service, root) = make_service("full_login", enabled_config(), &server);

    let status = service.status();
    assert!(status.available);
    assert!(!status.connected);
    assert!(status.profile.is_none());

    let requested = service.request_code("+1 234-567-8901").await.unwrap();
    assert!(!requested.flow_id.is_empty());
    assert_eq!(requested.code_type, "sms");
    assert_eq!(requested.code_length, 5);
    assert_eq!(requested.timeout_secs, 60);
    assert_eq!(requested.next_code_type.as_deref(), Some("sms"));
    assert!(requested.email_pattern.is_none());
    assert_eq!(server.lock().last_phone.as_deref(), Some("+12345678901"));

    let step = service.sign_in(&requested.flow_id, "12345").await.unwrap();
    match step {
        TelegramSignInResult::PasswordRequired { hint } => {
            assert_eq!(hint.as_deref(), Some("pet"));
        }
        _ => panic!("expected password_required"),
    }

    let profile = expect_connected(
        service
            .check_password(&requested.flow_id, "s3cret")
            .await
            .unwrap(),
    );
    assert_eq!(profile.id, 42);
    assert_eq!(profile.first_name.as_deref(), Some("Ada"));
    assert_eq!(profile.last_name.as_deref(), Some("Lovelace"));
    assert_eq!(profile.full_name, "Ada Lovelace");
    assert_eq!(profile.username.as_deref(), Some("ada"));
    assert_eq!(
        profile.avatar_data_url.as_deref(),
        Some("data:image/jpeg;base64,/9j/2Q==")
    );

    let status = service.status();
    assert!(status.available);
    assert!(status.connected);
    assert_eq!(status.profile, Some(profile));
    assert!(root.join("session.json").exists());
    assert!(root.join("profile.json").exists());
    assert!(root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn wrong_code_then_correct_code_succeeds() {
    let server = FakeServer::new();
    let (service, root) = make_service("wrong_code", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let err = service
        .sign_in(&requested.flow_id, "00000")
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::InvalidCode);
    assert_eq!(TelegramErrorPayload::from(err).code, "invalid_code");

    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap(),
    );
    assert_eq!(profile.full_name, "Ada Lovelace");
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn expired_code_and_resend_update_metadata_and_hash() {
    let server = FakeServer::new();
    server.set_next_code("22222");
    let (service, root) = make_service("resend", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    server.lock().code_expired = true;

    let err = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::CodeExpired);

    let resent = service.resend_code(&requested.flow_id).await.unwrap();
    assert_eq!(resent.flow_id, requested.flow_id);
    assert_eq!(resent.code_type, "call");
    assert_eq!(resent.timeout_secs, 30);
    assert_eq!(server.lock().resend_calls, 1);
    assert_eq!(server.lock().last_sign_in_hash.as_deref(), Some("hash-1"));

    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "22222")
            .await
            .unwrap(),
    );
    assert_eq!(profile.id, 42);
    assert_eq!(server.lock().last_sign_in_hash.as_deref(), Some("hash-2"));
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn wrong_two_factor_password_then_correct_succeeds() {
    let server = FakeServer::new();
    server.set_password("right", Some("hint"));
    let (service, root) = make_service("two_factor_retry", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();

    let err = service
        .check_password(&requested.flow_id, "wrong")
        .await
        .unwrap_err();
    assert_eq!(
        err,
        TelegramError::PasswordInvalid {
            hint: Some("hint".to_string())
        }
    );
    let payload = TelegramErrorPayload::from(err);
    assert_eq!(payload.code, "password_invalid");
    assert_eq!(payload.hint.as_deref(), Some("hint"));
    assert_eq!(server.lock().token_version, 2);

    let profile = expect_connected(
        service
            .check_password(&requested.flow_id, "right")
            .await
            .unwrap(),
    );
    assert_eq!(profile.id, 42);
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn flood_wait_reports_retry_after_seconds() {
    let server = FakeServer::new();
    server.set_send_code_error(TelegramError::FloodWait {
        retry_after_secs: 17,
    });
    let (service, root) = make_service("flood_send", enabled_config(), &server);
    let err = service.request_code("+12345678901").await.unwrap_err();
    assert_eq!(err, TelegramError::FloodWait { retry_after_secs: 17 });
    let json = serde_json::to_string(&TelegramErrorPayload::from(err)).unwrap();
    assert_eq!(json, r#"{"code":"flood_wait","retryAfterSecs":17}"#);

    let requested = service.request_code("+12345678901").await.unwrap();
    server.set_sign_in_error(TelegramError::FloodWait {
        retry_after_secs: 9,
    });
    let err = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::FloodWait { retry_after_secs: 9 });
    // Pending flow survives a flood wait so the user can retry the same code.
    let _ = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap();
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn network_error_maps_to_network() {
    let server = FakeServer::new();
    server.set_send_code_error(TelegramError::Network);
    let (service, root) = make_service("network", enabled_config(), &server);
    let err = service.request_code("+12345678901").await.unwrap_err();
    assert_eq!(err, TelegramError::Network);

    let requested = service.request_code("+12345678901").await.unwrap();
    server.set_sign_in_error(TelegramError::Network);
    let err = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::Network);
    assert!(!service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn invalid_phone_is_rejected_before_network() {
    let server = FakeServer::new();
    let (service, root) = make_service("invalid_phone", enabled_config(), &server);
    for bad in [
        "",
        "1234567890",
        "+12",
        "+1234567890123456",
        "+12345abc",
        "++123456789",
        "+123-45 6",
    ] {
        let err = service.request_code(bad).await.unwrap_err();
        assert_eq!(err, TelegramError::InvalidPhone, "input {bad:?}");
        assert_eq!(TelegramErrorPayload::from(err).code, "invalid_phone");
    }
    assert!(server.lock().last_phone.is_none());
    let _ = service.request_code("+12345678901").await.unwrap();
    assert_eq!(server.lock().last_phone.as_deref(), Some("+12345678901"));
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn missing_config_is_gracefully_unavailable() {
    let server = FakeServer::new();
    let (service, root) = make_service("not_configured", TelegramConfig::disabled(), &server);
    let status = service.status();
    assert_eq!(
        status,
        TelegramStatus {
            available: false,
            connected: false,
            profile: None
        }
    );
    let err = service.request_code("+12345678901").await.unwrap_err();
    assert_eq!(err, TelegramError::NotConfigured);
    assert_eq!(
        serde_json::to_string(&TelegramErrorPayload::from(err)).unwrap(),
        r#"{"code":"not_configured"}"#
    );
    assert_eq!(
        service.resend_code("flow").await.unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(
        service.sign_in("flow", "12345").await.unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(
        service.check_password("flow", "pw").await.unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(service.refresh_profile().await, status);
    assert_eq!(service.logout().await, status);
    service.cancel_login("flow").await;
    assert_eq!(server.lock().logout_calls, 0);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn logout_calls_server_and_clears_local_files() {
    let server = FakeServer::new();
    let (service, root) = make_service("logout", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();
    assert!(root.join("session.json").exists());
    assert!(root.join("profile.json").exists());
    assert!(root.join("avatar.bin").exists());

    let status = service.logout().await;
    assert_eq!(server.lock().logout_calls, 1);
    assert_eq!(
        status,
        TelegramStatus {
            available: true,
            connected: false,
            profile: None
        }
    );
    assert!(!root.join("session.json").exists());
    assert!(!root.join("profile.json").exists());
    assert!(!root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn logout_clears_local_even_when_server_logout_fails() {
    let server = FakeServer::new();
    let (service, root) = make_service("logout_fail", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();
    server.set_logout_error(true);

    let status = service.logout().await;
    assert_eq!(server.lock().logout_calls, 1);
    assert!(!status.connected);
    assert!(status.profile.is_none());
    assert!(!root.join("session.json").exists());
    assert!(!root.join("profile.json").exists());
    assert!(!root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn restart_restores_session_and_cached_profile() {
    let server = FakeServer::new();
    let (service, root) = make_service("restart", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap(),
    );
    drop(service);

    let restored = TelegramService::new(
        enabled_config(),
        root.clone(),
        FakeFactory {
            server: server.clone(),
        },
    );
    let status = restored.status();
    assert!(status.available);
    assert!(status.connected);
    assert_eq!(status.profile, Some(profile));
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn avatar_failure_does_not_block_login() {
    let server = FakeServer::new();
    server.set_avatar_error(true);
    let (service, root) = make_service("avatar_fail", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap(),
    );
    assert_eq!(profile.full_name, "Ada Lovelace");
    assert!(profile.avatar_data_url.is_none());
    assert!(service.status().connected);
    assert!(!root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn profile_fetch_failure_still_completes_login_with_basic_profile() {
    let server = FakeServer::new();
    server.set_profile_fetch_error(true);
    let (service, root) = make_service("profile_fail", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap(),
    );
    assert_eq!(profile.id, 42);
    assert_eq!(profile.full_name, "Ada Lovelace");
    assert!(profile.avatar_data_url.is_none());
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn wrong_flow_id_requires_restart() {
    let server = FakeServer::new();
    let (service, root) = make_service("wrong_flow", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    assert_eq!(
        service.resend_code("wrong-flow").await.unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .sign_in("wrong-flow", "12345")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .check_password("wrong-flow", "pw")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .check_password(&requested.flow_id, "pw")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    // The real flow is still alive after rejected foreign flow ids.
    let _ = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap();
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cancel_login_drops_pending_flow() {
    let server = FakeServer::new();
    let (service, root) = make_service("cancel", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    service.cancel_login("other").await;
    service.cancel_login(&requested.flow_id).await;
    assert_eq!(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn new_request_replaces_previous_pending_flow() {
    let server = FakeServer::new();
    let (service, root) = make_service("replace_flow", enabled_config(), &server);
    let first = service.request_code("+12345678901").await.unwrap();
    let second = service.request_code("+12345678902").await.unwrap();
    assert_ne!(first.flow_id, second.flow_id);
    assert_eq!(
        service
            .sign_in(&first.flow_id, "12345")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(server.lock().last_phone.as_deref(), Some("+12345678902"));
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn refresh_profile_updates_cache_and_keeps_status_on_network_error() {
    let server = FakeServer::new();
    let (service, root) = make_service("refresh", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();

    server.lock().profile.first_name = Some("Grace".to_string());
    server.lock().profile.full_name = "Grace Hopper".to_string();
    server.lock().authorized = true;
    let status = service.refresh_profile().await;
    assert!(status.connected);
    assert_eq!(
        status.profile.as_ref().map(|p| p.full_name.as_str()),
        Some("Grace Hopper")
    );

    server.set_is_authorized_error(true);
    let status = service.refresh_profile().await;
    assert!(status.connected);
    assert_eq!(
        status.profile.as_ref().map(|p| p.full_name.as_str()),
        Some("Grace Hopper")
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn refresh_profile_clears_session_when_server_says_unauthorized() {
    let server = FakeServer::new();
    let (service, root) = make_service("refresh_unauth", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();
    server.lock().authorized = false;

    let status = service.refresh_profile().await;
    assert!(!status.connected);
    assert!(status.profile.is_none());
    assert!(!root.join("session.json").exists());
    assert!(!root.join("profile.json").exists());
    assert!(!root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn corrupt_session_file_does_not_crash_startup() {
    let server = FakeServer::new();
    let root = temp_root("corrupt_startup");
    std::fs::write(root.join("session.json"), b"{ broken").unwrap();
    let service = TelegramService::new(
        enabled_config(),
        root.clone(),
        FakeFactory {
            server: server.clone(),
        },
    );
    let status = service.status();
    assert!(status.available);
    assert!(!status.connected);
    assert!(status.profile.is_none());
    // A fresh login still works after a corrupt session file.
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap();
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

async fn login_service(service: &TelegramService<FakeFactory>) {
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();
}

#[tokio::test]
async fn list_joined_chats_filters_users_and_maps_channels_and_groups() {
    let server = FakeServer::new();
    let (service, root) = make_service("list_chats", enabled_config(), &server);
    login_service(&service).await;
    server.lock().dialogs = vec![
        DialogEntry {
            peer_id: "777".to_string(),
            title: "Some Bot".to_string(),
            kind: DialogPeerKind::User,
            username: Some("bot".to_string()),
            forum: false,
        },
        DialogEntry {
            peer_id: "-1001234567890".to_string(),
            title: "Music Channel".to_string(),
            kind: DialogPeerKind::Channel,
            username: Some(" music_ch ".to_string()),
            forum: false,
        },
        DialogEntry {
            peer_id: "-1009876543210".to_string(),
            title: "Megagroup Chat".to_string(),
            kind: DialogPeerKind::Group,
            username: None,
            forum: false,
        },
        DialogEntry {
            peer_id: "-42".to_string(),
            title: "   ".to_string(),
            kind: DialogPeerKind::Group,
            username: Some("  ".to_string()),
            forum: false,
        },
        DialogEntry {
            peer_id: "-1001111111111".to_string(),
            title: "Tiệm Nhạc Nhỏ DSD".to_string(),
            kind: DialogPeerKind::Group,
            username: None,
            forum: true,
        },
    ];

    let chats = service.list_joined_chats().await.unwrap();
    assert_eq!(chats.len(), 4);
    assert_eq!(chats[0].peer_id, "-1001234567890");
    assert_eq!(chats[0].title, "Music Channel");
    assert_eq!(chats[0].kind, "channel");
    assert_eq!(chats[0].username.as_deref(), Some("music_ch"));
    assert!(!chats[0].forum);
    assert_eq!(chats[1].peer_id, "-1009876543210");
    assert_eq!(chats[1].title, "Megagroup Chat");
    assert_eq!(chats[1].kind, "group");
    assert_eq!(chats[1].username, None);
    assert!(!chats[1].forum);
    assert_eq!(chats[2].peer_id, "-42");
    assert_eq!(chats[2].kind, "group");
    assert_eq!(chats[2].username, None);
    assert!(!chats[2].forum);
    assert!(!chats[2].title.trim().is_empty());
    assert_eq!(chats[3].peer_id, "-1001111111111");
    assert_eq!(chats[3].kind, "group");
    assert!(chats[3].forum);
    assert!(chats.iter().all(|chat| chat.peer_id != "777"));
    assert_eq!(server.lock().dialogs_calls, 1);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn forum_chat_flag_and_forum_topic_dtos_serialize_camel_case() {
    let chat = TelegramChat {
        peer_id: "-1001111111111".to_string(),
        title: "Tiệm Nhạc Nhỏ DSD".to_string(),
        kind: "group".to_string(),
        username: None,
        forum: true,
    };
    let chat_json = serde_json::to_value(&chat).unwrap();
    assert_eq!(chat_json["forum"], true);
    assert_eq!(chat_json["peerId"], "-1001111111111");
    assert!(chat_json.get("peer_id").is_none());

    let topic = TelegramForumTopic {
        id: 2,
        title: "NHẠC TẾT".to_string(),
        icon_color: 16766590,
        icon_emoji_id: Some("5343456789012345678".to_string()),
        closed: true,
        hidden: true,
    };
    let topic_json = serde_json::to_value(&topic).unwrap();
    assert_eq!(topic_json["id"], 2);
    assert_eq!(topic_json["title"], "NHẠC TẾT");
    assert_eq!(topic_json["iconColor"], 16766590);
    assert_eq!(topic_json["iconEmojiId"], "5343456789012345678");
    assert_eq!(topic_json["closed"], true);
    assert_eq!(topic_json["hidden"], true);
    assert!(topic_json.get("icon_color").is_none());
    assert!(topic_json.get("icon_emoji_id").is_none());
}

#[tokio::test]
async fn list_forum_topics_forwards_peer_returns_topics_and_maps_flood_wait() {
    let server = FakeServer::new();
    let (service, root) = make_service("forum_topics", enabled_config(), &server);
    login_service(&service).await;
    server.lock().forum_topics = vec![
        TelegramForumTopic {
            id: 1,
            title: "General".to_string(),
            icon_color: 7322096,
            icon_emoji_id: None,
            closed: false,
            hidden: false,
        },
        TelegramForumTopic {
            id: 2,
            title: "NHẠC TẾT".to_string(),
            icon_color: 16766590,
            icon_emoji_id: Some("5343456789012345678".to_string()),
            closed: true,
            hidden: true,
        },
    ];

    let topics = service.list_forum_topics("-1001111111111").await.unwrap();
    assert_eq!(topics.len(), 2);
    assert_eq!(topics[0].title, "General");
    assert_eq!(topics[1].title, "NHẠC TẾT");
    assert_eq!(
        topics[1].icon_emoji_id.as_deref(),
        Some("5343456789012345678")
    );
    assert!(topics[1].closed);
    assert!(topics[1].hidden);
    assert_eq!(
        server.lock().last_forum_topics_peer.as_deref(),
        Some("-1001111111111")
    );

    server.lock().forum_topics_error = Some(TelegramError::FloodWait {
        retry_after_secs: 23,
    });
    let err = service
        .list_forum_topics("-1001111111111")
        .await
        .unwrap_err();
    assert_eq!(
        err,
        TelegramError::FloodWait {
            retry_after_secs: 23
        }
    );
    let payload = TelegramErrorPayload::from(err);
    assert_eq!(payload.code, "flood_wait");
    assert_eq!(payload.retry_after_secs, Some(23));
    assert_eq!(
        serde_json::to_string(&payload).unwrap(),
        r#"{"code":"flood_wait","retryAfterSecs":23}"#
    );
    assert_eq!(server.lock().forum_topics_calls, 2);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn fetch_audio_page_forwards_cursor_and_returns_page() {
    let server = FakeServer::new();
    let (service, root) = make_service("audio_page", enabled_config(), &server);
    login_service(&service).await;
    let track = TelegramAudioTrack {
        peer_id: "-1001234567890".to_string(),
        message_id: 501,
        title: "Song".to_string(),
        performer: "Artist".to_string(),
        duration_secs: 215,
        file_name: "song.mp3".to_string(),
        file_size: 4_200_000,
        topic_id: None,
        modified_time: 1_700_000_000,
    };
    server.lock().audio_page = TelegramAudioPage {
        tracks: vec![track.clone()],
        next_offset_id: Some(555),
    };

    let page = service
        .fetch_audio_page("-1001234567890", Some(900), None, None)
        .await
        .unwrap();
    assert_eq!(page.tracks, vec![track]);
    assert_eq!(page.next_offset_id, Some(555));
    assert_eq!(
        server.lock().last_audio_call,
        Some(("-1001234567890".to_string(), Some(900), None, None))
    );

    let _ = service
        .fetch_audio_page("-1001234567890", None, Some(500), None)
        .await
        .unwrap();
    assert_eq!(
        server.lock().last_audio_call,
        Some(("-1001234567890".to_string(), None, Some(500), None))
    );
    let _ = std::fs::remove_dir_all(&root);
}

fn test_track(
    peer_id: &str,
    message_id: i32,
    title: &str,
    topic_id: Option<i32>,
) -> TelegramAudioTrack {
    TelegramAudioTrack {
        peer_id: peer_id.to_string(),
        message_id,
        title: title.to_string(),
        performer: "Artist".to_string(),
        duration_secs: 120,
        file_name: format!("{message_id}.mp3"),
        file_size: 1_000,
        topic_id,
        modified_time: 1_700_000_000,
    }
}

#[tokio::test]
async fn per_topic_audio_scan_isolates_topics_and_passes_topic_id() {
    let server = FakeServer::new();
    let (service, root) = make_service("audio_topics", enabled_config(), &server);
    login_service(&service).await;
    let peer = "-1001111111111";
    let general_track = test_track(peer, 101, "General Song", Some(1));
    let tet_track = test_track(peer, 201, "Nhạc Tết Song", Some(2));
    let flat_track = test_track(peer, 301, "Flat Song", None);
    server.lock().audio_topic_pages = vec![
        (
            Some(1),
            TelegramAudioPage {
                tracks: vec![general_track.clone()],
                next_offset_id: Some(101),
            },
        ),
        (
            Some(2),
            TelegramAudioPage {
                tracks: vec![tet_track.clone()],
                next_offset_id: Some(201),
            },
        ),
        (
            None,
            TelegramAudioPage {
                tracks: vec![flat_track.clone()],
                next_offset_id: None,
            },
        ),
    ];

    // General topic (id 1) and a named topic return distinct tracks.
    let general = service
        .fetch_audio_page(peer, Some(900), None, Some(1))
        .await
        .unwrap();
    assert_eq!(general.tracks, vec![general_track.clone()]);
    assert_eq!(general.next_offset_id, Some(101));
    assert_eq!(
        server.lock().last_audio_call,
        Some((peer.to_string(), Some(900), None, Some(1)))
    );

    let tet = service
        .fetch_audio_page(peer, None, None, Some(2))
        .await
        .unwrap();
    assert_eq!(tet.tracks, vec![tet_track.clone()]);
    assert_eq!(tet.next_offset_id, Some(201));
    assert_eq!(
        server.lock().last_audio_call,
        Some((peer.to_string(), None, None, Some(2)))
    );
    assert_ne!(general.tracks[0].message_id, tet.tracks[0].message_id);

    // Non-forum / flat scan keeps topic_id absent.
    let flat = service
        .fetch_audio_page(peer, None, None, None)
        .await
        .unwrap();
    assert_eq!(flat.tracks, vec![flat_track]);
    assert_eq!(
        server.lock().last_audio_call,
        Some((peer.to_string(), None, None, None))
    );
    assert_eq!(flat.tracks[0].topic_id, None);

    let json = serde_json::to_value(&general).unwrap();
    assert_eq!(json["tracks"][0]["topicId"], 1);
    let json = serde_json::to_value(&tet).unwrap();
    assert_eq!(json["tracks"][0]["topicId"], 2);
    let json = serde_json::to_value(&flat).unwrap();
    assert!(json["tracks"][0]["topicId"].is_null());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn channel_commands_return_flood_wait_without_retry() {
    let server = FakeServer::new();
    let (service, root) = make_service("channel_flood", enabled_config(), &server);
    login_service(&service).await;

    server.lock().dialogs_error = Some(TelegramError::FloodWait {
        retry_after_secs: 17,
    });
    let err = service.list_joined_chats().await.unwrap_err();
    assert_eq!(
        err,
        TelegramError::FloodWait {
            retry_after_secs: 17
        }
    );
    let payload = TelegramErrorPayload::from(err);
    assert_eq!(payload.code, "flood_wait");
    assert_eq!(payload.retry_after_secs, Some(17));
    assert_eq!(
        serde_json::to_string(&payload).unwrap(),
        r#"{"code":"flood_wait","retryAfterSecs":17}"#
    );
    assert_eq!(server.lock().dialogs_calls, 1);

    server.lock().audio_error = Some(TelegramError::FloodWait {
        retry_after_secs: 9,
    });
    let err = service
        .fetch_audio_page("-1001234567890", Some(900), None, None)
        .await
        .unwrap_err();
    assert_eq!(
        err,
        TelegramError::FloodWait {
            retry_after_secs: 9
        }
    );
    let payload = TelegramErrorPayload::from(err);
    assert_eq!(payload.code, "flood_wait");
    assert_eq!(payload.retry_after_secs, Some(9));
    assert_eq!(server.lock().audio_calls, 1);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn channel_commands_require_connected_session() {
    let server = FakeServer::new();
    let (service, root) = make_service("channel_signed_out", enabled_config(), &server);
    let err = service.list_joined_chats().await.unwrap_err();
    assert_eq!(err, TelegramError::RestartRequired);
    assert_eq!(
        serde_json::to_string(&TelegramErrorPayload::from(err)).unwrap(),
        r#"{"code":"restart_required"}"#
    );
    let err = service
        .fetch_audio_page("-1001234567890", None, None, None)
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::RestartRequired);
    assert_eq!(server.lock().dialogs_calls, 0);
    assert_eq!(server.lock().audio_calls, 0);
    assert_eq!(
        service
            .list_forum_topics("-1001234567890")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(server.lock().forum_topics_calls, 0);

    login_service(&service).await;
    let _ = service.logout().await;
    assert_eq!(
        service.list_joined_chats().await.unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .fetch_audio_page("-1001234567890", None, None, None)
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .list_forum_topics("-1001234567890")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );

    let (disabled, disabled_root) = make_service(
        "channel_not_configured",
        TelegramConfig::disabled(),
        &server,
    );
    assert_eq!(
        disabled.list_joined_chats().await.unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(
        disabled
            .fetch_audio_page("-1001234567890", None, None, None)
            .await
            .unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(
        disabled
            .list_forum_topics("-1001234567890")
            .await
            .unwrap_err(),
        TelegramError::NotConfigured
    );
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&disabled_root);
}

#[test]
fn channel_wire_types_serialize_camel_case_with_string_peer_id() {
    let page = TelegramAudioPage {
        tracks: vec![TelegramAudioTrack {
            peer_id: "-1001234567890123".to_string(),
            message_id: 501,
            title: "Song".to_string(),
            performer: "Artist".to_string(),
            duration_secs: 215,
            file_name: "song.mp3".to_string(),
            file_size: 4_200_000,
            topic_id: Some(7),
            modified_time: 1_700_000_500,
        }],
        next_offset_id: Some(555),
    };
    let json = serde_json::to_value(&page).unwrap();
    assert_eq!(json["nextOffsetId"], 555);
    let track = &json["tracks"][0];
    assert_eq!(track["peerId"], "-1001234567890123");
    assert!(track["peerId"].is_string());
    assert_eq!(track["messageId"], 501);
    assert_eq!(track["title"], "Song");
    assert_eq!(track["performer"], "Artist");
    assert_eq!(track["durationSecs"], 215);
    assert_eq!(track["fileName"], "song.mp3");
    assert_eq!(track["fileSize"], 4_200_000);
    assert_eq!(track["topicId"], 7);
    assert_eq!(track["modifiedTime"], 1_700_000_500);
    assert!(track.get("peer_id").is_none());
    assert!(track.get("message_id").is_none());
    assert!(track.get("duration_secs").is_none());
    assert!(track.get("file_name").is_none());
    assert!(track.get("file_size").is_none());
    assert!(track.get("topic_id").is_none());
    assert!(track.get("modified_time").is_none());

    let empty = serde_json::to_string(&TelegramAudioPage {
        tracks: Vec::new(),
        next_offset_id: None,
    })
    .unwrap();
    assert_eq!(empty, r#"{"tracks":[],"nextOffsetId":null}"#);
}

#[test]
fn code_request_result_serializes_camel_case() {
    let result = TelegramCodeRequestResult {
        flow_id: "f".to_string(),
        code_type: "email".to_string(),
        code_length: 6,
        timeout_secs: 45,
        next_code_type: Some("sms".to_string()),
        email_pattern: Some("a***@b.c".to_string()),
    };
    let json = serde_json::to_value(&result).unwrap();
    assert_eq!(json["flowId"], "f");
    assert_eq!(json["codeType"], "email");
    assert_eq!(json["codeLength"], 6);
    assert_eq!(json["timeoutSecs"], 45);
    assert_eq!(json["nextCodeType"], "sms");
    assert_eq!(json["emailPattern"], "a***@b.c");
    assert!(json.get("phoneCodeHash").is_none());
}
