//! HTML / JSON parsing for HHPanda pages.
//!
//! The site has no stable JSON API for search or episode lists, so these
//! parsers scan tags and attributes directly. Tag boundaries respect quoted
//! attribute values, and attribute order / newlines inside a tag are allowed
//! (the real show page splits `data-post-id` and `data-ep` across lines).

use std::collections::HashSet;

use serde::Deserialize;

use super::error::{ErrorCode, HhpandaError};
use super::types::{HhpandaEpisode, HhpandaShowSummary};

pub(crate) const BASE_URL: &str = "https://hhpanda.st";
const SITE_HOST: &str = "hhpanda.st";
const WWW_SITE_HOST: &str = "www.hhpanda.st";
const EMBED_HOST: &str = "streamfree.vip";
const EMBED_PATH_PREFIX: &str = "/embed/";
const EMBED_KIND_HLS: &str = "v";
const EMBED_KIND_PARTS: &str = "vt";
const MAX_SLUG_LEN: usize = 200;
const MAX_THUMBNAIL_URL_LEN: usize = 2048;
const THUMBNAIL_ALLOWED_HOSTS: &[&str] = &[SITE_HOST, WWW_SITE_HOST];
const MAX_EP_LEN: usize = 64;
const MAX_EMBED_ID_LEN: usize = 64;
const LOG_INPUT_LIMIT: usize = 60;

#[derive(Debug)]
pub(crate) struct ParsedShowPage {
    pub title: Option<String>,
    pub thumbnail: Option<String>,
    pub episodes: Vec<HhpandaEpisode>,
}

#[derive(Debug)]
pub(crate) struct EmbedMeta {
    pub server_public_key_b64: String,
    pub video_id: String,
    pub pass: String,
    pub source: String,
}

fn truncate(value: &str, limit: usize) -> String {
    let mut out: String = value.chars().take(limit).collect();
    if value.chars().count() > limit {
        out.push('…');
    }
    out
}

// ---------------------------------------------------------------------------
// Slug / URL normalization
// ---------------------------------------------------------------------------

pub(crate) fn validate_slug(slug: &str) -> Result<String, HhpandaError> {
    let valid = !slug.is_empty()
        && slug.len() <= MAX_SLUG_LEN
        && slug
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if valid {
        Ok(slug.to_string())
    } else {
        Err(HhpandaError::new(
            ErrorCode::InvalidInput,
            "slug",
            format!("invalid show slug {:?}", truncate(slug, LOG_INPUT_LIMIT)),
        ))
    }
}

/// Keeps cover URLs on the site's own HTTPS hosts only. `thumbnail` is fed to
/// the cover downloader (SSRF surface) and to `<img src>`, so foreign hosts,
/// plain HTTP, credentials and non-default ports are rejected at parse time.
pub(crate) fn normalize_thumbnail_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_THUMBNAIL_URL_LEN {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if !THUMBNAIL_ALLOWED_HOSTS.contains(&host.as_str()) {
        return None;
    }
    Some(parsed.to_string())
}

fn slug_from_hhpanda_url(href: &str) -> Option<String> {
    let parsed = url::Url::parse(href.trim()).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host != SITE_HOST && host != WWW_SITE_HOST {
        return None;
    }
    let path = parsed.path().trim_matches('/');
    if path.is_empty() || path.contains('/') {
        return None;
    }
    validate_slug(path).ok()
}

/// Accepts either a bare show slug (`tien-nghich`) or a full `hhpanda.st` show
/// URL, and returns the canonical slug. Anything else (foreign host, nested
/// path like a watch URL, credentials, non-default port, query/fragment) is
/// rejected as invalid input.
pub(crate) fn normalize_show_slug_or_url(input: &str) -> Result<String, HhpandaError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(HhpandaError::new(
            ErrorCode::InvalidInput,
            "slug_or_url",
            "empty show input",
        ));
    }
    if trimmed.starts_with("//") {
        return Err(HhpandaError::new(
            ErrorCode::InvalidInput,
            "slug_or_url",
            "protocol-relative URLs are not accepted",
        ));
    }
    if trimmed.contains("://") {
        let parsed = url::Url::parse(trimmed).map_err(|_| {
            HhpandaError::new(
                ErrorCode::InvalidInput,
                "slug_or_url",
                format!("invalid show URL {:?}", truncate(trimmed, LOG_INPUT_LIMIT)),
            )
        })?;
        let scheme_ok = parsed.scheme() == "https" || parsed.scheme() == "http";
        let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
        let host_ok = host == SITE_HOST || host == WWW_SITE_HOST;
        if !scheme_ok
            || !host_ok
            || parsed.port().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err(HhpandaError::new(
                ErrorCode::InvalidInput,
                "slug_or_url",
                format!(
                    "unsupported show URL {:?}",
                    truncate(trimmed, LOG_INPUT_LIMIT)
                ),
            ));
        }
        return validate_slug(parsed.path().trim_matches('/'));
    }
    validate_slug(trimmed.trim_matches('/'))
}

