//! ThapcamTV provider: redirector-based host discovery, free-to-air JSON
//! match list parsing, VSC-1080p60 link preference and fresh signed-link
//! resolution at playback time.

use serde_json::Value;

use crate::sports::client::{self, HttpRequest, RetryPolicy, SportsTransport};
use crate::sports::discovery::{self, DiscoveryCache};
use crate::sports::error::{ErrorCode, SportsError};
use crate::sports::health;
use crate::sports::merge;
use crate::sports::sources::{short_hash, ResolvedSportsPlan};
use crate::sports::time;
use crate::sports::types::{SportsStreamSource, LANGUAGE_VI};
use crate::source_registry::SportsSourcePlan;

pub(crate) const DISCOVERY_KEY: &str = "thapcam";
pub(crate) const FINGERPRINT_PATH: &str =
    "/api/livestream/matches/?sortCompetition=desc&day=today&limit=1";
const MATCHES_TODAY_PATH: &str =
    "/api/livestream/matches/?sortCompetition=desc&day=today&limit=50";
const MATCHES_TOMORROW_PATH: &str =
    "/api/livestream/matches/?sortCompetition=desc&day=tomorrow&limit=50";
const JSON_ACCEPT: &str = "application/json,*/*;q=0.8";
const KICKOFF_TOLERANCE_SECS: i64 = 10 * 60;
const MAX_PROBE_LINKS: usize = 4;
const MAX_NAME_CHARS: usize = 48;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ThapcamLink {
    pub live_id: Option<String>,
    pub commentator_source: String,
    pub commentator: String,
    pub link_hls: Option<String>,
    pub url: Option<String>,
    pub is_streaming: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ThapcamMatch {
    pub id: String,
    pub home: String,
    pub away: String,
    pub kickoff_epoch: i64,
    pub links: Vec<ThapcamLink>,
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

fn field_string(value: &Value, keys: &[&str]) -> Option<String> {
    let object = value.as_object()?;
    for key in keys {
        if let Some(found) = object.get(*key).and_then(string_value) {
            return Some(found);
        }
    }
    let lower_keys: Vec<String> = object.keys().map(|key| key.to_ascii_lowercase()).collect();
    for key in keys {
        let wanted = key.to_ascii_lowercase();
        if let Some(pos) = lower_keys.iter().position(|entry| *entry == wanted) {
            if let Some(found) = object
                .values()
                .nth(pos)
                .and_then(string_value)
            {
                return Some(found);
            }
        }
    }
    None
}

fn bool_field(value: &Value, keys: &[&str]) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    for key in keys {
        match object.get(*key) {
            Some(Value::Bool(flag)) => return *flag,
            Some(Value::Number(number)) => {
                if let Some(flag) = number.as_i64() {
                    return flag != 0;
                }
            }
            Some(Value::String(text)) => {
                let lower = text.trim().to_ascii_lowercase();
                if lower == "true" || lower == "1" {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn http_url(value: Option<String>) -> Option<String> {
    let url = value?;
    if url.starts_with("https://") || url.starts_with("http://") {
        Some(url)
    } else {
        None
    }
}

fn lookup_team_name(teams: &Value, id: &str) -> Option<String> {
    let entry = if let Some(map) = teams.as_object() {
        map.get(id)?
    } else if let Some(items) = teams.as_array() {
        items.iter().find(|item| {
            field_string(item, &["id", "teamId"]).as_deref() == Some(id)
        })?
    } else {
        return None;
    };
    field_string(entry, &["name", "teamName", "displayName"])
        .or_else(|| field_string(entry, &["shortName", "short_name"]))
}

fn parse_kickoff(value: &Value) -> Option<i64> {
    let info = value.get("info").unwrap_or(value);
    if let Some(raw) = field_string(info, &["matchTime", "match_time", "startTime", "kickoff"]) {
        if let Some(epoch) = time::parse_iso_rfc3339(&raw) {
            return Some(epoch);
        }
    }
    if let Some(raw) = field_string(info, &["matchTime", "startTime", "kickoff"]) {
        if let Ok(number) = raw.parse::<i64>() {
            if number > 1_000_000_000_000 {
                return Some(number / 1000);
            }
            if number > 1_000_000_000 {
                return Some(number);
            }
        }
    }
    None
}

fn parse_links(value: &Value) -> Vec<ThapcamLink> {
    let candidates = value
        .get("livestreams")
        .and_then(|streams| streams.get("links").or_else(|| streams.as_array().map(|_| streams)))
        .or_else(|| value.get("links"))
        .or_else(|| value.get("streams"));
    let Some(Value::Array(items)) = candidates else {
        return Vec::new();
    };
    let mut links = Vec::new();
    for item in items {
        let commentator_source = field_string(
            item,
            &["commentatorSource", "commentator_source", "source"],
        )
        .unwrap_or_default();
        let commentator = field_string(item, &["commentator", "name", "commentatorName"])
            .unwrap_or_default();
        let link_hls = http_url(field_string(
            item,
            &["linkHls", "link_hls", "hls", "linkUrl", "link_url"],
        ));
        let url = http_url(field_string(item, &["url", "streamUrl", "stream_url"]));
        if link_hls.is_none() && url.is_none() {
            continue;
        }
        let live_id = field_string(item, &["liveId", "live_id", "id"]);
        let is_streaming = bool_field(item, &["isStreaming", "is_streaming"]);
        links.push(ThapcamLink {
            live_id,
            commentator_source,
            commentator,
            link_hls,
            url,
            is_streaming,
        });
    }
    links
}

/// Parses the Thapcam match-list JSON (canonical `data.matches[].info` shape
/// plus simpler flat shapes used by mirrors).
pub(crate) fn parse_matches_json(body: &str) -> Option<Vec<ThapcamMatch>> {
    let root: Value = serde_json::from_str(body).ok()?;
    let data = root.get("data").unwrap_or(&root);
    let matches = data
        .get("matches")
        .or_else(|| root.get("matches"))
        .or_else(|| root.as_array().map(|_| &root))?;
    let Value::Array(items) = matches else {
        return None;
    };
    let teams = data
        .get("relation")
        .and_then(|relation| relation.get("teams"))
        .or_else(|| root.get("relation").and_then(|relation| relation.get("teams")))
        .or_else(|| data.get("teams"))
        .unwrap_or(&Value::Null);
    let mut out = Vec::new();
    for item in items {
        let Some(id) = field_string(item, &["id", "matchId", "match_id"]) else {
            continue;
        };
        let info = item.get("info").unwrap_or(item);
        let home_id = field_string(info, &["homeTeamId", "home_team_id"]);
        let away_id = field_string(info, &["awayTeamId", "away_team_id"]);
        let home = home_id
            .as_deref()
            .and_then(|value| lookup_team_name(teams, value))
            .or_else(|| field_string(info, &["homeTeam", "homeTeamName", "home", "home_name"]))
            .or_else(|| {
                info.get("homeTeam")
                    .and_then(|team| field_string(team, &["name", "displayName"]))
            });
        let away = away_id
            .as_deref()
            .and_then(|value| lookup_team_name(teams, value))
            .or_else(|| field_string(info, &["awayTeam", "awayTeamName", "away", "away_name"]))
            .or_else(|| {
                info.get("awayTeam")
                    .and_then(|team| field_string(team, &["name", "displayName"]))
            });
        let (Some(home), Some(away), Some(kickoff_epoch)) = (home, away, parse_kickoff(item))
        else {
            continue;
        };
        out.push(ThapcamMatch {
            id,
            home,
            away,
            kickoff_epoch,
            links: parse_links(item),
        });
    }
    Some(out)
}

/// Minimal structural fingerprint of the real Thapcam API answer: promotion
/// or unrelated pages do not carry `{ success: true, data: { total, matches[] } }`.
pub(crate) fn fingerprint_ok(body: &str) -> bool {
    let Ok(root) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    if root.get("success").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    let Some(data) = root.get("data").and_then(Value::as_object) else {
        return false;
    };
    let matches_ok = data.get("matches").is_some_and(Value::is_array);
    let total_ok = data
        .get("total")
        .is_some_and(|value| value.is_number() || value.is_string());
    matches_ok && total_ok
}

fn combine_matches(bodies: &[String]) -> Option<Vec<ThapcamMatch>> {
    let mut out: Vec<ThapcamMatch> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for body in bodies {
        if !fingerprint_ok(body) {
            return None;
        }
        let mut parsed = parse_matches_json(body)?;
        for item in parsed.drain(..) {
            if seen.insert(item.id.clone()) {
                out.push(item);
            }
        }
    }
    Some(out)
}

async fn fetch_api_matches(
    transport: &dyn SportsTransport,
    origin: &str,
) -> Result<Vec<ThapcamMatch>, ErrorCode> {
    let mut bodies = Vec::new();
    for path in [MATCHES_TODAY_PATH, MATCHES_TOMORROW_PATH] {
        let req = HttpRequest::get(format!("{origin}{path}")).header("Accept", JSON_ACCEPT);
        let response = match client::send_with_retry(transport, &req, RetryPolicy::PROBE).await {
            Ok(response) => response,
            Err(error) => {
                log::debug!(
                    "[{}] thapcam matches failed ({}): {error}",
                    crate::log_redaction::redact_text(DISCOVERY_KEY),
                    error.class()
                );
                return Err(ErrorCode::Network);
            }
        };
        if !response.is_success() {
            log::debug!(
                "[{}] thapcam matches HTTP {} (http-status)",
                crate::log_redaction::redact_text(DISCOVERY_KEY),
                response.status
            );
            return Err(ErrorCode::ProviderFailed);
        }
        bodies.push(response.body_text());
    }
    combine_matches(&bodies).ok_or(ErrorCode::ProviderFailed)
}

/// Fetches all Thapcam matches needed to locate one fixture, using the cached
/// verified origin and invalidating/refetching once on any request or
/// fingerprint failure.
pub(crate) async fn fetch_matches(
    cache: &DiscoveryCache,
    transport: &dyn SportsTransport,
    now_epoch: i64,
) -> Result<Vec<ThapcamMatch>, SportsError> {
    let mut last_code = ErrorCode::ProviderFailed;
    for attempt in 0..2 {
        let force = attempt > 0;
        let origin = match discovery::thapcam_origin(cache, transport, now_epoch, force).await {
            Ok(origin) => origin,
            Err(error) => {
                last_code = error.code;
                continue;
            }
        };
        match fetch_api_matches(transport, &origin).await {
            Ok(matches) => return Ok(matches),
            Err(code) => {
                last_code = code;
                cache.invalidate(DISCOVERY_KEY);
            }
        }
    }
    Err(SportsError::new(
        last_code,
        "thapcam_matches",
        "thapcam matches unavailable",
    ))
}

pub(crate) fn match_for_espn<'a>(
    matches: &'a [ThapcamMatch],
    home: &str,
    away: &str,
    kickoff_epoch: i64,
) -> Option<&'a ThapcamMatch> {
    let home_norm = merge::normalize_team_name(home);
    let away_norm = merge::normalize_team_name(away);
    matches.iter().find(|item| {
        (item.kickoff_epoch - kickoff_epoch).abs() <= KICKOFF_TOLERANCE_SECS
            && merge::teams_similar(&home_norm, &merge::normalize_team_name(&item.home))
            && merge::teams_similar(&away_norm, &merge::normalize_team_name(&item.away))
    })
}

fn is_nhadai(link: &ThapcamLink) -> bool {
    let source = link.commentator_source.to_ascii_uppercase();
    if source.contains("NHADAI") {
        return true;
    }
    let name = link.commentator.to_lowercase();
    name.contains("nhà đài") || name.contains("nha dai")
}

fn is_vsc(link: &ThapcamLink) -> bool {
    link.commentator_source.eq_ignore_ascii_case("VSC")
}

pub(crate) fn vn_source_name(commentator: &str) -> String {
    let mut cleaned = commentator
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let lower = cleaned.to_lowercase();
    if lower.starts_with("blv ") {
        cleaned = cleaned[4..].trim().to_string();
    }
    let trimmed: String = cleaned.chars().take(MAX_NAME_CHARS).collect();
    if trimmed.trim().is_empty() {
        "VN-BLV".to_string()
    } else {
        format!("VN-{}", trimmed.trim())
    }
}

pub(super) fn quality_hint_from_probe(probe: &health::HlsProbe) -> Option<String> {
    let height = probe.height?;
    if height >= 1080 {
        if probe.frame_rate.unwrap_or(0.0) >= 50.0 {
            Some("1080p60".to_string())
        } else {
            Some("1080p".to_string())
        }
    } else if height >= 720 {
        Some("720p".to_string())
    } else if height > 0 {
        Some(format!("{height}p"))
    } else {
        None
    }
}

fn source_for_link(
    match_id: &str,
    thapcam_match_id: &str,
    link: &ThapcamLink,
    url: String,
    probe: &health::HlsProbe,
) -> SportsStreamSource {
    let (state, reason) = health::verdict_with_audio(probe);
    let key = format!(
        "{thapcam_match_id}|{}|{}",
        link.live_id.as_deref().unwrap_or(""),
        link.commentator
    );
    SportsStreamSource {
        id: format!("{match_id}:thapcam:{}", short_hash(&key)),
        name: vn_source_name(&link.commentator),
        provider: "thapcam".to_string(),
        quality_hint: quality_hint_from_probe(probe),
        health: Some(state.to_string()),
        health_reason: Some(reason.to_string()),
        language: Some(LANGUAGE_VI.to_string()),
        link_url: Some(url),
        plan: Some(SportsSourcePlan::Thapcam {
            match_id: thapcam_match_id.to_string(),
            live_id: link.live_id.clone(),
            commentator_source: Some(link.commentator_source.clone()),
            commentator: Some(link.commentator.clone()),
        }),
    }
}

async fn probe_link(
    transport: &dyn SportsTransport,
    match_id: &str,
    thapcam_match_id: &str,
    link: &ThapcamLink,
) -> Option<SportsStreamSource> {
    let url = link
        .link_hls
        .clone()
        .or_else(|| link.url.clone())?;
    let probe = health::probe_hls_url(transport, &url, &[]).await;
    Some(source_for_link(
        match_id,
        thapcam_match_id,
        link,
        url,
        &probe,
    ))
}

fn choose_group(
    vsc: Vec<SportsStreamSource>,
    other: Vec<SportsStreamSource>,
) -> Vec<SportsStreamSource> {
    let best_state = |list: &[SportsStreamSource]| -> u8 {
        let mut rank = 3u8;
        for source in list {
            let value = match source.health.as_deref() {
                Some("green") => 0,
                Some("orange") => 1,
                Some("red") => 2,
                _ => 3,
            };
            rank = rank.min(value);
        }
        rank
    };
    let vsc_state = best_state(&vsc);
    let other_state = best_state(&other);
    if vsc_state < 3 {
        if vsc_state <= other_state {
            return vsc;
        }
        return other;
    }
    if other_state < 3 {
        return other;
    }
    if !vsc.is_empty() {
        vsc
    } else {
        other
    }
}

/// Probes Thapcam links in preference order (VSC first, Nhà Đài excluded,
/// audio required for green) and returns the chosen group of sources.
pub(crate) async fn build_sources(
    transport: &dyn SportsTransport,
    match_id: &str,
    matched: &ThapcamMatch,
) -> Vec<SportsStreamSource> {
    let mut candidates: Vec<&ThapcamLink> = matched
        .links
        .iter()
        .filter(|link| !is_nhadai(link))
        .filter(|link| link.link_hls.is_some() || link.url.is_some())
        .collect();
    candidates.sort_by_key(|link| if is_vsc(link) { 0 } else { 1 });
    let mut seen_urls = std::collections::HashSet::new();
    let (vsc_links, other_links): (Vec<_>, Vec<_>) =
        candidates.into_iter().partition(|link| is_vsc(link));
    let vsc_sources = probe_group(
        transport,
        match_id,
        &matched.id,
        vsc_links,
        &mut seen_urls,
    )
    .await;
    let vsc_usable = vsc_sources
        .iter()
        .any(|source| source.health.as_deref() != Some("red"));
    if vsc_usable {
        return vsc_sources;
    }
    let other_sources = probe_group(
        transport,
        match_id,
        &matched.id,
        other_links,
        &mut seen_urls,
    )
    .await;
    choose_group(vsc_sources, other_sources)
}

async fn probe_group(
    transport: &dyn SportsTransport,
    match_id: &str,
    thapcam_match_id: &str,
    links: Vec<&ThapcamLink>,
    seen_urls: &mut std::collections::HashSet<String>,
) -> Vec<SportsStreamSource> {
    let mut probed = Vec::new();
    for link in links.into_iter().take(MAX_PROBE_LINKS) {
        let url = link.link_hls.clone().or_else(|| link.url.clone());
        let Some(url) = url else { continue };
        if !seen_urls.insert(url.clone()) {
            continue;
        }
        if let Some(source) = probe_link(transport, match_id, thapcam_match_id, link).await {
            probed.push(source);
        }
    }
    probed
}

fn pick_link<'a>(matched: &'a ThapcamMatch, live_id: Option<&str>, source: Option<&str>, commentator: Option<&str>) -> Option<&'a ThapcamLink> {
    if let Some(live_id) = live_id.filter(|value| !value.is_empty()) {
        if let Some(found) = matched
            .links
            .iter()
            .find(|link| link.live_id.as_deref() == Some(live_id))
        {
            return Some(found);
        }
    }
    if let Some(found) = matched.links.iter().find(|link| {
        !is_nhadai(link)
            && source.is_some_and(|value| link.commentator_source.eq_ignore_ascii_case(value))
            && commentator.is_some_and(|value| link.commentator.eq_ignore_ascii_case(value))
            && (link.link_hls.is_some() || link.url.is_some())
    }) {
        return Some(found);
    }
    let ordered = |want_vsc: bool| {
        matched.links.iter().find(|link| {
            !is_nhadai(link)
                && is_vsc(link) == want_vsc
                && (link.link_hls.is_some() || link.url.is_some())
        })
    };
    ordered(true).or_else(|| ordered(false)).or_else(|| {
        matched
            .links
            .iter()
            .find(|link| link.link_hls.is_some() || link.url.is_some())
    })
}

/// Re-resolves a Thapcam plan at open/reconnect time so the signed `linkHls`
/// token (valid ~1h) is always fresh.
pub(crate) async fn resolve_plan(
    transport: &dyn SportsTransport,
    now_epoch: i64,
    cache: &DiscoveryCache,
    thapcam_match_id: &str,
    live_id: Option<&str>,
    commentator_source: Option<&str>,
    commentator: Option<&str>,
) -> Result<ResolvedSportsPlan, SportsError> {
    let matches = fetch_matches(cache, transport, now_epoch).await?;
    let Some(matched) = matches.iter().find(|item| item.id == thapcam_match_id) else {
        return Err(SportsError::new(
            ErrorCode::ProviderFailed,
            "open_stream",
            "thapcam match not found",
        ));
    };
    let Some(link) = pick_link(matched, live_id, commentator_source, commentator) else {
        return Err(SportsError::new(
            ErrorCode::ProviderFailed,
            "open_stream",
            "thapcam stream unavailable",
        ));
    };
    let url = link
        .link_hls
        .clone()
        .or_else(|| link.url.clone())
        .filter(|value| value.starts_with("https://") || value.starts_with("http://"))
        .ok_or_else(|| {
            SportsError::new(
                ErrorCode::ProviderFailed,
                "open_stream",
                "thapcam stream unavailable",
            )
        })?;
    Ok(ResolvedSportsPlan {
        url,
        referer: None,
    })
}
