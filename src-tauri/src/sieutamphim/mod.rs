//! sieutamphim pure-HTTP resolver. Raw metadata stays in the Rust
//! `source_registry`; Tauri commands return opaque IDs only.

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
    StpEpisode, StpResolveResult, StpSearchResult, StpShowDetail, StpShowDetailView,
    StpShowSummary, StpShowSummaryView, StpUpdatesPage, StpUpdatesPageView,
};

use crate::sieutamphim::error::ErrorCode;
pub(crate) use crate::sieutamphim::error::StpError;
use crate::source_registry;

pub(crate) fn lookup_stp_show(show_id: &str) -> Result<source_registry::ShowRecord, StpError> {
    match source_registry::stp_show_lookup(show_id) {
        Ok(record) => Ok(record),
        Err(source_registry::LookupError::InvalidIdFormat) => Err(StpError::new(
            ErrorCode::InvalidIdFormat,
            "show_id",
            "legacy or malformed show id",
        )),
        Err(source_registry::LookupError::UnknownId) => Err(StpError::new(
            ErrorCode::UnknownShowId,
            "show_id",
            "show not in registry",
        )),
        Err(source_registry::LookupError::RegistryUnavailable) => Err(StpError::new(
            ErrorCode::RegistryUnavailable,
            "registry",
            "registry unavailable",
        )),
    }
}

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
    if error.code == ErrorCode::CoverNotFound {
        // Permanent poster miss (404/410): debug only, no warn noise.
        log::debug!("[video-source-2] {action} skipped: {error}");
    } else {
        log::warn!("[video-source-2] {action} failed: {error}");
    }
    crate::log_redaction::redact_text(&error.to_string())
}

fn convert_summary(show: &StpShowSummary) -> StpShowSummaryView {
    let id =
        source_registry::register_stp_show(&show.slug, Some(&show.url), show.poster.as_deref());
    StpShowSummaryView {
        id,
        title: show.title.clone(),
        lastmod: show.lastmod.clone(),
        has_cover: show.poster.is_some(),
    }
}

fn convert_updates(page: StpUpdatesPage) -> StpUpdatesPageView {
    StpUpdatesPageView {
        shows: page.shows.iter().map(convert_summary).collect(),
        latest_modified: page.latest_modified,
    }
}

fn convert_detail(detail: &StpShowDetail) -> StpShowDetailView {
    let id = source_registry::register_stp_show(
        &detail.slug,
        detail.url.as_deref(),
        detail.poster.as_deref(),
    );
    StpShowDetailView {
        id,
        title: detail.title.clone(),
        current_ep: detail.current_ep.clone(),
        servers: detail.servers.clone(),
        has_cover: detail.poster.is_some(),
        episodes: detail.episodes.clone(),
    }
}

#[tauri::command]
pub async fn video_source_2_list_shows() -> Result<Vec<StpShowSummaryView>, String> {
    let shows = resolve::list_shows(None)
        .await
        .map_err(|error| command_error("list_shows", &error))?;
    let views = shows.iter().map(convert_summary).collect();
    source_registry::flush();
    Ok(views)
}

#[tauri::command]
pub async fn video_source_2_fetch_updates(
    modified_after: Option<String>,
) -> Result<StpUpdatesPageView, String> {
    let page = resolve::fetch_updates(modified_after.as_deref(), None)
        .await
        .map_err(|error| command_error("fetch_updates", &error))?;
    let view = convert_updates(page);
    source_registry::flush();
    Ok(view)
}

#[tauri::command]
pub async fn video_source_2_search_shows(query: String) -> Result<Vec<StpShowSummaryView>, String> {
    let shows = resolve::search_shows(&query, None)
        .await
        .map_err(|error| command_error("search_shows", &error))?;
    let views = shows.iter().map(convert_summary).collect();
    source_registry::flush();
    Ok(views)
}

#[tauri::command]
pub async fn video_source_2_cache_cover(
    app: tauri::AppHandle,
    id: String,
) -> Result<String, String> {
    let record = match lookup_stp_show(&id) {
        Ok(record) => record,
        Err(error) => return Err(command_error("cache_cover", &error)),
    };
    let Some(poster) = record.image_url.as_deref() else {
        return Err(command_error(
            "cache_cover",
            &StpError::new(ErrorCode::CoverNotFound, "cover_url", "show has no cover"),
        ));
    };
    cover::cache_cover_command(&app, &id, poster, None)
        .await
        .map_err(|error| command_error("cache_cover", &error))
}

#[tauri::command]
pub async fn video_source_2_fetch_show(show_id: String) -> Result<StpShowDetailView, String> {
    let record = match lookup_stp_show(&show_id) {
        Ok(record) => record,
        Err(error) => return Err(command_error("fetch_show", &error)),
    };
    let detail = resolve::fetch_show(&record.slug, None)
        .await
        .map_err(|error| command_error("fetch_show", &error))?;
    let view = convert_detail(&detail);
    source_registry::flush();
    Ok(view)
}
