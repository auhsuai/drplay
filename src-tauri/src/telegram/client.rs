use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use grammers_client::client::PasswordToken;
use grammers_client::peer::Peer;
use grammers_client::sender::{ConnectionParams, NoRetries};
use grammers_client::session::types::PeerId;
use grammers_client::session::Session as _;
use grammers_client::tl;
use grammers_client::{Client, InvocationError, SenderPool, SignInError};

use super::config::TelegramConfig;
use super::error::TelegramError;
use super::storage::FileSession;
use super::types::{
    build_full_name, BasicProfile, DialogEntry, DialogPeerKind, FetchedProfile, SentCodeInfo,
    TelegramAudioPage, TelegramAudioTrack,
};

const MAX_AVATAR_BYTES: usize = 5 * 1024 * 1024;
const AUDIO_PAGE_LIMIT: i32 = 100;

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

    fn fetch_audio_page<'a>(
        &'a self,
        peer_id: &'a str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
    ) -> BoxFut<'a, Result<TelegramAudioPage, TelegramError>>;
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
}

impl LoginClient for GrammersClient {
    type PasswordToken = PasswordToken;

    fn request_code<'a>(
        &'a self,
        phone: &'a str,
    ) -> BoxFut<'a, Result<SentCodeInfo, TelegramError>> {
        let phone = phone.to_string();
        Box::pin(async move {
            let request = tl::functions::auth::SendCode {
                phone_number: phone,
                api_id: self.api_id,
                api_hash: self.api_hash.clone(),
                settings: tl::types::CodeSettings {
                    allow_flashcall: false,
                    current_number: false,
                    allow_app_hash: false,
                    allow_missed_call: false,
                    allow_firebase: false,
                    logout_tokens: None,
                    token: None,
                    app_sandbox: None,
                    unknown_number: false,
                }
                .into(),
            };
            match self.invoke_with_migration(&request).await {
                Ok(tl::enums::auth::SentCode::Code(sent_code)) => {
                    Ok(parse_sent_code(sent_code))
                }
                Ok(tl::enums::auth::SentCode::Success(_)) => Err(TelegramError::ServerError),
                Ok(tl::enums::auth::SentCode::PaymentRequired(_)) => {
                    Err(TelegramError::SignUpRequired)
                }
                Err(err) => Err(map_invocation_error(err)),
            }
        })
    }

    fn resend_code<'a>(
        &'a self,
        phone: &'a str,
        phone_code_hash: &'a str,
    ) -> BoxFut<'a, Result<SentCodeInfo, TelegramError>> {
        let phone = phone.to_string();
        let phone_code_hash = phone_code_hash.to_string();
        Box::pin(async move {
            let request = tl::functions::auth::ResendCode {
                phone_number: phone,
                phone_code_hash,
                reason: None,
            };
            match self.invoke_with_migration(&request).await {
                Ok(tl::enums::auth::SentCode::Code(sent_code)) => {
                    Ok(parse_sent_code(sent_code))
                }
                Ok(tl::enums::auth::SentCode::Success(_)) => Err(TelegramError::ServerError),
                Ok(tl::enums::auth::SentCode::PaymentRequired(_)) => {
                    Err(TelegramError::SignUpRequired)
                }
                Err(err) => Err(map_invocation_error(err)),
            }
        })
    }

    fn sign_in<'a>(
        &'a self,
        phone: &'a str,
        phone_code_hash: &'a str,
        code: &'a str,
    ) -> BoxFut<'a, Result<AuthOutcome<Self::PasswordToken>, TelegramError>> {
        let phone = phone.to_string();
        let phone_code_hash = phone_code_hash.to_string();
        let code = code.to_string();
        Box::pin(async move {
            let request = tl::functions::auth::SignIn {
                phone_number: phone,
                phone_code_hash,
                phone_code: Some(code),
                email_verification: None,
            };
            match self.invoke_with_migration(&request).await {
                Ok(tl::enums::auth::Authorization::Authorization(auth)) => {
                    let profile = basic_profile_from_raw_user(&auth.user);
                    let peer_info = grammers_client::session::types::PeerInfo::from(&auth.user);
                    if let Err(err) = self.session.cache_peer(peer_info).await {
                        log::warn!("[telegram] caching self peer failed: {err}");
                    }
                    if let Err(err) = self.session.save_now() {
                        log::warn!("[telegram] saving session after sign-in failed: {err}");
                    }
                    Ok(AuthOutcome::Connected { profile })
                }
                Ok(tl::enums::auth::Authorization::SignUpRequired(_)) => {
                    Err(TelegramError::SignUpRequired)
                }
                Err(InvocationError::Rpc(ref rpc)) if rpc.name == "SESSION_PASSWORD_NEEDED" => {
                    let token = self.fetch_password_token().await?;
                    let hint = token.hint().map(str::to_string);
                    Ok(AuthOutcome::PasswordRequired { hint, token })
                }
                Err(err) => Err(map_invocation_error(err)),
            }
        })
    }

    fn check_password<'a>(
        &'a self,
        token: &'a mut Option<Self::PasswordToken>,
        password: &'a str,
    ) -> BoxFut<'a, Result<PasswordOutcome, TelegramError>> {
        Box::pin(async move {
            let current = match token.take() {
                Some(current) => current,
                None => self.fetch_password_token().await?,
            };
            match self.client.check_password(current, password).await {
                Ok(user) => Ok(PasswordOutcome::Connected {
                    profile: basic_profile_from_client_user(&user)?,
                }),
                Err(SignInError::InvalidPassword(new_token)) => {
                    let hint = new_token.hint().map(str::to_string);
                    *token = Some(new_token);
                    Ok(PasswordOutcome::InvalidPassword { hint })
                }
                Err(SignInError::Other(err))
                    if err.is("SRP_ID_INVALID") || err.is("SRP_PASSWORD_CHANGED") =>
                {
                    // Telegram rotated the SRP parameters: fetch fresh password
                    // information and retry once (per SRP contract).
                    let fresh = self.fetch_password_token().await?;
                    match self.client.check_password(fresh, password).await {
                        Ok(user) => Ok(PasswordOutcome::Connected {
                            profile: basic_profile_from_client_user(&user)?,
                        }),
                        Err(SignInError::InvalidPassword(new_token)) => {
                            let hint = new_token.hint().map(str::to_string);
                            *token = Some(new_token);
                            Ok(PasswordOutcome::InvalidPassword { hint })
                        }
                        Err(SignInError::Other(err)) => Err(map_invocation_error(err)),
                        Err(other) => Err(map_sign_in_error(other)),
                    }
                }
                Err(SignInError::Other(err)) => Err(map_invocation_error(err)),
                Err(other) => Err(map_sign_in_error(other)),
            }
        })
    }

    fn fetch_profile<'a>(&'a self) -> BoxFut<'a, Result<FetchedProfile, TelegramError>> {
        Box::pin(async move {
            let user = self.client.get_me().await.map_err(map_invocation_error)?;
            let basic = basic_profile_from_client_user(&user)?;
            let avatar_bytes = match self.download_avatar().await {
                Ok(bytes) => bytes,
                Err(err) => {
                    log::warn!("[telegram] avatar download failed: {err}");
                    None
                }
            };
            Ok(FetchedProfile {
                basic,
                avatar_bytes,
            })
        })
    }

    fn is_authorized(&self) -> BoxFut<'_, Result<bool, TelegramError>> {
        Box::pin(async move {
            self.client
                .is_authorized()
                .await
                .map_err(map_invocation_error)
        })
    }

    fn server_logout(&self) -> BoxFut<'_, Result<(), TelegramError>> {
        Box::pin(async move {
            self.client
                .sign_out()
                .await
                .map(|_| ())
                .map_err(map_invocation_error)
        })
    }

    fn list_dialogs(&self) -> BoxFut<'_, Result<Vec<DialogEntry>, TelegramError>> {
        Box::pin(async move {
            let mut dialogs = self.client.iter_dialogs();
            let mut entries = Vec::new();
            while let Some(dialog) = dialogs.next().await.map_err(map_invocation_error)? {
                let Some(peer_id) = dialog.peer_id().bot_api_dialog_id() else {
                    continue;
                };
                let kind = match dialog.peer() {
                    Peer::User(_) => DialogPeerKind::User,
                    Peer::Channel(_) => DialogPeerKind::Channel,
                    Peer::Group(_) | Peer::Community(_) => DialogPeerKind::Group,
                };
                entries.push(DialogEntry {
                    peer_id: peer_id.to_string(),
                    title: dialog.peer().name().unwrap_or_default().to_string(),
                    kind,
                    username: dialog
                        .peer()
                        .username()
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .map(str::to_string),
                });
            }
            Ok(entries)
        })
    }

    fn fetch_audio_page<'a>(
        &'a self,
        peer_id: &'a str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
    ) -> BoxFut<'a, Result<TelegramAudioPage, TelegramError>> {
        let peer_id = peer_id.to_string();
        Box::pin(async move {
            let peer = parse_peer_id(&peer_id).ok_or_else(|| {
                log::warn!("[telegram] audio page requested with invalid peer id");
                TelegramError::ServerError
            })?;
            let peer_ref = match self.session.peer_ref(peer).await {
                Ok(Some(peer_ref)) => peer_ref,
                Ok(None) => {
                    // Access hashes are cached in session.json when dialogs are listed.
                    log::warn!("[telegram] audio page requested for uncached peer");
                    return Err(TelegramError::ServerError);
                }
                Err(err) => {
                    log::warn!("[telegram] session peer lookup failed: {err}");
                    return Err(TelegramError::IoError);
                }
            };
            let request = build_audio_search_request(
                tl::enums::InputPeer::from(&peer_ref),
                offset_id,
                min_id,
            );
            let response = self
                .client
                .invoke(&request)
                .await
                .map_err(map_invocation_error)?;
            Ok(audio_page_from_response(response, &peer_id, min_id))
        })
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

