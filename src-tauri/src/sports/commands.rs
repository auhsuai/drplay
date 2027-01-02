//! Tauri commands + in-process list cache for the sports data layer.
//!
//! `sports_list_matches` caches a successful merged list for 10 seconds so a
//! burst of frontend calls does not hammer the providers. All providers
//! failing returns `Err`; any successful provider (even with zero tracked
//! matches) returns `Ok` with `sourcesFailed` describing the rest.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::client::{self, SportsTransport};
use super::error::{ErrorCode, SportsError};
use super::health;
use super::merge;
use super::providers;
use super::sources;
use super::time;
use super::types::{
    ProviderMatch, SourceFailure, SportsHealth, SportsListResult, SportsMatch, SportsMatchSources,
};
use crate::source_registry;

pub(crate) const LIST_CACHE_TTL: Duration = Duration::from_secs(10);

struct CachedList {
    result: SportsListResult,
    stored_at: Instant,
}

pub(crate) struct ListCache {
    inner: Mutex<Option<CachedList>>,
}

impl ListCache {
    pub(crate) fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<CachedList>> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn get(&self, now: Instant) -> Option<SportsListResult> {
        let guard = self.lock();
        let cached = guard.as_ref()?;
        match now.checked_duration_since(cached.stored_at) {
            Some(age) if age < LIST_CACHE_TTL => Some(cached.result.clone()),
            _ => None,
        }
    }

    pub(crate) fn store_at(&self, result: SportsListResult, at: Instant) {
        let mut guard = self.lock();
        *guard = Some(CachedList {
            result,
            stored_at: at,
        });
    }
}

fn global_cache() -> &'static ListCache {
    static CACHE: OnceLock<ListCache> = OnceLock::new();
    CACHE.get_or_init(ListCache::new)
}

