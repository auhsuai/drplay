//! Telegram half of the Drive -> Telegram copy, using grammers 0.12 raw TL.
//!
//! Uploading is explicit (`upload.saveFilePart` / `upload.saveBigFilePart`)
//! instead of `Client::upload_stream` so the engine controls each 512 KiB
//! chunk, pause/cancel, flood waits and progress. Sending uses raw
//! `messages.sendMedia` because grammers' `InputMessage::reply_to` only sets
//! `reply_to_msg_id` and cannot carry `top_msg_id` for forum topics.

use std::sync::Arc;
use std::time::Duration;

use grammers_client::sender::{ConnectionParams, NoRetries};
use grammers_client::session::types::{PeerId, PeerKind, PeerRef};
use grammers_client::session::Session as _;
use grammers_client::tl;
use grammers_client::{Client, InvocationError, SenderPool};

use crate::telegram::client::parse_peer_id;
use crate::telegram::config::TelegramConfig;
use crate::telegram::error::TelegramError;
use crate::telegram::storage::FileSession;

use super::types::{
    BoxCopyFut, DriveTelegramCopyError, TelegramMediaSender, TelegramTarget, UploadedFileRef,
};

const TELEGRAM_RPC_TIMEOUT: Duration = Duration::from_secs(60);
const FORBIDDEN_RPC_NAMES: [&str; 12] = [
    "CHAT_WRITE_FORBIDDEN",
    "CHAT_SEND_MEDIA_FORBIDDEN",
    "CHAT_SEND_DOCUMENTS_FORBIDDEN",
    "CHAT_SEND_PLAIN_FORBIDDEN",
    "CHAT_SEND_PHOTOS_FORBIDDEN",
    "CHAT_SEND_VIDEOS_FORBIDDEN",
    "CHAT_ADMIN_REQUIRED",
    "CHAT_FORBIDDEN",
    "CHAT_RESTRICTED",
    "CHANNEL_PRIVATE",
    "USER_BANNED_IN_CHANNEL",
    "CHAT_GUEST_SEND_FORBIDDEN",
];
const TOPIC_RPC_NAMES: [&str; 4] = [
    "TOPIC_CLOSED",
    "TOPIC_DELETED",
    "TOPIC_INVALID",
    "MESSAGE_THREAD_ID_INVALID",
];
const AUTH_RPC_NAMES: [&str; 9] = [
    "AUTH_KEY_UNREGISTERED",
    "AUTH_KEY_INVALID",
    "AUTH_KEY_DUPLICATED",
    "AUTH_KEY_PERM_EMPTY",
    "SESSION_REVOKED",
    "SESSION_EXPIRED",
    "SESSION_PASSWORD_NEEDED",
    "USER_DEACTIVATED",
    "USER_DEACTIVATED_BAN",
];

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/// Parse the wire peer string: `"self"`/`"me"` for Saved Messages, otherwise
/// the same Bot API dialog id format the existing Telegram commands use.
pub(crate) fn parse_target_peer(raw: &str) -> Option<PeerId> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("self") || trimmed.eq_ignore_ascii_case("me") {
        return Some(PeerId::self_user());
    }
    trimmed
        .parse::<i64>()
        .ok()
        .and_then(PeerId::from_bot_api_dialog_id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TargetPeerKind {
    User,
    Group,
    Channel,
}

/// Extracted posting-rights facts for one target chat, so the decision is pure
/// and testable without constructing full TL chat structs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ChatSendPolicy {
    pub kind: TargetPeerKind,
    pub is_self: bool,
    pub is_creator: bool,
    pub is_broadcast: bool,
    pub is_admin: bool,
    pub admin_post_messages: bool,
    pub has_left: bool,
    pub banned_from_sending: bool,
    pub members_banned_from_sending: bool,
    pub is_forum: bool,
}

