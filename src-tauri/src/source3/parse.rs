//! Pure parsing/normalization for Video source 3 metadata.
//!
//! Only source kinds in the playback scope are accepted: `kk` (direct HLS:
//! Vietsub + Lồng Tiếng groups) and `VM` (wrapped HLS). NC/OF/OP/VP and any
//! unknown/invalid group are dropped completely: no server, no episode, no
//! opaque ID. Normalization collapses CRLF/whitespace in server names and
//! derives stable server/group keys.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use serde_json::Value;

use super::error::{ErrorCode, Source3Error};
use super::types::{
    Source3ChoiceRaw, Source3EpisodeGroupRaw, Source3ServerRaw, Source3ShowDetail,
    Source3ShowSummary,
};

const MAX_SLUG_LEN: usize = 200;
const MAX_EP_SLUG_LEN: usize = 64;
const MAX_SERVER_NAME_LEN: usize = 64;
const MAX_TITLE_LEN: usize = 300;
const MAX_QUERY_LEN: usize = 120;
const MAX_URL_LEN: usize = 2048;
const MAX_CONTENT_CHARS: usize = 2000;

// ---------------------------------------------------------------------------
// JSON wire shapes (only fields M1 consumes; unknown fields ignored)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct WorkerDetailEnvelope {
    #[serde(default)]
    success: Option<bool>,
    #[serde(default)]
    data: Option<WorkerDetailData>,
}

#[derive(Debug, Deserialize, Default)]
struct WorkerDetailData {
    #[serde(default)]
    movie: Option<WorkerMovie>,
    #[serde(default)]
    episodes: Vec<WorkerSource>,
}

#[derive(Debug, Deserialize, Default)]
struct WorkerMovie {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    origin_name: Option<String>,
    #[serde(default)]
    poster_url: Option<String>,
    #[serde(default)]
    thumb_url: Option<String>,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    lang: Option<String>,
    #[serde(default)]
    quality: Option<String>,
    #[serde(default)]
    episode_current: Option<String>,
    #[serde(default)]
    episode_total: Option<Value>,
    #[serde(default)]
    year: Option<Value>,
    #[serde(default)]
    category: Vec<NamedValue>,
    #[serde(default)]
    country: Vec<NamedValue>,
}

