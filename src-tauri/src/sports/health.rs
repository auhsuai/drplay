//! Per-match stream health probe for the LED indicator.
//!
//! Flow: fetch the footybite match page, look for directly embedded m3u8 URLs
//! (e.g. clapper `player-options` JSON) or follow up to 3 `.fb-stream-row`
//! hidden links looking for an m3u8, then probe the HLS master/variant/first
//! segment and classify the result into green/orange/red.
//!
//! Limits (Slice Sports-A): the full provider stream resolver (totalsportek
//! mirrors, WASM/JS players, token refresh) is not implemented here, so pages
//! whose stream host is not plain-HTML resolvable return red
//! `unresolved_provider` instead of guessing a colour. Pre-live pages return
//! red `pre_live`. Thresholds are named constants below.

use std::time::Instant;

use crate::sports::client::{self, HttpRequest, RetryPolicy, SportsTransport, TransportErrorKind};
use crate::sports::time;
use crate::sports::types::SportsHealth;

pub(crate) const MIN_GREEN_HEIGHT: u32 = 1080;
pub(crate) const MIN_GREEN_BANDWIDTH_BPS: u64 = 5_000_000;
pub(crate) const MAX_GREEN_LATENCY_MS: u64 = 1_500;
pub(crate) const MIN_GREEN_THROUGHPUT_MULTIPLIER: u64 = 2;

