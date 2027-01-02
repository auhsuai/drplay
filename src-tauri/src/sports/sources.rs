//! Multi-source stream discovery + per-source health for one match.
//!
//! Sources come from two real places:
//! 1. footybite match page `.fb-stream-row` blocks: each row carries a hidden
//!    `linkk*` URL plus streamer name / channel / quality tags (only present
//!    once the site opens links, ~60 minutes before kickoff).
//! 2. totalsportek mirror pages (`live{1..5}.totalsportek10.com/<slug>/<id>`):
//!    each mirror may embed `iframe#liveStreamIframe` pointing at a provider
//!    (kingdome / clapper chain / minigus / fsportshd / other). Plain-HTML
//!    resolvable providers (kingdome playlist, clapper `player-options` m3u8)
//!    are probed with the same HLS classifier as `health.rs`; providers that
//!    need JS/WASM resolution are reported as red `unresolved_provider`
//!    instead of being dropped or guessed.
//!
//! Every source is probed independently; one failure never hides the others.
//! Sources are sorted green -> orange -> red -> unknown(None), then by
//! case-insensitive name, then original name, then id.

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use futures_util::future::join_all;
use sha2::{Digest, Sha256};

use crate::source_registry::SportsSourcePlan;
use crate::sports::client::{self, HttpRequest, RetryPolicy, SportsTransport, TransportErrorKind};
use crate::sports::discovery::{self, DiscoveryCache};
use crate::sports::error::{ErrorCode, SportsError};
use crate::sports::health::{self, HlsProbe};
use crate::sports::providers::{cakhia, thapcam};
use crate::sports::time;
use crate::sports::types::{SportsMatchSources, SportsStreamSource, LANGUAGE_EN};

pub(crate) const MIRROR_HOSTS: &[&str] = &[
    "live.totalsportek10.com",
    "live2.totalsportek10.com",
    "live3.totalsportek10.com",
    "live4.totalsportek10.com",
    "live5.totalsportek10.com",
];
const KINGDOME_PLAYLIST_HOST: &str = "https://dovomin.cyou";
const HTML_ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const MAX_MIRROR_CONCURRENCY: usize = 5;
const MAX_PROBE_CONCURRENCY: usize = 4;
const MAX_FOLLOW_HOPS: usize = 3;
const MAX_HLS_URLS_PER_SOURCE: usize = 2;
const QUALITY_TOKENS: &[&str] = &[
    "SD", "HD", "FHD", "UHD", "4K", "720P", "1080P", "2160P", "360P", "480P", "576P",
];

pub(crate) fn short_hash(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let mut out = String::new();
    for byte in digest.iter().take(4) {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn host_of(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(|host| host.to_ascii_lowercase()))
        .unwrap_or_default()
}

fn origin_of(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    let origin = parsed.origin().ascii_serialization();
    if origin.is_empty() || origin == "null" {
        None
    } else {
        Some(origin)
    }
}

fn plain_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    health::decode_basic_entities(&out)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn collect_spans(block: &str) -> Vec<(Vec<String>, String)> {
    let mut spans = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel) = block[cursor..].find("<span") {
        let start = cursor + rel;
        let Some(tag_end) = health::find_tag_end(block, start + 5) else {
            break;
        };
        let tag = &block[start + 5..tag_end];
        let classes = health::tag_attr(tag, "class")
            .map(|value| value.split_whitespace().map(str::to_string).collect())
            .unwrap_or_default();
        let Some(close_rel) = block[tag_end + 1..].find("</span>") else {
            break;
        };
        let text = plain_text(&block[tag_end + 1..tag_end + 1 + close_rel]);
        spans.push((classes, text));
        cursor = tag_end + 1 + close_rel + 7;
    }
    spans
}

fn row_marker_positions(html: &str) -> Vec<usize> {
    const MARKER: &str = "fb-stream-row";
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel) = html[cursor..].find(MARKER) {
        let pos = cursor + rel;
        let before_start = pos.saturating_sub(48);
        let before = &html[before_start..pos];
        let after = html[pos + MARKER.len()..].chars().next();
        let inside_class = (before.contains("class=\"") || before.contains("class='"))
            && matches!(after, Some('"') | Some('\'') | Some(' ') | Some('>'));
        if inside_class {
            out.push(pos);
        }
        cursor = pos + MARKER.len();
    }
    out
}

