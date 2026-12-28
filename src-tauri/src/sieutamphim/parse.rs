//! Parsing + input validation for sieutamphim pages.
//!
//! The site is WordPress with a custom theme: show pages carry metadata in
//! `data-*` attributes, the full episode list lives on the episode page
//! (`ep-card-item` / `server-dropdown-item`), and the embed page carries a
//! base64+ROT13 player URL. Everything here is pure (no network) so fixtures
//! can lock the HTML shapes.

use std::collections::HashSet;
use std::io::Read;

use flate2::read::{GzDecoder, ZlibDecoder};
use serde_json::Value;

use super::crypto;
use super::error::{ErrorCode, StpError};
use super::types::{StpSearchResult, StpShowSummary};

const MAX_SLUG_LEN: usize = 200;
const MAX_EP_LEN: usize = 64;
const MAX_INPUT_URL_LEN: usize = 2048;
const MAX_ABYSS_SLUG_LEN: usize = 64;
const MAX_SERVER_NAME_LEN: usize = 32;
const LOG_INPUT_LIMIT: usize = 60;
const ABYSS_PLAYER_HOSTS: &[&str] = &["short.icu", "short.ink", "abyssplayer.com"];

pub(crate) struct ParsedShowPage {
    pub title: Option<String>,
    pub poster: Option<String>,
    pub current_ep: Option<String>,
    pub servers: Vec<String>,
    pub entry_path: Option<String>,
}

pub(crate) struct ParsedEpCard {
    pub ep: String,
    pub label: Option<String>,
    // Kept for tests/diagnostics; per-episode server selection is not needed
    // because the site only exposes a show-wide server union in HTML.
    #[allow(dead_code)]
    pub href_server: Option<String>,
}

pub(crate) struct ParsedEpisodePage {
    pub encoded_url: Option<String>,
    pub episodes: Vec<ParsedEpCard>,
    pub servers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AbyssSource {
    pub label: String,
    pub res_id: u64,
    pub size: u64,
    pub codec: Option<String>,
    pub status: bool,
    pub sub: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MediaInfo {
    pub sources: Vec<AbyssSource>,
    pub domains: Vec<String>,
    pub services: Vec<String>,
}

pub(crate) struct AbyssDatas {
    pub slug: String,
    pub md5_id: u64,
    pub user_id: String,
    pub media_cipher: Vec<u8>,
    pub title: Option<String>,
}

fn truncate(value: &str, limit: usize) -> String {
    let mut out: String = value.chars().take(limit).collect();
    if value.chars().count() > limit {
        out.push('.');
    }
    out
}

// ---------------------------------------------------------------------------
// Input validation / normalization
// ---------------------------------------------------------------------------

pub(crate) fn validate_slug(slug: &str) -> Result<String, StpError> {
    let trimmed = slug.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= MAX_SLUG_LEN
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if valid {
        Ok(trimmed.to_string())
    } else {
        Err(StpError::new(
            ErrorCode::InvalidInput,
            "slug",
            format!("invalid show slug {:?}", truncate(slug, LOG_INPUT_LIMIT)),
        ))
    }
}

pub(crate) fn validate_ep(ep: &str) -> Result<String, StpError> {
    let trimmed = ep.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= MAX_EP_LEN
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if valid {
        Ok(trimmed.to_string())
    } else {
        Err(StpError::new(
            ErrorCode::InvalidInput,
            "ep",
            format!("invalid episode {:?}", truncate(ep, LOG_INPUT_LIMIT)),
        ))
    }
}

pub(crate) fn is_valid_server_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_SERVER_NAME_LEN
        && name.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' || byte == b'_'
        })
}

fn is_sieutamphim_host(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    let has_brand = labels
        .iter()
        .any(|label| *label == "sieutamphim" || label.starts_with("sieutamphim"));
    let has_tld = labels
        .last()
        .map(|tld| {
            tld.len() >= 2 && tld.len() <= 12 && tld.bytes().all(|b| b.is_ascii_alphabetic())
        })
        .unwrap_or(false);
    has_brand && has_tld
}

fn slug_from_show_path(path: &str) -> Result<String, StpError> {
    let clean = path.split(['?', '#']).next().unwrap_or(path);
    let trimmed = clean.trim_matches('/');
    let mut segments = trimmed.split('/');
    let first = segments.next().unwrap_or("");
    let second = segments.next().unwrap_or("");
    if first != "xem-phim" || second.is_empty() {
        return Err(StpError::new(
            ErrorCode::InvalidInput,
            "slug",
            format!("not a show path {:?}", truncate(path, LOG_INPUT_LIMIT)),
        ));
    }
    validate_slug(second)
}

