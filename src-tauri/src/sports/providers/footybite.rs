//! footybite.gd fixtures provider.
//!
//! Static HTML pages (home, yesterday, tomorrow, working league pages) are parsed for
//! `.fb-match-card` anchors and their nearest `.league-header` label. The
//! `data-live` / `data-ended` attributes are stale on the real site and are
//! ignored: status is derived from kickoff time only. footybite never supplies
//! halftime/clock/score, it mainly contributes `footybiteUrl`.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use futures_util::future::join_all;

use crate::sports::client::{
    self, HttpRequest, HttpResponse, RetryPolicy, SportsTransport, TransportError,
    TransportErrorKind,
};
use crate::sports::error::{ErrorCode, SportsError};
use crate::sports::league;
use crate::sports::time;
use crate::sports::types::{ProviderMatch, SOURCE_FOOTYBITE};

pub(crate) const SITE_BASE: &str = "https://footybite.gd";
const PAGES: &[&str] = &[
    "/",
    "/date/yesterday",
    "/date/tomorrow",
    "/football/premier-league-live-stream",
    "/football/spanish-laliga",
    "/football/italian-serie-a",
    "/football/bundesliga",
    "/football/ligue-1",
    "/football/fa-cup",
    "/football/uefa-champions-league",
    "/football/europa-league",
];
const MAX_CONCURRENCY: usize = 4;
/// footybite cards flip to "live" five minutes before kickoff (per site docs).
const LIVE_WINDOW_BEFORE_SECS: i64 = 5 * 60;
/// Without a score source, a match is treated as live until kickoff + 150m.
const LIVE_WINDOW_AFTER_SECS: i64 = 150 * 60;
const HTML_ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

pub(crate) async fn fetch(
    transport: &dyn SportsTransport,
    now_epoch: i64,
) -> Result<Vec<ProviderMatch>, SportsError> {
    let semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENCY));
    let mut futures: Vec<
        Pin<Box<dyn Future<Output = (String, Result<HttpResponse, TransportError>)> + Send + '_>>,
    > = Vec::new();
    for page in PAGES {
        let url = format!("{SITE_BASE}{page}");
        let semaphore = Arc::clone(&semaphore);
        futures.push(Box::pin(async move {
            let Ok(_permit) = semaphore.acquire().await else {
                let error = TransportError::new(TransportErrorKind::Other, "semaphore closed");
                return (url, Err(error));
            };
            let req = HttpRequest::get(url.clone()).header("Accept", HTML_ACCEPT);
            let result = client::send_with_retry(transport, &req, RetryPolicy::PRODUCTION).await;
            (url, result)
        }));
    }
    let requests = join_all(futures).await;

    let mut matches = Vec::new();
    let mut ok_count = 0usize;
    let mut first_error: Option<String> = None;
    for (_url, result) in requests {
        match result {
            Ok(response) if response.is_success() => {
                ok_count += 1;
                matches.extend(parse_page(&response.body_text(), now_epoch));
            }
            Ok(response) => {
                let detail = format!("fixtures HTTP {} (http-status)", response.status);
                log::warn!(
                    "[{}] {detail}",
                    crate::log_redaction::ALIAS_SPORTS_SOURCE_2
                );
                if first_error.is_none() {
                    first_error = Some(detail);
                }
            }
            Err(error) => {
                let detail = format!(
                    "fixtures request failed ({}): {error}",
                    error.class()
                );
                log::warn!(
                    "[{}] {detail}",
                    crate::log_redaction::ALIAS_SPORTS_SOURCE_2
                );
                if first_error.is_none() {
                    first_error = Some(detail);
                }
            }
        }
    }
    if ok_count == 0 {
        return Err(SportsError::new(
            ErrorCode::ProviderFailed,
            "footybite",
            first_error.unwrap_or_else(|| "no page could be fetched".to_string()),
        ));
    }
    Ok(matches)
}

pub(crate) fn parse_page(html: &str, now_epoch: i64) -> Vec<ProviderMatch> {
    let headers = collect_headers(html);
    let mut out = Vec::new();
    let mut header_idx = 0usize;
    let mut cursor = 0usize;
    while let Some(rel) = html[cursor..].find("<a") {
        let start = cursor + rel;
        let after = html.as_bytes().get(start + 2).copied();
        if !after.is_some_and(|b| b.is_ascii_whitespace()) {
            cursor = start + 2;
            continue;
        }
        let Some(tag_end) = find_tag_end(html, start + 2) else {
            break;
        };
        let attrs = parse_attrs(&html[start + 2..tag_end]);
        let is_card = attrs
            .iter()
            .find(|(name, _)| name == "class")
            .is_some_and(|(_, value)| value.split_whitespace().any(|c| c == "fb-match-card"));
        if !is_card {
            cursor = tag_end + 1;
            continue;
        }
        let Some(body_end) = html[tag_end + 1..].find("</a>") else {
            break;
        };
        let body = &html[tag_end + 1..tag_end + 1 + body_end];
        while header_idx < headers.len() && headers[header_idx].0 < start {
            header_idx += 1;
        }
        let header_label = if header_idx > 0 {
            Some(headers[header_idx - 1].1.as_str())
        } else {
            None
        };
        if let Some(item) = parse_card(&attrs, body, header_label, now_epoch) {
            out.push(item);
        }
        cursor = tag_end + 1 + body_end + 4;
    }
    out
}