fn extract_row_link(block: &str) -> Option<String> {
    let mut cursor = 0usize;
    while let Some(rel) = block[cursor..].find("<input") {
        let start = cursor + rel;
        let Some(tag_end) = health::find_tag_end(block, start + 6) else {
            break;
        };
        let tag = &block[start + 6..tag_end];
        if let Some(id) = health::tag_attr(tag, "id") {
            if id.starts_with("linkk") {
                if let Some(value) = health::tag_attr(tag, "value") {
                    let value = value.trim().to_string();
                    if value.starts_with("https://") || value.starts_with("http://") {
                        return Some(value);
                    }
                }
            }
        }
        cursor = tag_end + 1;
    }
    None
}

/// Parses footybite `.fb-stream-row` blocks into stream sources (health unset;
/// caller probes them). CSS `.fb-stream-row` rules and rows without a hidden
/// `linkk*` URL are ignored.
pub(crate) fn parse_footybite_rows(match_id: &str, html: &str) -> Vec<SportsStreamSource> {
    let positions = row_marker_positions(html);
    let mut out = Vec::new();
    let mut seen_links = HashSet::new();
    for (idx, pos) in positions.iter().enumerate() {
        let end = positions.get(idx + 1).copied().unwrap_or(html.len());
        let block = &html[*pos..end];
        let Some(link) = extract_row_link(block) else {
            continue;
        };
        if !seen_links.insert(link.clone()) {
            continue;
        }
        let spans = collect_spans(block);
        let mut streamer = None;
        let mut channel = None;
        let mut quality_hint = None;
        for (classes, text) in &spans {
            if text.is_empty() {
                continue;
            }
            let has_class = |needle: &str| classes.iter().any(|class| class == needle);
            if has_class("fb-streamer-name") && streamer.is_none() {
                streamer = Some(text.clone());
            } else if has_class("fb-m-tag") && has_class("channel") && channel.is_none() {
                channel = Some(text.clone());
            } else if has_class("fb-m-tag")
                && !has_class("channel")
                && !has_class("tier")
                && quality_hint.is_none()
                && QUALITY_TOKENS.contains(&text.to_ascii_uppercase().as_str())
            {
                quality_hint = Some(text.clone());
            }
        }
        let host = host_of(&link);
        let name = channel.or(streamer).unwrap_or_else(|| {
            if host.is_empty() {
                "Stream".to_string()
            } else {
                host
            }
        });
        out.push(SportsStreamSource {
            id: format!("{match_id}:footybite:{}", short_hash(&link)),
            name,
            provider: "footybite".to_string(),
            quality_hint,
            health: None,
            health_reason: None,
            language: Some(LANGUAGE_EN.to_string()),
            link_url: Some(link),
            plan: None,
        });
    }
    out
}

pub(crate) fn parse_mirror_iframe(html: &str) -> Option<String> {
    let mut cursor = 0usize;
    while let Some(rel) = html[cursor..].find("<iframe") {
        let start = cursor + rel;
        let Some(tag_end) = health::find_tag_end(html, start + 7) else {
            break;
        };
        let tag = &html[start + 7..tag_end];
        if health::tag_attr(tag, "id").as_deref() == Some("liveStreamIframe") {
            let candidate = health::tag_attr(tag, "src")
                .filter(|value| value.starts_with("http://") || value.starts_with("https://"))
                .or_else(|| {
                    health::tag_attr(tag, "data-src").filter(|value| {
                        value.starts_with("http://") || value.starts_with("https://")
                    })
                });
            if candidate.is_some() {
                return candidate;
            }
        }
        cursor = tag_end + 1;
    }
    None
}

