//! sieutamphim resolve / show / sitemap flows.
//!
//! Public entry points wrap a real [`ReqwestTransport`] + production retry
//! policy + the process-wide base URL cache. `*_with` variants take the
//! transport/cache so offline tests can drive the full pipeline with fixtures.

use std::collections::BTreeMap;

use super::base_url::{self, BaseUrlCache};
use super::client::{
    self, send_with_retry, HttpRequest, HttpResponse, ReqwestTransport, RetryPolicy, StpTransport,
};
use super::crypto::CHUNK_SIZE;
use super::error::{ErrorCode, StpError};
use super::parse::{self, AbyssSource, MediaInfo};
use super::types::{StpEpisode, StpResolveResult, StpShowDetail, StpShowSummary, StpUpdatesPage};
use crate::hhpanda::resolve::parse_iso8601_utc_seconds;

const SITEMAP_PATH: &str = "/sitemap-movies.xml";
const LIVE_SEARCH_PATH: &str = "/wp-admin/admin-ajax.php";
const WP_REST_SEARCH_PATH: &str = "/wp-json/wp/v2/search";
const SEARCH_ACCEPT: &str = "application/json, text/plain, */*";
const HTML_ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const SITEMAP_ACCEPT: &str = "application/xml,text/xml,*/*;q=0.9";
const ABYSS_CDN_BASE: &str = "https://abysscdn.com/";
const ABYSS_REFERER: &str = "https://abysscdn.com/";
const CHUNK_HOST_SUFFIX: &str = ".sssrr.org";
const QUALITY_ORDER: &[&str] = &["1080p", "720p", "360p"];
const MAX_SITEMAP_COMPRESSED_BYTES: usize = 8 * 1024 * 1024;
const MAX_SITEMAP_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
const LOG_INPUT_LIMIT: usize = 60;
const LOG_EP_LIMIT: usize = 16;

fn truncate(value: &str, limit: usize) -> String {
    let mut out: String = value.chars().take(limit).collect();
    if value.chars().count() > limit {
        out.push('.');
    }
    out
}

// ---------------------------------------------------------------------------
// Public entry points (production transport + process-wide cache)
// ---------------------------------------------------------------------------

pub async fn get_base_url(base_override: Option<&str>) -> Result<String, StpError> {
    let transport = ReqwestTransport::new()?;
    get_base_url_with(
        &transport,
        RetryPolicy::PRODUCTION,
        base_url::default_cache(),
        base_override,
    )
    .await
}

pub async fn list_shows(base_override: Option<&str>) -> Result<Vec<StpShowSummary>, StpError> {
    let transport = ReqwestTransport::new()?;
    list_shows_with(
        &transport,
        RetryPolicy::PRODUCTION,
        base_url::default_cache(),
        base_override,
    )
    .await
}

pub async fn fetch_updates(
    modified_after: Option<&str>,
    base_override: Option<&str>,
) -> Result<StpUpdatesPage, StpError> {
    let transport = ReqwestTransport::new()?;
    fetch_updates_with(
        &transport,
        RetryPolicy::PRODUCTION,
        base_url::default_cache(),
        modified_after,
        base_override,
    )
    .await
}

pub async fn search_shows(
    query: &str,
    base_override: Option<&str>,
) -> Result<Vec<StpShowSummary>, StpError> {
    let transport = ReqwestTransport::new()?;
    search_shows_with(
        &transport,
        RetryPolicy::PRODUCTION,
        base_url::default_cache(),
        query,
        base_override,
    )
    .await
}

pub async fn fetch_show(
    slug_or_url: &str,
    base_override: Option<&str>,
) -> Result<StpShowDetail, StpError> {
    let transport = ReqwestTransport::new()?;
    fetch_show_with(
        &transport,
        RetryPolicy::PRODUCTION,
        base_url::default_cache(),
        slug_or_url,
        base_override,
    )
    .await
}