pub(crate) fn evaluate_send_permission(
    policy: &ChatSendPolicy,
    topic_id: Option<i32>,
) -> Result<(), DriveTelegramCopyError> {
    if let Some(topic_id) = topic_id {
        if topic_id <= 0 {
            return Err(DriveTelegramCopyError::InvalidRequest(
                "invalid topic id".to_string(),
            ));
        }
        let forum_capable = match policy.kind {
            TargetPeerKind::User => false,
            TargetPeerKind::Group => policy.is_forum,
            TargetPeerKind::Channel => policy.is_forum && !policy.is_broadcast,
        };
        if !forum_capable {
            return Err(DriveTelegramCopyError::TelegramTopicInvalid {
                detail: "the target chat is not a forum".to_string(),
            });
        }
    }
    match policy.kind {
        TargetPeerKind::User => Ok(()),
        TargetPeerKind::Group => evaluate_group_like(policy),
        TargetPeerKind::Channel => {
            if policy.is_broadcast {
                if policy.has_left {
                    return Err(DriveTelegramCopyError::TelegramForbidden {
                        detail: "you are not a member of the target channel".to_string(),
                    });
                }
                if policy.banned_from_sending {
                    return Err(DriveTelegramCopyError::TelegramForbidden {
                        detail: "you are restricted from posting in the target channel".to_string(),
                    });
                }
                if policy.is_creator || (policy.is_admin && policy.admin_post_messages) {
                    Ok(())
                } else {
                    Err(DriveTelegramCopyError::TelegramForbidden {
                        detail: "posting in a broadcast channel requires admin post permission"
                            .to_string(),
                    })
                }
            } else {
                evaluate_group_like(policy)
            }
        }
    }
}

fn evaluate_group_like(policy: &ChatSendPolicy) -> Result<(), DriveTelegramCopyError> {
    if policy.has_left {
        return Err(DriveTelegramCopyError::TelegramForbidden {
            detail: "you are not a member of the target chat".to_string(),
        });
    }
    if policy.banned_from_sending {
        return Err(DriveTelegramCopyError::TelegramForbidden {
            detail: "you are restricted from sending in the target chat".to_string(),
        });
    }
    if policy.is_admin || policy.is_creator {
        return Ok(());
    }
    if policy.members_banned_from_sending {
        return Err(DriveTelegramCopyError::TelegramForbidden {
            detail: "members cannot send media in the target chat".to_string(),
        });
    }
    Ok(())
}

fn banned_blocks_sending(rights: &tl::enums::ChatBannedRights) -> bool {
    let tl::enums::ChatBannedRights::Rights(rights) = rights;
    rights.view_messages || rights.send_messages || rights.send_media
}

fn admin_can_post(rights: &Option<tl::enums::ChatAdminRights>) -> bool {
    matches!(
        rights,
        Some(tl::enums::ChatAdminRights::Rights(rights)) if rights.post_messages
    )
}

fn forbidden_name(name: &str) -> bool {
    FORBIDDEN_RPC_NAMES.contains(&name)
}

/// Map a grammers RPC error triple (`RpcError` fields) to our error vocabulary.
pub(crate) fn classify_telegram_rpc_error(
    code: i32,
    name: &str,
    value: Option<u32>,
) -> DriveTelegramCopyError {
    match name {
        "FLOOD_WAIT" => DriveTelegramCopyError::TelegramFloodWait {
            seconds: u64::from(value.unwrap_or(0)),
        },
        "FLOOD_PREMIUM_WAIT" => DriveTelegramCopyError::TelegramPremiumFloodWait {
            seconds: u64::from(value.unwrap_or(0)),
        },
        _ => {
            if AUTH_RPC_NAMES.contains(&name) || code == 401 {
                DriveTelegramCopyError::TelegramAuth
            } else if TOPIC_RPC_NAMES.contains(&name) {
                DriveTelegramCopyError::TelegramTopicInvalid {
                    detail: name.to_string(),
                }
            } else if forbidden_name(name) || code == 403 {
                DriveTelegramCopyError::TelegramForbidden {
                    detail: name.to_string(),
                }
            } else if code >= 500 {
                log::warn!("[telegram][send] retryable rpc error code={code} name={name}");
                DriveTelegramCopyError::TelegramNetwork {
                    detail: format!("rpc {code} {name}"),
                }
            } else {
                log::warn!("[telegram][send] fatal rpc error code={code} name={name}");
                DriveTelegramCopyError::TelegramRpc {
                    name: name.to_string(),
                }
            }
        }
    }
}

