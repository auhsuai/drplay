//! Telegram document scan for Drive -> Telegram split-copy manifests.
//!
//! Uses `messages.search` with `InputMessagesFilterDocument` (mirrors the
//! audio scanner), reads manifest JSON with a bounded memory cap, validates
//! it, and checks every referenced part message without deleting anything.

use std::collections::HashMap;
use std::time::Duration;

use grammers_client::media::Document as ClientDocument;
use grammers_client::tl;
use grammers_client::{Client, InvocationError};

use grammers_client::session::Session as _;

use crate::telegram::error::TelegramError;
use crate::telegram::library::{
    apply_part_checks, classify_manifest_content, is_manifest_candidate, validate_manifest_document,
    ClassifiedManifest, ManifestContentError, ManifestDocumentMeta, ManifestOperationError,
    ManifestPartMessageInfo, ResolvedManifestDocument, TelegramManifestItem, TelegramManifestPage,
    MANIFEST_MAX_BYTES, MANIFEST_NOT_FOUND, MANIFEST_PAGE_LIMIT, MANIFEST_READ_ATTEMPTS,
    MANIFEST_READ_TIMEOUT,
};
use crate::telegram::send::{parse_target_peer, DriveTelegramCopyManifest};

use super::login::map_invocation_error;
use super::parse_peer_id;
use super::tracks::document_media_tracks_from_messages;
use super::GrammersClient;

const SEARCH_RPC_TIMEOUT: Duration = Duration::from_secs(30);
const PART_LOOKUP_TIMEOUT: Duration = Duration::from_secs(20);
const PART_BATCH_LIMIT: usize = 100;
const PART_LOOKUP_ATTEMPTS: u32 = 2;
const READ_RETRY_BASE_MS: u64 = 250;