pub(crate) fn derive_kingdome_playlist(iframe_url: &str) -> Option<String> {
    let parsed = url::Url::parse(iframe_url).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if !host.contains("kingdome") {
        return None;
    }
    let segments: Vec<&str> = parsed
        .path_segments()?
        .filter(|segment| !segment.is_empty())
        .collect();
    let idx = segments
        .iter()
        .position(|segment| *segment == "new-stream-embed")?;
    let channel = *segments.get(idx + 1)?;
    if channel.is_empty()
        || !channel
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
    {
        return None;
    }
    Some(format!("{KINGDOME_PLAYLIST_HOST}/{channel}?x=.m3u8"))
}

pub(crate) fn mirror_path_from_footybite_url(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    let path = parsed.path().trim_end_matches('/');
    let segments: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.len() < 2 {
        return None;
    }
    let id = segments.last()?;
    if id.is_empty() || !id.chars().all(|ch| ch.is_ascii_digit()) {
        return None;
    }
    Some(format!("/{}", segments.join("/")))
}

enum Plan {
    Hls {
        url: String,
        referer: Option<String>,
    },
    FollowPage {
        url: String,
        referer: Option<String>,
    },
    Unresolved,
}

struct Candidate {
    id: String,
    name: String,
    provider: String,
    quality_hint: Option<String>,
    link_url: Option<String>,
    plan: Plan,
}

fn plan_target(plan: &Plan) -> Option<SportsSourcePlan> {
    match plan {
        Plan::Hls { url, referer } => Some(SportsSourcePlan::Hls {
            url: url.clone(),
            referer: referer.clone(),
        }),
        Plan::FollowPage { url, referer } => Some(SportsSourcePlan::FollowPage {
            url: url.clone(),
            referer: referer.clone(),
        }),
        Plan::Unresolved => None,
    }
}

fn plan_for_row(link: &str) -> Plan {
    if link.contains(".m3u8") {
        Plan::Hls {
            url: link.to_string(),
            referer: None,
        }
    } else {
        Plan::FollowPage {
            url: link.to_string(),
            referer: None,
        }
    }
}

fn candidate_from_iframe(match_id: &str, mirror_url: &str, iframe_url: &str) -> Candidate {
    let host = host_of(iframe_url);
    let (provider, name, plan): (String, String, Plan) = if host.contains("kingdome") {
        let plan = match derive_kingdome_playlist(iframe_url) {
            Some(playlist) => Plan::Hls {
                url: playlist,
                referer: None,
            },
            None => Plan::Unresolved,
        };
        let channel = iframe_url
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|segment| !segment.is_empty())
            .unwrap_or("embed");
        (
            "kingdome".to_string(),
            format!("Kingdome ({channel})"),
            plan,
        )
    } else if host.contains("weak.footybite") || host.contains("clapper") {
        (
            "clapper".to_string(),
            "Clapper".to_string(),
            Plan::FollowPage {
                url: iframe_url.to_string(),
                referer: Some(mirror_url.to_string()),
            },
        )
    } else if host.contains("minigus") {
        (
            "minigus".to_string(),
            "Minigus".to_string(),
            Plan::Unresolved,
        )
    } else if host.contains("fsportshd") {
        (
            "fsportshd".to_string(),
            "FSportsHD".to_string(),
            Plan::Unresolved,
        )
    } else {
        let provider = if host.is_empty() {
            "unknown".to_string()
        } else {
            host.clone()
        };
        (provider.clone(), provider, Plan::Unresolved)
    };
    Candidate {
        id: format!("{match_id}:{provider}:{}", short_hash(iframe_url)),
        name,
        provider,
        quality_hint: None,
        link_url: Some(iframe_url.to_string()),
        plan,
    }
}

fn find_nested_iframe_src(html: &str) -> Option<String> {
    let mut cursor = 0usize;
    while let Some(rel) = html[cursor..].find("<iframe") {
        let start = cursor + rel;
        let Some(tag_end) = health::find_tag_end(html, start + 7) else {
            break;
        };
        let tag = &html[start + 7..tag_end];
        if let Some(src) = health::tag_attr(tag, "src") {
            let src = src.trim();
            if src.starts_with("http://") || src.starts_with("https://") || src.starts_with("//") {
                return Some(src.to_string());
            }
        }
        cursor = tag_end + 1;
    }
    None
}