/// Accepts a bare show slug, a site-relative show path, or a full show/episode
/// URL on a `sieutamphim.*` host, and returns the canonical slug. Only the slug
/// is kept; the host from client input is never fetched.
pub(crate) fn normalize_show_slug_or_url(input: &str) -> Result<String, StpError> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_INPUT_URL_LEN {
        return Err(StpError::new(
            ErrorCode::InvalidInput,
            "slug",
            "empty or oversized show input",
        ));
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let parsed = url::Url::parse(trimmed).map_err(|error| {
            StpError::new(
                ErrorCode::InvalidInput,
                "slug",
                format!("invalid url: {error}"),
            )
        })?;
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(StpError::new(
                ErrorCode::InvalidInput,
                "slug",
                "url credentials are not allowed",
            ));
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| StpError::new(ErrorCode::InvalidInput, "slug", "url host missing"))?
            .to_ascii_lowercase();
        if !is_sieutamphim_host(&host) {
            return Err(StpError::new(
                ErrorCode::InvalidInput,
                "slug",
                format!(
                    "unexpected show host {:?}",
                    truncate(&host, LOG_INPUT_LIMIT)
                ),
            ));
        }
        return slug_from_show_path(parsed.path());
    }
    if trimmed.starts_with('/') {
        return slug_from_show_path(trimmed);
    }
    validate_slug(trimmed)
}

pub(crate) fn normalize_quality(raw: Option<&str>) -> Result<Option<String>, StpError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed == "best" || trimmed == "auto" {
        return Ok(None);
    }
    let label = match trimmed.as_str() {
        "1080" | "1080p" => "1080p",
        "720" | "720p" => "720p",
        "360" | "360p" => "360p",
        _ => {
            return Err(StpError::new(
                ErrorCode::InvalidInput,
                "quality",
                format!("unsupported quality {:?}", truncate(value, LOG_INPUT_LIMIT)),
            ));
        }
    };
    Ok(Some(label.to_string()))
}

// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

pub(crate) fn html_unescape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        let after = &rest[pos..];
        let semi = after.find(';').filter(|&index| index <= 16);
        let Some(semi) = semi else {
            out.push('&');
            rest = &after[1..];
            continue;
        };
        let entity = &after[1..semi];
        let decoded = match entity {
            "amp" => Some('&'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "lt" => Some('<'),
            "gt" => Some('>'),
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
                rest = &after[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &after[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Every opening tag in the document (quotes respected, so `>` inside
/// attribute values does not terminate the tag).
fn all_opening_tags<'a>(html: &'a str) -> Vec<&'a str> {
    let bytes = html.as_bytes();
    let mut tags = Vec::new();
    let mut index = 0;
    while index + 1 < bytes.len() {
        if bytes[index] == b'<' && bytes[index + 1].is_ascii_alphabetic() {
            let start = index;
            let mut cursor = index + 2;
            let mut quote: Option<u8> = None;
            let mut closed = false;
            while cursor < bytes.len() {
                let byte = bytes[cursor];
                match quote {
                    Some(active) if byte == active => quote = None,
                    Some(_) => {}
                    None if byte == b'"' || byte == b'\'' => quote = Some(byte),
                    None if byte == b'>' => {
                        tags.push(&html[start..=cursor]);
                        index = cursor + 1;
                        closed = true;
                        break;
                    }
                    None => {}
                }
                cursor += 1;
            }
            if !closed {
                break;
            }
        } else {
            index += 1;
        }
    }
    tags
}

fn tag_name_matches(tag: &str, name: &str) -> bool {
    let Some(rest) = tag.strip_prefix('<') else {
        return false;
    };
    if rest.len() < name.len() || !rest[..name.len()].eq_ignore_ascii_case(name) {
        return false;
    }
    rest.as_bytes()
        .get(name.len())
        .map(|byte| byte.is_ascii_whitespace() || *byte == b'>' || *byte == b'/')
        .unwrap_or(false)
}

fn opening_tags<'a>(html: &'a str, name: &str) -> Vec<&'a str> {
    all_opening_tags(html)
        .into_iter()
        .filter(|tag| tag_name_matches(tag, name))
        .collect()
}

fn extract_attr(tag: &str, name: &str) -> Option<String> {
    let bytes = tag.as_bytes();
    let needle = name.as_bytes();
    if needle.is_empty() || bytes.len() < needle.len() {
        return None;
    }
    let mut index = 0;
    while index + needle.len() <= bytes.len() {
        if &bytes[index..index + needle.len()] == needle {
            let before_ok = index == 0
                || matches!(bytes[index - 1], b' ' | b'\t' | b'\r' | b'\n' | b'<' | b'/');
            if before_ok {
                let mut cursor = index + needle.len();
                while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                    cursor += 1;
                }
                if cursor < bytes.len() && bytes[cursor] == b'=' {
                    cursor += 1;
                    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                        cursor += 1;
                    }
                    if cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'') {
                        let quote = bytes[cursor];
                        let start = cursor + 1;
                        if let Some(end_rel) = tag[start..].find(quote as char) {
                            let value = &tag[start..start + end_rel];
                            return Some(html_unescape(value));
                        }
                    }
                }
            }
        }
        index += 1;
    }
    None
}

