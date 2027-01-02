//! Verified frontend-host discovery for the Vietnamese sports providers.
//!
//! Frontend domains rotate. Only redirector entry points and the separate
//! Cakhia API/CDN hosts are constants here; discovered origins are cached for
//! 6-24 hours after an API fingerprint check and invalidated on request errors.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::sports::client::{self, HttpRequest, RetryPolicy, SportsTransport};
use crate::sports::error::{ErrorCode, SportsError};
use crate::sports::providers::thapcam;

pub(crate) const DISCOVERY_CACHE_TTL_SECS: i64 = 12 * 60 * 60;
const MAX_REDIRECT_HOPS: usize = 4;
const HTML_ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const JSON_ACCEPT: &str = "application/json,*/*;q=0.8";

pub(crate) const THAPCAM_REDIRECTOR_URL: &str = "https://thapcam.now/";
pub(crate) const CAKHIA_FRONTEND_REDIRECTOR_URL: &str = "https://cakhiatv.to/";
pub(crate) const CAKHIA_API_BASE: &str = "https://seo.alpro-api-service.com";
pub(crate) const CAKHIA_FALLBACK_ORIGIN: &str = "https://cakhia.example";
/// CDN preference order: 004 first, 005 second.
pub(crate) const CAKHIA_CDN_HOSTS: &[&str] = &["playback.livetl004.com", "playback.livetl005.com"];

#[derive(Clone)]
struct CachedHost {
    origin: String,
    verified_at: i64,
}

pub(crate) struct DiscoveryCache {
    entries: Mutex<HashMap<&'static str, CachedHost>>,
}

impl DiscoveryCache {
    pub(crate) fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<&'static str, CachedHost>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn get(&self, key: &'static str, now_epoch: i64) -> Option<String> {
        let guard = self.lock();
        let entry = guard.get(key)?;
        let age = now_epoch.saturating_sub(entry.verified_at);
        if age >= 0 && age < DISCOVERY_CACHE_TTL_SECS {
            Some(entry.origin.clone())
        } else {
            None
        }
    }

    fn peek(&self, key: &'static str) -> Option<String> {
        self.lock().get(key).map(|entry| entry.origin.clone())
    }

    pub(crate) fn store(&self, key: &'static str, origin: &str, now_epoch: i64) {
        let mut guard = self.lock();
        guard.insert(
            key,
            CachedHost {
                origin: origin.to_string(),
                verified_at: now_epoch,
            },
        );
    }

    pub(crate) fn invalidate(&self, key: &'static str) {
        self.lock().remove(key);
    }
}

fn global_discovery_cache() -> &'static DiscoveryCache {
    static CACHE: OnceLock<DiscoveryCache> = OnceLock::new();
    CACHE.get_or_init(DiscoveryCache::new)
}

pub(crate) fn global_cache() -> &'static DiscoveryCache {
    global_discovery_cache()
}

fn origin_from_url(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return None;
    }
    let origin = parsed.origin().ascii_serialization();
    if origin.is_empty() || origin == "null" {
        None
    } else {
        Some(origin)
    }
}

