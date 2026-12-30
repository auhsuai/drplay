//! sieutamphim pure-HTTP resolver (Slice S1).
//!
//! Resolves the rotating public domain, hx (Abyss v5 MP4 chunk API) and kp
//! (HLS) streams, show + episode lists, and the sitemap catalog. Streaming
//! relay, Dexie persistence and UI live in later slices.

mod base_url;
mod client;
pub(crate) mod cover;
pub(crate) mod crypto;
mod error;
mod parse;
mod resolve;
mod types;

#[cfg(test)]
mod tests;

pub(crate) use client::USER_AGENT;
pub use cover::init_stp_covers_root;
pub(crate) use cover::read_stp_cover;
pub use types::{
    StpEpisode, StpResolveResult, StpSearchResult, StpShowDetail, StpShowSummary, StpUpdatesPage,
};

use crate::sieutamphim::error::StpError;

/// Crate-internal resolver entry point for the stream relay: resolves
/// server-side and flattens the error for command/log contexts.
pub(crate) async fn resolve_stream(
    slug: &str,
    ep: &str,
    server: Option<&str>,
    quality: Option<&str>,
    base_override: Option<&str>,
) -> Result<StpResolveResult, String> {
    resolve::resolve_stream(slug, ep, server, quality, base_override)
        .await
        .map_err(|error| crate::log_redaction::redact_text(&error.to_string()))
}

fn command_error(action: &str, error: &StpError) -> String {
    if error.code == error::ErrorCode::CoverNotFound {
        // Permanent poster miss (404/410): debug only, no warn noise.
        log::debug!("[video-source-2] {action} skipped: {error}");
    } else {
        log::warn!("[video-source-2] {action} failed: {error}");
    }
    crate::log_redaction::redact_text(&error.to_string())
}

#[tauri::command]
pub async fn sieutamphim_get_base_url(base_override: Option<String>) -> Result<String, String> {
    resolve::get_base_url(base_override.as_deref())
        .await
        .map_err(|error| command_error("get_base_url", &error))
}

#[tauri::command]
pub async fn sieutamphim_list_shows(
    base_override: Option<String>,
) -> Result<Vec<StpShowSummary>, String> {
    resolve::list_shows(base_override.as_deref())
        .await
        .map_err(|error| command_error("list_shows", &error))
}

#[tauri::command]
pub async fn sieutamphim_fetch_updates(
    modified_after: Option<String>,
    base_override: Option<String>,
) -> Result<StpUpdatesPage, String> {
    resolve::fetch_updates(modified_after.as_deref(), base_override.as_deref())
        .await
        .map_err(|error| command_error("fetch_updates", &error))
}

#[tauri::command]
pub async fn sieutamphim_search_shows(
    query: String,
    base_override: Option<String>,
) -> Result<Vec<StpShowSummary>, String> {
    resolve::search_shows(&query, base_override.as_deref())
        .await
        .map_err(|error| command_error("search_shows", &error))
}

#[tauri::command]
pub async fn sieutamphim_cache_cover(
    app: tauri::AppHandle,
    slug: String,
    poster: String,
    base_override: Option<String>,
) -> Result<String, String> {
    cover::cache_cover_command(&app, &slug, &poster, base_override.as_deref())
        .await
        .map_err(|error| command_error("cache_cover", &error))
}

#[tauri::command]
pub async fn sieutamphim_fetch_show(
    slug_or_url: String,
    base_override: Option<String>,
) -> Result<StpShowDetail, String> {
    resolve::fetch_show(&slug_or_url, base_override.as_deref())
        .await
        .map_err(|error| command_error("fetch_show", &error))
}

#[tauri::command]
pub async fn sieutamphim_resolve_stream(
    slug: String,
    ep: String,
    server: Option<String>,
    quality: Option<String>,
    base_override: Option<String>,
) -> Result<StpResolveResult, String> {
    resolve::resolve_stream(
        &slug,
        &ep,
        server.as_deref(),
        quality.as_deref(),
        base_override.as_deref(),
    )
    .await
    .map_err(|error| command_error("resolve_stream", &error))
}
