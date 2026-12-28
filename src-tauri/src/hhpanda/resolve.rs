//! HHPanda search / show / resolve flow.
//!
//! Everything goes through the [`HhpandaTransport`] trait so tests can drive
//! the full pipeline offline (including a mock Secure Player server) and the
//! public functions only add the reqwest transport + production retry policy.

use std::collections::{BTreeMap, HashSet};

use serde::Deserialize;
use serde_json::{json, Value};

use super::client::{
    send_with_retry, HhpandaTransport, HttpRequest, ReqwestTransport, RetryPolicy,
};
use super::crypto::{
    b64url_decode, b64url_encode, derive_session_keys, open_playback, random_iv, seal_report,
    ClientKey, P256_UNCOMPRESSED_LEN, P256_UNCOMPRESSED_PREFIX, PLAYBACK_REPORT,
};
use super::error::{ErrorCode, HhpandaError};
use super::parse::{
    normalize_show_slug_or_url, parse_embed_page, parse_live_search, parse_player_embed_url,
    parse_show_page, parse_wp_rest_posts, BASE_URL,
};
use super::types::{
    HhpandaPart, HhpandaResolveResult, HhpandaShowDetail, HhpandaShowSummary, HhpandaUpdatesPage,
};

pub(crate) const REFERER_BASE: &str = "https://hhpanda.st/";
pub(crate) const ADMIN_AJAX_URL: &str = "https://hhpanda.st/wp-admin/admin-ajax.php";
pub(crate) const WP_REST_POSTS_URL: &str = "https://hhpanda.st/wp-json/wp/v2/posts";
pub(crate) const PLAYER_PHP_URL: &str = "https://hhpanda.st/player/player.php";
pub(crate) const STREAMFREE_ORIGIN: &str = "https://streamfree.vip";
pub(crate) const PLAYBACK_API_URL: &str = "https://streamfree.vip/embed/api/playback";

const LIVE_SEARCH_ACTION: &str = "dox_ajax_live_search";
const PLAYER_ACTION: &str = "dox_ajax_player";
const WP_REST_PER_PAGE: &str = "30";
const WP_REST_FIELDS: &str = "id,link,title,modified,yoast_head_json.og_image";
const WP_REST_LIST_PER_PAGE: &str = "100";
const WP_REST_LIST_FIELDS: &str = "id,modified,date,link,title,yoast_head_json.og_image";
/// Safe upper bound for the full show list (100 posts/page). If the site ever
/// reports a larger total, pagination stops here instead of looping forever.
pub(crate) const WP_REST_LIST_MAX_PAGES: usize = 100;
/// Incremental updates should normally fit in one page; a long-offline client
/// may need a few pages. Walking forward via the cursor (the caller keeps the
/// oldest processed timestamp when capped) eventually drains anything older.
pub(crate) const WP_REST_UPDATES_MAX_PAGES: usize = 5;

const QUALITY_1080: &str = "1080";
const QUALITY_4K: &str = "4k";
const QUALITY_AUTO: &str = "auto";
const QTYPE_PRO: &str = "pro";
const QTYPE_TIKTIK: &str = "tiktik";
const QTYPE_VIP4KV2: &str = "vip4kv2";
const QTYPE_VIP4K: &str = "vip4k";
const QTYPES_1080: &[&str] = &[QTYPE_PRO, QTYPE_TIKTIK];
const QTYPES_4K: &[&str] = &[QTYPE_VIP4KV2, QTYPE_VIP4K];
const QTYPES_AUTO: &[&str] = &[QTYPE_PRO, QTYPE_VIP4KV2, QTYPE_TIKTIK];

const ENGINE_PARTS: &str = "parts";
const ENGINE_MSE: &str = "mse";
const ENGINE_NATIVE: &str = "native";
const ENGINES: &[&str] = &[ENGINE_PARTS, ENGINE_MSE, ENGINE_NATIVE];