fn parse_sent_code(sent_code: tl::types::auth::SentCode) -> SentCodeInfo {
    use tl::enums::auth::SentCodeType;
    let (code_type, code_length, email_pattern) = match sent_code.r#type {
        SentCodeType::App(info) => ("app", info.length, None),
        SentCodeType::Sms(info) => ("sms", info.length, None),
        SentCodeType::Call(info) => ("call", info.length, None),
        SentCodeType::EmailCode(info) => ("email", info.length, Some(info.email_pattern)),
        SentCodeType::FlashCall(_) => ("unknown", 0, None),
        SentCodeType::MissedCall(info) => ("unknown", info.length, None),
        SentCodeType::SetUpEmailRequired(_) => ("unknown", 0, None),
        SentCodeType::FragmentSms(info) => ("unknown", info.length, None),
        SentCodeType::FirebaseSms(info) => ("unknown", info.length, None),
        SentCodeType::SmsWord(_) => ("unknown", 0, None),
        SentCodeType::SmsPhrase(_) => ("unknown", 0, None),
    };
    SentCodeInfo {
        phone_code_hash: sent_code.phone_code_hash,
        code_type: code_type.to_string(),
        code_length,
        timeout_secs: sent_code.timeout.unwrap_or(0),
        next_code_type: sent_code.next_type.map(map_code_type),
        email_pattern,
    }
}

