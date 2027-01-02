//! CakhiaTV fallback provider: direct backend API (`seo.alpro-api-service.com`)
//! with a mandatory non-empty Origin header, promo-answer fingerprint
//! rejection, and `playback.livetl004.com` → `005` CDN fallback with Referer.

use serde_json::Value;

use crate::sports::client::{self, HttpRequest, RetryPolicy, SportsTransport};
use crate::sports::discovery::{self, DiscoveryCache};
use crate::sports::error::{ErrorCode, SportsError};
use crate::sports::health;
use crate::sports::sources::{short_hash, ResolvedSportsPlan};
use crate::sports::types::{SportsStreamSource, LANGUAGE_VI};
use crate::source_registry::SportsSourcePlan;

pub(crate) const DISCOVERY_KEY: &str = "cakhia";
const API_ACCEPT: &str = "application/json,*/*;q=0.8";
const PROBE_REDIRECT_FALLBACK_ORIGIN: &str = discovery::CAKHIA_FALLBACK_ORIGIN;
const MAX_PROBE_STREAMS: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CakhiaStream {
    pub name: String,
    pub stream_id: Option<String>,
    pub suffix: String,
    pub direct_url: Option<String>,
}

fn string_value(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn is_safe_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 96
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn is_promo_host(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.contains("promo.alpro-api-service.com")
        || lower.contains("promo.alpro")
        || lower.contains("/promo/")
}

fn is_promo_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower.contains("nhà đài") || lower.contains("nha dai")
}

fn is_real_hls(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://")) && !is_promo_host(url)
}

/// Parses the Cakhia `v2/match-streams` answer and rejects fingerprint
/// mismatches (including the fake promo source returned when Origin is empty).
pub(crate) fn parse_streams_json(body: &str) -> Result<Vec<CakhiaStream>, &'static str> {
    let root: Value = serde_json::from_str(body).map_err(|_| "invalid_json")?;
    let sources = root
        .get("sources")
        .and_then(Value::as_array)
        .ok_or("invalid_shape")?;
    if sources.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for item in sources {
        let Some(object) = item.as_object() else {
            continue;
        };
        let name = object
            .get("name")
            .and_then(string_value)
            .unwrap_or_default();
        let stream_id = object
            .get("streamId")
            .or_else(|| object.get("stream_id"))
            .and_then(string_value)
            .filter(|value| is_safe_id(value));
        let suffix_raw = object
            .get("suffix")
            .and_then(string_value)
            .unwrap_or_default();
        let suffix = if suffix_raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' || byte == b'.')
        {
            suffix_raw
        } else {
            String::new()
        };
        let direct_url = object
            .get("hls")
            .or_else(|| object.get("linkHls"))
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| is_real_hls(value))
            .map(str::to_string);
        if is_promo_name(&name) {
            continue;
        }
        if stream_id.is_none() && direct_url.is_none() {
            // Promo/fake source (no streamId and only a promo HLS URL).
            continue;
        }
        out.push(CakhiaStream {
            name,
            stream_id,
            suffix,
            direct_url,
        });
    }
    if out.is_empty() {
        Err("fingerprint_mismatch")
    } else {
        Ok(out)
    }
}

pub(crate) fn referer_for_origin(origin: &str) -> String {
    let trimmed = origin.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        format!("{PROBE_REDIRECT_FALLBACK_ORIGIN}/")
    } else {
        format!("{trimmed}/")
    }
}

fn host_for_query(origin: &str) -> String {
    url::Url::parse(origin)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_string))
        .filter(|host| !host.is_empty())
        .unwrap_or_else(|| "cakhia.example".to_string())
}

/// Pure request builder used by tests to assert the mandatory Origin header.
pub(crate) fn build_streams_request(origin: &str, match_uuid: &str) -> HttpRequest {
    let origin_header = {
        let trimmed = origin.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            PROBE_REDIRECT_FALLBACK_ORIGIN.to_string()
        } else {
            trimmed.to_string()
        }
    };
    let host = host_for_query(&origin_header);
    HttpRequest::get(format!(
        "{}/v2/match-streams?match={}&sport=football&b={}",
        discovery::CAKHIA_API_BASE, match_uuid, host
    ))
    .header("Accept", API_ACCEPT)
    .header("Origin", origin_header.clone())
    .header("Referer", referer_for_origin(&origin_header))
}

fn unsafe_match_uuid(match_uuid: &str) -> bool {
    !is_safe_id(match_uuid)
}