// ---------------------------------------------------------------------------
// Low-level tag scanning
// ---------------------------------------------------------------------------

fn is_html_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n' | 0x0c)
}

fn find_ascii_ci(haystack: &str, needle: &str) -> Option<usize> {
    let hay = haystack.as_bytes();
    let ndl = needle.as_bytes();
    if ndl.is_empty() {
        return Some(0);
    }
    if hay.len() < ndl.len() {
        return None;
    }
    hay.windows(ndl.len())
        .position(|window| window.eq_ignore_ascii_case(ndl))
}

fn find_tag_ranges(html: &str, tag_name: &str) -> Vec<(usize, usize)> {
    let bytes = html.as_bytes();
    let mut ranges = Vec::new();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'<' {
            let start = i + 1;
            let mut name_end = start;
            while name_end < bytes.len() && bytes[name_end].is_ascii_alphanumeric() {
                name_end += 1;
            }
            let name_matches = html
                .get(start..name_end)
                .map(|name| name.eq_ignore_ascii_case(tag_name))
                .unwrap_or(false);
            if name_matches
                && matches!(
                    bytes.get(name_end),
                    Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n') | Some(b'/') | Some(b'>')
                )
            {
                let mut j = name_end;
                let mut quote: Option<u8> = None;
                while j < bytes.len() {
                    let byte = bytes[j];
                    match quote {
                        Some(q) if byte == q => quote = None,
                        Some(_) => {}
                        None if byte == b'"' || byte == b'\'' => quote = Some(byte),
                        None if byte == b'>' => break,
                        None => {}
                    }
                    j += 1;
                }
                if j >= bytes.len() {
                    break;
                }
                ranges.push((i, j + 1));
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    ranges
}

fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        let rest = &input[i..];
        if rest.starts_with('&') {
            if let Some(offset) = rest[1..].find(';').filter(|offset| *offset <= 10) {
                let entity = &rest[1..1 + offset];
                let decoded = match entity {
                    "quot" => Some('"'),
                    "apos" | "#39" | "#x27" | "#X27" => Some('\''),
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "nbsp" => Some(' '),
                    _ => {
                        if let Some(hex) = entity
                            .strip_prefix("#x")
                            .or_else(|| entity.strip_prefix("#X"))
                        {
                            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
                        } else if let Some(dec) = entity.strip_prefix('#') {
                            dec.parse::<u32>().ok().and_then(char::from_u32)
                        } else {
                            None
                        }
                    }
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i += 1 + offset + 1;
                    continue;
                }
            }
        }
        let ch = rest.chars().next().expect("non-empty rest");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_attrs(tag: &str) -> Vec<(String, String)> {
    let bytes = tag.as_bytes();
    let len = bytes.len();
    let mut attrs = Vec::new();
    let mut i = 1;
    while i < len && !is_html_space(bytes[i]) && bytes[i] != b'>' && bytes[i] != b'/' {
        i += 1;
    }
    while i < len {
        while i < len && (is_html_space(bytes[i]) || bytes[i] == b'/') {
            i += 1;
        }
        if i >= len || bytes[i] == b'>' {
            break;
        }
        let name_start = i;
        while i < len
            && !is_html_space(bytes[i])
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
        if name_start == i {
            i += 1;
            continue;
        }
        let name = tag[name_start..i].to_ascii_lowercase();
        while i < len && is_html_space(bytes[i]) {
            i += 1;
        }
        let mut value = String::new();
        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && is_html_space(bytes[i]) {
                i += 1;
            }
            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let value_start = i;
                while i < len && bytes[i] != quote {
                    i += 1;
                }
                value = decode_html_entities(&tag[value_start..i]);
                if i < len {
                    i += 1;
                }
            } else {
                let value_start = i;
                while i < len && !is_html_space(bytes[i]) && bytes[i] != b'>' {
                    i += 1;
                }
                value = decode_html_entities(&tag[value_start..i]);
            }
        }
        attrs.push((name, value));
    }
    attrs
}