pub(crate) fn parse_peer_id(raw: &str) -> Option<PeerId> {
    raw.parse::<i64>()
        .ok()
        .and_then(PeerId::from_bot_api_dialog_id)
}

pub(crate) fn build_audio_search_request(
    peer: tl::enums::InputPeer,
    offset_id: Option<i32>,
    min_id: Option<i32>,
) -> tl::functions::messages::Search {
    tl::functions::messages::Search {
        peer,
        q: String::new(),
        from_id: None,
        saved_peer_id: None,
        saved_reaction: None,
        top_msg_id: None,
        filter: tl::enums::MessagesFilter::InputMessagesFilterMusic,
        min_date: 0,
        max_date: 0,
        offset_id: offset_id.unwrap_or(0),
        add_offset: 0,
        limit: AUDIO_PAGE_LIMIT,
        max_id: 0,
        min_id: min_id.unwrap_or(0),
        hash: 0,
    }
}

pub(crate) fn audio_page_from_response(
    response: tl::enums::messages::Messages,
    peer_id: &str,
    min_id: Option<i32>,
) -> TelegramAudioPage {
    let raw = match response {
        tl::enums::messages::Messages::Messages(m) => m.messages,
        tl::enums::messages::Messages::Slice(m) => m.messages,
        tl::enums::messages::Messages::ChannelMessages(m) => m.messages,
        tl::enums::messages::Messages::NotModified(_) => Vec::new(),
    };
    audio_page_from_messages(&raw, peer_id, min_id)
}