/// Fetches Cakhia streams for a Thapcam UUID using the cached/discovered
/// frontend origin; retries once with a fresh origin when the request fails.
pub(crate) async fn fetch_streams_with_discovery(
    transport: &dyn SportsTransport,
    now_epoch: i64,
    cache: &DiscoveryCache,
    match_uuid: &str,
) -> Result<(Vec<CakhiaStream>, String), SportsError> {
    if unsafe_match_uuid(match_uuid) {
        return Err(SportsError::new(
            ErrorCode::InvalidInput,
            "cakhia_streams",
            "invalid match id",
        ));
    }
    let mut last_code = ErrorCode::ProviderFailed;
    for attempt in 0..2 {
        let origin = discovery::cakhia_origin(cache, transport, now_epoch).await;
        let req = build_streams_request(&origin, match_uuid);
        match client::send_with_retry(transport, &req, RetryPolicy::PROBE).await {
            Ok(response) if response.is_success() => {
                return match parse_streams_json(&response.body_text()) {
                    Ok(streams) => Ok((streams, origin)),
                    Err(reason) => {
                        log::warn!(
                            "[{}] cakhia API answer rejected ({reason})",
                            crate::log_redaction::redact_text(DISCOVERY_KEY)
                        );
                        Err(SportsError::new(
                            ErrorCode::ProviderFailed,
                            "cakhia_streams",
                            "fingerprint_mismatch",
                        ))
                    }
                };
            }
            Ok(response) => {
                last_code = ErrorCode::ProviderFailed;
                log::debug!(
                    "[{}] cakhia API HTTP {} (http-status)",
                    crate::log_redaction::redact_text(DISCOVERY_KEY),
                    response.status
                );
                cache.invalidate(DISCOVERY_KEY);
            }
            Err(error) => {
                last_code = ErrorCode::Network;
                log::debug!(
                    "[{}] cakhia API failed ({}): {error}",
                    crate::log_redaction::redact_text(DISCOVERY_KEY),
                    error.class()
                );
                cache.invalidate(DISCOVERY_KEY);
            }
        }
        if attempt == 1 {
            break;
        }
    }
    Err(SportsError::new(
        last_code,
        "cakhia_streams",
        "cakhia API unavailable",
    ))
}

pub(crate) fn cdn_url(host: &str, stream_id: &str, suffix: &str) -> String {
    format!("https://{host}/live/{stream_id}{suffix}.m3u8")
}

pub(crate) fn cdn_urls(stream_id: &str, suffix: &str) -> Vec<String> {
    discovery::CAKHIA_CDN_HOSTS
        .iter()
        .map(|host| cdn_url(host, stream_id, suffix))
        .collect()
}

async fn probe_urls(
    transport: &dyn SportsTransport,
    urls: &[String],
    headers: &[(String, String)],
) -> health::HlsProbe {
    let mut last = health::HlsProbe::default();
    for url in urls {
        let probe = health::probe_hls_url(transport, url, headers).await;
        let (state, _) = health::verdict_with_audio(&probe);
        last = probe;
        if state != "red" {
            break;
        }
    }
    last
}

/// Probes Cakhia streams (004 then 005, Referer required) and builds sources.
pub(crate) async fn probe_streams(
    transport: &dyn SportsTransport,
    match_id: &str,
    streams: &[CakhiaStream],
    origin: &str,
) -> Vec<SportsStreamSource> {
    let referer = referer_for_origin(origin);
    let headers = vec![("Referer".to_string(), referer.clone())];
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for stream in streams.iter().take(MAX_PROBE_STREAMS) {
        let (urls, plan) = if let Some(stream_id) = stream.stream_id.as_deref() {
            (
                cdn_urls(stream_id, &stream.suffix),
                SportsSourcePlan::Cakhia {
                    stream_id: stream_id.to_string(),
                    suffix: stream.suffix.clone(),
                    referer: referer.clone(),
                },
            )
        } else if let Some(direct) = stream.direct_url.clone() {
            (
                vec![direct.clone()],
                SportsSourcePlan::Hls {
                    url: direct,
                    referer: Some(referer.clone()),
                },
            )
        } else {
            continue;
        };
        if urls.is_empty() || !seen.insert(urls[0].clone()) {
            continue;
        }
        let probe = probe_urls(transport, &urls, &headers).await;
        let (state, reason) = health::verdict_with_audio(&probe);
        let key = format!(
            "{}|{}|{}",
            stream.stream_id.as_deref().unwrap_or(""),
            stream.name,
            origin
        );
        out.push(SportsStreamSource {
            id: format!("{match_id}:cakhia:{}", short_hash(&key)),
            name: super::thapcam::vn_source_name(&stream.name),
            provider: "cakhia".to_string(),
            quality_hint: super::thapcam::quality_hint_from_probe(&probe),
            health: Some(state.to_string()),
            health_reason: Some(reason.to_string()),
            language: Some(LANGUAGE_VI.to_string()),
            link_url: Some(urls[0].clone()),
            plan: Some(plan),
        });
    }
    out
}

/// Re-resolves a Cakhia plan to the first live CDN host (004 then 005),
/// always carrying the required non-empty Referer.
pub(crate) async fn resolve_plan(
    transport: &dyn SportsTransport,
    stream_id: &str,
    suffix: &str,
    referer: &str,
) -> Result<ResolvedSportsPlan, SportsError> {
    if !is_safe_id(stream_id) {
        return Err(SportsError::new(
            ErrorCode::ProviderFailed,
            "open_stream",
            "invalid cakhia stream id",
        ));
    }
    let referer = referer_for_origin(referer);
    for url in cdn_urls(stream_id, suffix) {
        let req = HttpRequest::get(url.clone()).header("Referer", referer.clone());
        let Ok(response) = client::send_with_retry(transport, &req, RetryPolicy::PROBE).await
        else {
            continue;
        };
        if !response.is_success() {
            continue;
        }
        let text = response.body_text();
        let trimmed = text.trim_start_matches('\u{feff}').trim_start();
        if trimmed.starts_with("#EXTM3U") {
            return Ok(ResolvedSportsPlan {
                url,
                referer: Some(referer),
            });
        }
    }
    Err(SportsError::new(
        ErrorCode::ProviderFailed,
        "open_stream",
        "cakhia CDN unavailable",
    ))
}
