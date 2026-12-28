//! Dynamic base URL discovery for sieutamphim.
//!
//! Resolution order: caller override -> last-known-good in-memory cache (TTL)
//! -> portal pages (`ACTIVE_PROXY_URLS` / `allowed` / any `sieutamphim.*` link)
//! -> legacy seeds. Every candidate must present a real site signature (theme
//! asset path or `stp_live_search`), not merely HTTP 200.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::client::{send_with_retry, HttpRequest, HttpResponse, RetryPolicy, StpTransport};
use super::error::{ErrorCode, StpError};

pub(crate) const BASE_CACHE_TTL: Duration = Duration::from_secs(2 * 60 * 60);
pub(crate) const PORTAL_URLS: &[&str] = &[
    "https://www.sieutamphim.pro/",
    "https://www.sieutamphim.site/",
];
pub(crate) const SEED_BASES: &[&str] = &[
    "https://www.sieutamphim.tech",
    "https://www.sieutamphim.cloud",
    "https://www.sieutamphim.art",
    "https://www.sieutamphim.site",
];

const SIGNATURE_MARKERS: &[&str] = &["/wp-content/themes/sieutamphim/", "stp_live_search"];
const HTML_ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const MAX_BASE_INPUT_LEN: usize = 2048;
const LOG_INPUT_LIMIT: usize = 60;

struct CachedBase {
    base: String,
    stored_at: Instant,
}

pub(crate) struct BaseUrlCache {
    inner: Mutex<Option<CachedBase>>,
}

impl BaseUrlCache {
    pub(crate) fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<CachedBase>> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn get(&self, now: Instant) -> Option<String> {
        let guard = self.lock();
        let cached = guard.as_ref()?;
        match now.checked_duration_since(cached.stored_at) {
            Some(age) if age < BASE_CACHE_TTL => Some(cached.base.clone()),
            _ => None,
        }
    }

    pub(crate) fn store_at(&self, base: &str, at: Instant) {
        let mut guard = self.lock();
        *guard = Some(CachedBase {
            base: base.to_string(),
            stored_at: at,
        });
    }

    pub(crate) fn clear(&self) {
        let mut guard = self.lock();
        *guard = None;
    }
}

pub(crate) fn default_cache() -> &'static BaseUrlCache {
    static CACHE: OnceLock<BaseUrlCache> = OnceLock::new();
    CACHE.get_or_init(BaseUrlCache::new)
}

fn truncate(value: &str, limit: usize) -> String {
    let mut out: String = value.chars().take(limit).collect();
    if value.chars().count() > limit {
        out.push('.');
    }
    out
}

fn log_host(base: &str) -> String {
    url::Url::parse(base)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .map(|host| truncate(&host, LOG_INPUT_LIMIT))
        .unwrap_or_else(|| truncate(base, LOG_INPUT_LIMIT))
}

fn is_sieutamphim_host(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    let has_brand = labels
        .iter()
        .any(|label| *label == "sieutamphim" || label.starts_with("sieutamphim"));
    let has_tld = labels
        .last()
        .map(|tld| {
            tld.len() >= 2 && tld.len() <= 12 && tld.bytes().all(|byte| byte.is_ascii_alphabetic())
        })
        .unwrap_or(false);
    has_brand && has_tld
}