fn attr<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn strip_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let decoded = decode_html_entities(&out);
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn class_contains(class_value: &str, token: &str) -> bool {
    class_value
        .split_whitespace()
        .any(|part| part.eq_ignore_ascii_case(token))
}

fn find_span_text(html: &str, class_token: &str) -> Option<String> {
    for (start, end) in find_tag_ranges(html, "span") {
        let attrs = parse_attrs(&html[start..end]);
        let Some(class) = attr(&attrs, "class") else {
            continue;
        };
        if !class_contains(class, class_token) {
            continue;
        }
        let close = find_ascii_ci(&html[end..], "</span>")?;
        let text = strip_tags(&html[end..end + close]);
        if !text.is_empty() {
            return Some(text);
        }
    }
    None
}

fn extract_heading(html: &str) -> Option<String> {
    for (_, end) in find_tag_ranges(html, "h1") {
        if let Some(close) = find_ascii_ci(&html[end..], "</h1>") {
            let text = strip_tags(&html[end..end + close]);
            if !text.is_empty() {
                return Some(text);
            }
        }
        break;
    }
    for (_, end) in find_tag_ranges(html, "title") {
        if let Some(close) = find_ascii_ci(&html[end..], "</title>") {
            let full = strip_tags(&html[end..end + close]);
            let trimmed = full
                .split(" - ")
                .next()
                .unwrap_or(full.as_str())
                .trim()
                .to_string();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
        break;
    }
    None
}

// ---------------------------------------------------------------------------
// Live search / WP REST
// ---------------------------------------------------------------------------

fn find_li_contents(html: &str) -> Vec<&str> {
    let mut out = Vec::new();
    for (_, end) in find_tag_ranges(html, "li") {
        if let Some(close) = find_ascii_ci(&html[end..], "</li>") {
            out.push(&html[end..end + close]);
        }
    }
    out
}

/// Parses the HTML returned by `admin-ajax.php?action=dox_ajax_live_search`.
/// Preserves result order and dedupes by slug (first occurrence wins).
pub(crate) fn parse_live_search(html: &str) -> Vec<HhpandaShowSummary> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in find_li_contents(html) {
        if !item.contains("halim_list_item") {
            continue;
        }
        let Some((anchor_start, anchor_end)) = find_tag_ranges(item, "a").into_iter().next() else {
            continue;
        };
        let attrs = parse_attrs(&item[anchor_start..anchor_end]);
        let Some(href) = attr(&attrs, "href") else {
            continue;
        };
        let Some(slug) = slug_from_hhpanda_url(href) else {
            continue;
        };
        if !seen.insert(slug.clone()) {
            continue;
        }
        let title_attr = attr(&attrs, "title").map(str::trim).unwrap_or("");
        let label = find_span_text(item, "label");
        let title = if !title_attr.is_empty() {
            title_attr.to_string()
        } else if let Some(label) = label {
            label
        } else {
            slug.clone()
        };
        let thumbnail = find_tag_ranges(item, "img")
            .into_iter()
            .next()
            .and_then(|(start, end)| {
                let img_attrs = parse_attrs(&item[start..end]);
                attr(&img_attrs, "src")
                    .map(str::trim)
                    .and_then(normalize_thumbnail_url)
            });
        let en_name = find_span_text(item, "enName").filter(|value| !value.is_empty());
        out.push(HhpandaShowSummary {
            url: format!("{BASE_URL}/{slug}"),
            slug,
            title,
            post_id: None,
            thumbnail,
            en_name,
            modified: None,
        });
    }
    out
}

#[derive(Deserialize)]
struct WpRendered {
    rendered: String,
}

#[derive(Deserialize)]
struct WpOgImage {
    #[serde(default)]
    url: Option<String>,
}

#[derive(Deserialize)]
struct WpYoast {
    #[serde(default)]
    og_image: Option<Vec<WpOgImage>>,
}

#[derive(Deserialize)]
struct WpPost {
    id: u64,
    link: String,
    title: WpRendered,
    #[serde(default)]
    modified: Option<String>,
    #[serde(default)]
    yoast_head_json: Option<WpYoast>,
}

fn wp_thumbnail(post: &WpPost) -> Option<String> {
    post.yoast_head_json
        .as_ref()?
        .og_image
        .as_ref()?
        .iter()
        .find_map(|image| image.url.as_deref().and_then(normalize_thumbnail_url))
}

