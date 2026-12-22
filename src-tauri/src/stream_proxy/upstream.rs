//! Upstream half of the localhost stream proxy: URL construction, manual
//! redirect following (Authorization sent only to the configured base
//! origin, non-https hops refused) and retry/backoff on retryable upstream
//! statuses.

use std::time::Duration;

use rand::Rng;

use super::types::{ProxyContext, RetryPolicy};
use crate::drive_resource_key::DRIVE_RESOURCE_KEYS_HEADER;

/// Redirect hops we are willing to follow manually before giving up (502).
const MAX_REDIRECTS: usize = 5;
/// Retries after the initial attempt for a retryable status (3 requests max).
const MAX_STATUS_RETRIES: usize = 2;
/// Jitter span added to each base backoff: ±20% (so 1s → 0.8..1.2s).
const JITTER_PER_MILLE: u64 = 200;
/// Statuses whose numeric `Retry-After` header is honored (capped at the
/// policy ceiling): rate-limit and service-unavailable.
const RETRY_AFTER_STATUSES: [u16; 2] = [429, 503];

/// The upstream URL carries only the file id and `alt=media`: a link-shared
/// file's resourceKey travels on `X-Goog-Drive-Resource-Keys` (see
/// `fetch_upstream`), never as a query parameter.
pub(super) fn build_upstream_url(base_url: &str, file_id: &str) -> Result<url::Url, (u16, String)> {
    url::Url::parse(&format!("{base_url}/drive/v3/files/{file_id}?alt=media"))
        .map_err(|e| (400u16, format!("failed to build upstream URL: {e}")))
}