const MAX_HLS_CANDIDATES: usize = 2;
const MAX_STREAM_LINKS: usize = 3;
const MAX_URL_LEN: usize = 2048;
const HTML_ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct HlsProbe {
    pub playlist_ok: bool,
    pub status: Option<u16>,
    pub transport_failed: bool,
    pub invalid_playlist: bool,
    pub latency_ms: u64,
    pub height: Option<u32>,
    pub bandwidth_bps: Option<u64>,
    pub frame_rate: Option<f32>,
    pub audio_ok: bool,
    pub segment_ok: bool,
    pub segment_bytes: u64,
    pub segment_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PlaylistInfo {
    pub is_master: bool,
    pub variant_url: Option<String>,
    pub first_segment_url: Option<String>,
    pub height: Option<u32>,
    pub bandwidth_bps: Option<u64>,
    pub frame_rate_hundredths: Option<u32>,
    pub audio_declared: bool,
}

fn resolve_uri(base: &str, uri: &str) -> String {
    let trimmed = uri.trim();
    url::Url::parse(base)
        .ok()
        .and_then(|base_url| base_url.join(trimmed).ok())
        .map(|joined| joined.to_string())
        .unwrap_or_else(|| trimmed.to_string())
}

fn split_top_level_commas(raw: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut in_quotes = false;
    let bytes = raw.as_bytes();
    for (idx, byte) in bytes.iter().enumerate() {
        match *byte {
            b'"' => in_quotes = !in_quotes,
            b',' if !in_quotes => {
                parts.push(&raw[start..idx]);
                start = idx + 1;
            }
            _ => {}
        }
    }
    parts.push(&raw[start..]);
    parts
}

fn parse_frame_rate_hundredths(attrs: &str) -> Option<u32> {
    for part in split_top_level_commas(attrs) {
        let mut kv = part.splitn(2, '=');
        let key = kv.next().unwrap_or("").trim().to_ascii_uppercase();
        let value = kv.next().unwrap_or("").trim().trim_matches('"');
        if key == "FRAME-RATE" {
            let rate = value.parse::<f64>().ok()?;
            if rate.is_finite() && rate > 0.0 {
                return Some((rate * 100.0).round() as u32);
            }
        }
    }
    None
}

fn audio_declared_in_playlist(body: &str) -> bool {
    let upper = body.to_ascii_uppercase();
    if upper.contains("#EXT-X-MEDIA:") && upper.contains("TYPE=AUDIO") {
        return true;
    }
    for line in upper.lines() {
        if !line.starts_with("#EXT-X-STREAM-INF:") {
            continue;
        }
        if let Some(pos) = line.find("CODECS=") {
            let rest = &line[pos + "CODECS=".len()..];
            let value = rest.trim_start_matches('"');
            let end = value.find('"').unwrap_or(value.len());
            let codecs = &value[..end];
            if ["MP4A", "AC-3", "EC-3", "OPUS", "VORBIS", "AAC", "MP3"]
                .iter()
                .any(|token| codecs.contains(token))
            {
                return true;
            }
        }
    }
    false
}

fn segment_has_audio_hint(bytes: &[u8]) -> bool {
    bytes
        .windows(2)
        .any(|pair| pair[0] == 0xFF && (pair[1] & 0xF6) == 0xF0)
}

pub(crate) fn parse_stream_inf(attrs: &str) -> (Option<u64>, Option<u32>) {
    let mut bandwidth = None;
    let mut height = None;
    for part in split_top_level_commas(attrs) {
        let mut kv = part.splitn(2, '=');
        let key = kv.next().unwrap_or("").trim().to_ascii_uppercase();
        let value = kv.next().unwrap_or("").trim().trim_matches('"');
        match key.as_str() {
            "BANDWIDTH" => bandwidth = value.parse::<u64>().ok(),
            "AVERAGE-BANDWIDTH" => {
                if bandwidth.is_none() {
                    bandwidth = value.parse::<u64>().ok();
                }
            }
            "RESOLUTION" => {
                if let Some((_, h)) = value.split_once('x') {
                    height = h.parse::<u32>().ok();
                }
            }
            _ => {}
        }
    }
    (bandwidth, height)
}

pub(crate) fn parse_playlist(body: &str, base_url: &str) -> Option<PlaylistInfo> {
    let trimmed = body.trim_start_matches('\u{feff}').trim_start();
    if !trimmed.starts_with("#EXTM3U") {
        return None;
    }
    let audio_declared = audio_declared_in_playlist(trimmed);
    let lines: Vec<&str> = trimmed.lines().map(str::trim).collect();
    let mut best: Option<(u64, u32, u32, String)> = None;
    for (idx, line) in lines.iter().enumerate() {
        let Some(attrs) = line.strip_prefix("#EXT-X-STREAM-INF:") else {
            continue;
        };
        let (bandwidth, height) = parse_stream_inf(attrs);
        let frame_rate = parse_frame_rate_hundredths(attrs).unwrap_or(0);
        let mut uri = None;
        for next in lines.iter().skip(idx + 1) {
            if next.is_empty() {
                continue;
            }
            if next.starts_with('#') {
                continue;
            }
            uri = Some((*next).to_string());
            break;
        }
        let Some(uri) = uri else {
            continue;
        };
        let score = (bandwidth.unwrap_or(0), height.unwrap_or(0), frame_rate);
        let replace = best
            .as_ref()
            .map(|(best_bw, best_h, best_fps, _)| score > (*best_bw, *best_h, *best_fps))
            .unwrap_or(true);
        if replace {
            best = Some((score.0, score.1, score.2, uri));
        }
    }
    if let Some((bandwidth, height, frame_rate, uri)) = best {
        return Some(PlaylistInfo {
            is_master: true,
            variant_url: Some(resolve_uri(base_url, &uri)),
            first_segment_url: None,
            height: if height > 0 { Some(height) } else { None },
            bandwidth_bps: if bandwidth > 0 { Some(bandwidth) } else { None },
            frame_rate_hundredths: if frame_rate > 0 {
                Some(frame_rate)
            } else {
                None
            },
            audio_declared,
        });
    }
    let first_segment = lines
        .iter()
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|uri| resolve_uri(base_url, uri));
    Some(PlaylistInfo {
        is_master: false,
        variant_url: None,
        first_segment_url: first_segment,
        height: None,
        bandwidth_bps: None,
        frame_rate_hundredths: None,
        audio_declared,
    })
}

pub(crate) fn status_reason(status: u16) -> &'static str {
    match status {
        401 | 403 => "forbidden",
        404 => "not_found",
        429 => "rate_limited",
        500..=599 => "upstream_error",
        _ => "http_error",
    }
}

