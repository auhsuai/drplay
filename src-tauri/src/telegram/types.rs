use base64::Engine as _;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramProfile {
    pub id: i64,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub full_name: String,
    pub username: Option<String>,
    pub avatar_data_url: Option<String>,
}

/// Minimal fields extracted from a Telegram User, before avatar is attached.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BasicProfile {
    pub id: i64,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub full_name: String,
    pub username: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedProfile {
    pub basic: BasicProfile,
    pub avatar_bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentCodeInfo {
    pub phone_code_hash: String,
    pub code_type: String,
    pub code_length: i32,
    pub timeout_secs: i32,
    pub next_code_type: Option<String>,
    pub email_pattern: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramStatus {
    pub available: bool,
    pub connected: bool,
    pub profile: Option<TelegramProfile>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramCodeRequestResult {
    pub flow_id: String,
    pub code_type: String,
    pub code_length: i32,
    pub timeout_secs: i32,
    pub next_code_type: Option<String>,
    pub email_pattern: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum TelegramSignInResult {
    Connected { profile: TelegramProfile },
    PasswordRequired { hint: Option<String> },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramChat {
    pub peer_id: String,
    pub title: String,
    pub kind: String,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub forum: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramForumTopic {
    pub id: i32,
    pub title: String,
    pub icon_color: i32,
    /// Telegram emoji ids are 64-bit; string keeps JS clients from losing precision.
    #[serde(default)]
    pub icon_emoji_id: Option<String>,
    pub closed: bool,
    pub hidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramAudioTrack {
    pub peer_id: String,
    pub message_id: i32,
    pub title: String,
    pub performer: String,
    pub duration_secs: u32,
    pub file_name: String,
    pub file_size: u64,
    #[serde(default)]
    pub topic_id: Option<i32>,
    /// Telegram message edit date when present, else the original date (Unix seconds).
    pub modified_time: i64,
    /// Document MIME type when scanned from the document pass (video/audio).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramAudioPage {
    pub tracks: Vec<TelegramAudioTrack>,
    pub next_offset_id: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DialogPeerKind {
    User,
    Channel,
    Group,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DialogEntry {
    pub peer_id: String,
    pub title: String,
    pub kind: DialogPeerKind,
    pub username: Option<String>,
    pub forum: bool,
}

pub(crate) fn joined_chats_from_dialogs(entries: Vec<DialogEntry>) -> Vec<TelegramChat> {
    entries
        .into_iter()
        .filter_map(|entry| {
            let kind = match entry.kind {
                DialogPeerKind::User => return None,
                DialogPeerKind::Channel => "channel",
                DialogPeerKind::Group => "group",
            };
            let title = entry.title.trim();
            let title = if title.is_empty() {
                "Untitled".to_string()
            } else {
                title.to_string()
            };
            let username = entry
                .username
                .map(|name| name.trim().trim_start_matches('@').to_string())
                .filter(|name| !name.is_empty());
            Some(TelegramChat {
                peer_id: entry.peer_id,
                title,
                kind: kind.to_string(),
                username,
                forum: entry.forum,
            })
        })
        .collect()
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredProfile {
    pub id: i64,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub full_name: String,
    pub username: Option<String>,
}

impl StoredProfile {
    pub fn from_basic(basic: &BasicProfile) -> Self {
        Self {
            id: basic.id,
            first_name: basic.first_name.clone(),
            last_name: basic.last_name.clone(),
            full_name: basic.full_name.clone(),
            username: basic.username.clone(),
        }
    }

}

pub(crate) fn avatar_data_url(bytes: &[u8]) -> String {
    format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

pub(crate) fn build_profile(basic: &BasicProfile, avatar_bytes: Option<&[u8]>) -> TelegramProfile {
    let avatar_data_url = avatar_bytes
        .filter(|bytes| !bytes.is_empty())
        .map(avatar_data_url);
    TelegramProfile {
        id: basic.id,
        first_name: basic.first_name.clone(),
        last_name: basic.last_name.clone(),
        full_name: basic.full_name.clone(),
        username: basic.username.clone(),
        avatar_data_url,
    }
}

pub(crate) fn build_full_name(first_name: Option<&str>, last_name: Option<&str>) -> String {
    match (first_name, last_name) {
        (Some(first), Some(last)) => format!("{first} {last}"),
        (Some(first), None) => first.to_string(),
        (None, Some(last)) => last.to_string(),
        (None, None) => String::new(),
    }
}
