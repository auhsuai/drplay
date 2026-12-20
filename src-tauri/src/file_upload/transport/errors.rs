//! Mapping from Drive's HTTP answers onto typed upload outcomes and errors.

use super::super::redact::sanitize_error_detail;
use super::super::types::{ChunkOutcome, UploadError, UploadResult};

/// reqwest errors can embed the full URL (including the session URI, which is
/// a credential of sorts). Only the classification and a short generic cause
/// surface. Duplicated from `file_download::describe_reqwest` because P1 must
/// not modify that module; both belong in one helper once it is split.
pub(super) fn describe_reqwest(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "request timed out".to_string()
    } else if err.is_connect() {
        "could not connect to Google Drive".to_string()
    } else if err.is_body() || err.is_decode() {
        "the upload stream was interrupted".to_string()
    } else if err.is_redirect() {
        "too many redirects".to_string()
    } else if err.is_builder() {
        "the upload request could not be built".to_string()
    } else {
        "a network error occurred".to_string()
    }
}

/// Turn a chunk/status response into [`ChunkOutcome`], or into the typed error
/// its status implies.
pub(super) async fn chunk_outcome(
    response: reqwest::Response,
    total: u64,
) -> Result<ChunkOutcome, UploadError> {
    let status = response.status().as_u16();
    match status {
        // `308 Resume Incomplete`: the session is alive. `Range` names the last
        // byte it holds; without one it holds nothing yet.
        308 => {
            let next_offset = response
                .headers()
                .get(reqwest::header::RANGE)
                .and_then(|value| value.to_str().ok())
                .and_then(parse_range_next_offset)
                .unwrap_or(0);
            Ok(ChunkOutcome::Incomplete { next_offset })
        }
        200 | 201 => {
            let body = response.text().await.unwrap_or_default();
            parse_upload_result(&body, total).map(|file| ChunkOutcome::Complete { file })
        }
        _ => Err(map_error_response(response).await),
    }
}

/// Parse the `File` resource Drive returns when an upload completes.
///
/// `size` arrives as a JSON *string* (int64) and may be absent when `fields` was
/// not honoured; falling back to the known total keeps the reported size honest
/// instead of inventing a zero. `id` is the only field the engine cannot work
/// without.
pub(super) fn parse_upload_result(body: &str, total: u64) -> Result<UploadResult, UploadError> {
    let value: serde_json::Value =
        serde_json::from_str(body).map_err(|e| UploadError::InvalidResponse {
            detail: format!("the finished upload did not return a file resource: {e}"),
        })?;
    let file_id = value["id"]
        .as_str()
        .ok_or_else(|| UploadError::InvalidResponse {
            detail: "the finished upload returned no file id".to_string(),
        })?
        .to_string();
    let size = value["size"]
        .as_u64()
        .or_else(|| value["size"].as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(total);
    Ok(UploadResult {
        file_id,
        name: value["name"].as_str().unwrap_or_default().to_string(),
        size,
        md5_checksum: value["md5Checksum"].as_str().map(|s| s.to_string()),
    })
}

/// `Range: bytes=0-42` → `43` (the byte the server wants next). A malformed
/// value is `None`, and the caller treats that as "nothing received yet".
pub fn parse_range_next_offset(value: &str) -> Option<u64> {
    let rest = value.trim();
    let rest = rest
        .strip_prefix("bytes=")
        .or_else(|| rest.strip_prefix("bytes "))?;
    // Tolerate the `bytes=0-42/100` shape some proxies emit.
    let range = rest.split('/').next()?;
    let (_, end) = range.split_once('-')?;
    end.trim().parse::<u64>().ok().map(|end| end + 1)
}

/// Map a non-2xx response onto a typed error, reading the (small) Drive error
/// body for the reason and for the rate-limit classification.
pub(super) async fn map_error_response(response: reqwest::Response) -> UploadError {
    map_error_response_with(response, true).await
}

/// Same mapping, with `gone_is_session_expired` false for non-session calls
/// (`files.list`, `DELETE`): a 404 there means "file not found", never "the
/// resumable session expired".
pub(super) async fn map_error_response_with(
    response: reqwest::Response,
    gone_is_session_expired: bool,
) -> UploadError {
    let status = response.status().as_u16();
    let retry_after_secs = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_retry_after_secs);
    // A Drive error body is a short JSON object, never a file body.
    let body = response.text().await.unwrap_or_default();
    let detail = if body.trim().is_empty() {
        None
    } else {
        Some(sanitize_error_detail(&body))
    };

    match status {
        404 | 410 if gone_is_session_expired => UploadError::SessionExpired,
        401 => UploadError::Auth { detail },
        // 403 with a Drive usage-limit reason is a rate limit wearing a
        // permission status; anything else is a real refusal.
        403 if body.contains("rateLimitExceeded") || body.contains("userRateLimitExceeded") => {
            UploadError::RateLimited { retry_after_secs }
        }
        429 => UploadError::RateLimited { retry_after_secs },
        _ => UploadError::Server { status, detail },
    }
}

/// `Retry-After` header value (numeric seconds only; HTTP-dates are ignored
/// rather than misread).
fn parse_retry_after_secs(value: &str) -> Option<u64> {
    value.trim().parse().ok()
}