fn parse_card(
    attrs: &[(String, String)],
    body: &str,
    header_label: Option<&str>,
    now_epoch: i64,
) -> Option<ProviderMatch> {
    let attr = |name: &str| {
        attrs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    };
    let href = attr("href")?;
    let date = attr("data-uk-date")?;
    let clock = attr("data-uk-time")?;
    let kickoff_epoch = time::parse_uk_local_to_utc(date, clock)?;

    let league_def = header_label.and_then(league::find_by_label).or_else(|| {
        attr("data-search")
            .map(league::normalize_label)
            .and_then(|text| league::find_in_text(&text))
    })?;

    let teams = extract_team_names(body);
    if teams.len() < 2 {
        return None;
    }
    let home = teams[0].clone();
    let away = teams[1].clone();

    let footybite_url = if href.starts_with("http://") || href.starts_with("https://") {
        href.to_string()
    } else if href.starts_with('/') {
        format!("{SITE_BASE}{href}")
    } else {
        format!("{SITE_BASE}/{href}")
    };

    let status = if now_epoch < kickoff_epoch - LIVE_WINDOW_BEFORE_SECS {
        "upcoming"
    } else if now_epoch <= kickoff_epoch + LIVE_WINDOW_AFTER_SECS {
        "live"
    } else {
        "finished"
    };

    Some(ProviderMatch {
        source: SOURCE_FOOTYBITE,
        league_key: league_def.key,
        home,
        away,
        home_team_id: None,
        home_team_abbr: None,
        home_team_logo: None,
        home_team_kind: None,
        away_team_id: None,
        away_team_abbr: None,
        away_team_logo: None,
        away_team_kind: None,
        kickoff_epoch,
        status: status.to_string(),
        clock: None,
        period: None,
        score_home: None,
        score_away: None,
        penalty_home: None,
        penalty_away: None,
        phase: None,
        aggregate_home: None,
        aggregate_away: None,
        leg_label: None,
        footybite_url: Some(footybite_url),
        headline: None,
    })
}

fn collect_headers(html: &str) -> Vec<(usize, String)> {
    const MARKER: &str = "class=\"league-header\"";
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel) = html[cursor..].find(MARKER) {
        let pos = cursor + rel;
        let Some(open_rel) = html[pos..].find('>') else {
            break;
        };
        let content_start = pos + open_rel + 1;
        let Some(close_rel) = html[content_start..].find("</div>") else {
            break;
        };
        let text = strip_tags(&html[content_start..content_start + close_rel]);
        out.push((pos, text));
        cursor = content_start + close_rel + 6;
    }
    out
}

fn extract_team_names(body: &str) -> Vec<String> {
    const MARKER: &str = "<span class=\"fb-team-text\">";
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel) = body[cursor..].find(MARKER) {
        let start = cursor + rel + MARKER.len();
        let Some(end_rel) = body[start..].find("</span>") else {
            break;
        };
        let name = collapse_ws(&decode_entities(&strip_tags(&body[start..start + end_rel])));
        if !name.is_empty() {
            out.push(name);
        }
        cursor = start + end_rel + 7;
    }
    out
}

fn find_tag_end(html: &str, from: usize) -> Option<usize> {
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

fn parse_attrs(tag: &str) -> Vec<(String, String)> {
    let bytes = tag.as_bytes();
    let mut out = Vec::new();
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
            out.push((name, String::new()));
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
        out.push((name, decode_entities(value)));
    }
    out
}

fn strip_tags(raw: &str) -> String {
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
    out
}

fn collapse_ws(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn decode_entities(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        let tail = &rest[pos..];
        let Some(semi) = tail.find(';').filter(|semi| *semi <= 10) else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let entity = &tail[1..semi];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => {
                entity[1..].parse::<u32>().ok().and_then(char::from_u32)
            }
            _ => None,
        };
        match decoded {
            Some(ch) => {
                out.push(ch);
                rest = &tail[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}