/// Drive file ids are `[A-Za-z0-9_-]{1,128}`; rejecting anything else keeps
/// hostile strings out of the upstream URL without needing percent-encoding.
/// The 128-byte ceiling matches `thumbnail::validate_file_id` and keeps a local
/// caller from making the proxy build (and send) an unbounded upstream path.
pub(super) fn is_valid_file_id(file_id: &str) -> bool {
    !file_id.is_empty()
        && file_id.len() <= 128
        && file_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Strips the query string from every `http(s)://…` URL in a message so a
/// signed upstream URL (its query carries credential-like params such as
/// Drive's `Signature`/`Expires`) can never reach the log or a response body.
/// Each URL keeps its scheme, authority and path; its query becomes
/// `?<redacted>`. Text without a URL passes through unchanged.
pub(super) fn redact_urls(message: String) -> String {
    let mut out = String::with_capacity(message.len());
    let mut rest = message.as_str();
    while let Some((index, scheme)) = ["https://", "http://"]
        .iter()
        .filter_map(|scheme| rest.find(scheme).map(|index| (index, *scheme)))
        .min_by_key(|(index, _)| *index)
    {
        out.push_str(&rest[..index]);
        // The URL ends at whitespace or ')': reqwest wraps it as
        // "error sending request for url (https://…)".
        let tail = &rest[index + scheme.len()..];
        let end = tail.find(|c: char| c.is_whitespace() || c == ')').unwrap_or(tail.len());
        out.push_str(scheme);
        let url = &tail[..end];
        match url.find('?') {
            Some(query_start) => {
                out.push_str(&url[..query_start]);
                out.push_str("?<redacted>");
            }
            None => out.push_str(url),
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

pub(super) async fn fetch_upstream(
    context: &ProxyContext,
    mut url: url::Url,
    token: Option<&str>,
    range: Option<&str>,
    resource_key_header: Option<&str>,
) -> Result<UpstreamResponse, (u16, String)> {
    // The first URL is built from the configured Drive base URL: its origin is
    // the only origin ever trusted with the Authorization header (see
    // plan_redirect_hop; reqwest auto-follow is disabled on purpose).
    let base = url.clone();
    // Redirect hops actually followed: reported to the timing line so a slow
    // first byte caused by a Drive 302 chain is visible, not guessed at.
    let mut hops = 0usize;
    for _ in 0..MAX_REDIRECTS {
        let plan = plan_redirect_hop(&base, &url).map_err(|refusal| (502u16, refusal))?;
        // Retry a retryable status up to MAX_STATUS_RETRIES times, reusing the
        // exact URL/token/Range; retries do not consume the redirect budget.
        // Nothing has been mirrored to the client yet here, so re-requesting
        // cannot corrupt a partial body.
        let mut attempt = 0usize;
        let sent = loop {
            let mut request = context.client.get(url.clone());
            if let (Some(token), HopPlan::WithCredentials) = (token, plan) {
                request = request.header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"));
            }
            if let (Some(value), HopPlan::WithCredentials) = (resource_key_header, plan) {
                request = request.header(DRIVE_RESOURCE_KEYS_HEADER, value);
            }
            if let Some(range) = range {
                request = request.header(reqwest::header::RANGE, range);
            }
            let sent = match tokio::time::timeout(context.headers_timeout, request.send()).await {
                Err(_elapsed) => return Err((504, format!("upstream did not respond within {:?}", context.headers_timeout))),
                Ok(Err(send_error)) => {
                    return Err((502, redact_urls(format!("upstream request failed: {send_error}"))))
                }
                Ok(Ok(sent)) => sent,
            };
            if !is_retryable_status(sent.status()) || attempt >= MAX_STATUS_RETRIES {
                // Final attempt (or a non-retryable status): pass the response
                // through; the sink sees exactly this status, once.
                break sent;
            }
            let status = sent.status().as_u16();
            // Bounded ±20% jitter so retries do not land in lockstep.
            let jitter_permille: u64 = rand::thread_rng().gen_range(0..=1000);
            let delay = retry_delay(
                context.retry,
                attempt,
                status,
                parse_retry_after(sent.headers()),
                jitter_permille,
            );
            log::warn!(
                "[stream-proxy] upstream returned {status} — retrying in {delay:?} (retry {}/{MAX_STATUS_RETRIES})",
                attempt + 1
            );
            tokio::time::sleep(delay).await;
            attempt += 1;
        };
        if sent.status().is_redirection() {
            let location = sent.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok())
                .ok_or_else(|| (502u16, "upstream redirect without Location header".to_string()))?;
            let target = url.join(location)
                .map_err(|e| (502u16, format!("upstream redirect has invalid Location: {e}")))?;
            if let Err(refusal) = plan_redirect_hop(&base, &target) {
                log::warn!("[stream-proxy] {refusal}");
                return Err((502, refusal));
            }
            url = target;
            hops += 1;
            continue;
        }
        return Ok(UpstreamResponse { response: sent, hops });
    }
    Err((502, format!("upstream exceeded {MAX_REDIRECTS} redirects")))
}

/// The upstream response plus how many redirect hops were followed to reach
/// it. Returned as a struct (not a bare tuple) so call sites read
/// `upstream.response` / `upstream.hops` instead of positional `.0`/`.1`.
pub(super) struct UpstreamResponse {
    pub(super) response: reqwest::Response,
    /// Redirect hops followed for this request (0 = Drive answered directly).
    pub(super) hops: usize,
}

/// What to do with the URL of the next upstream request.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum HopPlan {
    /// Same origin as the configured base URL: resend the Bearer token.
    WithCredentials,
    /// Another origin (e.g. the signed `*.googleusercontent.com` URL a Drive
    /// redirect points at): follow it, but never send credentials.
    WithoutCredentials,
}

/// Decide how to treat one request URL relative to the base URL. Security
/// contract: the Bearer token only ever goes to the exact origin the base URL
/// was configured with (scheme+host+port — strictly narrower than reqwest's
/// auto-follow, which strips on host/scheme change only), and a non-https hop
/// is refused outright unless it is a plain-http test/dev base redirecting
/// within its own host (production base is https, so non-https is always
/// refused there).
pub(crate) fn plan_redirect_hop(base: &url::Url, target: &url::Url) -> Result<HopPlan, String> {
    if target.scheme() != "https" {
        let same_host = target.host_str() == base.host_str();
        if base.scheme() == "https" || !same_host {
            return Err(format!(
                "refusing non-https redirect hop to {}://{}",
                target.scheme(),
                target.host_str().unwrap_or("<no host>")
            ));
        }
    }
    if target.origin() == base.origin() {
        Ok(HopPlan::WithCredentials)
    } else {
        Ok(HopPlan::WithoutCredentials)
    }
}

/// Numeric `Retry-After` (delta-seconds) from upstream response headers.
/// Non-numeric values (e.g. HTTP-date) yield `None` so the caller falls back
/// to its own bounded backoff.
pub(super) fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let value = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    let seconds: u64 = value.trim().parse().ok()?;
    Some(Duration::from_secs(seconds))
}

/// Delay before retry `attempt` (0-based): a numeric `Retry-After` capped at
/// the policy ceiling for 429/503, otherwise the base backoff scaled by a
/// bounded ±20% jitter (`jitter_permille` ∈ 0..=1000; 500 = no shift).
pub(super) fn retry_delay(
    policy: RetryPolicy,
    attempt: usize,
    status: u16,
    retry_after: Option<Duration>,
    jitter_permille: u64,
) -> Duration {
    if RETRY_AFTER_STATUSES.contains(&status) {
        if let Some(after) = retry_after {
            return after.min(policy.retry_after_cap);
        }
    }
    let base = policy.backoffs[attempt.min(policy.backoffs.len() - 1)];
    let jitter = jitter_permille.min(1000);
    let factor_permille = (1000 - JITTER_PER_MILLE) + (2 * JITTER_PER_MILLE * jitter) / 1000;
    let millis = (base.as_millis() as u64).saturating_mul(factor_permille) / 1000;
    Duration::from_millis(millis)
}

/// Statuses worth re-requesting: 429 (Google documents exponential backoff)
/// and the 5xx family. 403 is deliberately absent — permanent denials must
/// not be retried (the frontend still classifies a 403 end-file as a retryable
/// network failure, so Drive quota 403 surfaces retry instead of broken).
fn is_retryable_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 429 | 500 | 502 | 503 | 504)
}