async fn fetch_mirrors(
    transport: &dyn SportsTransport,
    mirror_urls: &[String],
) -> Vec<(String, Option<String>)> {
    let semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_MIRROR_CONCURRENCY));
    let mut futures: Vec<Pin<Box<dyn Future<Output = (String, Option<String>)> + Send + '_>>> =
        Vec::new();
    for mirror_url in mirror_urls {
        let mirror_url = mirror_url.clone();
        let semaphore = Arc::clone(&semaphore);
        futures.push(Box::pin(async move {
            let Ok(_permit) = semaphore.acquire().await else {
                return (mirror_url, None);
            };
            let req = HttpRequest::get(mirror_url.clone()).header("Accept", HTML_ACCEPT);
            match client::send_with_retry(transport, &req, RetryPolicy::PROBE).await {
                Ok(response) if response.is_success() => {
                    let iframe = parse_mirror_iframe(&response.body_text());
                    (mirror_url, iframe)
                }
                Ok(response) => {
                    log::debug!(
                        "[{}] match-sources mirror HTTP {} (http-status)",
                        crate::log_redaction::ALIAS_SPORTS_SOURCE_4,
                        response.status
                    );
                    (mirror_url, None)
                }
                Err(error) => {
                    log::debug!(
                        "[{}] match-sources mirror failed ({}): {error}",
                        crate::log_redaction::ALIAS_SPORTS_SOURCE_4,
                        error.class()
                    );
                    (mirror_url, None)
                }
            }
        }));
    }
    join_all(futures).await
}

struct FollowOutcome {
    urls: Vec<String>,
    hls_referer: Option<String>,
    failure: Option<&'static str>,
}

async fn follow_page_for_hls(
    transport: &dyn SportsTransport,
    start_url: &str,
    start_referer: Option<&str>,
) -> FollowOutcome {
    let mut url = start_url.to_string();
    let mut referer = start_referer.map(str::to_string);
    for _ in 0..MAX_FOLLOW_HOPS {
        let mut req = HttpRequest::get(url.clone()).header("Accept", HTML_ACCEPT);
        if let Some(referer) = &referer {
            req = req.header("Referer", referer.clone());
        }
        match client::send_with_retry(transport, &req, RetryPolicy::PROBE).await {
            Ok(response) if response.is_success() => {
                let html = response.body_text();
                let urls = health::extract_m3u8_urls(&html);
                if !urls.is_empty() {
                    return FollowOutcome {
                        urls,
                        hls_referer: origin_of(&url),
                        failure: None,
                    };
                }
                if let Some(next) = find_nested_iframe_src(&html) {
                    let resolved = url::Url::parse(&url)
                        .ok()
                        .and_then(|base| base.join(&next).ok())
                        .map(|joined| joined.to_string())
                        .unwrap_or(next);
                    referer = origin_of(&url);
                    url = resolved;
                    continue;
                }
                return FollowOutcome {
                    urls: Vec::new(),
                    hls_referer: None,
                    failure: Some("unresolved_provider"),
                };
            }
            Ok(response) => {
                return FollowOutcome {
                    urls: Vec::new(),
                    hls_referer: None,
                    failure: Some(health::status_reason(response.status)),
                };
            }
            Err(error) => {
                let reason = match error.kind {
                    TransportErrorKind::Timeout | TransportErrorKind::Connect => {
                        "timeout_or_network"
                    }
                    TransportErrorKind::Other => "network_error",
                };
                return FollowOutcome {
                    urls: Vec::new(),
                    hls_referer: None,
                    failure: Some(reason),
                };
            }
        }
    }
    FollowOutcome {
        urls: Vec::new(),
        hls_referer: None,
        failure: Some("unresolved_provider"),
    }
}