pub(crate) fn build_document_search_request(
    peer: tl::enums::InputPeer,
    offset_id: Option<i32>,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> tl::functions::messages::Search {
    tl::functions::messages::Search {
        peer,
        q: String::new(),
        from_id: None,
        saved_peer_id: None,
        saved_reaction: None,
        top_msg_id: topic_id,
        filter: tl::enums::MessagesFilter::InputMessagesFilterDocument,
        min_date: 0,
        max_date: 0,
        offset_id: offset_id.unwrap_or(0),
        add_offset: 0,
        limit: MANIFEST_PAGE_LIMIT,
        max_id: 0,
        min_id: min_id.unwrap_or(0),
        hash: 0,
    }
}

fn raw_messages_from_response(response: tl::enums::messages::Messages) -> Vec<tl::enums::Message> {
    match response {
        tl::enums::messages::Messages::Messages(m) => m.messages,
        tl::enums::messages::Messages::Slice(m) => m.messages,
        tl::enums::messages::Messages::ChannelMessages(m) => m.messages,
        tl::enums::messages::Messages::NotModified(_) => Vec::new(),
    }
}

fn file_name_from_document(document: &tl::types::Document) -> String {
    for attribute in &document.attributes {
        if let tl::enums::DocumentAttribute::Filename(value) = attribute {
            return value.file_name.clone();
        }
    }
    String::new()
}

fn document_from_media(media: &tl::enums::MessageMedia) -> Option<&tl::types::Document> {
    let tl::enums::MessageMedia::Document(media) = media else {
        return None;
    };
    let Some(tl::enums::Document::Document(document)) = media.document.as_ref() else {
        return None;
    };
    Some(document)
}

/// Extract one manifest candidate from a raw TL message, or `None` when the
/// message is not a document that looks like a manifest.
pub(crate) fn manifest_candidate_from_message(
    message: &tl::enums::Message,
    peer_id: &str,
    topic_id: Option<i32>,
) -> Option<ManifestDocumentMeta> {
    let tl::enums::Message::Message(message) = message else {
        return None;
    };
    if message.id <= 0 {
        return None;
    }
    let media = message.media.as_ref()?;
    let document = document_from_media(media)?;
    let file_name = file_name_from_document(document);
    if !is_manifest_candidate(&file_name, &document.mime_type) {
        return None;
    }
    let size = u64::try_from(document.size).unwrap_or(0);
    Some(ManifestDocumentMeta {
        peer_id: peer_id.to_string(),
        message_id: message.id,
        topic_id,
        file_name,
        mime_type: document.mime_type.clone(),
        size,
        modified_time: i64::from(message.edit_date.unwrap_or(message.date)),
    })
}

fn message_topic_id(message: &tl::types::Message) -> Option<i32> {
    let Some(tl::enums::MessageReplyHeader::Header(header)) = message.reply_to.as_ref() else {
        return None;
    };
    if !header.forum_topic {
        return None;
    }
    header.reply_to_top_id.or(header.reply_to_msg_id)
}

/// Convert a fetched (or missing) raw message into part verification facts.
pub(crate) fn part_message_info_from_message(
    requested_id: i32,
    message: Option<&tl::enums::Message>,
) -> ManifestPartMessageInfo {
    let Some(tl::enums::Message::Message(raw)) = message else {
        return ManifestPartMessageInfo {
            message_id: requested_id,
            exists: false,
            is_document: false,
            size: 0,
            file_name: None,
            topic_id: None,
            lookup_failed: false,
        };
    };
    let document = raw.media.as_ref().and_then(document_from_media);
    ManifestPartMessageInfo {
        message_id: requested_id,
        exists: true,
        is_document: document.is_some(),
        size: document
            .and_then(|doc| u64::try_from(doc.size).ok())
            .unwrap_or(0),
        file_name: document.map(file_name_from_document),
        topic_id: message_topic_id(raw),
        lookup_failed: false,
    }
}

fn lookup_failed_info(message_id: i32) -> ManifestPartMessageInfo {
    ManifestPartMessageInfo {
        message_id,
        exists: false,
        is_document: false,
        size: 0,
        file_name: None,
        topic_id: None,
        lookup_failed: true,
    }
}

fn classify_invocation(err: &InvocationError) -> String {
    match err {
        InvocationError::Rpc(rpc) => format!("rpc {}", rpc.name),
        InvocationError::Io(_) => "io".to_string(),
        InvocationError::Transport(_) => "transport".to_string(),
        InvocationError::Dropped(_) => "dropped".to_string(),
        InvocationError::Deserialize(_) => "deserialize".to_string(),
        InvocationError::Session(_) => "session".to_string(),
        InvocationError::InvalidDc => "invalid_dc".to_string(),
        InvocationError::Authentication(_) => "authentication".to_string(),
    }
}

async fn read_once(
    client: &Client,
    document: &ClientDocument,
    max_bytes: u64,
) -> Result<Vec<u8>, ManifestContentError> {
    let mut iter = client.iter_download(document);
    let mut bytes = Vec::new();
    loop {
        match tokio::time::timeout(MANIFEST_READ_TIMEOUT, iter.next()).await {
            Err(_) => {
                return Err(ManifestContentError::Unreadable(
                    "download timed out".to_string(),
                ))
            }
            Ok(Err(err)) => {
                return Err(ManifestContentError::Unreadable(classify_invocation(&err)))
            }
            Ok(Ok(None)) => break,
            Ok(Ok(Some(chunk))) => {
                let next_len = (bytes.len() as u64).saturating_add(chunk.len() as u64);
                if next_len > max_bytes {
                    return Err(ManifestContentError::TooLarge { size: next_len });
                }
                bytes.extend_from_slice(&chunk);
            }
        }
    }
    Ok(bytes)
}

async fn read_manifest_bytes(
    client: &Client,
    document: &ClientDocument,
    message_id: i32,
) -> Result<Vec<u8>, ManifestContentError> {
    let mut last_detail = String::new();
    for attempt in 0..MANIFEST_READ_ATTEMPTS {
        if attempt > 0 {
            let delay = READ_RETRY_BASE_MS * u64::from(attempt);
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        match read_once(client, document, MANIFEST_MAX_BYTES).await {
            Ok(bytes) => return Ok(bytes),
            Err(ManifestContentError::TooLarge { size }) => {
                return Err(ManifestContentError::TooLarge { size })
            }
            Err(ManifestContentError::Unreadable(detail)) => {
                log::warn!(
                    "[telegram][manifest] content read failed message_id={message_id} attempt={} detail={detail}",
                    attempt + 1
                );
                last_detail = detail;
            }
        }
    }
    Err(ManifestContentError::Unreadable(format!(
        "{last_detail} after {MANIFEST_READ_ATTEMPTS} attempts"
    )))
}

async fn invoke_with_timeout<R: tl::RemoteCall>(
    client: &Client,
    request: &R,
    timeout: Duration,
) -> Result<R::Return, String> {
    match tokio::time::timeout(timeout, client.invoke(request)).await {
        Err(_) => Err("rpc timed out".to_string()),
        Ok(Err(err)) => Err(classify_invocation(&err)),
        Ok(Ok(value)) => Ok(value),
    }
}

async fn fetch_part_messages_once(
    client: &Client,
    input_peer: &tl::enums::InputPeer,
    ids: &[i32],
) -> Result<Vec<tl::enums::Message>, String> {
    let id = ids
        .iter()
        .map(|&id| {
            tl::enums::InputMessage::Id(tl::types::InputMessageId { id })
        })
        .collect::<Vec<_>>();
    let channel = match input_peer {
        tl::enums::InputPeer::Channel(channel) => Some(tl::enums::InputChannel::Channel(
            tl::types::InputChannel {
                channel_id: channel.channel_id,
                access_hash: channel.access_hash,
            },
        )),
        _ => None,
    };
    let response: tl::enums::messages::Messages = match channel {
        Some(channel) => {
            invoke_with_timeout(
                client,
                &tl::functions::channels::GetMessages { channel, id },
                PART_LOOKUP_TIMEOUT,
            )
            .await?
        }
        None => {
            invoke_with_timeout(
                client,
                &tl::functions::messages::GetMessages { id },
                PART_LOOKUP_TIMEOUT,
            )
            .await?
        }
    };
    Ok(raw_messages_from_response(response))
}

fn raw_message_id(message: &tl::enums::Message) -> Option<i32> {
    match message {
        tl::enums::Message::Message(message) => Some(message.id),
        tl::enums::Message::Service(message) => Some(message.id),
        tl::enums::Message::Empty(message) => Some(message.id),
    }
}

async fn fetch_part_infos(
    client: &Client,
    input_peer: &tl::enums::InputPeer,
    ids: &[i32],
) -> HashMap<i32, ManifestPartMessageInfo> {
    let mut out = HashMap::new();
    if ids.is_empty() {
        return out;
    }
    let mut fetched: HashMap<i32, tl::enums::Message> = HashMap::new();
    for batch in ids.chunks(PART_BATCH_LIMIT) {
        let mut last_error = String::new();
        let mut ok = false;
        for attempt in 0..PART_LOOKUP_ATTEMPTS {
            if attempt > 0 {
                let delay = READ_RETRY_BASE_MS * u64::from(attempt);
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
            match fetch_part_messages_once(client, input_peer, batch).await {
                Ok(messages) => {
                    for message in messages {
                        if let Some(id) = raw_message_id(&message) {
                            fetched.insert(id, message);
                        }
                    }
                    ok = true;
                    break;
                }
                Err(detail) => {
                    log::warn!(
                        "[telegram][manifest] part message lookup failed batch_size={} attempt={} detail={detail}",
                        batch.len(),
                        attempt + 1
                    );
                    last_error = detail;
                }
            }
        }
        if !ok {
            log::warn!(
                "[telegram][manifest] part message lookup giving up batch_size={} detail={last_error}",
                batch.len()
            );
            for id in batch {
                out.insert(*id, lookup_failed_info(*id));
            }
            continue;
        }
        for id in batch {
            let info = part_message_info_from_message(*id, fetched.get(id));
            out.insert(*id, info);
        }
    }
    out
}

async fn process_candidate(
    client: &GrammersClient,
    input_peer: &tl::enums::InputPeer,
    raw_message: &tl::enums::Message,
    meta: ManifestDocumentMeta,
) -> Option<TelegramManifestItem> {
    let tl::enums::Message::Message(message) = raw_message else {
        return None;
    };
    let media = message.media.as_ref()?;
    let tl::enums::MessageMedia::Document(raw_media) = media else {
        return None;
    };
    let document = ClientDocument {
        raw: raw_media.clone(),
    };
    let content = if meta.size > MANIFEST_MAX_BYTES {
        Err(ManifestContentError::TooLarge { size: meta.size })
    } else {
        read_manifest_bytes(&client.client, &document, meta.message_id).await
    };
    let classified = match &content {
        Ok(bytes) => classify_manifest_content(&meta, Ok(bytes.as_slice())),
        Err(err) => classify_manifest_content(&meta, Err(err.clone())),
    };
    match classified {
        ClassifiedManifest::NotManifest => None,
        ClassifiedManifest::Invalid(item) => {
            log::warn!(
                "[telegram][manifest] invalid manifest peer_id={} message_id={} code={}",
                item.peer_id,
                item.message_id,
                item.error_code.as_deref().unwrap_or("unknown")
            );
            Some(item)
        }
        ClassifiedManifest::Valid { manifest, mut item } => {
            let ids = unique_part_ids(&manifest);
            let infos = fetch_part_infos(&client.client, input_peer, &ids).await;
            apply_part_checks(&mut item, &manifest, &infos);
            if item.status != "ok" {
                log::warn!(
                    "[telegram][manifest] manifest has incomplete parts peer_id={} message_id={} parts={}",
                    item.peer_id,
                    item.message_id,
                    item.parts.len()
                );
            }
            Some(item)
        }
    }
}

fn unique_part_ids(manifest: &DriveTelegramCopyManifest) -> Vec<i32> {
    let mut parts = manifest.parts.clone();
    parts.sort_by_key(|part| part.index);
    parts.into_iter().map(|part| part.message_id).collect()
}

// ---------------------------------------------------------------------------
// Manifest resolution + deletion (phase 5)
// ---------------------------------------------------------------------------

const MANIFEST_GET_MESSAGES_ATTEMPTS: u32 = 2;
const MANIFEST_DELETE_TIMEOUT: Duration = Duration::from_secs(30);
const MANIFEST_RETRY_BASE_MS: u64 = 250;

impl GrammersClient {
    async fn resolve_manifest_input_peer(
        &self,
        peer_id: &str,
    ) -> Result<tl::enums::InputPeer, ManifestOperationError> {
        let trimmed = peer_id.trim();
        let peer = parse_target_peer(trimmed)
            .or_else(|| parse_peer_id(trimmed))
            .ok_or_else(|| ManifestOperationError::InvalidRequest("invalid peer id".to_string()))?;
        if peer == grammers_client::session::types::PeerId::self_user() {
            return Ok(tl::enums::InputPeer::PeerSelf);
        }
        match self.session.peer_ref(peer).await {
            Ok(Some(peer_ref)) => Ok(tl::enums::InputPeer::from(&peer_ref)),
            Ok(None) => {
                log::warn!("[telegram][manifest] peer is not cached in session");
                Err(TelegramError::ServerError.into())
            }
            Err(err) => {
                log::warn!("[telegram][manifest] session peer lookup failed: {err}");
                Err(TelegramError::IoError.into())
            }
        }
    }
}

async fn invoke_get_messages(
    client: &Client,
    input_peer: &tl::enums::InputPeer,
    ids: &[i32],
) -> Result<Vec<tl::enums::Message>, TelegramError> {
    let id = ids
        .iter()
        .map(|&id| tl::enums::InputMessage::Id(tl::types::InputMessageId { id }))
        .collect::<Vec<_>>();
    let channel = match input_peer {
        tl::enums::InputPeer::Channel(channel) => Some(tl::enums::InputChannel::Channel(
            tl::types::InputChannel {
                channel_id: channel.channel_id,
                access_hash: channel.access_hash,
            },
        )),
        _ => None,
    };
    let response: tl::enums::messages::Messages = match channel {
        Some(channel) => {
            let request = tl::functions::channels::GetMessages { channel, id };
            match tokio::time::timeout(PART_LOOKUP_TIMEOUT, client.invoke(&request)).await {
                Ok(Ok(response)) => response,
                Ok(Err(err)) => return Err(map_invocation_error(err)),
                Err(_) => return Err(TelegramError::Network),
            }
        }
        None => {
            let request = tl::functions::messages::GetMessages { id };
            match tokio::time::timeout(PART_LOOKUP_TIMEOUT, client.invoke(&request)).await {
                Ok(Ok(response)) => response,
                Ok(Err(err)) => return Err(map_invocation_error(err)),
                Err(_) => return Err(TelegramError::Network),
            }
        }
    };
    Ok(raw_messages_from_response(response))
}

async fn fetch_messages_typed(
    client: &Client,
    input_peer: &tl::enums::InputPeer,
    ids: &[i32],
) -> Result<Vec<tl::enums::Message>, TelegramError> {
    let mut last_error = TelegramError::Network;
    for attempt in 0..MANIFEST_GET_MESSAGES_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(
                MANIFEST_RETRY_BASE_MS * u64::from(attempt),
            ))
            .await;
        }
        match invoke_get_messages(client, input_peer, ids).await {
            Ok(messages) => return Ok(messages),
            Err(error) => {
                let retryable = matches!(error, TelegramError::Network | TelegramError::ServerError);
                log::warn!(
                    "[telegram][manifest] get messages failed attempt={} detail={}",
                    attempt + 1,
                    error.code()
                );
                last_error = error;
                if !retryable {
                    break;
                }
            }
        }
    }
    Err(last_error)
}