fn map_invocation_error(err: InvocationError) -> DriveTelegramCopyError {
    match err {
        InvocationError::Rpc(rpc) => classify_telegram_rpc_error(rpc.code, &rpc.name, rpc.value),
        InvocationError::Io(_)
        | InvocationError::Transport(_)
        | InvocationError::Dropped(_)
        | InvocationError::Session(_)
        | InvocationError::Deserialize(_) => DriveTelegramCopyError::TelegramNetwork {
            detail: "telegram transport error".to_string(),
        },
        InvocationError::InvalidDc | InvocationError::Authentication(_) => {
            DriveTelegramCopyError::TelegramAuth
        }
    }
}

/// Build the raw `messages.sendMedia` request for one uploaded document.
/// With a topic id, both `reply_to_msg_id` and `top_msg_id` point at the topic
/// so the message lands inside the forum topic (grammers' `InputMessage` can
/// only set `reply_to_msg_id`).
pub(crate) fn build_send_media_request(
    peer: tl::enums::InputPeer,
    file_name: &str,
    mime_type: &str,
    upload: UploadedFileRef,
    random_id: i64,
    topic_id: Option<i32>,
) -> tl::functions::messages::SendMedia {
    let file = match upload {
        UploadedFileRef::Small {
            id,
            parts,
            md5_checksum,
        } => tl::enums::InputFile::File(tl::types::InputFile {
            id,
            parts,
            name: file_name.to_string(),
            md5_checksum,
        }),
        UploadedFileRef::Big { id, parts } => tl::enums::InputFile::Big(tl::types::InputFileBig {
            id,
            parts,
            name: file_name.to_string(),
        }),
    };
    let mut attributes: Vec<tl::enums::DocumentAttribute> = vec![tl::types::DocumentAttributeFilename {
        file_name: file_name.to_string(),
    }
    .into()];
    // Telegram only treats a document as playable video (and streams it with
    // supports_streaming) when DocumentAttributeVideo is present; the Filename
    // attribute alone leaves it as a generic file.
    if crate::telegram::client::is_video_media(file_name, mime_type) {
        attributes.push(
            tl::types::DocumentAttributeVideo {
                round_message: false,
                supports_streaming: true,
                nosound: false,
                duration: 0.0,
                w: 0,
                h: 0,
                preload_prefix_size: None,
                video_start_ts: None,
                video_codec: None,
            }
            .into(),
        );
    }
    let media = tl::types::InputMediaUploadedDocument {
        nosound_video: false,
        force_file: false,
        spoiler: false,
        file,
        thumb: None,
        mime_type: mime_type.to_string(),
        attributes,
        stickers: None,
        ttl_seconds: None,
        video_cover: None,
        video_timestamp: None,
    }
    .into();
    let reply_to = topic_id.map(|topic_id| {
        tl::enums::InputReplyTo::from(tl::types::InputReplyToMessage {
            reply_to_msg_id: topic_id,
            top_msg_id: Some(topic_id),
            reply_to_peer_id: None,
            quote_text: None,
            quote_entities: None,
            quote_offset: None,
            monoforum_peer_id: None,
            todo_item_id: None,
            poll_option: None,
            quote_rich: None,
        })
    });
    tl::functions::messages::SendMedia {
        silent: false,
        background: false,
        clear_draft: false,
        peer,
        reply_to,
        media,
        message: String::new(),
        random_id,
        reply_markup: None,
        entities: None,
        schedule_date: None,
        schedule_repeat_period: None,
        send_as: None,
        noforwards: false,
        update_stickersets_order: false,
        invert_media: false,
        quick_reply_shortcut: None,
        effect: None,
        allow_paid_floodskip: false,
        allow_paid_stars: None,
        suggested_post: None,
    }
}

