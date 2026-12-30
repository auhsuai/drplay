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
    ProviderMatch, SourceFailure, SportsHealth, SportsListResult, SportsMatchSources,
};

pub(crate) const LIST_CACHE_TTL: Duration = Duration::from_secs(10);
const LOG_MATCH_ID_LIMIT: usize = 48;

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
                log::warn!(
                    "[sports] provider {source} failed: {} [{}] {}",
                    error.code.as_str(),
                    error.stage,
                    error.detail
                );
                sources_failed.push(SourceFailure {
                    source: source.to_string(),
                    code: Some(error.code.as_str().to_string()),
                    message: error.detail,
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
                        failure.source,
                        failure.code.as_deref().unwrap_or("unknown"),
                        failure.message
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

fn short_match_id(value: &str) -> String {
    let trimmed = value.trim();
    let mut out: String = trimmed.chars().take(LOG_MATCH_ID_LIMIT).collect();
    if trimmed.chars().count() > LOG_MATCH_ID_LIMIT {
        out.push('…');
    }
    out
}

#[tauri::command]
pub async fn sports_list_matches() -> Result<SportsListResult, String> {
    let transport = client::ReqwestTransport::new().map_err(|error| {
        log::warn!("[sports] list_matches client init failed: {error}");
        error.to_string()
    })?;
    let now_epoch = time::now_epoch();
    let started = Instant::now();
    match list_matches_with(&transport, global_cache(), now_epoch, started).await {
        Ok(result) => {
            log::debug!(
                "[sports] list_matches ok matches={} ok={:?} failed={}",
                result.matches.len(),
                result.sources_ok,
                result.sources_failed.len()
            );
            Ok(result)
        }
        Err(error) => {
            log::warn!("[sports] list_matches failed: {error}");
            Err(error.to_string())
        }
    }
}

#[tauri::command]
pub async fn sports_probe_health(
    match_id: String,
    footybite_url: Option<String>,
) -> Result<SportsHealth, String> {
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
        error.to_string()
    })?;
    let now_epoch = time::now_epoch();
    let health =
        health::probe_matches_with(&transport, now_epoch, &match_id, footybite_url.as_deref())
            .await;
    log::debug!(
        "[sports] probe_health match_id={:?} state={} reason={}",
        short_match_id(&match_id),
        health.state,
        health.reason
    );
    Ok(health)
}

#[tauri::command]
pub async fn sports_match_sources(
    match_id: String,
    footybite_url: Option<String>,
) -> Result<SportsMatchSources, String> {
    let transport = client::ReqwestTransport::new().map_err(|error| {
        log::warn!("[sports] match_sources client init failed: {error}");
        error.to_string()
    })?;
    let now_epoch = time::now_epoch();
    let result =
        sources::list_sources_with(&transport, now_epoch, &match_id, footybite_url.as_deref())
            .await
            .map_err(|error| {
                log::warn!(
                    "[sports] match_sources match_id={:?} failed: {error}",
                    short_match_id(&match_id)
                );
                error.to_string()
            })?;
    log::debug!(
        "[sports] match_sources match_id={:?} state={} sources={}",
        short_match_id(&match_id),
        result.state,
        result.sources.len()
    );
    Ok(result)
}