pub async fn resolve_stream(
    slug: &str,
    ep: &str,
    server: Option<&str>,
    quality: Option<&str>,
    base_override: Option<&str>,
) -> Result<StpResolveResult, StpError> {
    let transport = ReqwestTransport::new()?;
    resolve_stream_with(
        &transport,
        RetryPolicy::PRODUCTION,
        base_url::default_cache(),
        slug,
        ep,
        server,
        quality,
        base_override,
    )
    .await
}

pub(crate) async fn get_base_url_with<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
    base_override: Option<&str>,
) -> Result<String, StpError> {
    base_url::resolve_base_url_with(transport, retry, base_override, cache).await
}

// ---------------------------------------------------------------------------
// Source selection
// ---------------------------------------------------------------------------

pub(crate) fn select_source<'a>(
    media: &'a MediaInfo,
    quality: Option<&str>,
) -> Result<&'a AbyssSource, StpError> {
    let wanted = match quality.map(str::trim).map(str::to_ascii_lowercase) {
        None => None,
        Some(value) if value.is_empty() || value == "best" || value == "auto" => None,
        Some(value) => match value.as_str() {
            "1080" | "1080p" => Some("1080p"),
            "720" | "720p" => Some("720p"),
            "360" | "360p" => Some("360p"),
            _ => {
                return Err(StpError::new(
                    ErrorCode::InvalidInput,
                    "quality",
                    format!("unsupported quality {:?}", truncate(&value, LOG_EP_LIMIT)),
                ));
            }
        },
    };
    let start = match wanted {
        None => 0,
        Some(label) => QUALITY_ORDER
            .iter()
            .position(|candidate| *candidate == label)
            .unwrap_or(0),
    };
    for label in &QUALITY_ORDER[start..] {
        let best = media
            .sources
            .iter()
            .filter(|source| {
                source.status && source.size > 0 && source.res_id > 0 && source.label == *label
            })
            .min_by_key(|source| source.size);
        if let Some(source) = best {
            return Ok(source);
        }
    }
    let mut available: Vec<&str> = Vec::new();
    for source in &media.sources {
        if source.status && !available.contains(&source.label.as_str()) {
            available.push(source.label.as_str());
        }
    }
    Err(StpError::new(
        ErrorCode::QualityUnavailable,
        "hx",
        format!(
            "no playable source for requested quality (available: {})",
            if available.is_empty() {
                "none".to_string()
            } else {
                available.join(",")
            }
        ),
    ))
}

fn is_valid_chunk_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 128
        && host.ends_with(CHUNK_HOST_SUFFIX)
        && host.len() > CHUNK_HOST_SUFFIX.len()
        && host.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'.' || byte == b'-'
        })
}