fn meta_content(html: &str, attr_name: &str, attr_value: &str) -> Option<String> {
    for tag in opening_tags(html, "meta") {
        if extract_attr(&tag, attr_name).as_deref() == Some(attr_value) {
            if let Some(content) = extract_attr(&tag, "content") {
                let trimmed = content.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

fn document_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title")?;
    let open_end = lower[start..].find('>')? + start;
    let content_start = open_end + 1;
    let close = lower[content_start..].find("</title>")? + content_start;
    let text = html_unescape(html[content_start..close].trim());
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn clean_show_title(raw: &str) -> Option<String> {
    let mut text = raw.trim();
    if let Some(rest) = text.strip_prefix("Xem Phim ") {
        text = rest.trim_start();
    }
    if let Some(rest) = text.strip_suffix(" Mới Nhất") {
        text = rest.trim_end();
    }
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

fn find_js_assignment_string(html: &str, variable: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let marker = variable.to_ascii_lowercase();
    let mut search = 0;
    while let Some(rel) = lower[search..].find(&marker) {
        let start = search + rel;
        let after = &html[start + marker.len()..];
        if let Some(eq) = after.find('=') {
            if after[..eq].trim().is_empty() {
                let rest = after[eq + 1..].trim_start();
                let mut chars = rest.chars();
                if let Some(quote) = chars.next() {
                    if quote == '"' || quote == '\'' {
                        let inner = &rest[1..];
                        if let Some(end) = inner.find(quote) {
                            let value = inner[..end].trim();
                            if !value.is_empty() {
                                return Some(value.to_string());
                            }
                        }
                    }
                }
            }
        }
        search = start + marker.len();
    }
    None
}

fn extract_first_attr_value(html: &str, attr_name: &str) -> Option<String> {
    for tag in all_opening_tags(html) {
        if let Some(value) = extract_attr(&tag, attr_name) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

/// Turns an absolute site asset URL into a host-independent relative path
/// (`/wp-content/...?v=...`). Relative paths are kept as-is.
pub(crate) fn strip_host_to_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('/') {
        if trimmed.starts_with("//") {
            return None;
        }
        return Some(trimmed.to_string());
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    parsed.host_str()?;
    let path = parsed.path();
    if path.is_empty() || !path.starts_with('/') || path.starts_with("//") {
        return None;
    }
    let mut out = path.to_string();
    if let Some(query) = parsed.query() {
        out.push('?');
        out.push_str(query);
    }
    Some(out)
}

/// Parses `/xem-phim/<slug>/tap-<ep>-<server>-server` into `(ep, server)`.
fn parse_tap_href(href: &str, slug: &str) -> Option<(String, String)> {
    let path = strip_host_to_path(href)?;
    let clean = path.split(['?', '#']).next().unwrap_or(&path);
    let prefix = format!("/xem-phim/{slug}/tap-");
    let rest = clean.strip_prefix(&prefix)?;
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix("-server")?;
    let (ep, server) = rest.rsplit_once('-')?;
    let server = server.to_ascii_lowercase();
    if !is_valid_server_name(&server) {
        return None;
    }
    let ep = validate_ep(ep).ok()?;
    Some((ep, server))
}

// ---------------------------------------------------------------------------
// Show + episode pages
// ---------------------------------------------------------------------------

pub(crate) fn parse_show_page(html: &str, slug: &str) -> Result<ParsedShowPage, StpError> {
    let slug = validate_slug(slug)?;
    let mut title: Option<String> = None;
    let mut poster: Option<String> = None;
    let mut current_ep: Option<String> = None;
    let mut servers: Vec<String> = Vec::new();
    let mut entry_path: Option<String> = None;

    for tag in opening_tags(html, "button") {
        if extract_attr(&tag, "id").as_deref() != Some("stp-btn-favorite") {
            continue;
        }
        title = extract_attr(&tag, "data-title")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        poster = extract_attr(&tag, "data-poster").and_then(|value| strip_host_to_path(&value));
        current_ep = extract_attr(&tag, "data-current-ep")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        if let Some(raw) = extract_attr(&tag, "data-servers") {
            if let Ok(list) = serde_json::from_str::<Vec<String>>(&raw) {
                for name in list {
                    let lower = name.trim().to_ascii_lowercase();
                    if is_valid_server_name(&lower) && !servers.contains(&lower) {
                        servers.push(lower);
                    }
                }
            }
        }
        break;
    }

    if current_ep.is_none() {
        current_ep = extract_first_attr_value(html, "data-current-ep")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
    }
    if title.is_none() {
        title = meta_content(html, "property", "og:title")
            .or_else(|| meta_content(html, "name", "og:title"))
            .and_then(|value| clean_show_title(&value))
            .or_else(|| document_title(html).and_then(|value| clean_show_title(&value)));
    }
    if poster.is_none() {
        poster = meta_content(html, "property", "og:image")
            .or_else(|| meta_content(html, "name", "og:image"))
            .and_then(|value| strip_host_to_path(&value));
    }

    let tap_prefix = format!("/xem-phim/{slug}/tap-");
    for tag in opening_tags(html, "a") {
        let Some(href) = extract_attr(&tag, "href") else {
            continue;
        };
        let Some(path) = strip_host_to_path(&href) else {
            continue;
        };
        let clean = path.split(['?', '#']).next().unwrap_or(&path).to_string();
        if entry_path.is_none() && clean.starts_with(&tap_prefix) {
            entry_path = Some(clean);
        }
        if servers.is_empty() {
            if let Some((_, server)) = parse_tap_href(&href, &slug) {
                if !servers.contains(&server) {
                    servers.push(server);
                }
            }
        }
    }

    Ok(ParsedShowPage {
        title,
        poster,
        current_ep,
        servers,
        entry_path,
    })
}

fn ep_sort_key(ep: &str) -> (u8, u128, String) {
    if !ep.is_empty() && ep.bytes().all(|byte| byte.is_ascii_digit()) {
        (0, ep.parse::<u128>().unwrap_or(u128::MAX), String::new())
    } else {
        (1, 0, ep.to_ascii_lowercase())
    }
}

pub(crate) fn parse_episode_page(html: &str, slug: &str) -> Result<ParsedEpisodePage, StpError> {
    let slug = validate_slug(slug)?;
    let encoded_url = find_js_assignment_string(html, "encodedUrl");
    let mut episodes: Vec<ParsedEpCard> = Vec::new();
    let mut seen_eps: HashSet<String> = HashSet::new();
    let mut servers: Vec<String> = Vec::new();
    let tap_prefix = format!("/xem-phim/{slug}/tap-");

    for tag in opening_tags(html, "a") {
        let class = extract_attr(&tag, "class").unwrap_or_default();
        let classes: Vec<&str> = class.split_whitespace().collect();
        let is_card = classes.iter().any(|name| *name == "ep-card-item");
        let is_server_item = classes.iter().any(|name| *name == "server-dropdown-item");
        if !is_card && !is_server_item {
            continue;
        }
        let href = extract_attr(&tag, "href");
        let parsed_href = href
            .as_deref()
            .and_then(|value| parse_tap_href(value, &slug));
        if is_server_item {
            if let Some((_, server)) = &parsed_href {
                if !servers.contains(server) {
                    servers.push(server.clone());
                }
            }
            continue;
        }
        if is_card {
            let data_ep = extract_attr(&tag, "data-ep")
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            let ep = match data_ep {
                Some(value) if validate_ep(&value).is_ok() => value,
                _ => match &parsed_href {
                    Some((value, _)) => value.clone(),
                    None => continue,
                },
            };
            let key = ep.to_ascii_lowercase();
            if !seen_eps.insert(key) {
                continue;
            }
            let label = extract_attr(&tag, "title")
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            let href_server = parsed_href.map(|(_, server)| server);
            episodes.push(ParsedEpCard {
                ep,
                label,
                href_server,
            });
        }
    }

    // Defensive: a page where the dropdown class is missing but tap links exist.
    if servers.is_empty() && encoded_url.is_some() {
        for tag in opening_tags(html, "a") {
            let Some(href) = extract_attr(&tag, "href") else {
                continue;
            };
            let Some(path) = strip_host_to_path(&href) else {
                continue;
            };
            if !path.starts_with(&tap_prefix) {
                continue;
            }
            if let Some((_, server)) = parse_tap_href(&href, &slug) {
                if !servers.contains(&server) {
                    servers.push(server);
                }
            }
        }
    }

    episodes.sort_by(|left, right| ep_sort_key(&left.ep).cmp(&ep_sort_key(&right.ep)));
    Ok(ParsedEpisodePage {
        encoded_url,
        episodes,
        servers,
    })
}

// ---------------------------------------------------------------------------
// Sitemap
// ---------------------------------------------------------------------------

fn xml_tag_text(block: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = block.find(&open)? + open.len();
    let end_rel = block[start..].find(&close)?;
    let raw = html_unescape(block[start..start + end_rel].trim());
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn slug_from_loc(loc: &str) -> Option<String> {
    let path = if loc.starts_with("http://") || loc.starts_with("https://") {
        let parsed = url::Url::parse(loc).ok()?;
        parsed.path().to_string()
    } else {
        loc.to_string()
    };
    slug_from_show_path(&path).ok()
}

pub(crate) fn parse_sitemap(xml: &str) -> Result<Vec<StpShowSummary>, StpError> {
    if !xml.contains("<urlset") {
        return Err(StpError::new(
            ErrorCode::ParseFailed,
            "list",
            "unexpected sitemap document (missing urlset)",
        ));
    }
    let mut out: Vec<StpShowSummary> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut cursor = 0;
    while let Some(rel_start) = xml[cursor..].find("<url>") {
        let start = cursor + rel_start + "<url>".len();
        let Some(rel_end) = xml[start..].find("</url>") else {
            break;
        };
        let end = start + rel_end;
        let block = &xml[start..end];
        cursor = end + "</url>".len();
        let Some(loc) = xml_tag_text(block, "loc") else {
            continue;
        };
        let Some(slug) = slug_from_loc(&loc) else {
            continue;
        };
        if !seen.insert(slug.clone()) {
            continue;
        }
        let lastmod = xml_tag_text(block, "lastmod");
        let poster = xml_tag_text(block, "image:loc").and_then(|raw| strip_host_to_path(&raw));
        let title = xml_tag_text(block, "image:title").unwrap_or_else(|| slug.clone());
        out.push(StpShowSummary {
            url: format!("/xem-phim/{slug}/"),
            slug,
            title,
            poster,
            lastmod,
        });
    }
    // Stable: newest lastmod first, entries without lastmod last, original
    // sitemap order as tie-breaker.
    out.sort_by(|left, right| right.lastmod.cmp(&left.lastmod));
    Ok(out)
}

// ---------------------------------------------------------------------------
// Abyss v5 (hx) page + media
// ---------------------------------------------------------------------------

fn json_u64(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::Number(number) => number
            .as_u64()
            .or_else(|| number.as_i64().and_then(|n| u64::try_from(n).ok())),
        Value::String(text) => text.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn json_scalar_string(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::Number(number) => Some(number.to_string()),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        _ => None,
    }
}

fn is_valid_abyss_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= MAX_ABYSS_SLUG_LEN
        && slug
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub(crate) fn parse_abyss_page(html: &str) -> Result<AbyssDatas, StpError> {
    let raw_b64 = find_js_assignment_string(html, "const datas").ok_or_else(|| {
        StpError::new(
            ErrorCode::ParseFailed,
            "abyss",
            "datas assignment not found",
        )
    })?;
    let decoded = crypto::b64_decode_loose(&raw_b64).ok_or_else(|| {
        StpError::new(ErrorCode::ParseFailed, "abyss", "datas is not valid base64")
    })?;
    let latin1_json: String = decoded.iter().map(|&byte| byte as char).collect();
    let value: Value = serde_json::from_str(&latin1_json).map_err(|error| {
        StpError::new(
            ErrorCode::ParseFailed,
            "abyss",
            format!("datas json: {error}"),
        )
    })?;
    let slug = value
        .get("slug")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| is_valid_abyss_slug(value))
        .ok_or_else(|| StpError::new(ErrorCode::ParseFailed, "abyss", "abyss slug missing"))?
        .to_string();
    let md5_id = json_u64(value.get("md5_id"))
        .ok_or_else(|| StpError::new(ErrorCode::ParseFailed, "abyss", "md5_id missing"))?;
    let user_id = json_scalar_string(value.get("user_id"))
        .ok_or_else(|| StpError::new(ErrorCode::ParseFailed, "abyss", "user_id missing"))?;
    let media = value
        .get("media")
        .and_then(Value::as_str)
        .ok_or_else(|| StpError::new(ErrorCode::ParseFailed, "abyss", "media missing"))?;
    let mut media_cipher = Vec::with_capacity(media.len());
    for ch in media.chars() {
        let code = ch as u32;
        if code > 0xFF {
            return Err(StpError::new(
                ErrorCode::ParseFailed,
                "abyss",
                "media cipher is not latin-1",
            ));
        }
        media_cipher.push(code as u8);
    }
    let title = document_title(html);
    Ok(AbyssDatas {
        slug,
        md5_id,
        user_id,
        media_cipher,
        title,
    })
}

fn is_valid_service_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 64
        && label
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn is_valid_domain(domain: &str) -> bool {
    !domain.is_empty()
        && domain.len() <= 128
        && domain.contains('.')
        && domain.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'.' || byte == b'-'
        })
}

pub(crate) fn decrypt_abyss_media(datas: &AbyssDatas) -> Result<MediaInfo, StpError> {
    let key_material = format!("{}:{}:{}", datas.user_id, datas.slug, datas.md5_id);
    let plain = crypto::decrypt_media(&key_material, &datas.media_cipher);
    let text = String::from_utf8(plain).map_err(|_| {
        StpError::new(
            ErrorCode::DecryptFailed,
            "abyss",
            "decrypted media is not utf-8",
        )
    })?;
    let value: Value = serde_json::from_str(&text).map_err(|error| {
        StpError::new(
            ErrorCode::DecryptFailed,
            "abyss",
            format!("decrypted media is not json: {error}"),
        )
    })?;
    let mp4 = value
        .get("mp4")
        .ok_or_else(|| StpError::new(ErrorCode::ParseFailed, "abyss", "media.mp4 missing"))?;
    let mut sources = Vec::new();
    if let Some(items) = mp4.get("sources").and_then(Value::as_array) {
        for item in items {
            let Some(label) = item
                .get("label")
                .and_then(Value::as_str)
                .map(str::trim)
                .map(str::to_ascii_lowercase)
                .filter(|value| !value.is_empty())
            else {
                continue;
            };
            let Some(res_id) = json_u64(item.get("res_id")) else {
                continue;
            };
            let Some(size) = json_u64(item.get("size")) else {
                continue;
            };
            if res_id == 0 || size == 0 {
                continue;
            }
            let codec = item
                .get("codec")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            let status = item
                .get("status")
                .map(|value| value.as_bool().unwrap_or(true))
                .unwrap_or(true);
            let sub = item
                .get("sub")
                .and_then(Value::as_str)
                .map(str::trim)
                .map(str::to_ascii_lowercase)
                .filter(|value| !value.is_empty());
            sources.push(AbyssSource {
                label,
                res_id,
                size,
                codec,
                status,
                sub,
            });
        }
    }
    let mut domains = Vec::new();
    if let Some(items) = mp4.get("domains").and_then(Value::as_array) {
        for item in items {
            if let Some(domain) = item.as_str() {
                let lower = domain.trim().to_ascii_lowercase();
                if is_valid_domain(&lower) && !domains.contains(&lower) {
                    domains.push(lower);
                }
            }
        }
    }
    let mut services = Vec::new();
    let service_values = value
        .get("services")
        .or_else(|| mp4.get("services"))
        .and_then(Value::as_array);
    if let Some(items) = service_values {
        for item in items {
            if let Some(service) = item.as_str() {
                let lower = service.trim().to_ascii_lowercase();
                if is_valid_service_label(&lower) && !services.contains(&lower) {
                    services.push(lower);
                }
            }
        }
    }
    Ok(MediaInfo {
        sources,
        domains,
        services,
    })
}

// ---------------------------------------------------------------------------
// Embed payload + player URLs
// ---------------------------------------------------------------------------

pub(crate) fn rot13(text: &str) -> String {
    text.chars()
        .map(|ch| match ch {
            'a'..='z' => (((ch as u8 - b'a' + 13) % 26) + b'a') as char,
            'A'..='Z' => (((ch as u8 - b'A' + 13) % 26) + b'A') as char,
            _ => ch,
        })
        .collect()
}

pub(crate) fn extract_player_url_from_embed(html: &str) -> Result<String, StpError> {
    let mut data_payload: Option<String> = None;
    let mut meta_payload: Option<String> = None;
    for tag in all_opening_tags(html) {
        if data_payload.is_none() {
            if let Some(value) = extract_attr(&tag, "data-payload") {
                let trimmed = value.trim();
                if !trimmed.is_empty() {
                    data_payload = Some(trimmed.to_string());
                }
            }
        }
        if meta_payload.is_none() && tag_name_matches(&tag, "meta") {
            let is_player_payload = extract_attr(&tag, "name")
                .map(|name| name.trim().eq_ignore_ascii_case("player-payload"))
                .unwrap_or(false);
            if is_player_payload {
                if let Some(content) = extract_attr(&tag, "content") {
                    let trimmed = content.trim();
                    if !trimmed.is_empty() {
                        meta_payload = Some(trimmed.to_string());
                    }
                }
            }
        }
    }
    let payload = data_payload.or(meta_payload).ok_or_else(|| {
        StpError::new(
            ErrorCode::ResolveFailed,
            "embed",
            "player payload attribute not found",
        )
    })?;
    let decoded = crypto::b64_decode_loose(&payload).ok_or_else(|| {
        StpError::new(
            ErrorCode::ResolveFailed,
            "embed",
            "player payload is not base64",
        )
    })?;
    let text = String::from_utf8(decoded).map_err(|_| {
        StpError::new(
            ErrorCode::ResolveFailed,
            "embed",
            "player payload is not utf-8",
        )
    })?;
    let player = rot13(&text).trim().to_string();
    if player.is_empty() {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "embed",
            "player url is empty",
        ));
    }
    Ok(player)
}

fn take_slug_chars(text: &str) -> Option<String> {
    let token: String = text
        .chars()
        .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '_' || *ch == '-')
        .collect();
    if token.is_empty() || token.len() > MAX_ABYSS_SLUG_LEN {
        None
    } else {
        Some(token)
    }
}

fn slug_from_query(query: &str) -> Option<String> {
    for part in query.trim_start_matches(['?', '&']).split('&') {
        if let Some((key, value)) = part.split_once('=') {
            if key.eq_ignore_ascii_case("v") {
                if let Some(slug) = take_slug_chars(value) {
                    return Some(slug);
                }
            }
        }
    }
    None
}

fn slug_after_host(rest: &str) -> Option<String> {
    let rest = rest.trim_start();
    let rest = rest.strip_prefix("//").unwrap_or(rest);
    let rest = rest.strip_prefix('/').unwrap_or(rest);
    if rest.starts_with('?') || rest.starts_with('&') {
        return slug_from_query(rest);
    }
    if let Some(slug) = take_slug_chars(rest) {
        return Some(slug);
    }
    if rest.starts_with('.') {
        return None;
    }
    None
}

/// Extracts the Abyss slug from a ROT13-decoded player URL. Supports
/// `short.icu/<slug>`, `short.ink/?v=<slug>`, `abyssplayer.com/<slug>` and the
/// missing-slash bug (`short.icu<slug>` / `short.ink?v=<slug>`).
pub(crate) fn extract_abyss_slug(player_url: &str) -> Option<String> {
    let lower = player_url.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for host in ABYSS_PLAYER_HOSTS {
        let mut search = 0usize;
        while let Some(rel) = lower[search..].find(host) {
            let start = search + rel;
            let end = start + host.len();
            let before_ok = start == 0
                || !matches!(
                    bytes[start - 1],
                    b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'
                );
            if before_ok {
                if let Some(slug) = slug_after_host(&player_url[end..]) {
                    return Some(slug);
                }
            }
            search = end;
        }
    }
    None
}

fn is_kp_subdomain(label: &str) -> bool {
    let Some(digits) = label.strip_prefix('s') else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
}

fn normalize_kp_host(host: &str) -> Result<String, StpError> {
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 || labels[labels.len() - 1] != "com" {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "kp",
            format!("unexpected kp host {:?}", truncate(host, LOG_INPUT_LIMIT)),
        ));
    }
    let player_index = labels.iter().position(|label| {
        label
            .strip_prefix("kkphimplayer")
            .map(|digits| !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()))
            .unwrap_or(false)
    });
    let Some(index) = player_index else {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "kp",
            "kp host is not kkphimplayer",
        ));
    };
    if labels.len() == 2 && index == 0 {
        return Ok(format!("s6.{host}"));
    }
    if labels.len() == 3 && index == 1 && is_kp_subdomain(labels[0]) {
        return Ok(host.to_string());
    }
    Err(StpError::new(
        ErrorCode::ResolveFailed,
        "kp",
        "unexpected kp subdomain shape",
    ))
}