pub(crate) fn verdict(probe: &HlsProbe) -> (&'static str, &'static str) {
    if !probe.playlist_ok {
        if probe.invalid_playlist {
            return ("red", "invalid_playlist");
        }
        if probe.transport_failed && probe.status.is_none() {
            return ("red", "timeout_or_network");
        }
        if let Some(status) = probe.status {
            if !(200..300).contains(&status) {
                return ("red", status_reason(status));
            }
        }
        return ("red", "not_playable");
    }
    if !probe.segment_ok {
        return ("red", "segment_failed");
    }
    if probe.height.unwrap_or(0) < MIN_GREEN_HEIGHT {
        return ("orange", "low_resolution");
    }
    let Some(bandwidth) = probe.bandwidth_bps else {
        return ("orange", "unknown_bandwidth");
    };
    if bandwidth < MIN_GREEN_BANDWIDTH_BPS {
        return ("orange", "low_bitrate");
    }
    if probe.latency_ms > MAX_GREEN_LATENCY_MS {
        return ("orange", "slow_start");
    }
    let throughput_bps = if probe.segment_ms == 0 {
        u64::MAX
    } else {
        probe.segment_bytes.saturating_mul(8000) / probe.segment_ms
    };
    if throughput_bps < bandwidth.saturating_mul(MIN_GREEN_THROUGHPUT_MULTIPLIER) {
        return ("orange", "low_throughput");
    }
    ("green", "stable_hd")
}

/// Same verdict, but a green stream that never advertised/streamed audio is
/// downgraded to orange `no_audio` (used by the Vietnamese providers).
pub(crate) fn verdict_with_audio(probe: &HlsProbe) -> (&'static str, &'static str) {
    let (state, reason) = verdict(probe);
    if state == "green" && !probe.audio_ok {
        ("orange", "no_audio")
    } else {
        (state, reason)
    }
}

fn health_from_verdict(
    state: &'static str,
    reason: &'static str,
    checked_at: &str,
) -> SportsHealth {
    SportsHealth {
        state: state.to_string(),
        reason: reason.to_string(),
        checked_at: checked_at.to_string(),
    }
}

/// Pure classification (no network) used by tests and by the live probe.
#[cfg(test)]
pub(crate) fn classify_probe(probe: &HlsProbe) -> SportsHealth {
    let (state, reason) = verdict(probe);
    health_from_verdict(state, reason, &time::format_iso_utc(time::now_epoch()))
}

async fn fetch_segment(
    transport: &dyn SportsTransport,
    url: &str,
    headers: &[(String, String)],
) -> Option<(u64, u64, bool)> {
    let mut req = HttpRequest::get(url.to_string());
    for (name, value) in headers {
        req = req.header(name, value);
    }
    let started = Instant::now();
    let response = client::send_with_retry(transport, &req, RetryPolicy::PROBE)
        .await
        .ok()?;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    if !response.is_success() || response.body.is_empty() {
        return None;
    }
    Some((
        response.body.len() as u64,
        elapsed_ms,
        segment_has_audio_hint(&response.body),
    ))
}

