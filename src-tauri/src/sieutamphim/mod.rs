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
        .map_err(|error| error.to_string())
}

fn command_error(action: &str, context: &str, error: &StpError) -> String {
    if error.code == error::ErrorCode::CoverNotFound {
        // Permanent poster miss (404/410): debug only, no warn noise.
        log::debug!("[sieutamphim] {action} skipped for {context}: {error}");
    } else {
        log::warn!("[sieutamphim] {action} failed for {context}: {error}");
    }
    error.to_string()
}

fn short_context(value: &str) -> String {
    let trimmed = value.trim();
    let mut out: String = trimmed.chars().take(80).collect();
    if trimmed.chars().count() > 80 {
        out.push('…');
    }
    out
}

fn override_context(base_override: Option<&str>) -> &'static str {
    match base_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(_) => "override=Some",
        None => "override=None",
    }
}

#[tauri::command]
pub async fn sieutamphim_get_base_url(base_override: Option<String>) -> Result<String, String> {
    let context = override_context(base_override.as_deref());
    resolve::get_base_url(base_override.as_deref())
        .await
        .map_err(|error| command_error("get_base_url", context, &error))
}

#[tauri::command]
pub async fn sieutamphim_list_shows(
    base_override: Option<String>,
) -> Result<Vec<StpShowSummary>, String> {
    let context = override_context(base_override.as_deref());
    resolve::list_shows(base_override.as_deref())
        .await
        .map_err(|error| command_error("list_shows", context, &error))
}

#[tauri::command]
pub async fn sieutamphim_fetch_updates(
    modified_after: Option<String>,
    base_override: Option<String>,
) -> Result<StpUpdatesPage, String> {
    let after_context = match modified_after
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => format!("modified_after={:?}", short_context(value)),
        None => "modified_after=None".to_string(),
    };
    let context = format!(
        "{after_context} {}",
        override_context(base_override.as_deref())
    );
    resolve::fetch_updates(modified_after.as_deref(), base_override.as_deref())
        .await
        .map_err(|error| command_error("fetch_updates", &context, &error))
}

#[tauri::command]
pub async fn sieutamphim_search_shows(
    query: String,
    base_override: Option<String>,
) -> Result<Vec<StpShowSummary>, String> {
    let context = format!(
        "query={:?} {}",
        short_context(&query),
        override_context(base_override.as_deref())
    );
    resolve::search_shows(&query, base_override.as_deref())
        .await
        .map_err(|error| command_error("search_shows", &context, &error))
}

#[tauri::command]
pub async fn sieutamphim_cache_cover(
    app: tauri::AppHandle,
    slug: String,
    poster: String,
    base_override: Option<String>,
) -> Result<String, String> {
    let context = format!(
        "slug={:?} {}",
        short_context(&slug),
        override_context(base_override.as_deref())
    );
    cover::cache_cover_command(&app, &slug, &poster, base_override.as_deref())
        .await
        .map_err(|error| command_error("cache_cover", &context, &error))
}

#[tauri::command]
pub async fn sieutamphim_fetch_show(
    slug_or_url: String,
    base_override: Option<String>,
) -> Result<StpShowDetail, String> {
    let context = format!(
        "input={:?} {}",
        short_context(&slug_or_url),
        override_context(base_override.as_deref())
    );
    resolve::fetch_show(&slug_or_url, base_override.as_deref())
        .await
        .map_err(|error| command_error("fetch_show", &context, &error))
}

#[tauri::command]
pub async fn sieutamphim_resolve_stream(
    slug: String,
    ep: String,
    server: Option<String>,
    quality: Option<String>,
    base_override: Option<String>,
) -> Result<StpResolveResult, String> {
    let context = format!(
        "slug={:?} ep={:?} server={:?} quality={:?} {}",
        short_context(&slug),
        short_context(&ep),
        server
            .as_deref()
            .map(short_context)
            .unwrap_or_else(|| "auto".to_string()),
        quality
            .as_deref()
            .map(short_context)
            .unwrap_or_else(|| "best".to_string()),
        override_context(base_override.as_deref())
    );
    resolve::resolve_stream(
        &slug,
        &ep,
        server.as_deref(),
        quality.as_deref(),
        base_override.as_deref(),
    )
    .await
    .map_err(|error| command_error("resolve_stream", &context, &error))
}