pub(crate) fn normalize_kp_m3u8_url(player_url: &str) -> Result<String, StpError> {
    let trimmed = player_url.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_INPUT_URL_LEN {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "kp",
            "empty or oversized kp url",
        ));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| StpError::new(ErrorCode::ResolveFailed, "kp", "invalid kp player url"))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "kp",
            "kp url scheme must be http(s)",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "kp",
            "kp url credentials/port are not allowed",
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| StpError::new(ErrorCode::ResolveFailed, "kp", "kp host missing"))?
        .to_ascii_lowercase();
    let normalized_host = normalize_kp_host(&host)?;
    let path = parsed.path();
    if !path.to_ascii_lowercase().contains(".m3u8") {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "kp",
            "kp url does not point to an m3u8 playlist",
        ));
    }
    let rebuilt = format!("https://{normalized_host}{path}");
    url::Url::parse(&rebuilt)
        .map(|url| url.to_string())
        .map_err(|_| StpError::new(ErrorCode::ResolveFailed, "kp", "invalid kp url"))
}

fn resolution_quality(stream_inf: &str) -> Option<String> {
    let marker = "RESOLUTION=";
    let start = stream_inf.find(marker)? + marker.len();
    let token: String = stream_inf[start..]
        .chars()
        .take_while(|ch| *ch != ',' && !ch.is_whitespace())
        .collect();
    let (width, height) = token.split_once('x').or_else(|| token.split_once('X'))?;
    if width.is_empty() || height.is_empty() || !height.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(format!("{height}p"))
}