/// Normalizes a base override to `scheme://host[:port]` (drops path/query),
/// requiring http/https and rejecting credentials.
pub(crate) fn normalize_base_override(raw: &str) -> Result<String, StpError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_BASE_INPUT_LEN {
        return Err(StpError::new(
            ErrorCode::InvalidInput,
            "base_url",
            "empty or oversized base override",
        ));
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| {
        StpError::new(
            ErrorCode::InvalidInput,
            "base_url",
            "invalid base override url",
        )
    })?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(StpError::new(
            ErrorCode::InvalidInput,
            "base_url",
            "base override must use http or https",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(StpError::new(
            ErrorCode::InvalidInput,
            "base_url",
            "base override must not contain credentials",
        ));
    }
    let host = parsed.host_str().ok_or_else(|| {
        StpError::new(
            ErrorCode::InvalidInput,
            "base_url",
            "base override host missing",
        )
    })?;
    if host.is_empty() {
        return Err(StpError::new(
            ErrorCode::InvalidInput,
            "base_url",
            "base override host missing",
        ));
    }
    let origin = parsed.origin().ascii_serialization();
    if origin.is_empty() || origin == "null" {
        return Err(StpError::new(
            ErrorCode::InvalidInput,
            "base_url",
            "base override origin invalid",
        ));
    }
    Ok(origin.trim_end_matches('/').to_string())
}

pub(crate) fn is_stp_signature(html: &str) -> bool {
    SIGNATURE_MARKERS.iter().any(|marker| html.contains(marker))
}

fn extract_js_string_array(html: &str, name: &str) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let needle = name.to_ascii_lowercase();
    let mut search = 0;
    while let Some(rel) = lower[search..].find(&needle) {
        let start = search + rel;
        search = start + needle.len();
        let after = &html[start + needle.len()..];
        let trimmed = after.trim_start();
        let Some(rest) = trimmed.strip_prefix('=') else {
            continue;
        };
        let rest = rest.trim_start();
        if !rest.starts_with('[') {
            continue;
        }
        let Some(close) = rest.find(']') else {
            continue;
        };
        let body = &rest[1..close];
        let bytes = body.as_bytes();
        let mut out = Vec::new();
        let mut index = 0;
        while index < bytes.len() {
            let byte = bytes[index];
            if byte == b'"' || byte == b'\'' {
                let quote = byte;
                let value_start = index + 1;
                let mut cursor = value_start;
                while cursor < bytes.len() && bytes[cursor] != quote {
                    cursor += 1;
                }
                if cursor < bytes.len() {
                    out.push(body[value_start..cursor].to_string());
                }
                index = cursor + 1;
            } else {
                index += 1;
            }
        }
        return out;
    }
    Vec::new()
}

fn push_candidate(raw: &str, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    let trimmed = raw
        .trim()
        .trim_matches(|ch| ch == '"' || ch == '\'' || ch == '/');
    if trimmed.is_empty() {
        return;
    }
    let url_string = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let Ok(normalized) = normalize_base_override(&url_string) else {
        return;
    };
    let Ok(parsed) = url::Url::parse(&normalized) else {
        return;
    };
    let Some(host) = parsed.host_str() else {
        return;
    };
    if !is_sieutamphim_host(&host.to_ascii_lowercase()) {
        return;
    }
    if seen.insert(normalized.clone()) {
        out.push(normalized);
    }
}

/// Extracts candidate base URLs from a portal page: `ACTIVE_PROXY_URLS`
/// first, then the `allowed` host array, then any `sieutamphim.*` host token
/// elsewhere in the HTML (`window.location.replace(...)`, plain links).
pub(crate) fn parse_portal_candidates(html: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for name in ["ACTIVE_PROXY_URLS", "allowed"] {
        for raw in extract_js_string_array(html, name) {
            push_candidate(&raw, &mut out, &mut seen);
        }
    }
    let lower = html.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let needle = "sieutamphim.";
    let mut search = 0;
    while let Some(rel) = lower[search..].find(needle) {
        let hit = search + rel;
        let mut start = hit;
        while start > 0 {
            let prev = bytes[start - 1];
            if prev.is_ascii_lowercase() || prev.is_ascii_digit() || prev == b'.' || prev == b'-' {
                start -= 1;
            } else {
                break;
            }
        }
        let mut end = hit + needle.len();
        while end < bytes.len() {
            let next = bytes[end];
            if next.is_ascii_lowercase() || next.is_ascii_digit() || next == b'.' || next == b'-' {
                end += 1;
            } else {
                break;
            }
        }
        let host = lower[start..end].trim_matches(|ch| ch == '.' || ch == '-');
        if !host.is_empty() && host.contains("sieutamphim.") {
            let scheme = if start >= 7 && &lower[start - 7..start] == "http://" {
                "http"
            } else {
                "https"
            };
            push_candidate(&format!("{scheme}://{host}"), &mut out, &mut seen);
        }
        search = hit + needle.len();
    }
    out
}