fn build_service_hosts(media: &MediaInfo, source: &AbyssSource) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for service in &media.services {
        let host = format!("{service}{CHUNK_HOST_SUFFIX}");
        if is_valid_chunk_host(&host) && !out.contains(&host) {
            out.push(host);
        }
    }
    for domain in &media.domains {
        let host = domain.to_ascii_lowercase();
        if is_valid_chunk_host(&host) && !out.contains(&host) {
            out.push(host);
        }
    }
    if let Some(sub) = &source.sub {
        let host = format!("{sub}{CHUNK_HOST_SUFFIX}");
        if is_valid_chunk_host(&host) && !out.contains(&host) {
            out.push(host);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Shared site-page fetch with one base-rediscovery retry
// ---------------------------------------------------------------------------

fn looks_like_site_page(html: &str) -> bool {
    base_url::is_stp_signature(html)
        || html.contains("encodedUrl")
        || html.contains("ep-card-item")
        || html.contains("server-dropdown-item")
        || html.contains("stp-btn-favorite")
}

fn site_request(url: &str) -> HttpRequest {
    HttpRequest::get(url)
        .header("Accept", HTML_ACCEPT)
        .header("Accept-Language", "vi-VN,vi;q=0.9,en;q=0.8")
}

fn page_error_from(
    result: Result<HttpResponse, client::TransportError>,
    stage: &'static str,
    failure_code: ErrorCode,
    context: &str,
) -> StpError {
    match result {
        Ok(response) if response.is_success() => StpError::new(
            ErrorCode::ParseFailed,
            stage,
            format!(
                "{context}: unexpected page content (HTTP {})",
                response.status
            ),
        ),
        Ok(response) => StpError::new(
            failure_code,
            stage,
            format!("{context}: HTTP {}", response.status),
        ),
        Err(error) => StpError::new(
            ErrorCode::Network,
            stage,
            format!("{context}: request failed: {error}"),
        ),
    }
}

fn should_rediscover_page(result: &Result<HttpResponse, client::TransportError>) -> bool {
    match result {
        Ok(response) if response.is_success() => true, // weird HTML body
        Ok(response) => {
            response.status == 403
                || response.status == 429
                || (500..600).contains(&response.status)
        }
        Err(_) => true,
    }
}

async fn fetch_site_page<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
    base: &str,
    base_override: Option<&str>,
    path: &str,
    stage: &'static str,
    failure_code: ErrorCode,
    context: &str,
) -> Result<(String, HttpResponse), StpError> {
    let first_request = site_request(&format!("{base}{path}"));
    let first_url = first_request.url.clone();
    let first = send_with_retry(transport, &first_request, retry).await;
    if let Ok(response) = &first {
        if response.is_success() && looks_like_site_page(&response.body_text()) {
            return Ok((base.to_string(), response.clone()));
        }
    }
    let has_override = base_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_some();
    if !has_override && should_rediscover_page(&first) {
        let reason = match &first {
            Ok(response) => format!("HTTP {}", response.status),
            Err(error) => error.to_string(),
        };
        log::warn!(
            "[sieutamphim] {context} request to {} failed ({}); rediscovering base",
            client::short_url(&first_url),
            reason
        );
        cache.clear();
        let new_base = base_url::discover_base_url(transport, retry, cache).await?;
        let second_request = site_request(&format!("{new_base}{path}"));
        let second = send_with_retry(transport, &second_request, retry).await;
        if let Ok(response) = &second {
            if response.is_success() && looks_like_site_page(&response.body_text()) {
                return Ok((new_base, response.clone()));
            }
        }
        return Err(page_error_from(second, stage, failure_code, context));
    }
    Err(page_error_from(first, stage, failure_code, context))
}

// ---------------------------------------------------------------------------
// Resolve (hx primary, kp fallback)
// ---------------------------------------------------------------------------

fn select_requested_server(server: Option<&str>) -> Result<Option<String>, StpError> {
    let Some(raw) = server.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    match raw.to_ascii_lowercase().as_str() {
        "hx" => Ok(Some("hx".to_string())),
        "kp" => Ok(Some("kp".to_string())),
        _ => Err(StpError::new(
            ErrorCode::InvalidInput,
            "server",
            format!("unsupported server {:?}", truncate(raw, 32)),
        )),
    }
}

pub(crate) async fn resolve_stream_with<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
    slug: &str,
    ep: &str,
    server: Option<&str>,
    quality: Option<&str>,
    base_override: Option<&str>,
) -> Result<StpResolveResult, StpError> {
    let slug = parse::normalize_show_slug_or_url(slug)?;
    let ep = parse::validate_ep(ep)?;
    let requested_server = select_requested_server(server)?;
    let quality = parse::normalize_quality(quality)?;
    let base = base_url::resolve_base_url_with(transport, retry, base_override, cache).await?;
    if requested_server.as_deref() == Some("kp") {
        return resolve_kp(transport, retry, cache, base, base_override, &slug, &ep).await;
    }
    match resolve_hx(
        transport,
        retry,
        cache,
        base.clone(),
        base_override,
        &slug,
        &ep,
        &quality,
    )
    .await
    {
        Ok(result) => Ok(result),
        Err(hx_error) => {
            log::warn!(
                "[sieutamphim] hx failed for slug={} ep={}: {}",
                truncate(&slug, LOG_INPUT_LIMIT),
                truncate(&ep, LOG_EP_LIMIT),
                hx_error
            );
            match resolve_kp(transport, retry, cache, base, base_override, &slug, &ep).await {
                Ok(result) => Ok(result),
                Err(kp_error) => Err(StpError::new(
                    ErrorCode::ServerUnavailable,
                    "resolve",
                    format!("hx failed: {hx_error}; kp failed: {kp_error}"),
                )),
            }
        }
    }
}

