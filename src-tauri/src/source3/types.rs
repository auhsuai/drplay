//! Internal metadata and webview-facing DTOs for Video source 3.
//!
//! Raw slugs/URLs/embeds stay in the Rust resolver + [`crate::source_registry`];
//! view DTOs carry only opaque IDs and display metadata.

use serde::Serialize;

/// Raw curated show summary (never returned to the webview).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Source3ShowSummary {
    pub(crate) raw_slug: String,
    pub(crate) title: String,
    pub(crate) origin_title: Option<String>,
    pub(crate) year: Option<i32>,
    pub(crate) episode_badge: Option<String>,
    pub(crate) lang_badge: Option<String>,
    pub(crate) poster_url: Option<String>,
}

/// Raw show detail returned by the Worker-M parser.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Source3ShowDetail {
    pub(crate) raw_slug: String,
    pub(crate) title: String,
    pub(crate) origin_title: Option<String>,
    pub(crate) year: Option<i32>,
    pub(crate) quality: Option<String>,
    pub(crate) lang: Option<String>,
    pub(crate) content: Option<String>,
    pub(crate) categories: Vec<String>,
    pub(crate) countries: Vec<String>,
    pub(crate) episode_current: Option<String>,
    pub(crate) episode_total: Option<u32>,
    pub(crate) poster_url: Option<String>,
    pub(crate) servers: Vec<Source3ServerRaw>,
    pub(crate) episodes: Vec<Source3EpisodeGroupRaw>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Source3ServerRaw {
    pub(crate) key: String,
    pub(crate) label: String,
    pub(crate) kind: String,
    pub(crate) episode_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Source3EpisodeGroupRaw {
    pub(crate) key: String,
    pub(crate) label: String,
    pub(crate) choices: Vec<Source3ChoiceRaw>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Source3ChoiceRaw {
    pub(crate) source_kind: String,
    pub(crate) server_key: String,
    pub(crate) server_label: String,
    pub(crate) kind: String,
    pub(crate) playable: bool,
    pub(crate) raw_episode_slug: String,
    pub(crate) raw_episode_label: String,
    pub(crate) m3u8_url: Option<String>,
    pub(crate) embed_url: Option<String>,
    pub(crate) subtitle_url: Option<String>,
}

/// Webview-facing show summary: opaque ID + display metadata only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source3ShowSummaryView {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode_badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang_badge: Option<String>,
    #[serde(default)]
    pub has_cover: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source3ServerView {
    pub key: String,
    pub label: String,
    pub kind: String,
    pub episode_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source3EpisodeChoiceView {
    pub id: String,
    pub server_key: String,
    pub server_label: String,
    pub kind: String,
    pub playable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source3EpisodeView {
    pub key: String,
    pub label: String,
    pub choices: Vec<Source3EpisodeChoiceView>,
}

/// Webview-facing show detail: opaque IDs + display metadata only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source3ShowDetailView {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub categories: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub countries: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode_current: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode_total: Option<u32>,
    #[serde(default)]
    pub has_cover: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub servers: Vec<Source3ServerView>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub episodes: Vec<Source3EpisodeView>,
}