fn final_verified_base(candidate: &str, response: &HttpResponse) -> String {
    if let Some(final_url) = response.final_url.as_deref() {
        if let Ok(normalized) = normalize_base_override(final_url) {
            if let Ok(parsed) = url::Url::parse(&normalized) {
                if let Some(host) = parsed.host_str() {
                    if is_sieutamphim_host(&host.to_ascii_lowercase()) {
                        return normalized;
                    }
                }
            }
        }
    }
    candidate.to_string()
}

pub(crate) async fn resolve_base_url_with<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    override_base: Option<&str>,
    cache: &BaseUrlCache,
) -> Result<String, StpError> {
    if let Some(raw) = override_base
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return normalize_base_override(raw);
    }
    if let Some(cached) = cache.get(Instant::now()) {
        return Ok(cached);
    }
    discover_base_url(transport, retry, cache).await
}

/// Probes portal pages + seeds, verifies the site signature and caches the
/// first working base. Never trusts HTTP 200 alone.
pub(crate) async fn discover_base_url<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
) -> Result<String, StpError> {
    let mut candidates: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for portal in PORTAL_URLS {
        let req = HttpRequest::get(*portal).header("Accept", HTML_ACCEPT);
        match send_with_retry(transport, &req, retry).await {
            Ok(response) if response.is_success() => {
                if let Some(final_url) = response.final_url.as_deref() {
                    if let Ok(parsed) = url::Url::parse(final_url) {
                        if let Some(host) = parsed.host_str() {
                            if is_sieutamphim_host(&host.to_ascii_lowercase()) {
                                push_candidate(final_url, &mut candidates, &mut seen);
                            }
                        }
                    }
                }
                for candidate in parse_portal_candidates(&response.body_text()) {
                    if seen.insert(candidate.clone()) {
                        candidates.push(candidate);
                    }
                }
            }
            Ok(response) => log::warn!(
                "[sieutamphim] portal {} returned HTTP {}",
                log_host(portal),
                response.status
            ),
            Err(error) => log::warn!(
                "[sieutamphim] portal {} failed: {}",
                log_host(portal),
                error
            ),
        }
    }

    for seed in SEED_BASES {
        let seed = seed.to_string();
        if seen.insert(seed.clone()) {
            candidates.push(seed);
        }
    }

    let total = candidates.len();
    for candidate in candidates {
        let req = HttpRequest::get(&candidate).header("Accept", HTML_ACCEPT);
        match send_with_retry(transport, &req, retry).await {
            Ok(response) if response.is_success() => {
                let html = response.body_text();
                if is_stp_signature(&html) {
                    let base = final_verified_base(&candidate, &response);
                    cache.store_at(&base, Instant::now());
                    log::info!("[sieutamphim] base_url resolved host={}", log_host(&base));
                    return Ok(base);
                }
                log::warn!(
                    "[sieutamphim] candidate {} failed site signature check",
                    log_host(&candidate)
                );
            }
            Ok(response) => log::warn!(
                "[sieutamphim] candidate {} returned HTTP {}",
                log_host(&candidate),
                response.status
            ),
            Err(error) => log::warn!(
                "[sieutamphim] candidate {} request failed: {}",
                log_host(&candidate),
                error
            ),
        }
    }

    Err(StpError::new(
        ErrorCode::BaseUrlUnavailable,
        "base_url",
        format!("no verified sieutamphim mirror among {total} candidates"),
    ))
}