pub(crate) fn parse_master_variant(
    master_text: &str,
    master_url: &str,
) -> Option<(String, Option<String>)> {
    let master = url::Url::parse(master_url).ok()?;
    let master_host = master.host_str()?.to_ascii_lowercase();
    let mut pending_quality: Option<String> = None;
    let mut expect_uri = false;
    for raw_line in master_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-STREAM-INF") {
            pending_quality = resolution_quality(line);
            expect_uri = true;
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if !expect_uri {
            continue;
        }
        let joined = master.join(line).ok()?;
        if joined.scheme() != "https" && joined.scheme() != "http" {
            return None;
        }
        if joined.host_str().map(str::to_ascii_lowercase).as_deref() != Some(master_host.as_str()) {
            return None;
        }
        if !joined.username().is_empty() || joined.password().is_some() {
            return None;
        }
        return Some((joined.to_string(), pending_quality));
    }
    None
}

pub(crate) fn decode_encoded_url(raw: &str) -> Result<String, StpError> {
    let decoded = crypto::b64_decode_loose(raw).ok_or_else(|| {
        StpError::new(
            ErrorCode::ResolveFailed,
            "episode",
            "encodedUrl is not valid base64",
        )
    })?;
    let text = String::from_utf8(decoded).map_err(|_| {
        StpError::new(
            ErrorCode::ResolveFailed,
            "episode",
            "encodedUrl is not utf-8",
        )
    })?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "episode",
            "encodedUrl decoded to empty string",
        ));
    }
    Ok(trimmed.to_string())
}