type ProviderOutcome = (&'static str, Result<Vec<ProviderMatch>, SportsError>);

pub(crate) fn build_list_result(
    outcomes: Vec<ProviderOutcome>,
    now_epoch: i64,
) -> Result<SportsListResult, SportsError> {
    let mut sources_ok = Vec::new();
    let mut sources_failed = Vec::new();
    let mut items = Vec::new();
    for (source, outcome) in outcomes {
        match outcome {
            Ok(matches) => {
                sources_ok.push(source.to_string());
                items.extend(matches);
            }
            Err(error) => {
                let source_alias = crate::log_redaction::redact_text(source);
                let detail = crate::log_redaction::redact_text(&error.detail);
                log::warn!(
                    "[sports] provider {source_alias} failed: {} [{}] {detail}",
                    error.code.as_str(),
                    crate::log_redaction::redact_text(error.stage)
                );
                sources_failed.push(SourceFailure {
                    source: source.to_string(),
                    code: Some(error.code.as_str().to_string()),
                    message: detail,
                });
            }
        }
    }
    if sources_ok.is_empty() {
        let summary = if sources_failed.is_empty() {
            "no providers configured".to_string()
        } else {
            sources_failed
                .iter()
                .map(|failure| {
                    format!(
                        "{}={}: {}",
                        crate::log_redaction::redact_text(&failure.source),
                        failure.code.as_deref().unwrap_or("unknown"),
                        crate::log_redaction::redact_text(&failure.message)
                    )
                })
                .collect::<Vec<_>>()
                .join("; ")
        };
        return Err(SportsError::new(
            ErrorCode::AllProvidersFailed,
            "list_matches",
            format!("all sports providers failed: {summary}"),
        ));
    }
    let matches = merge::merge_matches(items, now_epoch);
    Ok(SportsListResult {
        matches,
        sources_ok,
        sources_failed,
    })
}

pub(crate) async fn list_matches_with(
    transport: &dyn SportsTransport,
    cache: &ListCache,
    now_epoch: i64,
    now_instant: Instant,
) -> Result<SportsListResult, SportsError> {
    if let Some(cached) = cache.get(now_instant) {
        return Ok(cached);
    }
    let outcomes = providers::fetch_all(transport, now_epoch).await;
    let result = build_list_result(outcomes, now_epoch)?;
    cache.store_at(result.clone(), now_instant);
    Ok(result)
}

fn provider_alias(source: &str) -> String {
    crate::log_redaction::alias_for_target(source)
}

fn sanitize_match(item: &mut SportsMatch) {
    let raw_sources = std::mem::take(&mut item.sources);
    source_registry::register_sports_match(
        &item.id,
        item.footybite_url.as_deref(),
        &raw_sources,
        Some(item.home_team.as_str()),
        Some(item.away_team.as_str()),
        Some(item.kickoff_utc.as_str()),
    );
    item.home_team_logo_id = item
        .home_team_logo
        .as_deref()
        .filter(|url| url.starts_with("https://"))
        .map(source_registry::register_sports_logo);
    item.away_team_logo_id = item
        .away_team_logo
        .as_deref()
        .filter(|url| url.starts_with("https://"))
        .map(source_registry::register_sports_logo);
    let mut aliases = Vec::new();
    for source in raw_sources {
        let alias = provider_alias(&source);
        if !aliases.contains(&alias) {
            aliases.push(alias);
        }
    }
    item.sources = aliases;
}

fn sanitize_list_result(mut result: SportsListResult) -> SportsListResult {
    for item in &mut result.matches {
        sanitize_match(item);
    }
    result.sources_ok = result
        .sources_ok
        .iter()
        .map(|source| provider_alias(source))
        .collect();
    for failure in &mut result.sources_failed {
        failure.source = provider_alias(&failure.source);
        failure.message = crate::log_redaction::redact_text(&failure.message);
    }
    source_registry::flush();
    result
}

/// Registers each probed source in the ephemeral sports registry under a
/// random opaque id and strips/sanitizes every field before the result is
/// returned to the frontend. Internal re-resolution plans never reach JS.
pub(crate) fn sanitize_match_sources(mut result: SportsMatchSources) -> SportsMatchSources {
    let match_id = result.match_id.clone();
    for source in &mut result.sources {
        source.name = crate::log_redaction::redact_text(&source.name);
        source.provider = provider_alias(&source.provider);
        if let Some(reason) = source.health_reason.as_deref() {
            source.health_reason = Some(crate::log_redaction::redact_text(reason));
        }
        let internal_id = source.id.clone();
        let plan = source.plan.take();
        let opaque = source_registry::register_sports_source(
            source_registry::SportsSourceRecord {
                match_id: match_id.clone(),
                internal_id,
                name: source.name.clone(),
                provider: source.provider.clone(),
                quality_hint: source.quality_hint.clone(),
                health: source.health.clone(),
                health_reason: source.health_reason.clone(),
                language: source.language.clone(),
                plan,
            },
        );
        source.id = opaque;
        source.link_url = None;
    }
    result
}

/// Validates the opaque source id against its match and refuses red/unresolved
/// sources with a clear, URL-free error before any network work starts.
pub(crate) fn lookup_sports_source_for_open(
    match_id: &str,
    source_id: &str,
) -> Result<source_registry::SportsSourceRecord, String> {
    let match_id = match_id.trim();
    let source_id = source_id.trim();
    if match_id.is_empty() {
        return Err("invalid_input [match_id] match_id must not be empty".to_string());
    }
    if source_id.is_empty() {
        return Err("invalid_input [source_id] source_id must not be empty".to_string());
    }
    let record = match source_registry::sports_source_lookup(source_id) {
        Ok(record) => record,
        Err(source_registry::LookupError::InvalidIdFormat) => {
            return Err("invalid_input [source_id] malformed source id".to_string());
        }
        Err(
            source_registry::LookupError::UnknownId
            | source_registry::LookupError::RegistryUnavailable,
        ) => {
            return Err("source_unavailable [source_id] source not found or expired".to_string());
        }
    };
    if record.match_id != match_id {
        return Err("invalid_input [source_id] source does not belong to this match".to_string());
    }
    if record.health.as_deref() == Some("red") {
        let reason = record.health_reason.as_deref().unwrap_or("source_red");
        return Err(format!(
            "source_unavailable [source_id] source is red ({reason})"
        ));
    }
    if record.plan.is_none() {
        return Err("source_unavailable [source_id] source cannot be resolved".to_string());
    }
    Ok(record)
}

#[tauri::command]
pub async fn sports_list_matches() -> Result<SportsListResult, String> {
    let transport = client::ReqwestTransport::new().map_err(|error| {
        log::warn!("[sports] list_matches client init failed: {error}");
        crate::log_redaction::redact_text(&error.to_string())
    })?;
    let now_epoch = time::now_epoch();
    let started = Instant::now();
    match list_matches_with(&transport, global_cache(), now_epoch, started).await {
        Ok(result) => {
            log::debug!(
                "[sports] list_matches ok matches={} ok={} failed={}",
                result.matches.len(),
                result.sources_ok.len(),
                result.sources_failed.len()
            );
            Ok(sanitize_list_result(result))
        }
        Err(error) => {
            log::warn!("[sports] list_matches failed: {error}");
            Err(crate::log_redaction::redact_text(&error.to_string()))
        }
    }
}

#[tauri::command]
pub async fn sports_probe_health(match_id: String) -> Result<SportsHealth, String> {
    if match_id.trim().is_empty() {
        return Err(SportsError::new(
            ErrorCode::InvalidInput,
            "probe_health",
            "match_id must not be empty",
        )
        .to_string());
    }
    let transport = client::ReqwestTransport::new().map_err(|error| {
        log::warn!("[sports] probe_health client init failed: {error}");
        crate::log_redaction::redact_text(&error.to_string())
    })?;
    let now_epoch = time::now_epoch();
    let page_url = source_registry::sports_match(&match_id).and_then(|record| record.page_url);
    let health =
        health::probe_matches_with(&transport, now_epoch, &match_id, page_url.as_deref()).await;
    log::debug!(
        "[sports] probe_health state={} reason={}",
        health.state,
        health.reason
    );
    Ok(health)
}

#[tauri::command]
pub async fn sports_match_sources(match_id: String) -> Result<SportsMatchSources, String> {
    let transport = client::ReqwestTransport::new().map_err(|error| {
        log::warn!("[sports] match_sources client init failed: {error}");
        crate::log_redaction::redact_text(&error.to_string())
    })?;
    let now_epoch = time::now_epoch();
    let record = source_registry::sports_match(&match_id);
    let page_url = record.as_ref().and_then(|item| item.page_url.clone());
    let match_info = record.as_ref().and_then(|item| {
        let home = item.home_team.as_deref()?.trim();
        let away = item.away_team.as_deref()?.trim();
        let kickoff = time::parse_iso_utc(item.kickoff_utc.as_deref()?)?;
        if home.is_empty() || away.is_empty() {
            return None;
        }
        Some(sources::SportsMatchInfo {
            home_team: home.to_string(),
            away_team: away.to_string(),
            kickoff_epoch: kickoff,
        })
    });
    let result = sources::list_sources_with_match(
        &transport,
        now_epoch,
        &match_id,
        page_url.as_deref(),
        match_info.as_ref(),
    )
        .await
        .map_err(|error| {
            log::warn!("[sports] match_sources failed: {error}");
            crate::log_redaction::redact_text(&error.to_string())
        })?;
    log::debug!(
        "[sports] match_sources state={} sources={}",
        result.state,
        result.sources.len()
    );
    Ok(sanitize_match_sources(result))
}

/// Opens a live sports stream: re-resolves the registered source plan fresh,
/// creates a live relay session in the localhost proxy and returns the local
/// mpv URL. Upstream URLs/referers stay server-side only.
#[tauri::command]
pub async fn sports_open_stream(
    app: tauri::AppHandle,
    match_id: String,
    source_id: String,
) -> Result<crate::stream_proxy::SportsStreamHandle, String> {
    let record = lookup_sports_source_for_open(&match_id, &source_id)?;
    let plan = record.plan.clone().ok_or_else(|| {
        "source_unavailable [source_id] source cannot be resolved".to_string()
    })?;
    let transport = client::ReqwestTransport::new().map_err(|error| {
        log::warn!("[sports] open_stream client init failed: {error}");
        crate::log_redaction::redact_text(&error.to_string())
    })?;
    let resolved = sources::resolve_plan_fresh(&transport, &plan)
        .await
        .map_err(|error| {
            log::warn!("[sports] open_stream resolve failed: {error}");
            crate::log_redaction::redact_text(&error.to_string())
        })?;
    crate::stream_proxy::open_sports_resolved_stream(
        &app,
        &resolved,
        &record.match_id,
        source_id.trim(),
    )
    .await
}