async fn probe_candidate(
    transport: &dyn SportsTransport,
    candidate: Candidate,
) -> SportsStreamSource {
    let plan = plan_target(&candidate.plan);
    let (state, reason): (&'static str, &'static str) = match &candidate.plan {
        Plan::Unresolved => ("red", "unresolved_provider"),
        Plan::Hls { url, referer } => {
            let headers: Vec<(String, String)> = referer
                .iter()
                .map(|value| ("Referer".to_string(), value.clone()))
                .collect();
            let probe: HlsProbe = health::probe_hls_url(transport, url, &headers).await;
            health::verdict(&probe)
        }
        Plan::FollowPage { url, referer } => {
            let outcome = follow_page_for_hls(transport, url, referer.as_deref()).await;
            if let Some(failure) = outcome.failure {
                ("red", failure)
            } else {
                let headers: Vec<(String, String)> = outcome
                    .hls_referer
                    .iter()
                    .map(|value| ("Referer".to_string(), value.clone()))
                    .collect();
                let mut last = ("red", "unresolved_provider");
                for hls_url in outcome.urls.iter().take(MAX_HLS_URLS_PER_SOURCE) {
                    let probe = health::probe_hls_url(transport, hls_url, &headers).await;
                    let (candidate_state, candidate_reason) = health::verdict(&probe);
                    last = (candidate_state, candidate_reason);
                    if candidate_state != "red" {
                        break;
                    }
                }
                last
            }
        }
    };
    SportsStreamSource {
        id: candidate.id,
        name: candidate.name,
        provider: candidate.provider,
        quality_hint: candidate.quality_hint,
        health: Some(state.to_string()),
        health_reason: Some(reason.to_string()),
        language: Some(LANGUAGE_EN.to_string()),
        link_url: candidate.link_url,
        plan,
    }
}

fn source_rank(health: Option<&str>, language: Option<&str>) -> u8 {
    match health {
        Some("green") => {
            if language == Some(crate::sports::types::LANGUAGE_VI) {
                0
            } else {
                1
            }
        }
        Some("orange") => 2,
        Some("red") => 3,
        _ => 4,
    }
}

/// Sort: Vietnamese green < other green < orange < red < unknown(None), then
/// case-insensitive name, then original name, then id.
pub(crate) fn sort_sources(sources: &mut [SportsStreamSource]) {
    sources.sort_by(|a, b| {
        source_rank(a.health.as_deref(), a.language.as_deref())
            .cmp(&source_rank(b.health.as_deref(), b.language.as_deref()))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.id.cmp(&b.id))
    });
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SportsMatchInfo {
    pub(crate) home_team: String,
    pub(crate) away_team: String,
    pub(crate) kickoff_epoch: i64,
}

#[allow(dead_code)]
pub(crate) async fn list_sources_with(
    transport: &dyn SportsTransport,
    now_epoch: i64,
    match_id: &str,
    footybite_url: Option<&str>,
) -> Result<SportsMatchSources, SportsError> {
    list_sources_full(
        transport,
        now_epoch,
        match_id,
        footybite_url,
        None,
        discovery::global_cache(),
    )
    .await
}

pub(crate) async fn list_sources_with_match(
    transport: &dyn SportsTransport,
    now_epoch: i64,
    match_id: &str,
    footybite_url: Option<&str>,
    match_info: Option<&SportsMatchInfo>,
) -> Result<SportsMatchSources, SportsError> {
    list_sources_full(
        transport,
        now_epoch,
        match_id,
        footybite_url,
        match_info,
        discovery::global_cache(),
    )
    .await
}

