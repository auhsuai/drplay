//! Video source 3 metadata resolver and Tauri commands (Slice M1).
//!
//! Raw metadata (source slugs, stream/embed/subtitle URLs, poster URLs) stays
//! in the Rust resolver and the DPAPI-protected `source_registry`. Commands
//! return opaque `vs3_`/`ve3_` IDs plus display metadata only. Unsupported
//! sources (NC/OF/OP/VP, invalid VM groups) are dropped in the parser: no
//! server, no episode, no opaque ID, no registry row, no Dexie/log trace.

pub(crate) mod client;
pub(crate) mod cover;
pub(crate) mod error;
pub(crate) mod parse;
pub(crate) mod resolve;
mod types;

#[cfg(test)]
mod tests;

pub use cover::init_source3_covers_root;
pub(crate) use cover::read_source3_cover;
pub use types::{
    Source3EpisodeChoiceView, Source3EpisodeView, Source3ServerView, Source3ShowDetailView,
    Source3ShowSummaryView,
};

use crate::source_registry::{self, Source3EpisodeRecord};
use error::{ErrorCode, Source3Error};

fn lookup_source3_show(show_id: &str) -> Result<source_registry::ShowRecord, Source3Error> {
    match source_registry::source3_show_lookup(show_id) {
        Ok(record) => Ok(record),
        Err(source_registry::LookupError::InvalidIdFormat) => Err(Source3Error::new(
            ErrorCode::InvalidIdFormat,
            "show_id",
            "legacy or malformed show id",
        )),
        Err(source_registry::LookupError::UnknownId) => Err(Source3Error::new(
            ErrorCode::UnknownShowId,
            "show_id",
            "show not in registry",
        )),
        Err(source_registry::LookupError::RegistryUnavailable) => Err(Source3Error::new(
            ErrorCode::RegistryUnavailable,
            "registry",
            "registry unavailable",
        )),
    }
}

fn command_error(action: &str, error: &Source3Error) -> String {
    if error.code == ErrorCode::CoverNotFound {
        log::debug!("[video-source-3] {action} skipped: {error}");
    } else {
        log::warn!("[video-source-3] {action} failed: {error}");
    }
    crate::log_redaction::redact_text(&error.to_string())
}

pub(crate) fn convert_summary(show: &types::Source3ShowSummary) -> Source3ShowSummaryView {
    let id =
        source_registry::register_source3_show(&show.raw_slug, None, show.poster_url.as_deref());
    Source3ShowSummaryView {
        id,
        title: show.title.clone(),
        origin_title: show.origin_title.clone(),
        year: show.year,
        episode_badge: show.episode_badge.clone(),
        lang_badge: show.lang_badge.clone(),
        has_cover: show.poster_url.is_some(),
    }
}

fn empty_detail_view(id: String, detail: &types::Source3ShowDetail) -> Source3ShowDetailView {
    Source3ShowDetailView {
        id,
        title: detail.title.clone(),
        origin_title: detail.origin_title.clone(),
        year: detail.year,
        quality: detail.quality.clone(),
        lang: detail.lang.clone(),
        content: detail.content.clone(),
        categories: detail.categories.clone(),
        countries: detail.countries.clone(),
        episode_current: detail.episode_current.clone(),
        episode_total: detail.episode_total,
        has_cover: detail.poster_url.is_some(),
        servers: Vec::new(),
        episodes: Vec::new(),
    }
}

