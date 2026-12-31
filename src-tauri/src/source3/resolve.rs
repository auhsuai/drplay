//! Metadata fetch flows for Video source 3.
//!
//! `list_shows` reads the Worker-M curated list; `search_shows` queries
//! Upstream-KK first and falls back to Worker-M `/search` only when KK yields
//! nothing/fails. Every candidate is verified against the Worker-M detail
//! (non-empty allowed servers + matching title/origin title) and duplicates
//! are dropped before registration. No VM search, no sitemap.

use std::collections::HashSet;

use super::client::{
    send_with_retry, HttpRequest, HttpResponse, ReqwestTransport, RetryPolicy, Source3Transport,
};
use super::error::{ErrorCode, Source3Error};
use super::parse;
use super::types::{Source3ShowDetail, Source3ShowSummary};

const WORKER_BASE: &str = "https://movie1-api-worker.nguyengiaminh532.workers.dev";
const KK_BASE: &str = "https://phimapi.com";
const MAX_SEARCH_CANDIDATES: usize = 8;

fn query_pair(key: &str, value: &str) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer.append_pair(key, value);
    serializer.finish()
}

fn worker_detail_url(raw_slug: &str) -> String {
    format!("{WORKER_BASE}/movie-detail/{raw_slug}")
}

fn worker_movies_url() -> String {
    format!("{WORKER_BASE}/movies")
}

fn worker_search_url(query: &str) -> String {
    format!("{WORKER_BASE}/search?{}", query_pair("q", query))
}

fn kk_search_url(query: &str) -> String {
    format!(
        "{KK_BASE}/v1/api/tim-kiem?{}&page=1",
        query_pair("keyword", query)
    )
}

async fn get_json<T: Source3Transport>(
    transport: &T,
    url: String,
    operation: &'static str,
    retry: RetryPolicy,
) -> Result<HttpResponse, Source3Error> {
    let req = HttpRequest::get(url, operation);
    send_with_retry(transport, &req, retry)
        .await
        .map_err(|error| {
            Source3Error::new(
                ErrorCode::Network,
                operation,
                format!("request failed: {error}"),
            )
        })
}

fn summary_from_detail(detail: &Source3ShowDetail) -> Source3ShowSummary {
    Source3ShowSummary {
        raw_slug: detail.raw_slug.clone(),
        title: detail.title.clone(),
        origin_title: detail.origin_title.clone(),
        year: detail.year,
        episode_badge: detail.episode_current.clone(),
        lang_badge: detail.lang.clone(),
        poster_url: detail.poster_url.clone(),
    }
}

/// Production entry point for the curated Worker-M `/movies` list.
pub(crate) async fn list_shows() -> Result<Vec<Source3ShowSummary>, Source3Error> {
    let transport = ReqwestTransport::new()?;
    list_shows_with(&transport, RetryPolicy::PRODUCTION).await
}

pub(crate) async fn list_shows_with<T: Source3Transport>(
    transport: &T,
    retry: RetryPolicy,
) -> Result<Vec<Source3ShowSummary>, Source3Error> {
    let response = get_json(transport, worker_movies_url(), "list", retry).await?;
    if response.status != 200 {
        return Err(Source3Error::new(
            ErrorCode::ListFailed,
            "list",
            format!("list HTTP {}", response.status),
        ));
    }
    let body = response.body_text();
    parse::parse_worker_movies(&body).map_err(|error| {
        Source3Error::new(
            ErrorCode::ListFailed,
            "list_parse",
            format!("list payload error ({})", error.code.as_str()),
        )
    })
}

/// Production entry point for search.
pub(crate) async fn search_shows(query: &str) -> Result<Vec<Source3ShowSummary>, Source3Error> {
    let transport = ReqwestTransport::new()?;
    search_shows_with(&transport, query, RetryPolicy::PRODUCTION).await
}

async fn kk_search_candidates<T: Source3Transport>(
    transport: &T,
    query: &str,
    retry: RetryPolicy,
) -> Result<Vec<Source3ShowSummary>, Source3Error> {
    let response = get_json(transport, kk_search_url(query), "search-kk", retry).await?;
    if response.status != 200 {
        return Err(Source3Error::new(
            ErrorCode::SearchFailed,
            "search-kk",
            format!("search HTTP {}", response.status),
        ));
    }
    parse::parse_kk_search(&response.body_text()).map_err(|error| {
        Source3Error::new(
            ErrorCode::SearchFailed,
            "search-kk-parse",
            format!("search payload error ({})", error.code.as_str()),
        )
    })
}

