//! Serde DTOs for the sieutamphim commands. Field names serialize as camelCase
//! to match the other Tauri commands in this crate.
//!
//! URLs stored in DTOs (posters, thumbnails, show paths) are relative paths
//! without the site host, because the public domain rotates.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StpShowSummary {
    pub slug: String,
    pub title: String,
    /// Relative show path, e.g. `/xem-phim/<slug>/`.
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poster: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lastmod: Option<String>,
}

/// One snapshot of sitemap entries newer than a cursor. `latestModified` is
/// the newest `lastmod` in the whole sitemap (even when `shows` is empty).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StpUpdatesPage {
    pub shows: Vec<StpShowSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_modified: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StpEpisode {
    pub ep: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub servers: Vec<String>,
    #[serde(default)]
    pub has_hx: bool,
    #[serde(default)]
    pub has_kp: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StpShowDetail {
    pub slug: String,
    pub title: String,
    /// Relative show path, e.g. `/xem-phim/<slug>/`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poster: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_ep: Option<String>,
    #[serde(default)]
    pub servers: Vec<String>,
    pub episodes: Vec<StpEpisode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StpResolveResult {
    /// `hx` (Abyss v5 MP4 chunk API) or `kp` (HLS).
    pub engine: String,
    /// Server actually resolved (`hx` or `kp`).
    pub server: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub md5_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub res_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub abyss_slug: Option<String>,
    /// Suggested chunk size for the `/mp4/.../<chunkSize>/<idx>` token path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_size: Option<u64>,
    /// Hosts (`<sub>.sssrr.org`) that accept the `/sora/...` chunk token.
    #[serde(default)]
    pub services: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// kp master playlist URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub m3u8_url: Option<String>,
    /// kp variant playlist URL resolved from the master playlist.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant_url: Option<String>,
    /// Headers the relay must send upstream (hx: Referer abysscdn).
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StpSearchResult {
    pub slug: String,
    pub title: String,
    /// Relative show path, e.g. `/xem-phim/<slug>/`.
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumb: Option<String>,
}

// ---------------------------------------------------------------------------
// Webview-facing DTOs: opaque IDs only, no source URLs/paths/slugs.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StpShowSummaryView {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lastmod: Option<String>,
    #[serde(default)]
    pub has_cover: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StpShowDetailView {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_ep: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub servers: Vec<String>,
    #[serde(default)]
    pub has_cover: bool,
    pub episodes: Vec<StpEpisode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StpUpdatesPageView {
    pub shows: Vec<StpShowSummaryView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_modified: Option<String>,
}