pub(crate) fn audio_page_from_messages(
    raw: &[tl::enums::Message],
    peer_id: &str,
    min_id: Option<i32>,
) -> TelegramAudioPage {
    let tracks = raw
        .iter()
        .filter_map(|message| extract_audio_track(message, peer_id, min_id))
        .collect();
    // Next cursor is based on every raw message returned, not just audio ones.
    let next_offset_id = if raw.len() == AUDIO_PAGE_LIMIT as usize {
        let last_id = raw[raw.len() - 1].id();
        if last_id > min_id.unwrap_or(0) {
            Some(last_id)
        } else {
            None
        }
    } else {
        None
    };
    TelegramAudioPage {
        tracks,
        next_offset_id,
    }
}

fn extract_audio_track(
    message: &tl::enums::Message,
    peer_id: &str,
    min_id: Option<i32>,
) -> Option<TelegramAudioTrack> {
    let tl::enums::Message::Message(message) = message else {
        return None;
    };
    if min_id.is_some_and(|min_id| message.id <= min_id) {
        return None;
    }
    let Some(tl::enums::MessageMedia::Document(media)) = message.media.as_ref() else {
        return None;
    };
    let Some(tl::enums::Document::Document(document)) = media.document.as_ref() else {
        return None;
    };
    let mut audio = None;
    let mut file_name = String::new();
    for attribute in &document.attributes {
        match attribute {
            tl::enums::DocumentAttribute::Audio(value) => audio = Some(value),
            tl::enums::DocumentAttribute::Filename(value) if file_name.is_empty() => {
                file_name = value.file_name.clone();
            }
            _ => {}
        }
    }
    let audio = audio?;
    let audio_title = audio.title.as_deref().unwrap_or_default().trim();
    let title = if audio_title.is_empty() {
        file_name.trim().to_string()
    } else {
        audio_title.to_string()
    };
    Some(TelegramAudioTrack {
        peer_id: peer_id.to_string(),
        message_id: message.id,
        title,
        performer: audio.performer.clone().unwrap_or_default(),
        duration_secs: u32::try_from(audio.duration).unwrap_or(0),
        file_name,
        file_size: u64::try_from(document.size).unwrap_or(0),
    })
}

fn map_code_type(code_type: tl::enums::auth::CodeType) -> String {
    use tl::enums::auth::CodeType;
    match code_type {
        CodeType::Sms => "sms".to_string(),
        CodeType::Call => "call".to_string(),
        CodeType::FlashCall => "flash_call".to_string(),
        CodeType::MissedCall => "missed_call".to_string(),
        CodeType::FragmentSms => "fragment_sms".to_string(),
    }
}

fn map_invocation_error(err: InvocationError) -> TelegramError {
    match err {
        InvocationError::Rpc(rpc) => match rpc.name.as_str() {
            "PHONE_CODE_INVALID" | "PHONE_CODE_EMPTY" => TelegramError::InvalidCode,
            "PHONE_CODE_EXPIRED" => TelegramError::CodeExpired,
            "PHONE_NUMBER_INVALID" => TelegramError::InvalidPhone,
            "AUTH_RESTART" => TelegramError::RestartRequired,
            "PHONE_NUMBER_UNOCCUPIED" => TelegramError::SignUpRequired,
            "SIGN_IN_FAILED" => TelegramError::ServerError,
            "FLOOD_WAIT" => TelegramError::FloodWait {
                retry_after_secs: rpc.value.unwrap_or(0) as u64,
            },
            "FLOOD_PREMIUM_WAIT" => TelegramError::PremiumFloodWait {
                retry_after_secs: rpc.value.unwrap_or(0) as u64,
            },
            "FILE_MIGRATE" => TelegramError::FileMigrate {
                dc_id: rpc.value.unwrap_or(0) as i32,
            },
            "FILE_REFERENCE_EXPIRED" => TelegramError::FileReferenceExpired,
            "FILE_REFERENCE_INVALID" => TelegramError::FileReferenceInvalid,
            _ => {
                log::warn!(
                    "[telegram] unexpected rpc error code={} name={}",
                    rpc.code,
                    rpc.name
                );
                TelegramError::ServerError
            }
        },
        InvocationError::Session(_)
        | InvocationError::Io(_)
        | InvocationError::Deserialize(_)
        | InvocationError::Transport(_)
        | InvocationError::Dropped(_)
        | InvocationError::InvalidDc
        | InvocationError::Authentication(_) => TelegramError::Network,
    }
}

