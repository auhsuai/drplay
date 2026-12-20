use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::future::BoxFuture;
use futures_util::{Stream, StreamExt};

use crate::drive_resource_key::DRIVE_RESOURCE_KEYS_HEADER;
use crate::stream_proxy::{plan_redirect_hop, HopPlan};

use super::resume::parse_retry_after_secs;
use super::types::{
    FileDownloadError, FileDownloadProgress, HEADER_TIMEOUT, MAX_ERROR_DETAIL_CHARS,
    MAX_REDIRECTS, PROGRESS_MIN_INTERVAL, PROGRESS_PERCENT_STEP,
};

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/// One download request to the transport: the URL, the current token, and
/// the resume headers (only set when resuming from a non-empty `.part`).
#[derive(Debug, Clone)]
pub struct FetchRequest {
    pub url: String,
    pub token: String,
    pub range_start: Option<u64>,
    /// A single validator for `If-Range`: ETag preferred, Last-Modified
    /// otherwise. `None` when resuming without a known validator.
    pub if_range: Option<String>,
    /// Pre-built `X-Goog-Drive-Resource-Keys` value (`fileId/resourceKey`),
    /// sent only to the start URL's origin (same policy as the Bearer token).
    pub resource_key_header: Option<String>,
}

/// What the transport hands back. `stream` is `Some` only for 200/206;
/// other statuses carry a short `error_detail` instead (the transport reads
/// the small error body itself so the core never has to).
///
/// No `Debug` derive on purpose: the boxed byte stream has none, and a
/// manual impl would add noise for no diagnostic value.
pub struct FetchedFile {
    pub status: u16,
    /// Full file size: `Content-Length` on a 200, the total in
    /// `Content-Range` on a 206.
    pub total: Option<u64>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub content_range_start: Option<u64>,
    /// `true` when the body names a Drive usage-limit reason (or the
    /// status is 429): the failure is a rate limit, not a permission error.
    pub rate_limited: bool,
    /// Parsed `Retry-After` seconds, when the server sent one.
    pub retry_after_secs: Option<u64>,
    pub error_detail: Option<String>,
    pub stream: Option<BoxByteStream>,
}

/// Boxed byte stream; boxed so [`FetchedFile`] is nameable in tests and in
/// the download core without leaking the concrete reqwest type.
pub type BoxByteStream =
    std::pin::Pin<Box<dyn Stream<Item = Result<Bytes, FileDownloadError>> + Send + 'static>>;

/// Injected network boundary. One method: open the download URL and hand
/// back its headers + body. Implementations must follow redirects manually
/// and attach `Authorization` only to the origin of the URL they were given
/// (`plan_redirect_hop` is the shared policy), and must map 404/410 to a
/// `FileMissing`-shaped response (status 404/410, no stream), never panic.
pub trait FileTransport: Send + Sync {
    fn fetch<'a>(
        &'a self,
        req: &'a FetchRequest,
    ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>>;
}

/// Something that can mint a fresh access token. Production reuses the OS
/// vault + `auth.rs` path the stream proxy uses; tests inject a fixed token.
pub trait TokenRefresher: Send + Sync {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, FileDownloadError>>;
}

/// Production token refresher: reads the refresh token from the OS vault and
/// mints through `auth::refresh_google_token`, persisting a rotation
/// best-effort (a failed persist must not fail a mint that already worked).
pub struct ProductionTokenRefresher;

impl TokenRefresher for ProductionTokenRefresher {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, FileDownloadError>> {
        Box::pin(async move {
            let stored =
                tauri::async_runtime::spawn_blocking(crate::token_store::get_refresh_token)
                    .await
                    .map_err(|e| FileDownloadError::AuthRefresh {
                        detail: format!("reading the stored sign-in failed: {e}"),
                    })?
                    .map_err(|e| FileDownloadError::AuthRefresh { detail: e })?;
            let refresh_token = stored.ok_or(FileDownloadError::Unauthorized)?;
            let payload = crate::auth::refresh_google_token(refresh_token)
                .await
                .map_err(|e| FileDownloadError::AuthRefresh { detail: e })?;
            let access = payload["access_token"]
                .as_str()
                .ok_or(FileDownloadError::Unauthorized)?
                .to_string();
            if let Some(rotated) = payload["refresh_token"].as_str() {
                let rotated = rotated.to_string();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    crate::token_store::set_refresh_token(rotated)
                })
                .await;
            }
            Ok(access)
        })
    }
}

/// Real transport: `reqwest` over rustls (already in the graph), redirects
/// followed manually so the Bearer token goes only to the start URL's origin.
pub struct HttpFileTransport {
    client: reqwest::Client,
    pub(super) header_timeout: Duration,
}

impl HttpFileTransport {
    pub fn new() -> Result<Self, FileDownloadError> {
        Self::with_header_timeout(HEADER_TIMEOUT)
    }