pub(crate) async fn probe_hls_url(
    transport: &dyn SportsTransport,
    url: &str,
    headers: &[(String, String)],
) -> HlsProbe {
    let mut req = HttpRequest::get(url.to_string());
    for (name, value) in headers {
        req = req.header(name, value);
    }
    let started = Instant::now();
    let response = match client::send_with_retry(transport, &req, RetryPolicy::PROBE).await {
        Ok(response) => response,
        Err(_) => {
            return HlsProbe {
                transport_failed: true,
                latency_ms: started.elapsed().as_millis() as u64,
                ..HlsProbe::default()
            };
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    if !response.is_success() {
        return HlsProbe {
            status: Some(response.status),
            latency_ms,
            ..HlsProbe::default()
        };
    }
    let body = response.body_text();
    let Some(info) = parse_playlist(&body, url) else {
        return HlsProbe {
            status: Some(response.status),
            invalid_playlist: true,
            latency_ms,
            ..HlsProbe::default()
        };
    };
    let mut audio_ok = info.audio_declared;
    let frame_rate = info
        .frame_rate_hundredths
        .map(|value| value as f32 / 100.0);
    let mut probe = HlsProbe {
        playlist_ok: true,
        status: Some(response.status),
        latency_ms,
        height: info.height,
        bandwidth_bps: info.bandwidth_bps,
        frame_rate,
        ..HlsProbe::default()
    };
    let segment_url = if info.is_master {
        let Some(variant_url) = info.variant_url else {
            return probe;
        };
        let mut variant_req = HttpRequest::get(variant_url.clone());
        for (name, value) in headers {
            variant_req = variant_req.header(name, value);
        }
        let Ok(variant_response) =
            client::send_with_retry(transport, &variant_req, RetryPolicy::PROBE).await
        else {
            return probe;
        };
        if !variant_response.is_success() {
            return probe;
        }
        let variant_body = variant_response.body_text();
        let Some(variant_info) = parse_playlist(&variant_body, &variant_url) else {
            return probe;
        };
        audio_ok = audio_ok || variant_info.audio_declared;
        variant_info.first_segment_url
    } else {
        info.first_segment_url
    };
    let Some(segment_url) = segment_url else {
        return probe;
    };
    if let Some((bytes, elapsed_ms, segment_audio)) =
        fetch_segment(transport, &segment_url, headers).await
    {
        probe.segment_ok = true;
        probe.segment_bytes = bytes;
        probe.segment_ms = elapsed_ms;
        audio_ok = audio_ok || segment_audio;
    }
    probe.audio_ok = audio_ok;
    probe
}

pub(crate) fn allowed_footybite_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_LEN {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if matches!(
        host.as_str(),
        "footybite.gd" | "footybite.soccer" | "footybite.is"
    ) {
        Some(parsed.to_string())
    } else {
        None
    }
}

pub(crate) fn find_tag_end(html: &str, from: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut quote: Option<u8> = None;
    let mut idx = from;
    while idx < bytes.len() {
        let b = bytes[idx];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => {
                if b == b'"' || b == b'\'' {
                    quote = Some(b);
                } else if b == b'>' {
                    return Some(idx);
                }
            }
        }
        idx += 1;
    }
    None
}

pub(crate) fn tag_attr(tag: &str, wanted: &str) -> Option<String> {
    let bytes = tag.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        let name_start = idx;
        while idx < bytes.len()
            && !bytes[idx].is_ascii_whitespace()
            && bytes[idx] != b'='
            && bytes[idx] != b'>'
        {
            idx += 1;
        }
        if name_start == idx {
            break;
        }
        let name = tag[name_start..idx].to_ascii_lowercase();
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        if idx >= bytes.len() || bytes[idx] != b'=' {
            continue;
        }
        idx += 1;
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        if idx >= bytes.len() {
            break;
        }
        let value = if bytes[idx] == b'"' || bytes[idx] == b'\'' {
            let quote = bytes[idx];
            idx += 1;
            let start = idx;
            while idx < bytes.len() && bytes[idx] != quote {
                idx += 1;
            }
            let value = &tag[start..idx];
            if idx < bytes.len() {
                idx += 1;
            }
            value
        } else {
            let start = idx;
            while idx < bytes.len() && !bytes[idx].is_ascii_whitespace() {
                idx += 1;
            }
            &tag[start..idx]
        };
        if name == wanted {
            return Some(decode_basic_entities(value));
        }
    }
    None
}

pub(crate) fn decode_basic_entities(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&#38;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

fn extract_stream_links(html: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel) = html[cursor..].find("<input") {
        let start = cursor + rel;
        let Some(tag_end) = find_tag_end(html, start + 6) else {
            break;
        };
        let tag = &html[start + 6..tag_end];
        let id = tag_attr(tag, "id").unwrap_or_default();
        if id.starts_with("linkk") {
            if let Some(value) = tag_attr(tag, "value") {
                let value = value.trim().to_string();
                if (value.starts_with("https://") || value.starts_with("http://"))
                    && !out.contains(&value)
                {
                    out.push(value);
                }
            }
        }
        cursor = tag_end + 1;
    }
    out
}