fn manifest_document_from_message(
    message: &tl::enums::Message,
    peer_id: &str,
    message_id: i32,
) -> Option<(ManifestDocumentMeta, tl::types::MessageMediaDocument)> {
    let tl::enums::Message::Message(raw) = message else {
        return None;
    };
    if raw.id != message_id {
        return None;
    }
    let tl::enums::MessageMedia::Document(media) = raw.media.as_ref()? else {
        return None;
    };
    let tl::enums::Document::Document(document) = media.document.as_ref()? else {
        return None;
    };
    let file_name = file_name_from_document(document);
    if !is_manifest_candidate(&file_name, &document.mime_type) {
        return None;
    }
    let size = u64::try_from(document.size).ok()?;
    Some((
        ManifestDocumentMeta {
            peer_id: peer_id.to_string(),
            message_id,
            topic_id: message_topic_id(raw),
            file_name,
            mime_type: document.mime_type.clone(),
            size,
            modified_time: i64::from(raw.edit_date.unwrap_or(raw.date)),
        },
        media.clone(),
    ))
}

impl GrammersClient {
    pub(super) async fn read_manifest_document_impl(
        &self,
        peer_id: &str,
        message_id: i32,
    ) -> Result<ResolvedManifestDocument, ManifestOperationError> {
        {
            if message_id <= 0 {
                return Err(ManifestOperationError::InvalidRequest(
                    "invalid manifest message id".to_string(),
                ));
            }
            let input_peer = self.resolve_manifest_input_peer(peer_id).await?;
            let messages = fetch_messages_typed(&self.client, &input_peer, &[message_id])
                .await
                .map_err(ManifestOperationError::Telegram)?;
            let raw = messages
                .iter()
                .find(|message| raw_message_id(message) == Some(message_id))
                .ok_or_else(|| {
                    ManifestOperationError::manifest(
                        MANIFEST_NOT_FOUND,
                        format!("manifest message {message_id} was not found"),
                    )
                })?;
            let (meta, media) = manifest_document_from_message(raw, peer_id, message_id)
                .ok_or_else(|| {
                    ManifestOperationError::manifest(
                        MANIFEST_NOT_FOUND,
                        format!("message {message_id} is not a manifest document"),
                    )
                })?;
            let content = if meta.size > MANIFEST_MAX_BYTES {
                Err(ManifestContentError::TooLarge { size: meta.size })
            } else {
                let document = ClientDocument { raw: media };
                read_manifest_bytes(&self.client, &document, message_id).await
            };
            let manifest = match &content {
                Ok(bytes) => validate_manifest_document(&meta, Ok(bytes.as_slice()))?,
                Err(err) => validate_manifest_document(&meta, Err(err.clone()))?,
            };
            Ok(ResolvedManifestDocument {
                manifest,
                document: meta,
            })
        }
    }