async fn resolve_hx<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
    base: String,
    base_override: Option<&str>,
    slug: &str,
    ep: &str,
    quality: &Option<String>,
) -> Result<StpResolveResult, StpError> {
    let ep_segment = ep.to_ascii_lowercase();
    let episode_path = format!("/xem-phim/{slug}/tap-{ep_segment}-hx-server/");
    let context = format!(
        "hx slug={} ep={}",
        truncate(slug, LOG_INPUT_LIMIT),
        truncate(&ep_segment, LOG_EP_LIMIT)
    );
    let (base, episode_response) = fetch_site_page(
        transport,
        retry,
        cache,
        &base,
        base_override,
        &episode_path,
        "episode",
        ErrorCode::ServerUnavailable,
        &context,
    )
    .await?;
    let page = parse::parse_episode_page(&episode_response.body_text(), slug)?;
    let encoded_raw = page.encoded_url.ok_or_else(|| {
        StpError::new(
            ErrorCode::ResolveFailed,
            "episode",
            "encodedUrl not found on hx episode page",
        )
    })?;
    let decoded = parse::decode_encoded_url(&encoded_raw)?;
    let embed_url = parse::resolve_embed_url(&base, &decoded)?;
    let episode_url = format!("{base}{episode_path}");
    let embed_request = HttpRequest::get(&embed_url)
        .header("Accept", HTML_ACCEPT)
        .header("Referer", episode_url);
    let embed_response = send_with_retry(transport, &embed_request, retry)
        .await
        .map_err(|error| {
            StpError::new(
                ErrorCode::Network,
                "embed",
                format!("hx embed request failed: {error}"),
            )
        })?;
    if !embed_response.is_success() {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "embed",
            format!("hx embed page HTTP {}", embed_response.status),
        ));
    }
    let player_url = parse::extract_player_url_from_embed(&embed_response.body_text())?;
    let abyss_slug = parse::extract_abyss_slug(&player_url).ok_or_else(|| {
        StpError::new(
            ErrorCode::ResolveFailed,
            "embed",
            "abyss slug not found in player url",
        )
    })?;
    let abyss_request = HttpRequest::get(format!("{ABYSS_CDN_BASE}?v={abyss_slug}"))
        .header("Accept", HTML_ACCEPT)
        .header("Referer", ABYSS_REFERER);
    let abyss_response = send_with_retry(transport, &abyss_request, retry)
        .await
        .map_err(|error| {
            StpError::new(
                ErrorCode::Network,
                "abyss",
                format!("abyss page request failed: {error}"),
            )
        })?;
    if !abyss_response.is_success() {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "abyss",
            format!("abyss page HTTP {}", abyss_response.status),
        ));
    }
    let datas = parse::parse_abyss_page(&abyss_response.body_text())?;
    let media = parse::decrypt_abyss_media(&datas)?;
    let source = select_source(&media, quality.as_deref())?;
    let services = build_service_hosts(&media, source);
    if services.is_empty() {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "abyss",
            "no chunk service host available",
        ));
    }
    let mut headers = BTreeMap::new();
    headers.insert("Referer".to_string(), ABYSS_REFERER.to_string());
    headers.insert("Accept-Encoding".to_string(), "identity".to_string());
    let label = source.label.clone();
    Ok(StpResolveResult {
        engine: "hx".to_string(),
        server: "hx".to_string(),
        quality: Some(label.clone()),
        label: Some(label),
        size: Some(source.size),
        md5_id: Some(datas.md5_id),
        res_id: Some(source.res_id),
        abyss_slug: Some(datas.slug),
        chunk_size: Some(CHUNK_SIZE),
        services,
        title: datas.title,
        m3u8_url: None,
        variant_url: None,
        headers,
    })
}