fn map_sign_in_error(err: SignInError) -> TelegramError {
    match err {
        SignInError::SignUpRequired => TelegramError::SignUpRequired,
        SignInError::InvalidCode => TelegramError::InvalidCode,
        SignInError::PasswordRequired(_) | SignInError::InvalidPassword(_) => {
            TelegramError::PasswordInvalid { hint: None }
        }
        SignInError::Other(err) => map_invocation_error(err),
    }
}

fn basic_profile_from_client_user(
    user: &grammers_client::peer::User,
) -> Result<BasicProfile, TelegramError> {
    let id = user.id().bare_id().ok_or(TelegramError::ServerError)?;
    let first_name = user
        .first_name()
        .filter(|name| !name.is_empty())
        .map(str::to_string);
    let last_name = user.last_name().map(str::to_string);
    Ok(BasicProfile {
        id,
        full_name: build_full_name(first_name.as_deref(), last_name.as_deref()),
        first_name,
        last_name,
        username: user.username().map(str::to_string),
    })
}

fn basic_profile_from_raw_user(user: &tl::enums::User) -> BasicProfile {
    match user {
        tl::enums::User::User(user) => {
            let first_name = user
                .first_name
                .clone()
                .filter(|name| !name.is_empty());
            let last_name = user.last_name.clone().filter(|name| !name.is_empty());
            let username = user.username.clone().filter(|name| !name.is_empty());
            BasicProfile {
                id: user.id,
                full_name: build_full_name(first_name.as_deref(), last_name.as_deref()),
                first_name,
                last_name,
                username,
            }
        }
        tl::enums::User::Empty(user) => BasicProfile {
            id: user.id,
            first_name: None,
            last_name: None,
            full_name: String::new(),
            username: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sent_code_types_map_to_frontend_contract() {
        let make = |code_type: tl::enums::auth::SentCodeType| tl::types::auth::SentCode {
            r#type: code_type,
            phone_code_hash: "hash".into(),
            next_type: Some(tl::enums::auth::CodeType::Sms),
            timeout: Some(60),
        };

        let app = parse_sent_code(make(tl::types::auth::SentCodeTypeApp { length: 5 }.into()));
        assert_eq!(app.code_type, "app");
        assert_eq!(app.code_length, 5);
        assert_eq!(app.timeout_secs, 60);
        assert_eq!(app.next_code_type.as_deref(), Some("sms"));
        assert_eq!(app.phone_code_hash, "hash");

        let email = parse_sent_code(make(
            tl::types::auth::SentCodeTypeEmailCode {
                apple_signin_allowed: false,
                google_signin_allowed: false,
                email_pattern: "a***@example.com".into(),
                length: 6,
                reset_available_period: None,
                reset_pending_date: None,
            }
            .into(),
        ));
        assert_eq!(email.code_type, "email");
        assert_eq!(email.code_length, 6);
        assert_eq!(email.email_pattern.as_deref(), Some("a***@example.com"));

        let unknown = parse_sent_code(make(
            tl::types::auth::SentCodeTypeFirebaseSms {
                nonce: None,
                play_integrity_project_id: None,
                play_integrity_nonce: None,
                receipt: None,
                push_timeout: None,
                length: 5,
            }
            .into(),
        ));
        assert_eq!(unknown.code_type, "unknown");
        assert_eq!(unknown.code_length, 5);
        assert!(unknown.email_pattern.is_none());
    }

    #[test]
    fn rpc_errors_map_to_contract_codes() {
        let rpc = |name: &str, value: Option<u32>| {
            InvocationError::Rpc(grammers_client::sender::RpcError {
                code: 400,
                name: name.to_string(),
                value,
                caused_by: None,
            })
        };
        assert_eq!(
            map_invocation_error(rpc("PHONE_CODE_INVALID", None)),
            TelegramError::InvalidCode
        );
        assert_eq!(
            map_invocation_error(rpc("PHONE_CODE_EMPTY", None)),
            TelegramError::InvalidCode
        );
        assert_eq!(
            map_invocation_error(rpc("PHONE_CODE_EXPIRED", None)),
            TelegramError::CodeExpired
        );
        assert_eq!(
            map_invocation_error(rpc("PHONE_NUMBER_INVALID", None)),
            TelegramError::InvalidPhone
        );
        assert_eq!(
            map_invocation_error(rpc("AUTH_RESTART", None)),
            TelegramError::RestartRequired
        );
        assert_eq!(
            map_invocation_error(rpc("PHONE_NUMBER_UNOCCUPIED", None)),
            TelegramError::SignUpRequired
        );
        assert_eq!(
            map_invocation_error(rpc("SIGN_IN_FAILED", None)),
            TelegramError::ServerError
        );
        assert_eq!(
            map_invocation_error(rpc("FLOOD_WAIT", Some(17))),
            TelegramError::FloodWait { retry_after_secs: 17 }
        );
        assert_eq!(
            map_invocation_error(rpc("FLOOD_PREMIUM_WAIT", Some(30))),
            TelegramError::PremiumFloodWait { retry_after_secs: 30 }
        );
        assert_eq!(
            map_invocation_error(rpc("FILE_MIGRATE", Some(4))),
            TelegramError::FileMigrate { dc_id: 4 }
        );
        assert_eq!(
            map_invocation_error(rpc("FILE_REFERENCE_EXPIRED", None)),
            TelegramError::FileReferenceExpired
        );
        assert_eq!(
            map_invocation_error(rpc("FILE_REFERENCE_INVALID", None)),
            TelegramError::FileReferenceInvalid
        );
        assert_eq!(
            map_invocation_error(InvocationError::Dropped("x")),
            TelegramError::Network
        );
    }

    fn document_media(
        attributes: Vec<tl::enums::DocumentAttribute>,
        size: i64,
    ) -> tl::enums::MessageMedia {
        tl::enums::MessageMedia::Document(tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: false,
            round: false,
            voice: false,
            document: Some(tl::enums::Document::Document(tl::types::Document {
                id: 1,
                access_hash: 2,
                file_reference: Vec::new(),
                date: 0,
                mime_type: "audio/mpeg".to_string(),
                size,
                thumbs: None,
                video_thumbs: None,
                dc_id: 2,
                attributes,
            })),
            alt_documents: None,
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
        })
    }

    fn audio_media(
        title: Option<&str>,
        performer: Option<&str>,
        duration: i32,
        file_name: Option<&str>,
        size: i64,
    ) -> tl::enums::MessageMedia {
        let mut attributes = vec![tl::enums::DocumentAttribute::Audio(
            tl::types::DocumentAttributeAudio {
                voice: false,
                duration,
                title: title.map(str::to_string),
                performer: performer.map(str::to_string),
                waveform: None,
            },
        )];
        if let Some(file_name) = file_name {
            attributes.push(tl::enums::DocumentAttribute::Filename(
                tl::types::DocumentAttributeFilename {
                    file_name: file_name.to_string(),
                },
            ));
        }
        document_media(attributes, size)
    }

    fn raw_message(id: i32, media: Option<tl::enums::MessageMedia>) -> tl::enums::Message {
        tl::enums::Message::Message(tl::types::Message {
            out: false,
            mentioned: false,
            media_unread: false,
            silent: false,
            post: false,
            from_scheduled: false,
            legacy: false,
            edit_hide: false,
            pinned: false,
            noforwards: false,
            invert_media: false,
            offline: false,
            video_processing_pending: false,
            paid_suggested_post_stars: false,
            paid_suggested_post_ton: false,
            id,
            from_id: None,
            from_boosts_applied: None,
            from_rank: None,
            peer_id: tl::enums::Peer::Channel(tl::types::PeerChannel {
                channel_id: 1234567890,
            }),
            saved_peer_id: None,
            fwd_from: None,
            via_bot_id: None,
            via_business_bot_id: None,
            guestchat_via_from: None,
            reply_to: None,
            date: 0,
            message: String::new(),
            media,
            reply_markup: None,
            entities: None,
            views: None,
            forwards: None,
            replies: None,
            edit_date: None,
            post_author: None,
            grouped_id: None,
            reactions: None,
            restriction_reason: None,
            ttl_period: None,
            quick_reply_shortcut_id: None,
            effect: None,
            factcheck: None,
            report_delivery_until_date: None,
            paid_message_stars: None,
            suggested_post: None,
            schedule_repeat_period: None,
            summary_from_language: None,
            rich_message: None,
        })
    }

    fn messages_response(messages: Vec<tl::enums::Message>) -> tl::enums::messages::Messages {
        tl::enums::messages::Messages::Messages(tl::types::messages::Messages {
            messages,
            topics: Vec::new(),
            chats: Vec::new(),
            users: Vec::new(),
        })
    }

    #[test]
    fn audio_search_request_uses_music_filter_and_forwarded_cursors() {
        let peer = tl::enums::InputPeer::Chat(tl::types::InputPeerChat { chat_id: 42 });
        let request = build_audio_search_request(peer.clone(), Some(900), Some(500));
        assert_eq!(request.peer, peer);
        assert!(request.q.is_empty());
        assert_eq!(
            request.filter,
            tl::enums::MessagesFilter::InputMessagesFilterMusic
        );
        assert_eq!(request.limit, 100);
        assert_eq!(request.offset_id, 900);
        assert_eq!(request.min_id, 500);
        assert_eq!(request.max_id, 0);
        assert_eq!(request.add_offset, 0);
        assert_eq!(request.hash, 0);
        assert!(request.from_id.is_none());

        let defaults = build_audio_search_request(peer, None, None);
        assert_eq!(defaults.offset_id, 0);
        assert_eq!(defaults.min_id, 0);
    }

    #[test]
    fn audio_metadata_extracted_and_title_falls_back_to_file_name() {
        let peer = "-1001234567890";
        let full = raw_message(
            501,
            Some(audio_media(
                Some("Song"),
                Some("Artist"),
                215,
                Some("song.mp3"),
                4_200_000,
            )),
        );
        let fallback = raw_message(
            500,
            Some(audio_media(None, None, 42, Some("track.flac"), 1234)),
        );
        let empty_title = raw_message(
            499,
            Some(audio_media(Some(""), None, 1, Some("empty.mp3"), 10)),
        );
        let no_audio = raw_message(
            498,
            Some(document_media(
                vec![tl::enums::DocumentAttribute::Filename(
                    tl::types::DocumentAttributeFilename {
                        file_name: "notes.pdf".to_string(),
                    },
                )],
                999,
            )),
        );
        let no_media = raw_message(497, None);
        let empty_media = raw_message(496, Some(tl::enums::MessageMedia::Empty));

        let page = audio_page_from_response(
            messages_response(vec![
                full,
                fallback,
                empty_title,
                no_audio,
                no_media,
                empty_media,
            ]),
            peer,
            None,
        );
        assert_eq!(page.tracks.len(), 3);
        assert_eq!(
            page.tracks[0],
            TelegramAudioTrack {
                peer_id: peer.to_string(),
                message_id: 501,
                title: "Song".to_string(),
                performer: "Artist".to_string(),
                duration_secs: 215,
                file_name: "song.mp3".to_string(),
                file_size: 4_200_000,
            }
        );
        assert_eq!(page.tracks[1].title, "track.flac");
        assert_eq!(page.tracks[1].performer, "");
        assert_eq!(page.tracks[1].duration_secs, 42);
        assert_eq!(page.tracks[1].file_name, "track.flac");
        assert_eq!(page.tracks[1].file_size, 1234);
        assert_eq!(page.tracks[2].title, "empty.mp3");
        assert_eq!(page.next_offset_id, None);
    }

    #[test]
    fn audio_page_next_offset_uses_raw_messages_not_filtered_tracks() {
        let peer = "-1001234567890";
        let mut raw: Vec<_> = (0..99).map(|i| raw_message(1000 - i, None)).collect();
        // Last raw message is non-audio but still drives the cursor.
        raw.push(raw_message(901, None));
        assert_eq!(raw.len(), 100);
        let page = audio_page_from_messages(&raw, peer, None);
        assert!(page.tracks.is_empty());
        assert_eq!(page.next_offset_id, Some(901));

        let short: Vec<_> = (0..99).map(|i| raw_message(1000 - i, None)).collect();
        assert_eq!(
            audio_page_from_messages(&short, peer, None).next_offset_id,
            None
        );

        // Never return a cursor that could fetch messages older than min_id.
        assert_eq!(
            audio_page_from_messages(&raw, peer, Some(1500)).next_offset_id,
            None
        );

        let mut with_last_audio = (1..100)
            .map(|i| raw_message(1000 - i, None))
            .collect::<Vec<_>>();
        with_last_audio.push(raw_message(
            100,
            Some(audio_media(Some("Last"), Some("A"), 5, Some("last.mp3"), 1)),
        ));
        assert_eq!(with_last_audio.len(), 100);
        let page = audio_page_from_messages(&with_last_audio, peer, None);
        assert_eq!(page.tracks.len(), 1);
        assert_eq!(page.tracks[0].message_id, 100);
        assert_eq!(page.next_offset_id, Some(100));
    }

    #[test]
    fn incremental_min_id_excludes_older_messages_defensively() {
        let peer = "-1001234567890";
        let raw = vec![
            raw_message(
                600,
                Some(audio_media(Some("New"), None, 10, Some("new.mp3"), 10)),
            ),
            raw_message(
                500,
                Some(audio_media(Some("Old"), None, 10, Some("old.mp3"), 10)),
            ),
        ];
        let page = audio_page_from_messages(&raw, peer, Some(550));
        assert_eq!(page.tracks.len(), 1);
        assert_eq!(page.tracks[0].message_id, 600);
    }

    #[test]
    fn audio_page_handles_all_message_response_variants() {
        let peer = "-1001234567890";
        let track = raw_message(
            10,
            Some(audio_media(Some("Song"), Some("A"), 5, Some("s.mp3"), 99)),
        );
        let slice = tl::enums::messages::Messages::Slice(tl::types::messages::MessagesSlice {
            inexact: false,
            count: 1,
            next_rate: None,
            offset_id_offset: None,
            search_flood: None,
            messages: vec![track.clone()],
            topics: Vec::new(),
            chats: Vec::new(),
            users: Vec::new(),
        });
        let channel_messages =
            tl::enums::messages::Messages::ChannelMessages(tl::types::messages::ChannelMessages {
                inexact: false,
                pts: 1,
                count: 1,
                offset_id_offset: None,
                messages: vec![track.clone()],
                topics: Vec::new(),
                chats: Vec::new(),
                users: Vec::new(),
            });
        let not_modified =
            tl::enums::messages::Messages::NotModified(tl::types::messages::MessagesNotModified {
                count: 1,
            });
        for response in [slice, channel_messages] {
            let page = audio_page_from_response(response, peer, None);
            assert_eq!(page.tracks.len(), 1);
            assert_eq!(page.tracks[0].message_id, 10);
        }
        let page = audio_page_from_response(not_modified, peer, None);
        assert!(page.tracks.is_empty());
        assert_eq!(page.next_offset_id, None);
    }

    #[test]
    fn peer_id_roundtrips_as_decimal_string() {
        for peer in [
            PeerId::channel(1234567890).unwrap(),
            PeerId::chat(42).unwrap(),
        ] {
            let raw = peer.bot_api_dialog_id().unwrap().to_string();
            assert_eq!(parse_peer_id(&raw), Some(peer));
        }
        assert_eq!(parse_peer_id("not-a-number"), None);
        assert_eq!(parse_peer_id("0"), None);
        assert_eq!(parse_peer_id("99999999999999999999999"), None);
    }
}
