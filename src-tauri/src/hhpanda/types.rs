//! Serde DTOs for the HHPanda commands. Field names serialize as camelCase to
//! match the other Tauri commands in this crate.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaShowSummary {
    pub slug: String,
    pub title: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub en_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified: Option<String>,
}

/// One page-set of shows changed since a cursor (WP REST `modified_after`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaUpdatesPage {
    pub shows: Vec<HhpandaShowSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_modified: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaEpisode {
    pub post_id: String,
    pub ep: String,
    pub sv: u8,
    pub href: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaShowDetail {
    pub slug: String,
    pub title: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
    pub episodes: Vec<HhpandaEpisode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaPart {
    pub url: String,
    pub upload_id: String,
}

/// Everything Slice 2 needs to serve the stream without calling the network
/// again: playlist texts (`playlists` keyed by the server's virtual path),
/// `master` path, `parts` (url + TikTok upload_id), HLS `keys`, `squarePixels`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaResolveResult {
    pub engine: String,
    pub qtype: String,
    pub sv: u8,
    pub video_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embed_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default = "empty_array")]
    pub replicas: serde_json::Value,
    #[serde(default)]
    pub has_hls: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intro_secs: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outro_secs: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub square_pixels: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub master: Option<String>,
    #[serde(default)]
    pub playlists: BTreeMap<String, String>,
    #[serde(default = "empty_object")]
    pub keys: serde_json::Value,
    #[serde(default)]
    pub parts: Vec<HhpandaPart>,
}

fn empty_array() -> serde_json::Value {
    serde_json::Value::Array(Vec::new())
}

fn empty_object() -> serde_json::Value {
    serde_json::Value::Object(serde_json::Map::new())
}

// ---------------------------------------------------------------------------
// Webview-facing DTOs: opaque IDs only, never source URLs/hrefs/post ids.
// Raw records stay in `source_registry` on the Rust side.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaShowSummaryView {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub en_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified: Option<String>,
    #[serde(default)]
    pub has_cover: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaEpisodeView {
    pub id: String,
    pub ep: String,
    pub sv: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaShowDetailView {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub has_cover: bool,
    pub episodes: Vec<HhpandaEpisodeView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaUpdatesPageView {
    pub shows: Vec<HhpandaShowSummaryView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_modified: Option<String>,
}
