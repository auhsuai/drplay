//! Wire types for Telegram manifest scanning (phase 3).

use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::telegram::types::TelegramAudioTrack;

/// Hard cap on a manifest JSON document. Real manifests are a few KiB; this
/// keeps a malformed/hostile document from ballooning scanner memory.
pub const MANIFEST_MAX_BYTES: u64 = 4 * 1024 * 1024;
/// Documents fetched per `messages.search` page (same as the audio scanner).
pub const MANIFEST_PAGE_LIMIT: i32 = 100;
/// Bounded retries when downloading a manifest document fails transiently.
pub const MANIFEST_READ_ATTEMPTS: u32 = 3;
/// Per-chunk timeout for the manifest document download.
pub const MANIFEST_READ_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramManifestPartStatus {
    pub index: u32,
    pub file_name: String,
    pub size: u64,
    pub sha256: String,
    pub message_id: i32,
    /// `ok` | `missing` | `corrupt`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramManifestItem {
    pub peer_id: String,
    /// The manifest document message id.
    pub message_id: i32,
    #[serde(default)]
    pub topic_id: Option<i32>,
    /// Manifest document file name as stored in Telegram.
    pub file_name: String,
    /// Telegram edit/creation time (Unix seconds), matching audio tracks.
    pub modified_time: i64,
    /// `ok` | `incomplete` | `invalid`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_name: Option<String>,
    pub total_size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest_peer_id: Option<String>,
    #[serde(default)]
    pub manifest_topic_id: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    pub parts: Vec<TelegramManifestPartStatus>,
    /// Every part message id named by the manifest (even when invalid), so
    /// the library can hide those messages without deleting them.
    pub part_message_ids: Vec<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct TelegramManifestPage {
    pub manifests: Vec<TelegramManifestItem>,
    /// Media documents found in the same document-filter pass (videos and
    /// plain audio documents). Manifests and split parts are excluded.
    #[serde(default)]
    pub media_tracks: Vec<TelegramAudioTrack>,
    pub next_offset_id: Option<i32>,
}