/// Builds the embed.php URL from a decoded `encodedUrl`. Relative paths are
/// joined to the resolved base; absolute URLs must stay on the base host
/// (SSRF guard).
pub(crate) fn resolve_embed_url(base: &str, decoded: &str) -> Result<String, StpError> {
    let base_url = url::Url::parse(base)
        .map_err(|_| StpError::new(ErrorCode::Internal, "embed", "invalid resolved base url"))?;
    let trimmed = decoded.trim();
    if trimmed.is_empty() {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "embed",
            "empty embed url",
        ));
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let parsed = url::Url::parse(trimmed)
            .map_err(|_| StpError::new(ErrorCode::ResolveFailed, "embed", "invalid embed url"))?;
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(StpError::new(
                ErrorCode::ResolveFailed,
                "embed",
                "embed url credentials are not allowed",
            ));
        }
        let same_host = parsed
            .host_str()
            .map(|host| host.eq_ignore_ascii_case(base_url.host_str().unwrap_or("")))
            .unwrap_or(false);
        if !same_host || parsed.port() != base_url.port() {
            return Err(StpError::new(
                ErrorCode::ResolveFailed,
                "embed",
                "embed url host differs from site base",
            ));
        }
        return Ok(parsed.to_string());
    }
    if trimmed.starts_with("//") {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "embed",
            "protocol-relative embed url is not allowed",
        ));
    }
    let base_trimmed = base.trim_end_matches('/');
    if trimmed.starts_with('/') {
        return Ok(format!("{base_trimmed}{trimmed}"));
    }
    if trimmed.starts_with("wp-content/") {
        return Ok(format!("{base_trimmed}/{trimmed}"));
    }
    Err(StpError::new(
        ErrorCode::ResolveFailed,
        "embed",
        "unsupported embed url shape",
    ))
}