const MAX_POST_ID_LEN: usize = 32;
const MAX_EP_LEN: usize = 64;
const LOG_INPUT_LIMIT: usize = 60;
const PLAYBACK_ERROR_CODE_LIMIT: usize = 48;

fn truncate(value: &str, limit: usize) -> String {
    let mut out: String = value.chars().take(limit).collect();
    if value.chars().count() > limit {
        out.push('…');
    }
    out
}

// ---------------------------------------------------------------------------
// Public entry points (production transport)
// ---------------------------------------------------------------------------

pub async fn search_shows(query: &str) -> Result<Vec<HhpandaShowSummary>, HhpandaError> {
    let transport = ReqwestTransport::new()?;
    search_shows_with(&transport, RetryPolicy::PRODUCTION, query).await
}

pub async fn fetch_show(input: &str) -> Result<HhpandaShowDetail, HhpandaError> {
    let transport = ReqwestTransport::new()?;
    fetch_show_with(&transport, RetryPolicy::PRODUCTION, input).await
}

pub async fn resolve_stream(
    post_id: &str,
    ep: &str,
    sv: u8,
    quality: &str,
) -> Result<HhpandaResolveResult, HhpandaError> {
    let transport = ReqwestTransport::new()?;
    resolve_stream_with(
        &transport,
        RetryPolicy::PRODUCTION,
        post_id,
        ep,
        sv,
        quality,
    )
    .await
}

pub async fn list_shows() -> Result<Vec<HhpandaShowSummary>, HhpandaError> {
    let transport = ReqwestTransport::new()?;
    list_shows_with(&transport, RetryPolicy::PRODUCTION).await
}

pub async fn fetch_updates(
    modified_after: Option<&str>,
) -> Result<HhpandaUpdatesPage, HhpandaError> {
    let transport = ReqwestTransport::new()?;
    fetch_updates_with(&transport, RetryPolicy::PRODUCTION, modified_after).await
}

// ---------------------------------------------------------------------------
// Full show list (WP REST pagination)
// ---------------------------------------------------------------------------

pub(crate) async fn list_shows_with<T: HhpandaTransport>(
    transport: &T,
    retry: RetryPolicy,
) -> Result<Vec<HhpandaShowSummary>, HhpandaError> {
    list_shows_with_limits(transport, retry, WP_REST_LIST_MAX_PAGES).await
}

