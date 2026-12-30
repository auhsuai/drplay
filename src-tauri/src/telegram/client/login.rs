use grammers_client::client::PasswordToken;
use grammers_client::peer::Peer;
use grammers_client::session::Session as _;
use grammers_client::tl;
use grammers_client::{InvocationError, SignInError};

use crate::telegram::error::TelegramError;
use super::forum::{
    build_forum_topics_request, collect_forum_topics, forum_topics_page_from_response,
    peer_is_forum,
};
use super::tracks::{audio_page_from_response, build_audio_search_request};
use crate::telegram::types::{
    build_full_name, BasicProfile, DialogEntry, DialogPeerKind, FetchedProfile, SentCodeInfo,
    TelegramAudioPage, TelegramForumTopic,
};
use super::{
    AuthOutcome, BoxFut, GrammersClient, LoginClient, PasswordOutcome, FORUM_TOPICS_PAGE_LIMIT,
};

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
                    forum: peer_is_forum(dialog.peer()),
                });
            }
            Ok(entries)
        })
    }

    fn list_forum_topics<'a>(
        &'a self,
        peer_id: &'a str,
    ) -> BoxFut<'a, Result<Vec<TelegramForumTopic>, TelegramError>> {
        let peer_id = peer_id.to_string();
        Box::pin(async move {
            let input_peer = self.resolve_input_peer(&peer_id, "forum topics").await?;
            let client = &self.client;
            collect_forum_topics(move |offset| {
                let peer = input_peer.clone();
                async move {
                    let request = build_forum_topics_request(peer, offset, FORUM_TOPICS_PAGE_LIMIT);
                    let response = client
                        .invoke(&request)
                        .await
                        .map_err(map_invocation_error)?;
                    Ok(forum_topics_page_from_response(response))
                }
            })
            .await
        })
    }

    fn fetch_audio_page<'a>(
        &'a self,
        peer_id: &'a str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
        topic_id: Option<i32>,
    ) -> BoxFut<'a, Result<TelegramAudioPage, TelegramError>> {
        let peer_id = peer_id.to_string();
        Box::pin(async move {
            let input_peer = self.resolve_input_peer(&peer_id, "audio page").await?;
            let request = build_audio_search_request(input_peer, offset_id, min_id, topic_id);
            let response = self
                .client
                .invoke(&request)
                .await
                .map_err(map_invocation_error)?;
            Ok(audio_page_from_response(
                response, &peer_id, min_id, topic_id,
            ))
        })
    }

    fn fetch_manifest_page<'a>(
        &'a self,
        peer_id: &'a str,
        offset_id: Option<i32>,
        min_id: Option<i32>,
        topic_id: Option<i32>,
    ) -> BoxFut<'a, Result<crate::telegram::library::TelegramManifestPage, TelegramError>> {
        Box::pin(async move {
            super::manifests::fetch_manifest_page(
                self, peer_id, offset_id, min_id, topic_id,
            )
            .await
        })
    }

    fn read_manifest_document<'a>(
        &'a self,
        peer_id: &'a str,
        message_id: i32,
    ) -> BoxFut<
        'a,
        Result<
            crate::telegram::library::ResolvedManifestDocument,
            crate::telegram::library::ManifestOperationError,
        >,
    > {
        Box::pin(async move {
            self.read_manifest_document_impl(peer_id, message_id).await
        })
    }

    fn fetch_message_infos<'a>(
        &'a self,
        peer_id: &'a str,
        message_ids: &'a [i32],
    ) -> BoxFut<
        'a,
        Result<
            std::collections::HashMap<
                i32,
                crate::telegram::library::ManifestPartMessageInfo,
            >,
            crate::telegram::library::ManifestOperationError,
        >,
    > {
        Box::pin(async move {
            self.fetch_message_infos_impl(peer_id, message_ids).await
        })
    }

    fn delete_messages_batch<'a>(
        &'a self,
        peer_id: &'a str,
        message_ids: &'a [i32],
    ) -> BoxFut<'a, Result<(), crate::telegram::library::ManifestOperationError>> {
        Box::pin(async move {
            self.delete_messages_batch_impl(peer_id, message_ids).await
        })
    }
}

pub(super) fn parse_sent_code(sent_code: tl::types::auth::SentCode) -> SentCodeInfo {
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

pub(super) fn map_invocation_error(err: InvocationError) -> TelegramError {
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
