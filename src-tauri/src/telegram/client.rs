use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use grammers_client::client::PasswordToken;
use grammers_client::session::types::PeerId;
use grammers_client::session::Session as _;
use grammers_client::tl;
use grammers_client::{Client, InvocationError, SenderPool, SignInError};

use super::config::TelegramConfig;
use super::error::TelegramError;
use super::storage::FileSession;
use super::types::{
    build_full_name, BasicProfile, FetchedProfile, SentCodeInfo,
};

const MAX_AVATAR_BYTES: usize = 5 * 1024 * 1024;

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
        let SenderPool {
            runner,
            handle,
            updates: _updates,
        } = SenderPool::new(Arc::clone(&session), config.api_id());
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
            map_invocation_error(InvocationError::Dropped("x")),
            TelegramError::Network
        );
    }
}