pub(crate) async fn list_shows_with_limits<T: HhpandaTransport>(
    transport: &T,
    retry: RetryPolicy,
    max_pages: usize,
) -> Result<Vec<HhpandaShowSummary>, HhpandaError> {
    let max_pages = max_pages.max(1);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for page in 1..=max_pages {
        let mut url = url::Url::parse(WP_REST_POSTS_URL).map_err(|error| {
            HhpandaError::new(ErrorCode::Internal, "list_shows", error.to_string())
        })?;
        url.query_pairs_mut()
            .append_pair("per_page", WP_REST_LIST_PER_PAGE)
            .append_pair("page", &page.to_string())
            .append_pair("_fields", WP_REST_LIST_FIELDS);
        let req = HttpRequest::get(url.to_string()).header("Accept", "application/json");
        let response = send_with_retry(transport, &req, retry)
            .await
            .map_err(|error| {
                HhpandaError::new(
                    ErrorCode::ListFailed,
                    "list_shows",
                    format!("page={page} GET wp-json failed: {error}"),
                )
            })?;
        if !response.is_success() {
            return Err(HhpandaError::new(
                ErrorCode::ListFailed,
                "list_shows",
                format!("page={page} HTTP {}", response.status),
            ));
        }
        let page_items = parse_wp_rest_posts(&response.body_text()).map_err(|error| {
            HhpandaError::new(
                ErrorCode::ParseFailed,
                "list_shows",
                format!("page={page}: {error}"),
            )
        })?;
        let page_empty = page_items.is_empty();
        for item in page_items {
            if seen.insert(item.slug.clone()) {
                out.push(item);
            }
        }
        let total_pages = response
            .header("x-wp-totalpages")
            .and_then(|value| value.trim().parse::<usize>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(1);
        if page >= total_pages || page_empty {
            break;
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Incremental updates (WP REST modified_after, newest first)
// ---------------------------------------------------------------------------

/// Parses `YYYY-MM-DDTHH:MM:SS[.frac][Z|±HH:MM]` to UTC epoch seconds. A
/// missing timezone is treated as UTC: WP REST returns the site-local time
/// without an offset consistently for every row, so ordering is unaffected.
pub(crate) fn parse_iso8601_utc_seconds(value: &str) -> Option<i64> {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    if bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b' ') {
        return None;
    }
    if bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year = trimmed.get(0..4)?.parse::<i64>().ok()?;
    let month = trimmed.get(5..7)?.parse::<u32>().ok()?;
    let day = trimmed.get(8..10)?.parse::<u32>().ok()?;
    let hour = trimmed.get(11..13)?.parse::<i64>().ok()?;
    let minute = trimmed.get(14..16)?.parse::<i64>().ok()?;
    let second = trimmed.get(17..19)?.parse::<i64>().ok()?;
    if !(1..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }
    let mut rest = &trimmed[19..];
    if let Some(stripped) = rest.strip_prefix('.') {
        let digits = stripped
            .bytes()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        if digits == 0 {
            return None;
        }
        rest = &stripped[digits..];
    }
    let offset_seconds: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else {
        let sign = match rest.as_bytes()[0] {
            b'+' => 1i64,
            b'-' => -1i64,
            _ => return None,
        };
        let zone = &rest[1..];
        let (zone_hour, zone_minute) = if zone.len() == 5 && zone.as_bytes()[2] == b':' {
            (
                zone.get(0..2)?.parse::<i64>().ok()?,
                zone.get(3..5)?.parse::<i64>().ok()?,
            )
        } else if zone.len() == 4 {
            (
                zone.get(0..2)?.parse::<i64>().ok()?,
                zone.get(2..4)?.parse::<i64>().ok()?,
            )
        } else {
            return None;
        };
        if !(0..=23).contains(&zone_hour) || !(0..=59).contains(&zone_minute) {
            return None;
        }
        sign * (zone_hour * 3600 + zone_minute * 60)
    };
    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + hour * 3600 + minute * 60 + second - offset_seconds)
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = (i64::from(month) + 9) % 12;
    let doy = (153 * mp + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Returns `None` for blank input, the trimmed cursor for a valid ISO-8601
/// timestamp, and `InvalidInput` for anything else.
fn normalize_modified_after(input: Option<&str>) -> Result<Option<String>, HhpandaError> {
    let Some(value) = input.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if parse_iso8601_utc_seconds(value).is_none() {
        return Err(HhpandaError::new(
            ErrorCode::InvalidInput,
            "fetch_updates",
            format!(
                "invalid modified_after: {:?}",
                truncate(value, LOG_INPUT_LIMIT)
            ),
        ));
    }
    Ok(Some(value.to_string()))
}

/// Max parseable ISO timestamp (keeps the first on a tie). When no timestamp
/// parses, falls back to the first value present in order-desc order.
fn latest_modified_in_order(shows: &[HhpandaShowSummary]) -> Option<String> {
    let mut best: Option<(i64, String)> = None;
    let mut fallback: Option<String> = None;
    for show in shows {
        let Some(value) = show
            .modified
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        if fallback.is_none() {
            fallback = Some(value.to_string());
        }
        let Some(parsed) = parse_iso8601_utc_seconds(value) else {
            continue;
        };
        match &best {
            Some((current, _)) if *current >= parsed => {}
            _ => best = Some((parsed, value.to_string())),
        }
    }
    best.map(|(_, value)| value).or(fallback)
}

pub(crate) async fn fetch_updates_with<T: HhpandaTransport>(
    transport: &T,
    retry: RetryPolicy,
    modified_after: Option<&str>,
) -> Result<HhpandaUpdatesPage, HhpandaError> {
    fetch_updates_with_limits(transport, retry, modified_after, WP_REST_UPDATES_MAX_PAGES).await
}

pub(crate) async fn fetch_updates_with_limits<T: HhpandaTransport>(
    transport: &T,
    retry: RetryPolicy,
    modified_after: Option<&str>,
    max_pages: usize,
) -> Result<HhpandaUpdatesPage, HhpandaError> {
    let modified_after = normalize_modified_after(modified_after)?;
    let max_pages = max_pages.max(1);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for page in 1..=max_pages {
        let mut url = url::Url::parse(WP_REST_POSTS_URL).map_err(|error| {
            HhpandaError::new(ErrorCode::Internal, "fetch_updates", error.to_string())
        })?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs
                .append_pair("orderby", "modified")
                .append_pair("order", "desc")
                .append_pair("per_page", WP_REST_LIST_PER_PAGE)
                .append_pair("page", &page.to_string())
                .append_pair("_fields", WP_REST_LIST_FIELDS);
            if let Some(after) = modified_after.as_deref() {
                pairs.append_pair("modified_after", after);
            }
        }
        let req = HttpRequest::get(url.to_string()).header("Accept", "application/json");
        let response = send_with_retry(transport, &req, retry)
            .await
            .map_err(|error| {
                HhpandaError::new(
                    ErrorCode::ListFailed,
                    "fetch_updates",
                    format!("page={page} GET wp-json failed: {error}"),
                )
            })?;
        if !response.is_success() {
            return Err(HhpandaError::new(
                ErrorCode::ListFailed,
                "fetch_updates",
                format!("page={page} HTTP {}", response.status),
            ));
        }
        let page_items = parse_wp_rest_posts(&response.body_text()).map_err(|error| {
            HhpandaError::new(
                ErrorCode::ParseFailed,
                "fetch_updates",
                format!("page={page}: {error}"),
            )
        })?;
        let page_empty = page_items.is_empty();
        for item in page_items {
            if seen.insert(item.slug.clone()) {
                out.push(item);
            }
        }
        let total_pages = response
            .header("x-wp-totalpages")
            .and_then(|value| value.trim().parse::<usize>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(1);
        if page >= total_pages || page_empty {
            break;
        }
    }
    let latest_modified = latest_modified_in_order(&out);
    Ok(HhpandaUpdatesPage {
        shows: out,
        latest_modified,
    })
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

async fn live_search<T: HhpandaTransport>(
    transport: &T,
    query: &str,
) -> Result<Vec<HhpandaShowSummary>, HhpandaError> {
    let form = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("action", LIVE_SEARCH_ACTION)
        .append_pair("search", query)
        .finish();
    let req = HttpRequest::post(ADMIN_AJAX_URL)
        .header(
            "Content-Type",
            "application/x-www-form-urlencoded; charset=UTF-8",
        )
        .header("X-Requested-With", "XMLHttpRequest")
        .header("Referer", REFERER_BASE)
        .body(form.into_bytes());
    let response = transport.send(req).await.map_err(|error| {
        HhpandaError::new(
            ErrorCode::SearchFailed,
            "live_search",
            format!("POST admin-ajax failed: {error}"),
        )
    })?;
    if !response.is_success() {
        return Err(HhpandaError::new(
            ErrorCode::SearchFailed,
            "live_search",
            format!("HTTP {}", response.status),
        ));
    }
    Ok(parse_live_search(&response.body_text()))
}

async fn wp_rest_search<T: HhpandaTransport>(
    transport: &T,
    retry: RetryPolicy,
    query: &str,
) -> Result<Vec<HhpandaShowSummary>, HhpandaError> {
    let mut url = url::Url::parse(WP_REST_POSTS_URL)
        .map_err(|error| HhpandaError::new(ErrorCode::Internal, "wp_rest", error.to_string()))?;
    url.query_pairs_mut()
        .append_pair("search", query)
        .append_pair("per_page", WP_REST_PER_PAGE)
        .append_pair("_fields", WP_REST_FIELDS);
    let req = HttpRequest::get(url.to_string()).header("Accept", "application/json");
    let response = send_with_retry(transport, &req, retry)
        .await
        .map_err(|error| {
            HhpandaError::new(
                ErrorCode::SearchFailed,
                "wp_rest",
                format!("GET wp-json failed: {error}"),
            )
        })?;
    if !response.is_success() {
        return Err(HhpandaError::new(
            ErrorCode::SearchFailed,
            "wp_rest",
            format!("HTTP {}", response.status),
        ));
    }
    parse_wp_rest_posts(&response.body_text())
}

/// Live AJAX search with WP REST fallback. A blank/whitespace query returns
/// `Ok(vec![])` without touching the network.
pub(crate) async fn search_shows_with<T: HhpandaTransport>(
    transport: &T,
    retry: RetryPolicy,
    query: &str,
) -> Result<Vec<HhpandaShowSummary>, HhpandaError> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let live_error = match live_search(transport, query).await {
        Ok(items) if !items.is_empty() => return Ok(items),
        Ok(_) => None,
        Err(error) => {
            log::warn!(
                "[hhpanda] live search failed for query {:?}: {error}; falling back to wp-json",
                truncate(query, LOG_INPUT_LIMIT)
            );
            Some(error)
        }
    };
    match wp_rest_search(transport, retry, query).await {
        Ok(items) => Ok(items),
        Err(fallback_error) => {
            let detail = match live_error {
                Some(live) => format!(
                    "live search failed ({live}); wp-json fallback failed ({fallback_error})"
                ),
                None => format!("live search empty; wp-json fallback failed ({fallback_error})"),
            };
            log::warn!(
                "[hhpanda] search failed for query {:?}: {detail}",
                truncate(query, LOG_INPUT_LIMIT)
            );
            Err(HhpandaError::new(ErrorCode::SearchFailed, "search", detail))
        }
    }
}

// ---------------------------------------------------------------------------
// Show page
// ---------------------------------------------------------------------------

pub(crate) async fn fetch_show_with<T: HhpandaTransport>(
    transport: &T,
    retry: RetryPolicy,
    input: &str,
) -> Result<HhpandaShowDetail, HhpandaError> {
    let slug = normalize_show_slug_or_url(input)?;
    let url = format!("{BASE_URL}/{slug}");
    let req = HttpRequest::get(&url).header("Accept", "text/html");
    let response = send_with_retry(transport, &req, retry)
        .await
        .map_err(|error| {
            HhpandaError::new(
                ErrorCode::ShowFetchFailed,
                "show_fetch",
                format!("GET {slug} failed: {error}"),
            )
        })?;
    if !response.is_success() {
        return Err(HhpandaError::new(
            ErrorCode::ShowFetchFailed,
            "show_fetch",
            format!("{slug}: HTTP {}", response.status),
        ));
    }
    let parsed = parse_show_page(&response.body_text());
    let title = parsed.title.unwrap_or_else(|| slug.clone());
    let post_id = parsed
        .episodes
        .first()
        .map(|episode| episode.post_id.clone());
    Ok(HhpandaShowDetail {
        slug,
        title,
        url,
        post_id,
        thumbnail: parsed.thumbnail,
        episodes: parsed.episodes,
    })
}

// ---------------------------------------------------------------------------
// Resolve flow
// ---------------------------------------------------------------------------

fn validate_post_id(post_id: &str) -> Result<String, HhpandaError> {
    let trimmed = post_id.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= MAX_POST_ID_LEN
        && trimmed.bytes().all(|byte| byte.is_ascii_digit());
    if valid {
        Ok(trimmed.to_string())
    } else {
        Err(HhpandaError::new(
            ErrorCode::InvalidInput,
            "post_id",
            format!("invalid post_id {:?}", truncate(post_id, LOG_INPUT_LIMIT)),
        ))
    }
}

fn validate_episode(ep: &str) -> Result<String, HhpandaError> {
    let trimmed = ep.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= MAX_EP_LEN
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if valid {
        Ok(trimmed.to_string())
    } else {
        Err(HhpandaError::new(
            ErrorCode::InvalidInput,
            "ep",
            format!("invalid episode {:?}", truncate(ep, LOG_INPUT_LIMIT)),
        ))
    }
}

fn validate_sv(sv: u8) -> Result<u8, HhpandaError> {
    if sv == 1 || sv == 2 {
        Ok(sv)
    } else {
        Err(HhpandaError::new(
            ErrorCode::InvalidInput,
            "sv",
            format!("sv must be 1 or 2, got {sv}"),
        ))
    }
}

fn qtype_order(quality: &str) -> Result<&'static [&'static str], HhpandaError> {
    let normalized = quality.trim().to_ascii_lowercase();
    match normalized.as_str() {
        QUALITY_1080 => Ok(QTYPES_1080),
        QUALITY_4K => Ok(QTYPES_4K),
        QUALITY_AUTO => Ok(QTYPES_AUTO),
        _ => Err(HhpandaError::new(
            ErrorCode::InvalidInput,
            "quality",
            format!(
                "unsupported quality {:?} (expected 1080, 4k or auto)",
                truncate(&normalized, 16)
            ),
        )),
    }
}

#[derive(Deserialize)]
struct PlaybackPayload {
    engine: String,
    #[serde(default)]
    codec: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    replicas: Value,
    #[serde(default)]
    has_hls: bool,
    #[serde(default)]
    intro_secs: Option<Value>,
    #[serde(default)]
    outro_secs: Option<Value>,
    #[serde(default)]
    square_pixels: Option<bool>,
    #[serde(default)]
    master: Option<String>,
    #[serde(default)]
    playlists: BTreeMap<String, String>,
    #[serde(default)]
    keys: Value,
    #[serde(default)]
    parts: Vec<Vec<Value>>,
}

/// Turns the decrypted playback JSON into the stable command result, keeping
/// every field the relay needs (`playlists` texts, `master`, `parts`, `keys`,
/// `squarePixels`, flags). Fails for unknown engines or incomplete payloads.
pub(crate) fn build_result(
    embed_url: &str,
    source: &str,
    video_id: &str,
    qtype: &str,
    sv: u8,
    plaintext_json: &[u8],
) -> Result<HhpandaResolveResult, HhpandaError> {
    let payload: PlaybackPayload = serde_json::from_slice(plaintext_json).map_err(|error| {
        HhpandaError::new(
            ErrorCode::ParseFailed,
            "playback_json",
            format!("invalid playback JSON: {error}"),
        )
    })?;
    if !ENGINES.contains(&payload.engine.as_str()) {
        return Err(HhpandaError::new(
            ErrorCode::ParseFailed,
            "playback_engine",
            format!("unsupported engine {:?}", truncate(&payload.engine, 32)),
        ));
    }
    let mut parts = Vec::with_capacity(payload.parts.len());
    for entry in &payload.parts {
        let (url, upload_id) = match entry.as_slice() {
            [Value::String(url), Value::String(upload_id)] => (url.clone(), upload_id.clone()),
            _ => {
                return Err(HhpandaError::new(
                    ErrorCode::ParseFailed,
                    "playback_parts",
                    "parts entry is not [url, upload_id]",
                ));
            }
        };
        if url.is_empty() {
            return Err(HhpandaError::new(
                ErrorCode::ParseFailed,
                "playback_parts",
                "parts entry has an empty url",
            ));
        }
        parts.push(HhpandaPart { url, upload_id });
    }
    if payload.engine == ENGINE_PARTS && parts.is_empty() {
        return Err(HhpandaError::new(
            ErrorCode::ParseFailed,
            "playback_parts",
            "parts payload has no parts",
        ));
    }
    if payload.engine == ENGINE_MSE || payload.engine == ENGINE_NATIVE {
        if payload.playlists.is_empty() {
            return Err(HhpandaError::new(
                ErrorCode::ParseFailed,
                "playback_playlists",
                "HLS payload has no playlists",
            ));
        }
        if let Some(master) = &payload.master {
            if !payload.playlists.contains_key(master) {
                return Err(HhpandaError::new(
                    ErrorCode::ParseFailed,
                    "playback_playlists",
                    "HLS master playlist is missing from playlists",
                ));
            }
        }
    }
    let replicas = if payload.replicas.is_null() {
        json!([])
    } else {
        payload.replicas
    };
    let keys = if payload.keys.is_null() {
        json!({})
    } else {
        payload.keys
    };
    Ok(HhpandaResolveResult {
        engine: payload.engine,
        qtype: qtype.to_string(),
        sv,
        video_id: video_id.to_string(),
        source: Some(source.to_string()),
        embed_url: Some(embed_url.to_string()),
        codec: payload.codec,
        title: payload.title,
        provider_id: payload.provider_id,
        replicas,
        has_hls: payload.has_hls,
        intro_secs: payload.intro_secs,
        outro_secs: payload.outro_secs,
        square_pixels: payload.square_pixels,
        master: payload.master,
        playlists: payload.playlists,
        keys,
        parts,
    })
}

fn extract_playback_error_code(body: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct PlaybackErrorBody {
        code: Option<String>,
    }
    let parsed: PlaybackErrorBody = serde_json::from_slice(body).ok()?;
    let code = parsed.code?;
    let cleaned: String = code
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_' || *ch == '-')
        .take(PLAYBACK_ERROR_CODE_LIMIT)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

async fn resolve_qtype<T: HhpandaTransport>(
    transport: &T,
    retry: RetryPolicy,
    post_id: &str,
    ep: &str,
    sv: u8,
    qtype: &str,
) -> Result<HhpandaResolveResult, HhpandaError> {
    // 1. player.php -> iframe embed URL
    let mut player_url = url::Url::parse(PLAYER_PHP_URL)
        .map_err(|error| HhpandaError::new(ErrorCode::Internal, "player", error.to_string()))?;
    player_url
        .query_pairs_mut()
        .append_pair("action", PLAYER_ACTION)
        .append_pair("post_id", post_id)
        .append_pair("chapter_st", ep)
        .append_pair("type", qtype)
        .append_pair("sv", &sv.to_string());
    let player_req = HttpRequest::get(player_url.to_string())
        .header("X-Requested-With", "XMLHttpRequest")
        .header("Referer", REFERER_BASE);
    let player_response = send_with_retry(transport, &player_req, retry)
        .await
        .map_err(|error| {
            HhpandaError::new(
                ErrorCode::PlayerFailed,
                "player",
                format!("player.php request failed: {error}"),
            )
        })?;
    if !player_response.is_success() {
        return Err(HhpandaError::new(
            ErrorCode::PlayerFailed,
            "player",
            format!("player.php returned HTTP {}", player_response.status),
        ));
    }
    let embed_url = parse_player_embed_url(&player_response.body_text())?;

    // 2. embed page -> sp-playback-key + sp-embed meta
    let embed_req = HttpRequest::get(&embed_url).header("Referer", REFERER_BASE);
    let embed_response = send_with_retry(transport, &embed_req, retry)
        .await
        .map_err(|error| {
            HhpandaError::new(
                ErrorCode::EmbedFailed,
                "embed",
                format!("embed request failed: {error}"),
            )
        })?;
    if !embed_response.is_success() {
        return Err(HhpandaError::new(
            ErrorCode::EmbedFailed,
            "embed",
            format!("embed page returned HTTP {}", embed_response.status),
        ));
    }
    let embed = parse_embed_page(&embed_response.body_text())?;
    let server_pub_raw = b64url_decode(&embed.server_public_key_b64).map_err(|error| {
        HhpandaError::new(
            ErrorCode::EmbedFailed,
            "embed_key",
            format!("invalid sp-playback-key: {error}"),
        )
    })?;
    if server_pub_raw.len() != P256_UNCOMPRESSED_LEN
        || server_pub_raw.first() != Some(&P256_UNCOMPRESSED_PREFIX)
    {
        return Err(HhpandaError::new(
            ErrorCode::EmbedFailed,
            "embed_key",
            "sp-playback-key is not an uncompressed P-256 point",
        ));
    }

    // 3. Secure Player handshake (report sealed with key_report, AAD=video_id)
    let client = ClientKey::generate().map_err(|error| {
        HhpandaError::new(ErrorCode::PlaybackFailed, "client_key", error.detail)
    })?;
    let client_pub_raw = client.public_raw().to_vec();
    let shared = client
        .derive_shared(&server_pub_raw)
        .map_err(|error| HhpandaError::new(ErrorCode::PlaybackFailed, "ecdh", error.detail))?;
    let keys = derive_session_keys(&shared, &client_pub_raw, &server_pub_raw)
        .map_err(|error| HhpandaError::new(ErrorCode::PlaybackFailed, "hkdf", error.detail))?;
    let iv = random_iv()
        .map_err(|error| HhpandaError::new(ErrorCode::PlaybackFailed, "random", error.detail))?;
    let sealed_report = seal_report(&keys, &iv, PLAYBACK_REPORT, embed.video_id.as_bytes())
        .map_err(|error| {
            HhpandaError::new(ErrorCode::PlaybackFailed, "seal_report", error.detail)
        })?;
    let playback_body = json!({
        "video_id": &embed.video_id,
        "public_key": b64url_encode(&client_pub_raw),
        "report": b64url_encode(&sealed_report),
        "pass": &embed.pass,
        "source": &embed.source,
    })
    .to_string();
    let playback_req = HttpRequest::post(PLAYBACK_API_URL)
        .header("Content-Type", "application/json")
        .header("x-sp-csrf", "1")
        .header("Origin", STREAMFREE_ORIGIN)
        .header("Referer", embed_url.as_str())
        .body(playback_body.into_bytes());
    // POST is not idempotent: single attempt, no retry.
    let playback_response = transport.send(playback_req).await.map_err(|error| {
        HhpandaError::new(
            ErrorCode::PlaybackFailed,
            "playback",
            format!("POST playback failed: {error}"),
        )
    })?;
    if playback_response.status != 200 {
        let detail = match extract_playback_error_code(&playback_response.body) {
            Some(code) => format!("HTTP {} ({code})", playback_response.status),
            None => format!("HTTP {}", playback_response.status),
        };
        return Err(HhpandaError::new(
            ErrorCode::PlaybackFailed,
            "playback",
            detail,
        ));
    }

    // 4. decrypt + gunzip + parse playback description
    let plaintext = open_playback(&keys, &playback_response.body, embed.video_id.as_bytes())?;
    build_result(
        &embed_url,
        &embed.source,
        &embed.video_id,
        qtype,
        sv,
        &plaintext,
    )
}

pub(crate) async fn resolve_stream_with<T: HhpandaTransport>(
    transport: &T,
    retry: RetryPolicy,
    post_id: &str,
    ep: &str,
    sv: u8,
    quality: &str,
) -> Result<HhpandaResolveResult, HhpandaError> {
    let post_id = validate_post_id(post_id)?;
    let ep = validate_episode(ep)?;
    let sv = validate_sv(sv)?;
    let order = qtype_order(quality)?;
    let normalized_quality = quality.trim().to_ascii_lowercase();
    let mut failures = Vec::new();
    for qtype in order {
        match resolve_qtype(transport, retry, &post_id, &ep, sv, qtype).await {
            Ok(result) => return Ok(result),
            Err(error) => {
                log::warn!(
                    "[hhpanda] qtype {qtype} failed post_id={post_id} ep={ep} sv={sv}: {error}"
                );
                failures.push(format!("{qtype}: {error}"));
            }
        }
    }
    Err(HhpandaError::new(
        ErrorCode::QualityUnavailable,
        "resolve",
        format!(
            "no playable source for quality={normalized_quality} ({})",
            failures.join(" | ")
        ),
    ))
}
