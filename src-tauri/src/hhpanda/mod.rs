//! HHPanda (hhpanda.st) pure-HTTP resolver. Raw metadata stays in the Rust
//! `source_registry`; Tauri commands return opaque IDs only.

mod client;
pub(crate) mod cover;
mod crypto;
mod error;
mod parse;
pub(crate) mod resolve;
mod types;

#[cfg(test)]
mod tests;

pub use cover::init_hhpanda_covers_root;
pub(crate) use cover::read_hhpanda_cover;
pub use types::{
    HhpandaEpisode, HhpandaEpisodeView, HhpandaPart, HhpandaResolveResult, HhpandaShowDetail,
    HhpandaShowDetailView, HhpandaShowSummary, HhpandaShowSummaryView, HhpandaUpdatesPage,
    HhpandaUpdatesPageView,
};

use crate::hhpanda::error::{ErrorCode, HhpandaError};
pub(crate) use crate::hhpanda::resolve::resolve_stream;
use crate::hhpanda::resolve::{fetch_show, fetch_updates, list_shows, search_shows};
use crate::source_registry;

fn command_error(action: &str, error: &HhpandaError) -> String {
    if error.code == ErrorCode::CoverNotFound {
        // Permanent cover miss (404/410): debug only, no warn noise.
        log::debug!("[video-source-1] {action} skipped: {error}");
    } else {
        log::warn!("[video-source-1] {action} failed: {error}");
    }
    crate::log_redaction::redact_text(&error.to_string())
}

fn convert_summary(show: &HhpandaShowSummary) -> HhpandaShowSummaryView {
    let id =
        source_registry::register_hhpanda_show(&show.slug, &show.url, show.thumbnail.as_deref());
    HhpandaShowSummaryView {
        id,
        title: show.title.clone(),
        en_name: show.en_name.clone(),
        modified: show.modified.clone(),
        has_cover: show.thumbnail.is_some(),
    }
}

fn convert_updates(page: HhpandaUpdatesPage) -> HhpandaUpdatesPageView {
    HhpandaUpdatesPageView {
        shows: page.shows.iter().map(convert_summary).collect(),
        latest_modified: page.latest_modified,
    }
}

fn convert_detail(detail: &HhpandaShowDetail) -> HhpandaShowDetailView {
    let show_id = source_registry::register_hhpanda_show(
        &detail.slug,
        &detail.url,
        detail.thumbnail.as_deref(),
    );
    let episodes = detail
        .episodes
        .iter()
        .map(|episode| HhpandaEpisodeView {
            id: source_registry::register_hhpanda_episode(
                &show_id,
                &detail.slug,
                &episode.post_id,
                &episode.ep,
                episode.sv,
                &episode.href,
            ),
            ep: episode.ep.clone(),
            sv: episode.sv,
            label: episode.label.clone(),
        })
        .collect();
    HhpandaShowDetailView {
        id: show_id,
        title: detail.title.clone(),
        has_cover: detail.thumbnail.is_some(),
        episodes,
    }
}

#[tauri::command]
pub async fn video_source_1_search_shows(
    query: String,
) -> Result<Vec<HhpandaShowSummaryView>, String> {
    let shows = search_shows(&query)
        .await
        .map_err(|error| command_error("search", &error))?;
    let views = shows.iter().map(convert_summary).collect();
    source_registry::flush();
    Ok(views)
}

#[tauri::command]
pub async fn video_source_1_list_shows() -> Result<Vec<HhpandaShowSummaryView>, String> {
    let shows = list_shows()
        .await
        .map_err(|error| command_error("list_shows", &error))?;
    let views = shows.iter().map(convert_summary).collect();
    source_registry::flush();
    Ok(views)
}

#[tauri::command]
pub async fn video_source_1_fetch_updates(
    modified_after: Option<String>,
) -> Result<HhpandaUpdatesPageView, String> {
    let page = fetch_updates(modified_after.as_deref())
        .await
        .map_err(|error| command_error("fetch_updates", &error))?;
    let view = convert_updates(page);
    source_registry::flush();
    Ok(view)
}

#[tauri::command]
pub async fn video_source_1_fetch_show(show_id: String) -> Result<HhpandaShowDetailView, String> {
    let Some(record) = source_registry::hhpanda_show(&show_id) else {
        return Err(command_error(
            "fetch_show",
            &HhpandaError::new(ErrorCode::InvalidInput, "show_id", "unknown show id"),
        ));
    };
    let detail = fetch_show(&record.slug)
        .await
        .map_err(|error| command_error("fetch_show", &error))?;
    let view = convert_detail(&detail);
    source_registry::flush();
    Ok(view)
}

#[tauri::command]
pub async fn video_source_1_cache_cover(
    app: tauri::AppHandle,
    id: String,
) -> Result<String, String> {
    let Some(record) = source_registry::hhpanda_show(&id) else {
        return Err(command_error(
            "cache_cover",
            &HhpandaError::new(ErrorCode::InvalidInput, "cover_id", "unknown show id"),
        ));
    };
    let Some(thumbnail) = record.image_url.as_deref() else {
        return Err(command_error(
            "cache_cover",
            &HhpandaError::new(ErrorCode::CoverNotFound, "cover_url", "show has no cover"),
        ));
    };
    // The opaque id is also the cover file key: the local path persisted in
    // Dexie never carries the source slug.
    cover::cache_cover_command(&app, &id, thumbnail)
        .await
        .map_err(|error| command_error("cache_cover", &error))
}