fn valid_message_id(id: i32) -> Option<i32> {
    (id > 0).then_some(id)
}

fn message_out_and_id(message: &tl::enums::Message) -> Option<(i32, bool)> {
    match message {
        tl::enums::Message::Message(message) => Some((message.id, message.out)),
        tl::enums::Message::Service(message) => Some((message.id, message.out)),
        tl::enums::Message::Empty(_) => None,
    }
}

fn extract_from_updates(
    updates: &[tl::enums::Update],
    random_id: i64,
) -> Option<i32> {
    for update in updates {
        if let tl::enums::Update::MessageId(update) = update {
            if update.random_id == random_id {
                if let Some(id) = valid_message_id(update.id) {
                    return Some(id);
                }
            }
        }
    }
    let mut fallback = Vec::new();
    for update in updates {
        let message = match update {
            tl::enums::Update::NewMessage(update) => &update.message,
            tl::enums::Update::NewChannelMessage(update) => &update.message,
            _ => continue,
        };
        if let Some((id, out)) = message_out_and_id(message) {
            if out && id > 0 {
                fallback.push(id);
            }
        }
    }
    if fallback.len() == 1 {
        fallback.pop()
    } else {
        None
    }
}

/// Extract the real sent message id from the `messages.sendMedia` answer.
/// Never returns 0.
pub(crate) fn extract_sent_message_id(
    updates: &tl::enums::Updates,
    random_id: i64,
) -> Option<i32> {
    match updates {
        tl::enums::Updates::UpdateShortSentMessage(update) => valid_message_id(update.id),
        tl::enums::Updates::Updates(update) => extract_from_updates(&update.updates, random_id),
        tl::enums::Updates::Combined(update) => extract_from_updates(&update.updates, random_id),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Production sender
// ---------------------------------------------------------------------------

pub struct GrammersMediaSender {
    client: Client,
    runner: tokio::task::JoinHandle<()>,
    session: Arc<FileSession>,
    self_id: tokio::sync::Mutex<Option<i64>>,
}

impl Drop for GrammersMediaSender {
    fn drop(&mut self) {
        self.client.disconnect();
        self.runner.abort();
    }
}

impl GrammersMediaSender {
    pub fn connect(
        config: &TelegramConfig,
        session: Arc<FileSession>,
    ) -> Result<Self, TelegramError> {
        if !config.is_configured() {
            return Err(TelegramError::NotConfigured);
        }
        // NoRetries: flood waits must surface as RPC errors so the engine waits
        // the exact server time and can pause/cancel instead of sleeping inside
        // the sender.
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
        Ok(Self {
            client,
            runner,
            session,
            self_id: tokio::sync::Mutex::new(None),
        })
    }

    async fn self_user_id(&self) -> Result<i64, DriveTelegramCopyError> {
        if let Some(id) = *self.self_id.lock().await {
            return Ok(id);
        }
        let me = match tokio::time::timeout(TELEGRAM_RPC_TIMEOUT, self.client.get_me()).await {
            Ok(Ok(me)) => me,
            Ok(Err(err)) => return Err(map_invocation_error(err)),
            Err(_) => {
                log::warn!("[telegram][send] get_me timed out");
                return Err(DriveTelegramCopyError::TelegramNetwork {
                    detail: "get_me timed out".to_string(),
                });
            }
        };
        let id = me.id().bare_id().ok_or(DriveTelegramCopyError::TelegramAuth)?;
        *self.self_id.lock().await = Some(id);
        Ok(id)
    }

    async fn resolve_peer(
        &self,
        raw_peer_id: &str,
    ) -> Result<(PeerId, Option<PeerRef>, tl::enums::InputPeer), DriveTelegramCopyError> {
        let peer = parse_target_peer(raw_peer_id)
            .or_else(|| parse_peer_id(raw_peer_id))
            .ok_or_else(|| {
                DriveTelegramCopyError::InvalidRequest("invalid peer id".to_string())
            })?;
        if peer == PeerId::self_user() {
            return Ok((peer, None, tl::enums::InputPeer::PeerSelf));
        }
        if peer.kind() == PeerKind::User {
            if let Some(bare_id) = peer.bare_id() {
                if self.self_user_id().await? == bare_id {
                    return Ok((peer, None, tl::enums::InputPeer::PeerSelf));
                }
            }
        }
        let peer_ref = match self.session.peer_ref(peer).await {
            Ok(Some(peer_ref)) => peer_ref,
            Ok(None) => {
                log::warn!("[telegram][send] target peer is not cached in the session");
                return Err(DriveTelegramCopyError::TelegramTargetUnavailable {
                    detail: "the target peer is not in the session cache".to_string(),
                });
            }
            Err(err) => {
                log::warn!("[telegram][send] session peer lookup failed: {err}");
                return Err(DriveTelegramCopyError::TelegramNetwork {
                    detail: "session peer lookup failed".to_string(),
                });
            }
        };
        let input_peer = tl::enums::InputPeer::from(&peer_ref);
        Ok((peer, Some(peer_ref), input_peer))
    }

    async fn invoke_with_timeout<R: tl::RemoteCall>(
        &self,
        request: &R,
        label: &str,
    ) -> Result<R::Return, DriveTelegramCopyError> {
        match tokio::time::timeout(TELEGRAM_RPC_TIMEOUT, self.client.invoke(request)).await {
            Ok(Ok(response)) => Ok(response),
            Ok(Err(err)) => Err(map_invocation_error(err)),
            Err(_) => {
                log::warn!("[telegram][send] {label} timed out");
                Err(DriveTelegramCopyError::TelegramNetwork {
                    detail: format!("{label} timed out"),
                })
            }
        }
    }
}

fn channel_policy(channel: &tl::types::Channel) -> ChatSendPolicy {
    ChatSendPolicy {
        kind: TargetPeerKind::Channel,
        is_self: false,
        is_creator: channel.creator,
        is_broadcast: channel.broadcast,
        is_admin: channel.admin_rights.is_some(),
        admin_post_messages: admin_can_post(&channel.admin_rights),
        has_left: channel.left,
        banned_from_sending: channel
            .banned_rights
            .as_ref()
            .is_some_and(banned_blocks_sending),
        members_banned_from_sending: channel
            .default_banned_rights
            .as_ref()
            .is_some_and(banned_blocks_sending),
        is_forum: channel.forum,
    }
}

fn basic_chat_policy(chat: &tl::types::Chat) -> ChatSendPolicy {
    ChatSendPolicy {
        kind: TargetPeerKind::Group,
        is_self: false,
        is_creator: chat.creator,
        is_broadcast: false,
        is_admin: chat.admin_rights.is_some(),
        admin_post_messages: false,
        has_left: chat.left,
        banned_from_sending: false,
        members_banned_from_sending: chat
            .default_banned_rights
            .as_ref()
            .is_some_and(banned_blocks_sending),
        is_forum: false,
    }
}

impl TelegramMediaSender for GrammersMediaSender {
    fn check_target<'a>(
        &'a self,
        target: &'a TelegramTarget,
    ) -> BoxCopyFut<'a, Result<(), DriveTelegramCopyError>> {
        Box::pin(async move {
            if let Some(topic_id) = target.topic_id {
                if topic_id <= 0 {
                    return Err(DriveTelegramCopyError::InvalidRequest(
                        "invalid topic id".to_string(),
                    ));
                }
            }
            let (peer, peer_ref, input_peer) = self.resolve_peer(&target.peer_id).await?;
            if peer == PeerId::self_user() {
                let policy = ChatSendPolicy {
                    kind: TargetPeerKind::User,
                    is_self: true,
                    is_creator: false,
                    is_broadcast: false,
                    is_admin: false,
                    admin_post_messages: false,
                    has_left: false,
                    banned_from_sending: false,
                    members_banned_from_sending: false,
                    is_forum: false,
                };
                evaluate_send_permission(&policy, target.topic_id)?;
                return Ok(());
            }
            let (policy, admin_or_creator) = match peer.kind() {
                PeerKind::User => {
                    let policy = ChatSendPolicy {
                        kind: TargetPeerKind::User,
                        is_self: false,
                        is_creator: false,
                        is_broadcast: false,
                        is_admin: false,
                        admin_post_messages: false,
                        has_left: false,
                        banned_from_sending: false,
                        members_banned_from_sending: false,
                        is_forum: false,
                    };
                    evaluate_send_permission(&policy, target.topic_id)?;
                    return Ok(());
                }
                PeerKind::Chat => {
                    let bare_id = peer.bare_id().ok_or_else(|| {
                        DriveTelegramCopyError::InvalidRequest("invalid peer id".to_string())
                    })?;
                    let response = self
                        .invoke_with_timeout(
                            &tl::functions::messages::GetFullChat { chat_id: bare_id },
                            "messages.getFullChat",
                        )
                        .await?;
                    let tl::enums::messages::ChatFull::Full(full) = response;
                    let mut policy = None;
                    for chat in full.chats {
                        match chat {
                            tl::enums::Chat::Chat(chat) if chat.id == bare_id => {
                                policy = Some(basic_chat_policy(&chat));
                            }
                            tl::enums::Chat::Forbidden(_) => {
                                return Err(DriveTelegramCopyError::TelegramForbidden {
                                    detail: "the target group is inaccessible".to_string(),
                                });
                            }
                            _ => {}
                        }
                    }
                    let policy = policy.ok_or_else(|| {
                        DriveTelegramCopyError::TelegramTargetUnavailable {
                            detail: "the target group was not returned by Telegram".to_string(),
                        }
                    })?;
                    (policy, policy.is_admin || policy.is_creator)
                }
                PeerKind::Channel => {
                    let bare_id = peer.bare_id().ok_or_else(|| {
                        DriveTelegramCopyError::InvalidRequest("invalid peer id".to_string())
                    })?;
                    let peer_ref = peer_ref.ok_or_else(|| {
                        DriveTelegramCopyError::TelegramTargetUnavailable {
                            detail: "the channel access hash is unavailable".to_string(),
                        }
                    })?;
                    let input_channel = tl::enums::InputChannel::from(&peer_ref);
                    let response = self
                        .invoke_with_timeout(
                            &tl::functions::channels::GetFullChannel {
                                channel: input_channel,
                            },
                            "channels.getFullChannel",
                        )
                        .await?;
                    let tl::enums::messages::ChatFull::Full(full) = response;
                    let mut policy = None;
                    for chat in full.chats {
                        match chat {
                            tl::enums::Chat::Channel(channel) if channel.id == bare_id => {
                                policy = Some(channel_policy(&channel));
                            }
                            tl::enums::Chat::ChannelForbidden(_) => {
                                return Err(DriveTelegramCopyError::TelegramForbidden {
                                    detail: "the target channel is inaccessible".to_string(),
                                });
                            }
                            _ => {}
                        }
                    }
                    let policy = policy.ok_or_else(|| {
                        DriveTelegramCopyError::TelegramTargetUnavailable {
                            detail: "the target channel was not returned by Telegram".to_string(),
                        }
                    })?;
                    (policy, policy.is_admin || policy.is_creator)
                }
            };
            evaluate_send_permission(&policy, target.topic_id)?;
            if let Some(topic_id) = target.topic_id {
                let response = self
                    .invoke_with_timeout(
                        &tl::functions::messages::GetForumTopicsById {
                            peer: input_peer,
                            topics: vec![topic_id],
                        },
                        "messages.getForumTopicsByID",
                    )
                    .await?;
                let tl::enums::messages::ForumTopics::Topics(data) = response;
                let topic = data.topics.iter().find_map(|topic| match topic {
                    tl::enums::ForumTopic::Topic(topic) if topic.id == topic_id => Some(topic),
                    _ => None,
                });
                let topic = topic.ok_or_else(|| {
                    DriveTelegramCopyError::TelegramTopicInvalid {
                        detail: "the topic does not exist".to_string(),
                    }
                })?;
                if topic.closed && !admin_or_creator {
                    return Err(DriveTelegramCopyError::TelegramForbidden {
                        detail: "the topic is closed".to_string(),
                    });
                }
            }
            Ok(())
        })
    }

    fn upload_part<'a>(
        &'a self,
        file_id: i64,
        part: i32,
        total_parts: i32,
        big_file: bool,
        bytes: Vec<u8>,
    ) -> BoxCopyFut<'a, Result<(), DriveTelegramCopyError>> {
        Box::pin(async move {
            let stored = if big_file {
                self.invoke_with_timeout(
                    &tl::functions::upload::SaveBigFilePart {
                        file_id,
                        file_part: part,
                        file_total_parts: total_parts,
                        bytes,
                    },
                    "upload.saveBigFilePart",
                )
                .await?
            } else {
                self.invoke_with_timeout(
                    &tl::functions::upload::SaveFilePart {
                        file_id,
                        file_part: part,
                        bytes,
                    },
                    "upload.saveFilePart",
                )
                .await?
            };
            if !stored {
                return Err(DriveTelegramCopyError::TelegramNetwork {
                    detail: "Telegram refused to store the upload part".to_string(),
                });
            }
            Ok(())
        })
    }

    fn send_document<'a>(
        &'a self,
        target: &'a TelegramTarget,
        file_name: &'a str,
        mime_type: &'a str,
        upload: UploadedFileRef,
        random_id: i64,
    ) -> BoxCopyFut<'a, Result<i32, DriveTelegramCopyError>> {
        Box::pin(async move {
            let (_, _, input_peer) = self.resolve_peer(&target.peer_id).await?;
            let request = build_send_media_request(
                input_peer,
                file_name,
                mime_type,
                upload,
                random_id,
                target.topic_id,
            );
            let updates = self
                .invoke_with_timeout(&request, "messages.sendMedia")
                .await?;
            extract_sent_message_id(&updates, random_id)
                .ok_or(DriveTelegramCopyError::MessageIdUnavailable)
        })
    }
}

pub(crate) fn map_connect_error(error: TelegramError) -> DriveTelegramCopyError {
    match error {
        TelegramError::NotConfigured | TelegramError::RestartRequired => {
            DriveTelegramCopyError::TelegramAuth
        }
        TelegramError::FloodWait { retry_after_secs } => {
            DriveTelegramCopyError::TelegramFloodWait {
                seconds: retry_after_secs,
            }
        }
        TelegramError::PremiumFloodWait { retry_after_secs } => {
            DriveTelegramCopyError::TelegramPremiumFloodWait {
                seconds: retry_after_secs,
            }
        }
        TelegramError::Network | TelegramError::ServerError | TelegramError::IoError => {
            DriveTelegramCopyError::TelegramNetwork {
                detail: "could not connect to Telegram".to_string(),
            }
        }
        _ => DriveTelegramCopyError::TelegramAuth,
    }
}
