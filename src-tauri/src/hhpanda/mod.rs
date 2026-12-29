//! HHPanda (hhpanda.st) pure-HTTP resolver.
//!
//! Slice 1 only: search shows, parse show pages, resolve a stream through the
//! Secure Player handshake, and return the decrypted playback description.
//! Streaming relay, Dexie persistence and UI live in later slices.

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
    HhpandaEpisode, HhpandaPart, HhpandaResolveResult, HhpandaShowDetail, HhpandaShowSummary,
    HhpandaUpdatesPage,
};

use crate::hhpanda::error::HhpandaError;
pub(crate) use crate::hhpanda::resolve::resolve_stream;
use crate::hhpanda::resolve::{fetch_show, fetch_updates, list_shows, search_shows};

fn command_error(action: &str, context: &str, error: &HhpandaError) -> String {
    if error.code == error::ErrorCode::CoverNotFound {
        // Permanent cover miss (404/410): debug only, no warn noise.
        log::debug!("[hhpanda] {action} skipped for {context}: {error}");
    } else {
        log::warn!("[hhpanda] {action} failed for {context}: {error}");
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

#[tauri::command]
pub async fn hhpanda_search_shows(query: String) -> Result<Vec<HhpandaShowSummary>, String> {
    search_shows(&query).await.map_err(|error| {
        command_error(
            "search",
            &format!("query={:?}", short_context(&query)),
            &error,
        )
    })
}

#[tauri::command]
pub async fn hhpanda_list_shows() -> Result<Vec<HhpandaShowSummary>, String> {
    list_shows()
        .await
        .map_err(|error| command_error("list_shows", "wp-json posts", &error))
}

#[tauri::command]
pub async fn hhpanda_fetch_updates(
    modified_after: Option<String>,
) -> Result<HhpandaUpdatesPage, String> {
    let context = match modified_after
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => format!("modified_after={:?}", short_context(value)),
        None => "modified_after=None".to_string(),
    };
    fetch_updates(modified_after.as_deref())
        .await
        .map_err(|error| command_error("fetch_updates", &context, &error))
}

#[tauri::command]
pub async fn hhpanda_fetch_show(slug_or_url: String) -> Result<HhpandaShowDetail, String> {
    fetch_show(&slug_or_url).await.map_err(|error| {
        command_error(
            "fetch_show",
            &format!("input={:?}", short_context(&slug_or_url)),
            &error,
        )
    })
}

#[tauri::command]
pub async fn hhpanda_cache_cover(
    app: tauri::AppHandle,
    slug: String,
    url: String,
) -> Result<String, String> {
    cover::cache_cover_command(&app, &slug, &url)
        .await
        .map_err(|error| {
            command_error(
                "cache_cover",
                &format!("slug={:?}", short_context(&slug)),
                &error,
            )
        })
}

#[tauri::command]
pub async fn hhpanda_resolve_stream(
    post_id: String,
    ep: String,
    sv: u8,
    quality: String,
) -> Result<HhpandaResolveResult, String> {
    let context = format!(
        "post_id={} ep={} sv={} quality={}",
        short_context(&post_id),
        short_context(&ep),
        sv,
        short_context(&quality)
    );
    resolve_stream(&post_id, &ep, sv, &quality)
        .await
        .map_err(|error| command_error("resolve_stream", &context, &error))
}