// ---------------------------------------------------------------------------
// Live search JSON
// ---------------------------------------------------------------------------

pub(crate) fn parse_live_search(json: &str) -> Result<Vec<StpSearchResult>, StpError> {
    let value: Value = serde_json::from_str(json)
        .map_err(|error| StpError::new(ErrorCode::ParseFailed, "search", error.to_string()))?;
    if value.get("success").and_then(Value::as_bool) != Some(true) {
        return Err(StpError::new(
            ErrorCode::ParseFailed,
            "search",
            "search response was not successful",
        ));
    }
    let results = value
        .pointer("/data/results")
        .and_then(Value::as_array)
        .ok_or_else(|| StpError::new(ErrorCode::ParseFailed, "search", "results array missing"))?;
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in results {
        let title = item
            .get("clean_title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                item.get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
            });
        let Some(title) = title else {
            continue;
        };
        let raw_url = item.get("url").and_then(Value::as_str).unwrap_or("").trim();
        if raw_url.is_empty() {
            continue;
        }
        let path = strip_host_to_path(raw_url).unwrap_or_else(|| raw_url.to_string());
        let Ok(slug) = slug_from_show_path(&path) else {
            continue;
        };
        if !seen.insert(slug.clone()) {
            continue;
        }
        let thumb = item
            .get("thumb")
            .and_then(Value::as_str)
            .and_then(strip_host_to_path);
        out.push(StpSearchResult {
            url: format!("/xem-phim/{slug}/"),
            slug,
            title: title.to_string(),
            thumb,
        });
    }
    Ok(out)
}