    /// Same transport with an explicit header deadline. No production caller
    /// yet: it exists so the deadline is testable without a 15 s test.
    pub(crate) fn with_header_timeout(header_timeout: Duration) -> Result<Self, FileDownloadError> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            // Covers name resolution + TCP + TLS. The per-request deadline in
            // `fetch` covers the server's answer on top; both are needed
            // because a connect that hangs never reaches the request timer.
            .connect_timeout(HEADER_TIMEOUT)
            .build()
            .map_err(|e| FileDownloadError::Network {
                detail: describe_reqwest(&e),
            })?;
        Ok(Self {
            client,
            header_timeout,
        })
    }
}

impl FileTransport for HttpFileTransport {
    fn fetch<'a>(
        &'a self,
        req: &'a FetchRequest,
    ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
        Box::pin(async move {
            // Parsed once: this URL's origin is the only one ever trusted with
            // the Bearer token (see `plan_redirect_hop`). The client does not
            // auto-follow redirects, so every hop is planned here.
            let base = url::Url::parse(&req.url).map_err(|_| FileDownloadError::Network {
                detail: "the download URL is invalid".to_string(),
            })?;
            let mut current = base.clone();
            let mut hops = 0u32;
            loop {
                let plan = plan_redirect_hop(&base, &current)
                    .map_err(|refusal| FileDownloadError::Network { detail: refusal })?;
                let mut builder = self.client.get(current.clone());
                if plan == HopPlan::WithCredentials {
                    builder = builder.header("Authorization", format!("Bearer {}", req.token));
                    if let Some(value) = &req.resource_key_header {
                        builder = builder.header(DRIVE_RESOURCE_KEYS_HEADER, value);
                    }
                }
                if let Some(start) = req.range_start {
                    builder = builder.header("Range", format!("bytes={start}-"));
                    if let Some(validator) = &req.if_range {
                        builder = builder.header("If-Range", validator.clone());
                    }
                }
                // Only the wait for headers is bounded here: a body that is
                // slow but alive is `IDLE_TIMEOUT`'s job, so a multi-GB file
                // is never cut for being large. `IdleTimeout` is retryable,
                // which lets the attempt loop back off and re-read the cancel
                // flag, so a mute peer cannot wedge the id or the socket.
                let response = match tokio::time::timeout(self.header_timeout, builder.send()).await
                {
                    Err(_elapsed) => return Err(FileDownloadError::IdleTimeout),
                    Ok(Err(e)) => {
                        return Err(FileDownloadError::Network {
                            detail: describe_reqwest(&e),
                        })
                    }
                    Ok(Ok(response)) => response,
                };

                let status = response.status();
                // Manual redirect: resolve (possibly relative) Location
                // against the current URL, then check the hop against the
                // start URL before following it. A cross-origin target (the
                // signed host Drive redirects to) is followed WITHOUT the
                // token; a non-https target is refused.
                if status.is_redirection() {
                    if hops >= MAX_REDIRECTS {
                        return Err(FileDownloadError::Network {
                            detail: "too many redirects".to_string(),
                        });
                    }
                    let Some(location) = response
                        .headers()
                        .get(reqwest::header::LOCATION)
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.to_string())
                    else {
                        // A redirect with no `Location` header: the body was
                        // never read, so there is no server reason to quote.
                        return Err(FileDownloadError::HttpStatus {
                            status: status.as_u16(),
                            detail: None,
                        });
                    };
                    let target =
                        current
                            .join(&location)
                            .map_err(|_| FileDownloadError::Network {
                                detail: "the download redirect is invalid".to_string(),
                            })?;
                    if let Err(refusal) = plan_redirect_hop(&base, &target) {
                        return Err(FileDownloadError::Network { detail: refusal });
                    }
                    current = target;
                    hops += 1;
                    continue;
                }
                return Ok(response_to_fetched(response).await);
            }
        })
    }
}

/// reqwest errors can embed the full URL (including a signed redirect query
/// string). Only the classification and a short generic cause surface.
fn describe_reqwest(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "request timed out".to_string()
    } else if err.is_connect() {
        "could not connect to Google Drive".to_string()
    } else if err.is_body() || err.is_decode() {
        "the download stream was interrupted".to_string()
    } else if err.is_redirect() {
        "too many redirects".to_string()
    } else if err.is_builder() {
        "the download request could not be built".to_string()
    } else {
        "a network error occurred".to_string()
    }
}