    pub(super) async fn fetch_message_infos_impl(
        &self,
        peer_id: &str,
        message_ids: &[i32],
    ) -> Result<HashMap<i32, ManifestPartMessageInfo>, ManifestOperationError> {
        {
            let mut out = HashMap::new();
            if message_ids.is_empty() {
                return Ok(out);
            }
            let input_peer = self.resolve_manifest_input_peer(peer_id).await?;
            for batch in message_ids.chunks(PART_BATCH_LIMIT) {
                let messages = fetch_messages_typed(&self.client, &input_peer, batch)
                    .await
                    .map_err(ManifestOperationError::Telegram)?;
                let mut fetched: HashMap<i32, tl::enums::Message> = HashMap::new();
                for message in messages {
                    if let Some(id) = raw_message_id(&message) {
                        fetched.insert(id, message);
                    }
                }
                for &id in batch {
                    out.insert(
                        id,
                        part_message_info_from_message(id, fetched.get(&id)),
                    );
                }
            }
            Ok(out)
        }
    }

    pub(super) async fn delete_messages_batch_impl(
        &self,
        peer_id: &str,
        message_ids: &[i32],
    ) -> Result<(), ManifestOperationError> {
        {
            if message_ids.is_empty() {
                return Ok(());
            }
            let input_peer = self.resolve_manifest_input_peer(peer_id).await?;
            let channel = match &input_peer {
                tl::enums::InputPeer::Channel(channel) => Some(tl::enums::InputChannel::Channel(
                    tl::types::InputChannel {
                        channel_id: channel.channel_id,
                        access_hash: channel.access_hash,
                    },
                )),
                _ => None,
            };
            let mut last_error: Option<TelegramError> = None;
            for attempt in 0..MANIFEST_GET_MESSAGES_ATTEMPTS {
                if attempt > 0 {
                    tokio::time::sleep(Duration::from_millis(
                        MANIFEST_RETRY_BASE_MS * u64::from(attempt),
                    ))
                    .await;
                }
                let request: tl::enums::messages::AffectedMessages = match channel.clone() {
                    Some(channel) => {
                        let request = tl::functions::channels::DeleteMessages {
                            channel,
                            id: message_ids.to_vec(),
                        };
                        match tokio::time::timeout(
                            MANIFEST_DELETE_TIMEOUT,
                            self.client.invoke(&request),
                        )
                        .await
                        {
                            Ok(Ok(value)) => value,
                            Ok(Err(err)) => {
                                let error = map_invocation_error(err);
                                let retryable = matches!(
                                    error,
                                    TelegramError::Network | TelegramError::ServerError
                                );
                                last_error = Some(error);
                                if !retryable {
                                    break;
                                }
                                continue;
                            }
                            Err(_) => {
                                last_error = Some(TelegramError::Network);
                                continue;
                            }
                        }
                    }
                    None => {
                        let request = tl::functions::messages::DeleteMessages {
                            revoke: true,
                            id: message_ids.to_vec(),
                        };
                        match tokio::time::timeout(
                            MANIFEST_DELETE_TIMEOUT,
                            self.client.invoke(&request),
                        )
                        .await
                        {
                            Ok(Ok(value)) => value,
                            Ok(Err(err)) => {
                                let error = map_invocation_error(err);
                                let retryable = matches!(
                                    error,
                                    TelegramError::Network | TelegramError::ServerError
                                );
                                last_error = Some(error);
                                if !retryable {
                                    break;
                                }
                                continue;
                            }
                            Err(_) => {
                                last_error = Some(TelegramError::Network);
                                continue;
                            }
                        }
                    }
                };
                let _ = request;
                return Ok(());
            }
            Err(ManifestOperationError::Telegram(
                last_error.unwrap_or(TelegramError::Network),
            ))
        }
    }
}