pub(crate) async fn list_sources_full(
    transport: &dyn SportsTransport,
    now_epoch: i64,
    match_id: &str,
    footybite_url: Option<&str>,
    match_info: Option<&SportsMatchInfo>,
    cache: &DiscoveryCache,
) -> Result<SportsMatchSources, SportsError> {
    let checked_at = time::format_iso_utc(now_epoch);
    if match_id.trim().is_empty() {
        return Err(SportsError::new(
            ErrorCode::InvalidInput,
            "match_sources",
            "match_id must not be empty",
        ));
    }
    if footybite_url.is_none() && match_info.is_none() {
        return Ok(SportsMatchSources {
            match_id: match_id.to_string(),
            state: "unavailable".to_string(),
            sources: Vec::new(),
            checked_at,
        });
    }

    let mut page_url: Option<String> = None;
    let mut html = String::new();
    let mut page_error: Option<SportsError> = None;
    if let Some(raw_url) = footybite_url {
        let Some(allowed) = health::allowed_footybite_url(raw_url) else {
            return Err(SportsError::new(
                ErrorCode::InvalidInput,
                "match_sources",
                "match url must be an http(s) url on an allowed host",
            ));
        };
        page_url = Some(allowed.clone());
        let req = HttpRequest::get(allowed).header("Accept", HTML_ACCEPT);
        match client::send_with_retry(transport, &req, RetryPolicy::PROBE).await {
            Ok(response) if response.is_success() => {
                html = response.body_text();
            }
            Ok(response) => {
                page_error = Some(SportsError::new(
                    ErrorCode::ProviderFailed,
                    "match_sources",
                    format!(
                        "{} match-sources HTTP {} (http-status)",
                        crate::log_redaction::ALIAS_SPORTS_SOURCE_2,
                        response.status
                    ),
                ));
            }
            Err(error) => {
                page_error = Some(SportsError::new(
                    ErrorCode::Network,
                    "match_sources",
                    format!(
                        "{} match-sources request failed ({}): {error}",
                        crate::log_redaction::ALIAS_SPORTS_SOURCE_2,
                        error.class()
                    ),
                ));
            }
        }
    }

    let mut candidates: Vec<Candidate> = if html.is_empty() {
        Vec::new()
    } else {
        parse_footybite_rows(match_id, &html)
            .into_iter()
            .map(|source| {
                let link = source.link_url.clone().unwrap_or_default();
                Candidate {
                    id: source.id,
                    name: source.name,
                    provider: source.provider,
                    quality_hint: source.quality_hint,
                    link_url: source.link_url,
                    plan: plan_for_row(&link),
                }
            })
            .collect()
    };
    let mut seen_ids: HashSet<String> = candidates.iter().map(|c| c.id.clone()).collect();

    if let Some(path) = page_url
        .as_deref()
        .and_then(mirror_path_from_footybite_url)
    {
        let mirror_urls: Vec<String> = MIRROR_HOSTS
            .iter()
            .map(|host| format!("https://{host}{path}"))
            .collect();
        let mirror_results = fetch_mirrors(transport, &mirror_urls).await;
        let mut seen_iframes = HashSet::new();
        for (mirror_url, iframe) in mirror_results {
            let Some(iframe_url) = iframe else {
                continue;
            };
            if !seen_iframes.insert(iframe_url.clone()) {
                continue;
            }
            let candidate = candidate_from_iframe(match_id, &mirror_url, &iframe_url);
            if seen_ids.insert(candidate.id.clone()) {
                candidates.push(candidate);
            }
        }
    }

    let vn_sources = if let Some(info) = match_info {
        discover_vietnamese_sources(transport, now_epoch, match_id, info, cache).await
    } else {
        Vec::new()
    };

    if let Some(error) = page_error {
        if candidates.is_empty() && vn_sources.is_empty() {
            return Err(error);
        }
    }

    let state = if candidates.is_empty() && vn_sources.is_empty() {
        if health::has_prelive_marker(&html) {
            "pre_live"
        } else {
            "unavailable"
        }
    } else {
        "available"
    };

    let semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_PROBE_CONCURRENCY));
    let mut futures: Vec<Pin<Box<dyn Future<Output = SportsStreamSource> + Send + '_>>> =
        Vec::new();
    for candidate in candidates {
        let semaphore = Arc::clone(&semaphore);
        futures.push(Box::pin(async move {
            let plan = plan_target(&candidate.plan);
            let Ok(_permit) = semaphore.acquire().await else {
                return SportsStreamSource {
                    id: candidate.id,
                    name: candidate.name,
                    provider: candidate.provider,
                    quality_hint: candidate.quality_hint,
                    health: Some("red".to_string()),
                    health_reason: Some("probe_queue_closed".to_string()),
                    language: Some(LANGUAGE_EN.to_string()),
                    link_url: candidate.link_url,
                    plan,
                };
            };
            probe_candidate(transport, candidate).await
        }));
    }
    let mut sources = join_all(futures).await;
    sources.extend(vn_sources);
    sort_sources(&mut sources);
    Ok(SportsMatchSources {
        match_id: match_id.to_string(),
        state: state.to_string(),
        sources,
        checked_at,
    })
}

