//! The network boundary: the `UploadTransport` trait, its real HTTP
//! implementation, and the mapping from Drive's answers onto typed errors.
//!
//! The trait deliberately has no retry logic of its own: retries, backoff and
//! cancellation all live in the engine, where they are testable without a
//! socket.

use bytes::Bytes;
use futures_util::future::BoxFuture;
use serde::Serialize;

use super::constants::{
    HEADER_UPLOAD_LENGTH, HEADER_UPLOAD_MIME, IDLE_TIMEOUT, UPLOAD_CONTENT_TYPE, UPLOAD_FIELDS,
    UPLOAD_URL,
};
use super::redact::sanitize_error_detail;
use super::types::{ByteRange, ChunkOutcome, UploadError, UploadRequest, UploadResult};

/// Injected network boundary: three calls, no policy.
///
/// Implementations must map protocol statuses onto [`UploadError`]:
/// `404`/`410` → [`UploadError::SessionExpired`], `401` → [`UploadError::Auth`],
/// `429` → [`UploadError::RateLimited`] (with `Retry-After` when present), `5xx`
/// → [`UploadError::Server`]. A `308` that carries no `Range` header maps to
/// `Incomplete { next_offset: 0 }` — that is what Google means by it.
pub trait UploadTransport: Send + Sync {
    /// Create a resumable session and return its URI (`Location` header).
    fn initiate<'a>(&'a self, req: &'a UploadRequest) -> BoxFuture<'a, Result<String, UploadError>>;

    /// Send one chunk starting exactly at `range.start`.
    fn put_chunk<'a>(
        &'a self,
        session_uri: &'a str,
        range: ByteRange,
        data: Bytes,
        token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>>;

    /// Ask a session how many bytes it already holds (`Content-Range:
    /// bytes */total`, no body). Needed when the server holds every byte but a
    /// `308` has not yet turned into the final `200`: only that answer carries
    /// the file id.
    fn query_status<'a>(
        &'a self,
        session_uri: &'a str,
        total: u64,
        token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>>;
}

/// Something that can mint a fresh access token. P1 ships the seam only; P2
/// implements it over the OS vault + `auth::refresh_google_token` (the same
/// path `file_download::ProductionTokenRefresher` uses).
pub trait UploadTokenSource: Send + Sync {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, UploadError>>;
}

/// Replace the token after a 401, at most once per upload.
pub(crate) async fn refresh_token(
    token_source: Option<&dyn UploadTokenSource>,
    current: &mut UploadRequest,
    already_refreshed: &mut bool,
) -> Result<(), UploadError> {
    if *already_refreshed {
        return Err(UploadError::Auth {
            detail: Some("the refreshed token was rejected".to_string()),
        });
    }
    let Some(source) = token_source else {
        return Err(UploadError::Auth {
            detail: Some("no token refresh source is wired up".to_string()),
        });
    };
    let fresh = source.refresh().await?;
    current.token = fresh;
    *already_refreshed = true;
    Ok(())
}

/// The `name` + `parents` metadata body of the session-creation request.
#[derive(Serialize)]
struct UploadMetadata<'a> {
    name: &'a str,
    parents: [&'a str; 1],
}

/// Real transport: `reqwest` over rustls (already in the graph).
pub struct HttpUploadTransport {
    client: reqwest::Client,
}

impl HttpUploadTransport {
    pub fn new() -> Result<Self, UploadError> {
        let client = reqwest::Client::builder()
            // A stalled socket, not a slow one: this resets on every successful
            // read, so it is the byte-level idle guard. The engine's per-call
            // guard sits far above it.
            .read_timeout(IDLE_TIMEOUT)
            .build()
            .map_err(|e| UploadError::Network {
                detail: describe_reqwest(&e),
            })?;
        Ok(Self { client })
    }
}

impl UploadTransport for HttpUploadTransport {
    fn initiate<'a>(&'a self, req: &'a UploadRequest) -> BoxFuture<'a, Result<String, UploadError>> {
        Box::pin(async move {
            let metadata = UploadMetadata {
                name: &req.file_name,
                parents: [&req.parent_id],
            };
            let body = serde_json::to_vec(&metadata).map_err(|e| UploadError::InvalidResponse {
                detail: format!("the upload metadata could not be encoded: {e}"),
            })?;
            let response = self
                .client
                .post(format!("{UPLOAD_URL}?uploadType=resumable&fields={UPLOAD_FIELDS}"))
                .header(
                    reqwest::header::AUTHORIZATION,
                    format!("Bearer {}", req.token),
                )
                .header(reqwest::header::CONTENT_TYPE, UPLOAD_CONTENT_TYPE)
                .header(HEADER_UPLOAD_LENGTH, req.total_size.to_string())
                .header(HEADER_UPLOAD_MIME, req.mime_type.clone())
                .body(body)
                .send()
                .await
                .map_err(|e| UploadError::Network {
                    detail: describe_reqwest(&e),
                })?;

            let status = response.status();
            if !status.is_success() {
                return Err(map_error_response(response).await);
            }
            response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(|value| value.to_string())
                .ok_or_else(|| UploadError::InvalidResponse {
                    detail: format!(
                        "the session creation answered HTTP {} without a Location header",
                        status.as_u16()
                    ),
                })
        })
    }

    fn put_chunk<'a>(
        &'a self,
        session_uri: &'a str,
        range: ByteRange,
        data: Bytes,
        token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>> {
        Box::pin(async move {
            let response = self
                .client
                .put(session_uri)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                // `Content-Length` is set by reqwest from the body: writing it
                // by hand could only disagree with the bytes we actually send.
                .header(reqwest::header::CONTENT_RANGE, range.content_range())
                .body(data)
                .send()
                .await
                .map_err(|e| UploadError::Network {
                    detail: describe_reqwest(&e),
                })?;
            chunk_outcome(response, range.total).await
        })
    }

    fn query_status<'a>(
        &'a self,
        session_uri: &'a str,
        total: u64,
        token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>> {
        Box::pin(async move {
            let response = self
                .client
                .put(session_uri)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .header(reqwest::header::CONTENT_RANGE, format!("bytes */{total}"))
                .body(Bytes::new())
                .send()
                .await
                .map_err(|e| UploadError::Network {
                    detail: describe_reqwest(&e),
                })?;
            chunk_outcome(response, total).await
        })
    }
}

/// reqwest errors can embed the full URL (including the session URI, which is
/// a credential of sorts). Only the classification and a short generic cause
/// surface. Duplicated from `file_download::describe_reqwest` because P1 must
/// not modify that module; both belong in one helper once it is split.
fn describe_reqwest(err: &reqwest::Error) -> String {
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
async fn chunk_outcome(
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
fn parse_upload_result(body: &str, total: u64) -> Result<UploadResult, UploadError> {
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
async fn map_error_response(response: reqwest::Response) -> UploadError {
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
        404 | 410 => UploadError::SessionExpired,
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