async fn resolve_kp<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
    base: String,
    base_override: Option<&str>,
    slug: &str,
    ep: &str,
) -> Result<StpResolveResult, StpError> {
    let ep_segment = ep.to_ascii_lowercase();
    let episode_path = format!("/xem-phim/{slug}/tap-{ep_segment}-kp-server/");
    let context = format!(
        "kp slug={} ep={}",
        truncate(slug, LOG_INPUT_LIMIT),
        truncate(&ep_segment, LOG_EP_LIMIT)
    );
    let (base, episode_response) = fetch_site_page(
        transport,
        retry,
        cache,
        &base,
        base_override,
        &episode_path,
        "episode",
        ErrorCode::ServerUnavailable,
        &context,
    )
    .await?;
    let page = parse::parse_episode_page(&episode_response.body_text(), slug)?;
    let encoded_raw = page.encoded_url.ok_or_else(|| {
        StpError::new(
            ErrorCode::ResolveFailed,
            "episode",
            "encodedUrl not found on kp episode page",
        )
    })?;
    let decoded = parse::decode_encoded_url(&encoded_raw)?;
    let embed_url = parse::resolve_embed_url(&base, &decoded)?;
    let episode_url = format!("{base}{episode_path}");
    let embed_request = HttpRequest::get(&embed_url)
        .header("Accept", HTML_ACCEPT)
        .header("Referer", episode_url);
    let embed_response = send_with_retry(transport, &embed_request, retry)
        .await
        .map_err(|error| {
            StpError::new(
                ErrorCode::Network,
                "embed",
                format!("kp embed request failed: {error}"),
            )
        })?;
    if !embed_response.is_success() {
        return Err(StpError::new(
            ErrorCode::ResolveFailed,
            "embed",
            format!("kp embed page HTTP {}", embed_response.status),
        ));
    }
    let player_url = parse::extract_player_url_from_embed(&embed_response.body_text())?;
    let master_url = parse::normalize_kp_m3u8_url(&player_url)?;
    let master_request = HttpRequest::get(&master_url).header(
        "Accept",
        "application/vnd.apple.mpegurl,application/x-mpegURL,*/*;q=0.8",
    );
    let mut variant_url = None;
    let mut quality = None;
    match send_with_retry(transport, &master_request, retry).await {
        Ok(response) if response.is_success() => {
            if let Some((variant, label)) =
                parse::parse_master_variant(&response.body_text(), &master_url)
            {
                variant_url = Some(variant);
                quality = label;
            } else {
                log::warn!("[sieutamphim] {context} master playlist has no usable variant");
            }
        }
        Ok(response) => log::warn!(
            "[sieutamphim] {context} master playlist returned HTTP {}",
            response.status
        ),
        Err(error) => log::warn!("[sieutamphim] {context} master playlist request failed: {error}"),
    }
    Ok(StpResolveResult {
        engine: "kp".to_string(),
        server: "kp".to_string(),
        quality: quality.clone(),
        label: quality,
        size: None,
        md5_id: None,
        res_id: None,
        abyss_slug: None,
        chunk_size: None,
        services: Vec::new(),
        title: None,
        m3u8_url: Some(master_url),
        variant_url,
        headers: BTreeMap::new(),
    })
}

// ---------------------------------------------------------------------------
// Show detail + episode list
// ---------------------------------------------------------------------------