async fn response_to_fetched(response: reqwest::Response) -> FetchedFile {
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let etag = headers
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let last_modified = headers
        .get(reqwest::header::LAST_MODIFIED)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let (total, content_range_start) = match headers
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
    {
        Some(range) => {
            // `bytes 123-456/789`: total is after the slash, start after the
            // space. A malformed value degrades to "unknown", never panics.
            let (start, total) = range
                .strip_prefix("bytes ")
                .and_then(|rest| rest.split_once('/'))
                .map(|(range_part, total_part)| {
                    (
                        range_part
                            .split_once('-')
                            .and_then(|(s, _)| s.trim().parse().ok()),
                        total_part.trim().parse().ok(),
                    )
                })
                .unwrap_or((None, None));
            (total, start)
        }
        None => (response.content_length(), None),
    };

    if status == 200 || status == 206 {
        let stream = response.bytes_stream().map(|item| {
            item.map_err(|e| FileDownloadError::Network {
                detail: describe_reqwest(&e),
            })
        });
        return FetchedFile {
            status,
            total,
            etag,
            last_modified,
            content_range_start,
            rate_limited: false,
            retry_after_secs: None,
            error_detail: None,
            stream: Some(Box::pin(stream)),
        };
    }

    // Non-2xx: read the (small) error body for the rate-limit reason, then
    // truncate — a Drive error body is JSON, never a file body.
    let body = response.text().await.unwrap_or_default();
    // `None` when the body was empty: `Display` already spells out the status,
    // so quoting a synthetic "HTTP 403" here would only repeat it. The cut is
    // applied again in `sanitize_error_detail` because that is the boundary
    // where the text becomes a message, and this field is also read directly.
    let error_detail = if body.trim().is_empty() {
        None
    } else {
        Some(body.chars().take(MAX_ERROR_DETAIL_CHARS).collect())
    };
    let rate_limited = status == 429
        || body.contains("rateLimitExceeded")
        || body.contains("userRateLimitExceeded");
    let retry_after_secs = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_retry_after_secs);
    FetchedFile {
        status,
        total,
        etag,
        last_modified,
        content_range_start,
        rate_limited,
        retry_after_secs,
        error_detail,
        stream: None,
    }
}

// ---------------------------------------------------------------------------
// Progress throttle + speed
// ---------------------------------------------------------------------------

/// Emits progress at most once per [`PROGRESS_MIN_INTERVAL`], or immediately
/// when the whole-percent counter advances. A fabricated percentage is never
/// emitted: when `total` is unknown only the time-based throttle applies.
pub(super) struct ProgressThrottle {
    last_emit: Instant,
    last_percent: Option<u64>,
    last_downloaded: u64,
    last_speed_at: Instant,
    speed_ewma: Option<f64>,
}

impl ProgressThrottle {
    pub(super) fn new() -> Self {
        Self {
            last_emit: Instant::now() - PROGRESS_MIN_INTERVAL,
            last_percent: None,
            last_downloaded: 0,
            last_speed_at: Instant::now(),
            speed_ewma: None,
        }
    }

    pub(super) fn percent_of(downloaded: u64, total: Option<u64>) -> Option<u64> {
        total
            .filter(|t| *t > 0)
            .map(|t| ((downloaded as u128 * 100) / (t as u128)).min(100) as u64)
    }

    /// EWMA of the transfer speed in bytes/second, updated from the bytes
    /// that arrived since the previous tick.
    fn speed(&mut self, downloaded: u64) -> Option<u64> {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_speed_at).as_secs_f64();
        if elapsed <= 0.0 {
            return self.speed_ewma.map(|s| s as u64);
        }
        let delta = downloaded.saturating_sub(self.last_downloaded);
        let instant = delta as f64 / elapsed;
        self.last_speed_at = now;
        self.last_downloaded = downloaded;
        let speed = match self.speed_ewma {
            Some(prev) => 0.7 * prev + 0.3 * instant,
            None => instant,
        };
        self.speed_ewma = Some(speed);
        Some(speed as u64)
    }

    pub(super) fn should_emit(
        &mut self,
        download_id: &str,
        downloaded: u64,
        total: Option<u64>,
        paused: bool,
    ) -> Option<FileDownloadProgress> {
        let percent = Self::percent_of(downloaded, total);
        let crossed_percent = match (percent, self.last_percent) {
            (Some(now), Some(prev)) => now >= prev + PROGRESS_PERCENT_STEP,
            (Some(_), None) => true,
            (None, _) => false,
        };
        let elapsed = self.last_emit.elapsed() >= PROGRESS_MIN_INTERVAL;
        if !crossed_percent && !elapsed {
            return None;
        }
        self.last_emit = Instant::now();
        self.last_percent = percent;
        let speed = self.speed(downloaded);
        Some(FileDownloadProgress::Downloading {
            download_id: download_id.to_string(),
            downloaded,
            total,
            percent: percent.map(|p| p as u8),
            speed_bytes_per_sec: speed,
            paused,
        })
    }

    pub(super) fn final_report(
        &mut self,
        download_id: &str,
        downloaded: u64,
        total: Option<u64>,
    ) -> FileDownloadProgress {
        self.last_emit = Instant::now();
        self.last_percent = Self::percent_of(downloaded, total);
        FileDownloadProgress::Downloading {
            download_id: download_id.to_string(),
            downloaded,
            total,
            percent: Self::percent_of(downloaded, total).map(|p| p as u8),
            speed_bytes_per_sec: self.speed(downloaded),
            paused: false,
        }
    }
}