pub(super) async fn fetch_manifest_page(
    client: &GrammersClient,
    peer_id: &str,
    offset_id: Option<i32>,
    min_id: Option<i32>,
    topic_id: Option<i32>,
) -> Result<TelegramManifestPage, TelegramError> {
    let input_peer = client.resolve_input_peer(peer_id, "manifest page").await?;
    let request = build_document_search_request(input_peer.clone(), offset_id, min_id, topic_id);
    let response = match tokio::time::timeout(SEARCH_RPC_TIMEOUT, client.client.invoke(&request))
        .await
    {
        Ok(Ok(response)) => response,
        Ok(Err(err)) => {
            log::warn!(
                "[telegram][manifest] document search failed peer_id={peer_id} detail={}",
                classify_invocation(&err)
            );
            return Err(super::login::map_invocation_error(err));
        }
        Err(_) => {
            log::warn!("[telegram][manifest] document search timed out peer_id={peer_id}");
            return Err(TelegramError::Network);
        }
    };
    let raw = raw_messages_from_response(response);
    let media_tracks = document_media_tracks_from_messages(&raw, peer_id, min_id, topic_id);
    let mut manifests = Vec::new();
    for raw_message in &raw {
        let Some(meta) = manifest_candidate_from_message(raw_message, peer_id, topic_id) else {
            continue;
        };
        if let Some(item) =
            process_candidate(client, &input_peer, raw_message, meta).await
        {
            manifests.push(item);
        }
    }
    let next_offset_id = if raw.len() == MANIFEST_PAGE_LIMIT as usize {
        let last_id = raw[raw.len() - 1].id();
        if last_id > min_id.unwrap_or(0) {
            Some(last_id)
        } else {
            None
        }
    } else {
        None
    };
    Ok(TelegramManifestPage {
        manifests,
        media_tracks,
        next_offset_id,
    })
}