pub(crate) async fn fetch_show_with<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
    slug_or_url: &str,
    base_override: Option<&str>,
) -> Result<StpShowDetail, StpError> {
    let slug = parse::normalize_show_slug_or_url(slug_or_url)?;
    let base = base_url::resolve_base_url_with(transport, retry, base_override, cache).await?;
    let show_path = format!("/xem-phim/{slug}/");
    let context = format!("show slug={}", truncate(&slug, LOG_INPUT_LIMIT));
    let (base, show_response) = fetch_site_page(
        transport,
        retry,
        cache,
        &base,
        base_override,
        &show_path,
        "show",
        ErrorCode::ShowFetchFailed,
        &context,
    )
    .await?;
    let parsed = parse::parse_show_page(&show_response.body_text(), &slug)?;
    let title = parsed.title.unwrap_or_else(|| slug.clone());
    let entry_path = parsed.entry_path.clone().or_else(|| {
        let preferred = if parsed.servers.iter().any(|server| server == "hx") {
            Some("hx".to_string())
        } else if parsed.servers.iter().any(|server| server == "kp") {
            Some("kp".to_string())
        } else {
            parsed.servers.first().cloned()
        };
        preferred.map(|server| format!("/xem-phim/{slug}/tap-1-{server}-server/"))
    });
    let mut servers = parsed.servers.clone();
    let mut episodes: Vec<StpEpisode> = Vec::new();
    if let Some(entry_path) = entry_path {
        let expected_prefix = format!("/xem-phim/{slug}/tap-");
        if !entry_path.starts_with(&expected_prefix) {
            return Err(StpError::new(
                ErrorCode::ParseFailed,
                "episode",
                "show entry link has an unexpected path",
            ));
        }
        let episode_request = site_request(&format!("{base}{entry_path}"));
        let episode_response = send_with_retry(transport, &episode_request, retry)
            .await
            .map_err(|error| {
                StpError::new(
                    ErrorCode::Network,
                    "episode",
                    format!("episode page request failed: {error}"),
                )
            })?;
        if !episode_response.is_success() {
            return Err(StpError::new(
                ErrorCode::ShowFetchFailed,
                "episode",
                format!("episode page HTTP {}", episode_response.status),
            ));
        }
        let page = parse::parse_episode_page(&episode_response.body_text(), &slug)?;
        for server in page.servers {
            if !servers.contains(&server) {
                servers.push(server);
            }
        }
        let has_hx = servers.iter().any(|server| server == "hx");
        let has_kp = servers.iter().any(|server| server == "kp");
        for card in page.episodes {
            episodes.push(StpEpisode {
                ep: card.ep,
                label: card.label,
                servers: servers.clone(),
                has_hx,
                has_kp,
            });
        }
    }
    Ok(StpShowDetail {
        slug: slug.clone(),
        title,
        url: Some(format!("/xem-phim/{slug}/")),
        poster: parsed.poster,
        current_ep: parsed.current_ep,
        servers,
        episodes,
    })
}

// ---------------------------------------------------------------------------
// Sitemap catalog
// ---------------------------------------------------------------------------

async fn fetch_sitemap_attempt<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    base: &str,
) -> Result<Vec<StpShowSummary>, (StpError, bool)> {
    let url = format!("{base}{SITEMAP_PATH}");
    let request = HttpRequest::get(url)
        .header("Accept", SITEMAP_ACCEPT)
        .header("Accept-Encoding", "gzip");
    let response = match send_with_retry(transport, &request, retry).await {
        Ok(response) => response,
        Err(error) => {
            return Err((
                StpError::new(
                    ErrorCode::Network,
                    "list",
                    format!("sitemap request failed: {error}"),
                ),
                true,
            ));
        }
    };
    if !response.is_success() {
        let status = response.status;
        let rediscover = status == 403 || status == 429 || (500..600).contains(&status);
        return Err((
            StpError::new(
                ErrorCode::ListFailed,
                "list",
                format!("sitemap HTTP {status}"),
            ),
            rediscover,
        ));
    }
    if response.body.len() > MAX_SITEMAP_COMPRESSED_BYTES {
        return Err((
            StpError::new(
                ErrorCode::ListFailed,
                "list",
                "sitemap compressed body exceeds size limit",
            ),
            false,
        ));
    }
    let encoding = response.header("content-encoding").map(str::to_string);
    let decoded = parse::decode_sitemap_body(
        &response.body,
        encoding.as_deref(),
        MAX_SITEMAP_DECOMPRESSED_BYTES,
    )
    .map_err(|error| (error, false))?;
    let xml = String::from_utf8(decoded).map_err(|_| {
        (
            StpError::new(ErrorCode::ListFailed, "list", "sitemap body is not utf-8"),
            true,
        )
    })?;
    if !xml.contains("<urlset") {
        return Err((
            StpError::new(
                ErrorCode::ListFailed,
                "list",
                "unexpected sitemap body (missing urlset)",
            ),
            true,
        ));
    }
    parse::parse_sitemap(&xml).map_err(|error| (error, false))
}