/// Parses the WP REST posts fallback response (`_fields=id,link,title,modified`).
pub(crate) fn parse_wp_rest_posts(json: &str) -> Result<Vec<HhpandaShowSummary>, HhpandaError> {
    let posts: Vec<WpPost> = serde_json::from_str(json).map_err(|error| {
        HhpandaError::new(
            ErrorCode::ParseFailed,
            "wp_rest",
            format!("invalid wp-json response: {error}"),
        )
    })?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for post in posts {
        let Some(slug) = slug_from_hhpanda_url(&post.link) else {
            continue;
        };
        if !seen.insert(slug.clone()) {
            continue;
        }
        let title = strip_tags(&post.title.rendered);
        let title = if title.is_empty() {
            slug.clone()
        } else {
            title
        };
        let thumbnail = wp_thumbnail(&post);
        out.push(HhpandaShowSummary {
            url: format!("{BASE_URL}/{slug}"),
            slug,
            title,
            post_id: Some(post.id),
            thumbnail,
            en_name: None,
            modified: post.modified,
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Show page
// ---------------------------------------------------------------------------

fn is_valid_ep(ep: &str) -> bool {
    !ep.is_empty()
        && ep.len() <= MAX_EP_LEN
        && ep
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn extract_show_thumbnail(html: &str) -> Option<String> {
    for (start, end) in find_tag_ranges(html, "meta") {
        let attrs = parse_attrs(&html[start..end]);
        let is_og_image = attr(&attrs, "property")
            .map(|value| value.eq_ignore_ascii_case("og:image"))
            .unwrap_or(false)
            || attr(&attrs, "name")
                .map(|value| value.eq_ignore_ascii_case("og:image"))
                .unwrap_or(false);
        if is_og_image {
            if let Some(url) = attr(&attrs, "content")
                .map(str::trim)
                .and_then(normalize_thumbnail_url)
            {
                return Some(url);
            }
        }
    }
    for (start, end) in find_tag_ranges(html, "img") {
        let attrs = parse_attrs(&html[start..end]);
        let Some(class) = attr(&attrs, "class") else {
            continue;
        };
        if class_contains(class, "film-poster-img") || class_contains(class, "wp-post-image") {
            if let Some(url) = attr(&attrs, "src")
                .map(str::trim)
                .and_then(normalize_thumbnail_url)
            {
                return Some(url);
            }
        }
    }
    None
}

/// Parses episode anchors (`data-post-id`, `data-ep`, `data-sv`, `href`) in
/// document order, deduping by `(ep, sv)` and keeping the first occurrence.
/// Anchors whose `sv` is not 1 or 2 are ignored.
pub(crate) fn parse_show_page(html: &str) -> ParsedShowPage {
    let title = extract_heading(html);
    let thumbnail = extract_show_thumbnail(html);
    let mut episodes = Vec::new();
    let mut seen = HashSet::new();
    for (start, end) in find_tag_ranges(html, "a") {
        let attrs = parse_attrs(&html[start..end]);
        let Some(post_id) = attr(&attrs, "data-post-id").map(str::trim).filter(|value| {
            !value.is_empty() && value.len() <= 32 && value.bytes().all(|b| b.is_ascii_digit())
        }) else {
            continue;
        };
        let Some(ep) = attr(&attrs, "data-ep")
            .map(str::trim)
            .filter(|value| is_valid_ep(value))
        else {
            continue;
        };
        let Some(sv) = attr(&attrs, "data-sv")
            .map(str::trim)
            .and_then(|value| value.parse::<u8>().ok())
            .filter(|value| *value == 1 || *value == 2)
        else {
            continue;
        };
        let Some(href) = attr(&attrs, "href").map(str::trim).filter(|value| {
            !value.is_empty()
                && (value.starts_with("https://")
                    || value.starts_with("http://")
                    || value.starts_with('/'))
        }) else {
            continue;
        };
        if !seen.insert((ep.to_string(), sv)) {
            continue;
        }
        let label = attr(&attrs, "title")
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .or_else(|| {
                find_ascii_ci(&html[end..], "</a>")
                    .map(|close| strip_tags(&html[end..end + close]))
                    .filter(|text| !text.is_empty())
            });
        episodes.push(HhpandaEpisode {
            post_id: post_id.to_string(),
            ep: ep.to_string(),
            sv,
            href: href.to_string(),
            label,
        });
    }
    ParsedShowPage {
        title,
        thumbnail,
        episodes,
    }
}

// ---------------------------------------------------------------------------
// Player iframe + Secure Player embed meta
// ---------------------------------------------------------------------------

fn player_error(detail: impl Into<String>) -> HhpandaError {
    HhpandaError::new(ErrorCode::PlayerFailed, "player", detail)
}

fn embed_error(stage: &'static str, detail: impl Into<String>) -> HhpandaError {
    HhpandaError::new(ErrorCode::EmbedFailed, stage, detail)
}

fn validate_embed_url(src: &str) -> Result<String, HhpandaError> {
    let parsed = url::Url::parse(src).map_err(|_| player_error("embed src is not a valid URL"))?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let scheme_ok = parsed.scheme() == "https";
    let no_extras = parsed.port().is_none()
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.query().is_none()
        && parsed.fragment().is_none();
    if !scheme_ok || host != EMBED_HOST || !no_extras {
        return Err(player_error("embed src has unexpected scheme or host"));
    }
    let rest = parsed
        .path()
        .strip_prefix(EMBED_PATH_PREFIX)
        .ok_or_else(|| player_error("embed src has unexpected path"))?;
    let (kind, video_id) = rest
        .split_once('/')
        .ok_or_else(|| player_error("embed src is missing the video id"))?;
    if kind != EMBED_KIND_HLS && kind != EMBED_KIND_PARTS {
        return Err(player_error("embed src has unsupported kind"));
    }
    let id_ok = !video_id.is_empty()
        && video_id.len() <= MAX_EMBED_ID_LEN
        && video_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if !id_ok {
        return Err(player_error("embed src has an empty or invalid video id"));
    }
    Ok(format!(
        "https://{EMBED_HOST}{EMBED_PATH_PREFIX}{kind}/{video_id}"
    ))
}

/// Extracts and validates the iframe `src` from a `player.php` response.
/// Empty bodies, the `not-found.jpg` placeholder and foreign hosts fail closed.
pub(crate) fn parse_player_embed_url(body: &str) -> Result<String, HhpandaError> {
    if body.trim().is_empty() {
        return Err(player_error("empty player.php response"));
    }
    let mut src: Option<String> = None;
    for (start, end) in find_tag_ranges(body, "iframe") {
        let attrs = parse_attrs(&body[start..end]);
        if let Some(value) = attr(&attrs, "src")
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            src = Some(value.to_string());
            break;
        }
    }
    let src = src.ok_or_else(|| player_error("no iframe src in player.php response"))?;
    if src.to_ascii_lowercase().contains("not-found") {
        return Err(player_error(
            "episode/server is not available (not-found image)",
        ));
    }
    validate_embed_url(&src)
}

#[derive(Deserialize)]
struct SpEmbedJson {
    video: String,
    source: String,
    pass: String,
}

/// Parses `sp-playback-key` and `sp-embed` meta tags from the embed HTML.
pub(crate) fn parse_embed_page(html: &str) -> Result<EmbedMeta, HhpandaError> {
    let mut playback_key: Option<String> = None;
    let mut embed_json: Option<String> = None;
    for (start, end) in find_tag_ranges(html, "meta") {
        let attrs = parse_attrs(&html[start..end]);
        let Some(name) = attr(&attrs, "name") else {
            continue;
        };
        let Some(content) = attr(&attrs, "content") else {
            continue;
        };
        if name.eq_ignore_ascii_case("sp-playback-key") {
            playback_key = Some(content.trim().to_string());
        } else if name.eq_ignore_ascii_case("sp-embed") {
            embed_json = Some(content.to_string());
        }
    }
    let server_public_key_b64 = playback_key
        .filter(|value| !value.is_empty())
        .ok_or_else(|| embed_error("embed_meta", "missing sp-playback-key meta tag"))?;
    let embed_json =
        embed_json.ok_or_else(|| embed_error("embed_meta", "missing sp-embed meta tag"))?;
    let embed: SpEmbedJson = serde_json::from_str(&embed_json)
        .map_err(|error| embed_error("embed_meta", format!("invalid sp-embed JSON: {error}")))?;
    if embed.video.trim().is_empty() {
        return Err(embed_error("embed_meta", "sp-embed video id is empty"));
    }
    if embed.pass.is_empty() {
        return Err(embed_error("embed_meta", "sp-embed pass is empty"));
    }
    if embed.source.trim().is_empty() {
        return Err(embed_error("embed_meta", "sp-embed source is empty"));
    }
    Ok(EmbedMeta {
        server_public_key_b64,
        video_id: embed.video,
        pass: embed.pass,
        source: embed.source,
    })
}