#[derive(Debug, Deserialize, Default)]
struct NamedValue {
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
struct WorkerSource {
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    episodes: Vec<WorkerGroup>,
}

#[derive(Debug, Deserialize, Default)]
struct WorkerGroup {
    #[serde(default)]
    server_name: Option<String>,
    #[serde(default)]
    server_data: Vec<WorkerEpisode>,
    #[serde(default)]
    items: Vec<WorkerEpisode>,
}

#[derive(Debug, Deserialize, Default)]
struct WorkerEpisode {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    link_embed: Option<String>,
    #[serde(default)]
    embed: Option<String>,
    #[serde(default)]
    link_m3u8: Option<String>,
    #[serde(default)]
    m3u8: Option<String>,
    #[serde(default)]
    subtitle: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
struct WorkerMovieItem {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    origin_name: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    image: Option<String>,
    #[serde(default)]
    thumb: Option<String>,
    #[serde(default)]
    episode_current: Option<String>,
    #[serde(default)]
    lang: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
struct KkSearchResponse {
    #[serde(default)]
    data: Option<KkSearchData>,
}

#[derive(Debug, Deserialize, Default)]
struct KkSearchData {
    #[serde(default)]
    items: Vec<KkSearchItem>,
}

#[derive(Debug, Deserialize, Default)]
struct KkSearchItem {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    origin_name: Option<String>,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    year: Option<Value>,
    #[serde(default)]
    episode_current: Option<String>,
    #[serde(default)]
    lang: Option<String>,
    #[serde(default)]
    poster_url: Option<String>,
    #[serde(default)]
    thumb_url: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
struct WorkerSearchResponse {
    #[serde(default)]
    data: Vec<WorkerSearchItem>,
}

#[derive(Debug, Deserialize, Default)]
struct WorkerSearchItem {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    image: Option<String>,
    #[serde(default)]
    thumb: Option<String>,
    #[serde(default)]
    year: Option<Value>,
}

fn parse_failed(stage: &'static str, detail: &'static str) -> Source3Error {
    Source3Error::new(ErrorCode::ParseFailed, stage, detail)
}

fn clean_optional_string(value: Option<String>, max_chars: usize) -> Option<String> {
    let trimmed = value?.trim().to_string();
    if trimmed.is_empty() {
        return None;
    }
    let mut out = String::new();
    for ch in trimmed.chars().take(max_chars) {
        if !ch.is_control() {
            out.push(ch);
        }
    }
    let out = out.trim().to_string();
    (!out.is_empty()).then_some(out)
}

fn value_to_i32(value: Option<&Value>) -> Option<i32> {
    let value = value?;
    if let Some(n) = value.as_i64() {
        return i32::try_from(n).ok();
    }
    if let Some(n) = value.as_u64() {
        return i32::try_from(n).ok();
    }
    value.as_str().and_then(|s| s.trim().parse::<i32>().ok())
}

fn value_to_u32(value: Option<&Value>) -> Option<u32> {
    let value = value?;
    if let Some(n) = value.as_u64() {
        return u32::try_from(n).ok();
    }
    if let Some(n) = value.as_i64() {
        return u32::try_from(n).ok();
    }
    value.as_str().and_then(|s| s.trim().parse::<u32>().ok())
}

/// Raw source slug / curated path safe for URL paths and registry records.
pub(crate) fn validate_raw_slug(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_SLUG_LEN
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub(crate) fn validate_episode_slug(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_EP_SLUG_LEN
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub(crate) fn validate_http_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_URL_LEN
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
    {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Collapse CRLF/whitespace and strip zero-width chars from a server group name.
pub(crate) fn normalize_server_name(raw: &str) -> Option<String> {
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}') {
            continue;
        }
        cleaned.push(if ch.is_control() { ' ' } else { ch });
    }
    let normalized = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() || normalized.chars().count() > MAX_SERVER_NAME_LEN {
        return None;
    }
    Some(normalized)
}

fn fold_vietnamese(ch: char) -> char {
    match ch.to_ascii_lowercase() {
        'à' | 'á' | 'ả' | 'ã' | 'ạ' | 'ă' | 'ằ' | 'ắ' | 'ẳ' | 'ẵ' | 'ặ' | 'â' | 'ầ' | 'ấ' | 'ẩ'
        | 'ẫ' | 'ậ' => 'a',
        'đ' => 'd',
        'è' | 'é' | 'ẻ' | 'ẽ' | 'ẹ' | 'ê' | 'ề' | 'ế' | 'ể' | 'ễ' | 'ệ' => 'e',
        'ì' | 'í' | 'ỉ' | 'ĩ' | 'ị' => 'i',
        'ò' | 'ó' | 'ỏ' | 'õ' | 'ọ' | 'ô' | 'ồ' | 'ố' | 'ổ' | 'ỗ' | 'ộ' | 'ơ' | 'ờ' | 'ớ' | 'ở'
        | 'ỡ' | 'ợ' => 'o',
        'ù' | 'ú' | 'ủ' | 'ũ' | 'ụ' | 'ư' | 'ừ' | 'ứ' | 'ử' | 'ữ' | 'ự' => 'u',
        'ỳ' | 'ý' | 'ỷ' | 'ỹ' | 'ỵ' => 'y',
        other => other,
    }
}

/// Stable ASCII key fragment derived from a normalized server name.
pub(crate) fn slugify_server_name(name: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in name.chars() {
        let folded = fold_vietnamese(ch);
        if folded.is_ascii_alphanumeric() {
            out.push(folded.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "group".to_string()
    } else {
        trimmed.chars().take(64).collect()
    }
}

/// Canonical episode grouping key: numeric slugs (`tap-11`, `tap-01`, `1`)
/// collapse to their decimal number; other slugs keep a safe lower-case stamp.
pub(crate) fn canonical_episode_key(raw_slug: &str) -> Option<String> {
    let lower = raw_slug.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    let core = lower
        .strip_prefix("tap-")
        .or_else(|| lower.strip_prefix("ep-"))
        .unwrap_or(&lower);
    if !core.is_empty() && core.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(number) = core.parse::<u64>() {
            return Some(number.to_string());
        }
    }
    let mut out = String::new();
    for ch in core.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else if !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= MAX_EP_SLUG_LEN {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

fn sanitize_content(raw: Option<&str>) -> Option<String> {
    let raw = raw?.trim();
    if raw.is_empty() {
        return None;
    }
    let mut out = String::new();
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let plain = out
        .split_whitespace()
        .filter(|token| {
            let lower = token.to_ascii_lowercase();
            !lower.starts_with("http://") && !lower.starts_with("https://")
        })
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = plain.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_CONTENT_CHARS).collect())
}

fn summary_from_values(
    raw_slug: Option<String>,
    title: Option<String>,
    origin_title: Option<String>,
    year: Option<&Value>,
    episode_badge: Option<String>,
    lang_badge: Option<String>,
    poster_url: Option<String>,
) -> Option<Source3ShowSummary> {
    let raw_slug = validate_raw_slug(&raw_slug?)?;
    let title = clean_optional_string(title, MAX_TITLE_LEN)?;
    let origin_title = clean_optional_string(origin_title, MAX_TITLE_LEN);
    let poster_url = poster_url.and_then(|u| validate_http_url(&u));
    let episode_badge = clean_optional_string(episode_badge, 120);
    let lang_badge = clean_optional_string(lang_badge, 120);
    Some(Source3ShowSummary {
        raw_slug,
        title,
        origin_title,
        year: value_to_i32(year),
        episode_badge,
        lang_badge,
        poster_url,
    })
}

pub(crate) fn parse_worker_movies(body: &str) -> Result<Vec<Source3ShowSummary>, Source3Error> {
    let items: Vec<WorkerMovieItem> = serde_json::from_str(body)
        .map_err(|_| parse_failed("movies_parse", "movies payload is malformed"))?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let poster = item.image.or(item.thumb);
        let Some(summary) = summary_from_values(
            item.path,
            item.title,
            item.origin_name,
            None,
            item.episode_current,
            item.lang,
            poster,
        ) else {
            continue;
        };
        if !seen.insert(summary.raw_slug.clone()) {
            continue;
        }
        out.push(summary);
    }
    Ok(out)
}

fn parse_episode_media(
    source_kind: &str,
    ep: &WorkerEpisode,
) -> Option<(String, Option<String>, Option<String>, Option<String>)> {
    match source_kind {
        "kk" => {
            let m3u8 = ep
                .link_m3u8
                .as_deref()
                .or(ep.m3u8.as_deref())
                .and_then(validate_http_url)?;
            Some(("hls".to_string(), Some(m3u8), None, None))
        }
        "vm" => {
            let embed = ep
                .link_embed
                .as_deref()
                .or(ep.embed.as_deref())
                .and_then(validate_http_url)?;
            let subtitle = ep.subtitle.as_deref().and_then(validate_http_url);
            Some(("wrapped_hls".to_string(), None, Some(embed), subtitle))
        }
        _ => None,
    }
}

pub(crate) fn parse_worker_detail(body: &str) -> Result<Source3ShowDetail, Source3Error> {
    let envelope: WorkerDetailEnvelope = serde_json::from_str(body)
        .map_err(|_| parse_failed("detail_parse", "detail payload is malformed"))?;
    if envelope.success == Some(false) {
        return Err(parse_failed(
            "detail_parse",
            "detail request was not successful",
        ));
    }
    let data = envelope
        .data
        .ok_or_else(|| parse_failed("detail_parse", "detail payload has no data"))?;
    let movie = data
        .movie
        .ok_or_else(|| parse_failed("detail_parse", "detail payload has no movie"))?;
    let raw_slug = validate_raw_slug(movie.slug.as_deref().unwrap_or_default())
        .ok_or_else(|| parse_failed("detail_parse", "detail slug is invalid"))?;
    let title = clean_optional_string(movie.name, MAX_TITLE_LEN)
        .ok_or_else(|| parse_failed("detail_parse", "detail title is missing"))?;
    let origin_title = clean_optional_string(movie.origin_name, MAX_TITLE_LEN);
    let year = value_to_i32(movie.year.as_ref());
    let quality = clean_optional_string(movie.quality, 40);
    let lang = clean_optional_string(movie.lang, 120);
    let content = sanitize_content(movie.content.as_deref());
    let episode_current = clean_optional_string(movie.episode_current, 120);
    let episode_total = value_to_u32(movie.episode_total.as_ref());
    let categories = movie
        .category
        .into_iter()
        .filter_map(|entry| clean_optional_string(entry.name, 80))
        .collect::<Vec<_>>();
    let countries = movie
        .country
        .into_iter()
        .filter_map(|entry| clean_optional_string(entry.name, 80))
        .collect::<Vec<_>>();
    let poster_url = movie
        .poster_url
        .as_deref()
        .and_then(validate_http_url)
        .or_else(|| movie.thumb_url.as_deref().and_then(validate_http_url));

    let mut servers: Vec<Source3ServerRaw> = Vec::new();
    let mut episodes: Vec<Source3EpisodeGroupRaw> = Vec::new();
    let mut episode_index: HashMap<String, usize> = HashMap::new();

    for source in data.episodes {
        let source_kind = source
            .source
            .as_deref()
            .map(str::trim)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let (display_prefix, expected_kind) = match source_kind.as_str() {
            "kk" => ("KK", "hls"),
            "vm" => ("VM", "wrapped_hls"),
            _ => continue, // NC / OF / OP / VP / unknown: hide completely.
        };
        for group in source.episodes {
            let Some(server_name) = group.server_name.as_deref().and_then(normalize_server_name)
            else {
                continue;
            };
            let server_key = format!("{source_kind}:{}", slugify_server_name(&server_name));
            let server_label = format!("{display_prefix} - {server_name}");
            let group_episodes = if group.server_data.is_empty() {
                group.items
            } else {
                group.server_data
            };
            let mut valid_count = 0usize;
            for ep in group_episodes {
                let Some(raw_episode_slug) = ep.slug.as_deref().and_then(validate_episode_slug)
                else {
                    continue;
                };
                let Some(episode_key) = canonical_episode_key(&raw_episode_slug) else {
                    continue;
                };
                let raw_episode_label = clean_optional_string(ep.name.clone(), 120)
                    .unwrap_or_else(|| format!("Tập {episode_key}"));
                let Some((kind, m3u8_url, embed_url, subtitle_url)) =
                    parse_episode_media(&source_kind, &ep)
                else {
                    continue;
                };
                if kind != expected_kind {
                    continue;
                }
                let choice = Source3ChoiceRaw {
                    source_kind: source_kind.clone(),
                    server_key: server_key.clone(),
                    server_label: server_label.clone(),
                    kind,
                    playable: true,
                    raw_episode_slug,
                    raw_episode_label: raw_episode_label.clone(),
                    m3u8_url,
                    embed_url,
                    subtitle_url,
                };
                if let Some(&idx) = episode_index.get(&episode_key) {
                    let existing = &mut episodes[idx];
                    if !existing.label.starts_with("Tập ") && raw_episode_label.starts_with("Tập ")
                    {
                        existing.label = raw_episode_label;
                    }
                    existing.choices.push(choice);
                } else {
                    let idx = episodes.len();
                    episode_index.insert(episode_key.clone(), idx);
                    episodes.push(Source3EpisodeGroupRaw {
                        key: episode_key,
                        label: raw_episode_label,
                        choices: vec![choice],
                    });
                }
                valid_count += 1;
            }
            if valid_count > 0 {
                servers.push(Source3ServerRaw {
                    key: server_key,
                    label: format!("{server_label} ({valid_count} tập)"),
                    kind: expected_kind.to_string(),
                    episode_count: valid_count,
                });
            }
        }
    }

    episodes.sort_by(|a, b| match (a.key.parse::<u64>(), b.key.parse::<u64>()) {
        (Ok(left), Ok(right)) => left.cmp(&right),
        (Ok(_), Err(_)) => std::cmp::Ordering::Less,
        (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
        (Err(_), Err(_)) => a.key.cmp(&b.key),
    });

    Ok(Source3ShowDetail {
        raw_slug,
        title,
        origin_title,
        year,
        quality,
        lang,
        content,
        categories,
        countries,
        episode_current,
        episode_total,
        poster_url,
        servers,
        episodes,
    })
}

pub(crate) fn parse_kk_search(body: &str) -> Result<Vec<Source3ShowSummary>, Source3Error> {
    let response: KkSearchResponse = serde_json::from_str(body)
        .map_err(|_| parse_failed("search_parse", "kk search payload is malformed"))?;
    let items = response.data.map(|data| data.items).unwrap_or_default();
    let mut out = Vec::new();
    for item in items {
        let poster = item.poster_url.or(item.thumb_url);
        if let Some(summary) = summary_from_values(
            item.slug,
            item.name,
            item.origin_name,
            item.year.as_ref(),
            item.episode_current,
            item.lang,
            poster,
        ) {
            out.push(summary);
        }
    }
    Ok(out)
}

pub(crate) fn parse_worker_search(body: &str) -> Result<Vec<Source3ShowSummary>, Source3Error> {
    let response: WorkerSearchResponse = serde_json::from_str(body)
        .map_err(|_| parse_failed("worker_search_parse", "worker search payload is malformed"))?;
    let mut out = Vec::new();
    for item in response.data {
        let poster = item.image.or(item.thumb);
        if let Some(summary) = summary_from_values(
            item.path,
            item.title,
            None,
            item.year.as_ref(),
            None,
            None,
            poster,
        ) {
            out.push(summary);
        }
    }
    Ok(out)
}

fn normalize_title(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Exact normalized title (or origin title) guard between a search candidate
/// and the Worker-M detail it resolves to.
pub(crate) fn title_matches(candidate: &Source3ShowSummary, detail: &Source3ShowDetail) -> bool {
    let cand_title = normalize_title(&candidate.title);
    let detail_title = normalize_title(&detail.title);
    if !cand_title.is_empty() && cand_title == detail_title {
        return true;
    }
    if let (Some(cand_origin), Some(detail_origin)) = (
        candidate.origin_title.as_deref(),
        detail.origin_title.as_deref(),
    ) {
        let cand_origin = normalize_title(cand_origin);
        let detail_origin = normalize_title(detail_origin);
        if !cand_origin.is_empty() && cand_origin == detail_origin {
            return true;
        }
    }
    false
}

pub(crate) fn validate_query(query: &str) -> Result<String, Source3Error> {
    let trimmed = query.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_QUERY_LEN {
        return Err(Source3Error::new(
            ErrorCode::InvalidInput,
            "query",
            "search query must be non-empty and short",
        ));
    }
    Ok(trimmed.to_string())
}