fn build_detail_view(show_id: &str, detail: &types::Source3ShowDetail) -> Source3ShowDetailView {
    let servers = detail
        .servers
        .iter()
        .map(|server| Source3ServerView {
            key: server.key.clone(),
            label: server.label.clone(),
            kind: server.kind.clone(),
            episode_count: server.episode_count,
        })
        .collect::<Vec<_>>();

    let episodes = detail
        .episodes
        .iter()
        .map(|group| {
            let choices = group
                .choices
                .iter()
                .map(|choice| {
                    let record = Source3EpisodeRecord {
                        show_id: show_id.to_string(),
                        show_slug: detail.raw_slug.clone(),
                        source_kind: choice.source_kind.clone(),
                        server_key: choice.server_key.clone(),
                        server_label: choice.server_label.clone(),
                        episode_key: group.key.clone(),
                        episode_slug: choice.raw_episode_slug.clone(),
                        episode_label: choice.raw_episode_label.clone(),
                        media_kind: choice.kind.clone(),
                        m3u8_url: choice.m3u8_url.clone(),
                        embed_url: choice.embed_url.clone(),
                        subtitle_url: choice.subtitle_url.clone(),
                    };
                    let id = source_registry::register_source3_episode(record);
                    Source3EpisodeChoiceView {
                        id,
                        server_key: choice.server_key.clone(),
                        server_label: choice.server_label.clone(),
                        kind: choice.kind.clone(),
                        playable: choice.playable,
                    }
                })
                .collect::<Vec<_>>();
            Source3EpisodeView {
                key: group.key.clone(),
                label: group.label.clone(),
                choices,
            }
        })
        .collect::<Vec<_>>();

    Source3ShowDetailView {
        id: show_id.to_string(),
        title: detail.title.clone(),
        origin_title: detail.origin_title.clone(),
        year: detail.year,
        quality: detail.quality.clone(),
        lang: detail.lang.clone(),
        content: detail.content.clone(),
        categories: detail.categories.clone(),
        countries: detail.countries.clone(),
        episode_current: detail.episode_current.clone(),
        episode_total: detail.episode_total,
        has_cover: detail.poster_url.is_some(),
        servers,
        episodes,
    }
}

/// Convert raw detail to the webview DTO. If no supported server survives
/// parsing, return an empty view and register neither show nor episodes.
/// Used by offline tests and live smoke; production commands pass their
/// existing opaque show ID through `build_detail_view` to keep IDs stable.
#[allow(dead_code)]
pub(crate) fn convert_detail(detail: &types::Source3ShowDetail) -> Source3ShowDetailView {
    if detail.servers.is_empty() || detail.episodes.is_empty() {
        return empty_detail_view(String::new(), detail);
    }
    let id = source_registry::register_source3_show(
        &detail.raw_slug,
        None,
        detail.poster_url.as_deref(),
    );
    build_detail_view(&id, detail)
}

#[tauri::command]
pub async fn video_source_3_list_shows() -> Result<Vec<Source3ShowSummaryView>, String> {
    let shows = resolve::list_shows()
        .await
        .map_err(|error| command_error("list_shows", &error))?;
    let views = shows.iter().map(convert_summary).collect();
    source_registry::flush();
    Ok(views)
}

#[tauri::command]
pub async fn video_source_3_search_shows(
    query: String,
) -> Result<Vec<Source3ShowSummaryView>, String> {
    let shows = resolve::search_shows(&query)
        .await
        .map_err(|error| command_error("search_shows", &error))?;
    let views = shows.iter().map(convert_summary).collect();
    source_registry::flush();
    Ok(views)
}

#[tauri::command]
pub async fn video_source_3_fetch_show(show_id: String) -> Result<Source3ShowDetailView, String> {
    let record =
        lookup_source3_show(&show_id).map_err(|error| command_error("fetch_show", &error))?;
    let detail = resolve::fetch_show(&record.slug)
        .await
        .map_err(|error| command_error("fetch_show", &error))?;
    // Refresh server-side metadata (poster/slug) while keeping the existing
    // opaque show ID stable.
    source_registry::register_source3_show(
        &record.slug,
        None,
        detail.poster_url.as_deref().or(record.image_url.as_deref()),
    );
    let view = if detail.servers.is_empty() || detail.episodes.is_empty() {
        empty_detail_view(show_id, &detail)
    } else {
        build_detail_view(&show_id, &detail)
    };
    source_registry::flush();
    Ok(view)
}

#[tauri::command]
pub async fn video_source_3_cache_cover(
    app: tauri::AppHandle,
    id: String,
) -> Result<String, String> {
    let record = lookup_source3_show(&id).map_err(|error| command_error("cache_cover", &error))?;
    let Some(poster) = record.image_url.as_deref() else {
        return Err(command_error(
            "cache_cover",
            &Source3Error::new(ErrorCode::CoverNotFound, "cover_url", "show has no cover"),
        ));
    };
    cover::cache_cover_command(&app, &id, poster)
        .await
        .map_err(|error| command_error("cache_cover", &error))
}