pub(crate) fn extract_m3u8_urls(html: &str) -> Vec<String> {
    let normalized = html.replace("\\/", "/");
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel) = normalized[cursor..].find("http") {
        let start = cursor + rel;
        let rest = &normalized[start..];
        let end = rest
            .find(|ch: char| {
                ch == '"'
                    || ch == '\''
                    || ch == '<'
                    || ch == '>'
                    || ch.is_whitespace()
                    || ch == ')'
                    || ch == '\\'
                    || ch == '`'
            })
            .unwrap_or(rest.len());
        let candidate = decode_basic_entities(rest[..end].trim_end_matches([',', ';', '}', ']']));
        if candidate.contains(".m3u8")
            && (candidate.starts_with("https://") || candidate.starts_with("http://"))
            && !out.contains(&candidate)
        {
            out.push(candidate);
        }
        cursor = start + end.max(4);
    }
    out
}

pub(crate) fn has_prelive_marker(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    lower.contains("stream links open 60 minutes")
        || lower.contains("links open 60 minutes before kick-off")
        || lower.contains("appear automatically 1 hour prior")
}

async fn probe_candidates(
    transport: &dyn SportsTransport,
    candidates: &[String],
    checked_at: &str,
) -> Option<SportsHealth> {
    let mut last = None;
    for url in candidates.iter().take(MAX_HLS_CANDIDATES) {
        let probe = probe_hls_url(transport, url, &[]).await;
        let (state, reason) = verdict(&probe);
        let health = health_from_verdict(state, reason, checked_at);
        if state != "red" {
            return Some(health);
        }
        last = Some(health);
    }
    last
}

pub(crate) async fn probe_matches_with(
    transport: &dyn SportsTransport,
    now_epoch: i64,
    match_id: &str,
    footybite_url: Option<&str>,
) -> SportsHealth {
    let checked_at = time::format_iso_utc(now_epoch);
    if match_id.trim().is_empty() {
        return health_from_verdict("red", "invalid_match_id", &checked_at);
    }
    let Some(raw_url) = footybite_url else {
        return health_from_verdict("red", "no_stream_page", &checked_at);
    };
    let Some(match_url) = allowed_footybite_url(raw_url) else {
        return health_from_verdict("red", "invalid_url", &checked_at);
    };

    let req = HttpRequest::get(match_url.clone()).header("Accept", HTML_ACCEPT);
    let response = match client::send_with_retry(transport, &req, RetryPolicy::PROBE).await {
        Ok(response) => response,
        Err(error) => {
            let reason = match error.kind {
                TransportErrorKind::Timeout | TransportErrorKind::Connect => "timeout_or_network",
                TransportErrorKind::Other => "network_error",
            };
            return health_from_verdict("red", reason, &checked_at);
        }
    };
    if !response.is_success() {
        return health_from_verdict("red", status_reason(response.status), &checked_at);
    }
    let html = response.body_text();

    let direct = extract_m3u8_urls(&html);
    let mut direct_health = None;
    if !direct.is_empty() {
        if let Some(health) = probe_candidates(transport, &direct, &checked_at).await {
            if health.state != "red" {
                return health;
            }
            direct_health = Some(health);
        }
    }

    let links = extract_stream_links(&html);
    let mut candidates: Vec<String> = Vec::new();
    for link in links.iter().take(MAX_STREAM_LINKS) {
        if link.contains(".m3u8") {
            if !candidates.contains(link) {
                candidates.push(link.clone());
            }
            continue;
        }
        let link_req = HttpRequest::get(link.clone()).header("Accept", HTML_ACCEPT);
        let Ok(link_response) =
            client::send_with_retry(transport, &link_req, RetryPolicy::PROBE).await
        else {
            continue;
        };
        if !link_response.is_success() {
            continue;
        }
        for url in extract_m3u8_urls(&link_response.body_text()) {
            if !candidates.contains(&url) {
                candidates.push(url);
            }
        }
    }
    if !candidates.is_empty() {
        if let Some(health) = probe_candidates(transport, &candidates, &checked_at).await {
            return health;
        }
    }
    if !links.is_empty() {
        return health_from_verdict("red", "unresolved_provider", &checked_at);
    }
    if let Some(health) = direct_health {
        return health;
    }
    if has_prelive_marker(&html) {
        return health_from_verdict("red", "pre_live", &checked_at);
    }
    health_from_verdict("red", "unavailable", &checked_at)
}