/// Parses the WP REST fallback `/wp-json/wp/v2/search` array. Only show paths
/// (`/xem-phim/<slug>/`) survive; titles are HTML-unescaped and hosts dropped.
pub(crate) fn parse_wp_rest_search(json: &str) -> Result<Vec<StpShowSummary>, StpError> {
    let value: Value = serde_json::from_str(json)
        .map_err(|error| StpError::new(ErrorCode::ParseFailed, "search", error.to_string()))?;
    let items = value.as_array().ok_or_else(|| {
        StpError::new(
            ErrorCode::ParseFailed,
            "search",
            "wp search response is not an array",
        )
    })?;
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in items {
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .map(html_unescape)
            .map(|text| text.trim().to_string())
            .filter(|text| !text.is_empty());
        let Some(title) = title else {
            continue;
        };
        let raw_url = item.get("url").and_then(Value::as_str).unwrap_or("").trim();
        let Some(path) = strip_host_to_path(raw_url) else {
            continue;
        };
        let Ok(slug) = slug_from_show_path(&path) else {
            continue;
        };
        if !seen.insert(slug.clone()) {
            continue;
        }
        out.push(StpShowSummary {
            url: format!("/xem-phim/{slug}/"),
            slug,
            title,
            poster: None,
            lastmod: None,
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Sitemap response decoding (gzip/deflate)
// ---------------------------------------------------------------------------

fn read_capped<R: Read>(reader: R, max_bytes: usize) -> std::io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut limited = reader.take(max_bytes as u64 + 1);
    limited.read_to_end(&mut out)?;
    if out.len() > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "decompressed body exceeds limit",
        ));
    }
    Ok(out)
}

fn sitemap_error(detail: impl Into<String>) -> StpError {
    StpError::new(ErrorCode::ListFailed, "list", detail)
}

pub(crate) fn decode_sitemap_body(
    body: &[u8],
    content_encoding: Option<&str>,
    max_bytes: usize,
) -> Result<Vec<u8>, StpError> {
    let encoding = content_encoding.unwrap_or("").trim().to_ascii_lowercase();
    match encoding.as_str() {
        "" | "identity" => {
            if body.len() > max_bytes {
                return Err(sitemap_error("sitemap body exceeds size limit"));
            }
            Ok(body.to_vec())
        }
        "gzip" | "x-gzip" => read_capped(GzDecoder::new(body), max_bytes)
            .map_err(|error| sitemap_error(format!("sitemap gzip decode failed: {error}"))),
        "deflate" => read_capped(ZlibDecoder::new(body), max_bytes)
            .map_err(|error| sitemap_error(format!("sitemap deflate decode failed: {error}"))),
        other => Err(sitemap_error(format!(
            "unsupported sitemap content-encoding {:?}",
            truncate(other, LOG_INPUT_LIMIT)
        ))),
    }
}