fn header_value(headers: &[(String, String)], wanted: &str) -> Option<String> {
    headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(wanted))
        .map(|(_, value)| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Follows a redirector manually (3xx `Location`) and also accepts transports
/// that followed redirects internally (`final_url`).
async fn follow_redirector(
    transport: &dyn SportsTransport,
    seed: &str,
) -> Result<String, SportsError> {
    let mut current = seed.to_string();
    for _ in 0..=MAX_REDIRECT_HOPS {
        let req = HttpRequest::get(current.clone()).header("Accept", HTML_ACCEPT);
        let response = client::send_with_retry(transport, &req, RetryPolicy::PROBE)
            .await
            .map_err(|error| {
                SportsError::new(
                    ErrorCode::Network,
                    "discovery",
                    format!("redirector request failed ({})", error.class()),
                )
            })?;
        if (300..400).contains(&response.status) {
            let Some(location) = header_value(&response.headers, "location") else {
                return Err(SportsError::new(
                    ErrorCode::ProviderFailed,
                    "discovery",
                    "redirector missing location",
                ));
            };
            let next = url::Url::parse(&current)
                .ok()
                .and_then(|base| base.join(&location).ok())
                .map(|joined| joined.to_string())
                .ok_or_else(|| {
                    SportsError::new(
                        ErrorCode::ProviderFailed,
                        "discovery",
                        "redirector returned invalid location",
                    )
                })?;
            current = next;
            continue;
        }
        if !response.is_success() {
            return Err(SportsError::new(
                ErrorCode::ProviderFailed,
                "discovery",
                format!("redirector HTTP {}", response.status),
            ));
        }
        if let Some(final_url) = response.final_url.as_deref() {
            if let Some(origin) = origin_from_url(final_url) {
                if origin != origin_from_url(&current).unwrap_or_default() {
                    return Ok(origin);
                }
            }
        }
        return origin_from_url(&current).ok_or_else(|| {
            SportsError::new(
                ErrorCode::ProviderFailed,
                "discovery",
                "redirector returned invalid origin",
            )
        });
    }
    Err(SportsError::new(
        ErrorCode::ProviderFailed,
        "discovery",
        "redirector loop",
    ))
}

async fn verify_thapcam_origin(
    transport: &dyn SportsTransport,
    origin: &str,
) -> Result<bool, SportsError> {
    let req = HttpRequest::get(format!("{origin}{}", thapcam::FINGERPRINT_PATH))
        .header("Accept", JSON_ACCEPT);
    let response = client::send_with_retry(transport, &req, RetryPolicy::PROBE)
        .await
        .map_err(|error| {
            SportsError::new(
                ErrorCode::Network,
                "discovery",
                format!("fingerprint request failed ({})", error.class()),
            )
        })?;
    if !response.is_success() {
        return Ok(false);
    }
    Ok(thapcam::fingerprint_ok(&response.body_text()))
}

/// Resolves the current Thapcam origin via redirector + API fingerprint,
/// cached for [`DISCOVERY_CACHE_TTL_SECS`]. `force` bypasses a fresh cache
/// entry (used after request errors).
pub(crate) async fn thapcam_origin(
    cache: &DiscoveryCache,
    transport: &dyn SportsTransport,
    now_epoch: i64,
    force: bool,
) -> Result<String, SportsError> {
    if !force {
        if let Some(origin) = cache.get(thapcam::DISCOVERY_KEY, now_epoch) {
            return Ok(origin);
        }
    }
    let stale = cache.peek(thapcam::DISCOVERY_KEY);
    let mut candidates = Vec::new();
    match follow_redirector(transport, THAPCAM_REDIRECTOR_URL).await {
        Ok(origin) => candidates.push(origin),
        Err(error) => {
            log::debug!(
                "[{}] redirector failed [{}]",
                crate::log_redaction::redact_text(thapcam::DISCOVERY_KEY),
                error.code.as_str()
            );
        }
    }
    if let Some(stale) = stale {
        if !candidates.contains(&stale) {
            candidates.push(stale);
        }
    }
    for origin in candidates {
        match verify_thapcam_origin(transport, &origin).await {
            Ok(true) => {
                cache.store(thapcam::DISCOVERY_KEY, &origin, now_epoch);
                return Ok(origin);
            }
            _ => continue,
        }
    }
    cache.invalidate(thapcam::DISCOVERY_KEY);
    Err(SportsError::new(
        ErrorCode::ProviderFailed,
        "discovery",
        "thapcam host discovery failed",
    ))
}

/// Best-effort Cakhia frontend origin (used for Origin/Referer/b query).
/// Any non-empty Origin is accepted by the backend, so redirector failure
/// falls back to a constant origin instead of blocking playback.
pub(crate) async fn cakhia_origin(
    cache: &DiscoveryCache,
    transport: &dyn SportsTransport,
    now_epoch: i64,
) -> String {
    if let Some(origin) = cache.get(cakhia::DISCOVERY_KEY, now_epoch) {
        return origin;
    }
    match follow_redirector(transport, CAKHIA_FRONTEND_REDIRECTOR_URL).await {
        Ok(origin) => {
            cache.store(cakhia::DISCOVERY_KEY, &origin, now_epoch);
            origin
        }
        Err(error) => {
            log::debug!(
                "[{}] frontend discovery failed [{}]",
                crate::log_redaction::redact_text(cakhia::DISCOVERY_KEY),
                error.code.as_str()
            );
            CAKHIA_FALLBACK_ORIGIN.to_string()
        }
    }
}

use crate::sports::providers::cakhia;