pub(crate) async fn list_shows_with<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
    base_override: Option<&str>,
) -> Result<Vec<StpShowSummary>, StpError> {
    let base = base_url::resolve_base_url_with(transport, retry, base_override, cache).await?;
    let has_override = base_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_some();
    match fetch_sitemap_attempt(transport, retry, &base).await {
        Ok(shows) => Ok(shows),
        Err((first_error, rediscover)) => {
            if rediscover && !has_override {
                log::warn!(
                    "[sieutamphim] sitemap request failed ({}); rediscovering base",
                    first_error
                );
                cache.clear();
                let new_base = base_url::discover_base_url(transport, retry, cache).await?;
                if new_base != base {
                    return fetch_sitemap_attempt(transport, retry, &new_base)
                        .await
                        .map_err(|(error, _)| error);
                }
            }
            Err(first_error)
        }
    }
}

// ---------------------------------------------------------------------------
// Incremental updates (sitemap lastmod > cursor)
// ---------------------------------------------------------------------------

/// Blank input means "no cursor" (baseline); a malformed cursor is rejected
/// before any network call.
fn normalize_modified_after(input: Option<&str>) -> Result<Option<String>, StpError> {
    let Some(value) = input.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if parse_iso8601_utc_seconds(value).is_none() {
        return Err(StpError::new(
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

fn lastmod_instant(value: Option<&str>) -> Option<i64> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(parse_iso8601_utc_seconds)
}

/// Max parseable `lastmod` instant across the whole sitemap (first on ties).
/// Falls back to the first non-empty raw value when nothing parses.
fn latest_modified_in_catalog(shows: &[StpShowSummary]) -> Option<String> {
    let mut best: Option<(i64, String)> = None;
    let mut fallback: Option<String> = None;
    for show in shows {
        let Some(value) = show
            .lastmod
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

pub(crate) async fn fetch_updates_with<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
    modified_after: Option<&str>,
    base_override: Option<&str>,
) -> Result<StpUpdatesPage, StpError> {
    let after = normalize_modified_after(modified_after)?;
    let after_instant = after.as_deref().and_then(parse_iso8601_utc_seconds);
    let mut shows = list_shows_with(transport, retry, cache, base_override).await?;
    let latest_modified = latest_modified_in_catalog(&shows);
    if let Some(after_instant) = after_instant {
        shows.retain(|show| {
            lastmod_instant(show.lastmod.as_deref()).is_some_and(|instant| instant > after_instant)
        });
    }
    // Chronological desc (stable): entries without lastmod last. The cursor
    // truncation in the frontend relies on this order.
    shows.sort_by(|left, right| {
        let left_instant = lastmod_instant(left.lastmod.as_deref()).unwrap_or(i64::MIN);
        let right_instant = lastmod_instant(right.lastmod.as_deref()).unwrap_or(i64::MIN);
        right_instant.cmp(&left_instant)
    });
    Ok(StpUpdatesPage {
        shows,
        latest_modified,
    })
}

// ---------------------------------------------------------------------------
// Search (AJAX live search + WP REST fallback)
// ---------------------------------------------------------------------------

fn search_error(detail: impl Into<String>) -> StpError {
    StpError::new(ErrorCode::SearchFailed, "search", detail)
}

fn search_request(url: String, base: &str) -> HttpRequest {
    HttpRequest::get(url)
        .header("Accept", SEARCH_ACCEPT)
        .header("Accept-Language", "vi-VN,vi;q=0.9,en;q=0.8")
        .header("Referer", format!("{base}/"))
}

async fn fetch_live_search<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    base: &str,
    query: &str,
) -> Result<Vec<StpShowSummary>, StpError> {
    let encoded = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("action", "stp_live_search")
        .append_pair("keyword", query)
        .finish();
    let url = format!("{base}{LIVE_SEARCH_PATH}?{encoded}");
    let request = search_request(url, base).header("X-Requested-With", "XMLHttpRequest");
    let response = send_with_retry(transport, &request, retry)
        .await
        .map_err(|error| {
            search_error(format!(
                "live search GET {} failed: {error}",
                client::short_url(&request.url)
            ))
        })?;
    if !response.is_success() {
        return Err(search_error(format!(
            "live search GET {} returned HTTP {}",
            client::short_url(&request.url),
            response.status
        )));
    }
    let results = parse::parse_live_search(&response.body_text())
        .map_err(|error| search_error(format!("live search parse failed: {}", error.detail)))?;
    Ok(results
        .into_iter()
        .map(|item| StpShowSummary {
            slug: item.slug,
            title: item.title,
            url: item.url,
            poster: item.thumb,
            lastmod: None,
        })
        .collect())
}

async fn fetch_wp_rest_search<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    base: &str,
    query: &str,
) -> Result<Vec<StpShowSummary>, StpError> {
    let encoded = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("search", query)
        .finish();
    let url = format!("{base}{WP_REST_SEARCH_PATH}?{encoded}");
    let request = search_request(url, base);
    let response = send_with_retry(transport, &request, retry)
        .await
        .map_err(|error| {
            search_error(format!(
                "wp search GET {} failed: {error}",
                client::short_url(&request.url)
            ))
        })?;
    if !response.is_success() {
        return Err(search_error(format!(
            "wp search GET {} returned HTTP {}",
            client::short_url(&request.url),
            response.status
        )));
    }
    parse::parse_wp_rest_search(&response.body_text())
        .map_err(|error| search_error(format!("wp search parse failed: {}", error.detail)))
}

/// Offline entry point for tests: blank queries never touch the network.
pub(crate) async fn search_shows_with<T: StpTransport>(
    transport: &T,
    retry: RetryPolicy,
    cache: &BaseUrlCache,
    query: &str,
    base_override: Option<&str>,
) -> Result<Vec<StpShowSummary>, StpError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let base = base_url::resolve_base_url_with(transport, retry, base_override, cache).await?;
    let primary = fetch_live_search(transport, retry, &base, trimmed).await;
    match primary {
        Ok(items) if !items.is_empty() => return Ok(items),
        Ok(_) => {
            log::info!("[sieutamphim] live search returned no results; trying wp-json fallback");
            match fetch_wp_rest_search(transport, retry, &base, trimmed).await {
                Ok(items) => Ok(items),
                // The primary endpoint answered cleanly with zero hits; a
                // fallback failure must not turn "no results" into an error.
                Err(error) => {
                    log::warn!(
                        "[sieutamphim] wp search fallback failed after empty live search: {error}"
                    );
                    Ok(Vec::new())
                }
            }
        }
        Err(primary_error) => {
            log::warn!(
                "[sieutamphim] live search failed ({}); trying wp-json fallback",
                primary_error
            );
            fetch_wp_rest_search(transport, retry, &base, trimmed)
                .await
                .map_err(|fallback_error| {
                    search_error(format!(
                        "live search failed: {}; wp search failed: {}",
                        primary_error.detail, fallback_error.detail
                    ))
                })
        }
    }
}