async fn discover_vietnamese_sources(
    transport: &dyn SportsTransport,
    now_epoch: i64,
    match_id: &str,
    info: &SportsMatchInfo,
    cache: &DiscoveryCache,
) -> Vec<SportsStreamSource> {
    let matches = match thapcam::fetch_matches(cache, transport, now_epoch).await {
        Ok(matches) => matches,
        Err(error) => {
            log::debug!(
                "[{}] Thapcam lookup skipped [{}]",
                crate::log_redaction::ALIAS_SPORTS_SOURCE_4,
                error.code.as_str()
            );
            return Vec::new();
        }
    };
    let Some(matched) =
        thapcam::match_for_espn(&matches, &info.home_team, &info.away_team, info.kickoff_epoch)
    else {
        return Vec::new();
    };
    let mut out = thapcam::build_sources(transport, match_id, matched).await;
    let has_green = out.iter().any(|source| source.health.as_deref() == Some("green"));
    if has_green {
        return out;
    }
    match cakhia::fetch_streams_with_discovery(transport, now_epoch, cache, &matched.id).await {
        Ok((streams, origin)) => {
            let cakhia_sources =
                cakhia::probe_streams(transport, match_id, &streams, &origin).await;
            out.extend(cakhia_sources);
        }
        Err(error) => {
            log::debug!(
                "[{}] Cakhia fallback skipped [{}]",
                crate::log_redaction::ALIAS_SPORTS_SOURCE_4,
                error.code.as_str()
            );
        }
    }
    out
}

#[derive(Debug)]
pub(crate) struct ResolvedSportsPlan {
    pub(crate) url: String,
    pub(crate) referer: Option<String>,
}

/// Re-resolves the source plan at playback time (never reuses the variant or
/// media playlist URL captured during the probe).
pub(crate) async fn resolve_plan_fresh(
    transport: &dyn SportsTransport,
    plan: &SportsSourcePlan,
) -> Result<ResolvedSportsPlan, SportsError> {
    resolve_plan_fresh_at(
        transport,
        plan,
        time::now_epoch(),
        discovery::global_cache(),
    )
    .await
}

pub(crate) async fn resolve_plan_fresh_at(
    transport: &dyn SportsTransport,
    plan: &SportsSourcePlan,
    now_epoch: i64,
    cache: &DiscoveryCache,
) -> Result<ResolvedSportsPlan, SportsError> {
    match plan {
        SportsSourcePlan::Hls { url, referer } => {
            let valid = url::Url::parse(url)
                .map(|parsed| matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some())
                .unwrap_or(false);
            if !valid {
                return Err(SportsError::new(
                    ErrorCode::ProviderFailed,
                    "open_stream",
                    "invalid stream url",
                ));
            }
            Ok(ResolvedSportsPlan {
                url: url.clone(),
                referer: referer.clone(),
            })
        }
        SportsSourcePlan::FollowPage { url, referer } => {
            let outcome = follow_page_for_hls(transport, url, referer.as_deref()).await;
            if let Some(failure) = outcome.failure {
                return Err(SportsError::new(
                    ErrorCode::ProviderFailed,
                    "open_stream",
                    failure,
                ));
            }
            let Some(hls_url) = outcome.urls.into_iter().next() else {
                return Err(SportsError::new(
                    ErrorCode::ProviderFailed,
                    "open_stream",
                    "unresolved_provider",
                ));
            };
            Ok(ResolvedSportsPlan {
                url: hls_url,
                referer: outcome.hls_referer,
            })
        }
        SportsSourcePlan::Thapcam {
            match_id,
            live_id,
            commentator_source,
            commentator,
        } => {
            thapcam::resolve_plan(
                transport,
                now_epoch,
                cache,
                match_id,
                live_id.as_deref(),
                commentator_source.as_deref(),
                commentator.as_deref(),
            )
            .await
        }
        SportsSourcePlan::Cakhia {
            stream_id,
            suffix,
            referer,
        } => cakhia::resolve_plan(transport, stream_id, suffix, referer).await,
    }
}