async fn worker_search_candidates<T: Source3Transport>(
    transport: &T,
    query: &str,
    retry: RetryPolicy,
) -> Result<Vec<Source3ShowSummary>, Source3Error> {
    let response = get_json(transport, worker_search_url(query), "search-worker", retry).await?;
    // Worker-M returns 400 for a missing/empty `q` and 500 when no match is
    // found. Both mean "no fallback candidates", not a fatal search error.
    if response.status == 400 || (500..600).contains(&response.status) {
        return Ok(Vec::new());
    }
    if response.status != 200 {
        return Err(Source3Error::new(
            ErrorCode::SearchFailed,
            "search-worker",
            format!("fallback search HTTP {}", response.status),
        ));
    }
    parse::parse_worker_search(&response.body_text()).map_err(|error| {
        Source3Error::new(
            ErrorCode::SearchFailed,
            "search-worker-parse",
            format!("fallback payload error ({})", error.code.as_str()),
        )
    })
}

pub(crate) async fn search_shows_with<T: Source3Transport>(
    transport: &T,
    query: &str,
    retry: RetryPolicy,
) -> Result<Vec<Source3ShowSummary>, Source3Error> {
    let query = parse::validate_query(query)?;

    let kk_result = kk_search_candidates(transport, &query, retry).await;
    let candidates = match kk_result {
        Ok(items) if !items.is_empty() => items,
        Ok(_) => match worker_search_candidates(transport, &query, retry).await {
            Ok(items) => items,
            Err(error) => {
                log::warn!(
                    "[video-source-3] search-worker fallback failed: {}",
                    error.code.as_str()
                );
                Vec::new()
            }
        },
        Err(primary_error) => match worker_search_candidates(transport, &query, retry).await {
            Ok(items) => items,
            Err(_) => return Err(primary_error),
        },
    };

    let mut seen_candidates: HashSet<String> = HashSet::new();
    let mut seen_results: HashSet<String> = HashSet::new();
    let mut results: Vec<Source3ShowSummary> = Vec::new();
    let mut first_detail_error: Option<Source3Error> = None;

    for candidate in candidates.into_iter().take(MAX_SEARCH_CANDIDATES) {
        if !seen_candidates.insert(candidate.raw_slug.clone()) {
            continue;
        }
        let detail = match fetch_show_with(transport, &candidate.raw_slug, retry).await {
            Ok(detail) => detail,
            Err(error) => {
                log::debug!(
                    "[video-source-3] search detail skipped: {}",
                    error.code.as_str()
                );
                if first_detail_error.is_none() {
                    first_detail_error = Some(error);
                }
                continue;
            }
        };
        if detail.servers.is_empty() {
            continue;
        }
        if !parse::title_matches(&candidate, &detail) {
            log::debug!("[video-source-3] search title mismatch skipped");
            continue;
        }
        let summary = summary_from_detail(&detail);
        if seen_results.insert(summary.raw_slug.clone()) {
            results.push(summary);
        }
    }

    if results.is_empty() {
        if let Some(error) = first_detail_error {
            return Err(error);
        }
    }
    Ok(results)
}

/// Production entry point for show detail (raw slug looked up from registry).
pub(crate) async fn fetch_show(raw_slug: &str) -> Result<Source3ShowDetail, Source3Error> {
    let transport = ReqwestTransport::new()?;
    fetch_show_with(&transport, raw_slug, RetryPolicy::PRODUCTION).await
}

pub(crate) async fn fetch_show_with<T: Source3Transport>(
    transport: &T,
    raw_slug: &str,
    retry: RetryPolicy,
) -> Result<Source3ShowDetail, Source3Error> {
    let raw_slug = parse::validate_raw_slug(raw_slug).ok_or_else(|| {
        Source3Error::new(
            ErrorCode::InvalidInput,
            "show_id",
            "invalid show identifier",
        )
    })?;
    let response = get_json(transport, worker_detail_url(&raw_slug), "detail", retry).await?;
    if response.status != 200 {
        return Err(Source3Error::new(
            ErrorCode::ShowFetchFailed,
            "detail",
            format!("detail HTTP {}", response.status),
        ));
    }
    let mut detail = parse::parse_worker_detail(&response.body_text())?;
    // Keep the requested canonical slug as the registry identity even if the
    // Worker normalises the movie slug in its payload.
    detail.raw_slug = raw_slug;
    Ok(detail)
}
