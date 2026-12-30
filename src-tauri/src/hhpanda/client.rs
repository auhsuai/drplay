//! Thin HTTP transport for the HHPanda resolver.
//!
//! The resolver talks to the network through the [`HhpandaTransport`] trait so
//! offline tests can drive the full pipeline with a mock server. The real
//! transport wraps `reqwest` with bounded connect/read timeouts and retries
//! only idempotent GET requests on transient failures (5xx, 429, timeout,
//! connect), at most twice with exponential backoff.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use super::error::{ErrorCode, HhpandaError};

pub(crate) const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_REDIRECTS: usize = 5;

const RETRY_MAX: u32 = 2;
const RETRY_BASE_DELAY_MS: u64 = 300;

#[derive(Debug, Clone)]
pub(crate) struct HttpRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}

impl HttpRequest {
    pub(crate) fn get(url: impl Into<String>) -> Self {
        Self {
            method: "GET",
            url: url.into(),
            headers: Vec::new(),
            body: None,
        }
    }

    pub(crate) fn post(url: impl Into<String>) -> Self {
        Self {
            method: "POST",
            url: url.into(),
            headers: Vec::new(),
            body: None,
        }
    }

    pub(crate) fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_string(), value.into()));
        self
    }

    pub(crate) fn body(mut self, body: Vec<u8>) -> Self {
        self.body = Some(body);
        self
    }

    #[cfg(test)]
    pub(crate) fn header_value(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

#[derive(Debug, Clone)]
pub(crate) struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
    pub headers: Vec<(String, String)>,
}

impl HttpResponse {
    pub(crate) fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn is_retryable_status(&self) -> bool {
        self.status == 429 || (500..600).contains(&self.status)
    }

    pub(crate) fn body_text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TransportErrorKind {
    Connect,
    Timeout,
    Other,
}

#[derive(Debug, Clone)]
pub(crate) struct TransportError {
    pub kind: TransportErrorKind,
    pub detail: String,
    pub class: &'static str,
}

impl TransportError {
    pub(crate) fn new(kind: TransportErrorKind, detail: impl Into<String>) -> Self {
        let class = match kind {
            TransportErrorKind::Timeout => "timeout",
            TransportErrorKind::Connect => "connect",
            TransportErrorKind::Other => "unknown",
        };
        Self {
            kind,
            detail: crate::log_redaction::redact_text(&detail.into()),
            class,
        }
    }

    pub(crate) fn with_class(mut self, class: &'static str) -> Self {
        self.class = class;
        self
    }

    pub(crate) fn class(&self) -> &'static str {
        self.class
    }

    fn is_retryable(&self) -> bool {
        matches!(
            self.kind,
            TransportErrorKind::Connect | TransportErrorKind::Timeout
        )
    }
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.kind {
            TransportErrorKind::Connect => write!(f, "connect error: {}", self.detail),
            TransportErrorKind::Timeout => write!(f, "timeout: {}", self.detail),
            TransportErrorKind::Other => write!(f, "request error: {}", self.detail),
        }
    }
}

pub(crate) trait HhpandaTransport: Send + Sync {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>>;
}

pub(crate) struct ReqwestTransport {
    client: reqwest::Client,
}

impl ReqwestTransport {
    pub(crate) fn new() -> Result<Self, HhpandaError> {
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
            .build()
            .map_err(|error| {
                HhpandaError::new(ErrorCode::Network, "client_init", error.to_string())
            })?;
        Ok(Self { client })
    }
}

impl HhpandaTransport for ReqwestTransport {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>> {
        Box::pin(async move {
            let method = match req.method {
                "GET" => reqwest::Method::GET,
                "POST" => reqwest::Method::POST,
                other => {
                    return Err(TransportError::new(
                        TransportErrorKind::Other,
                        format!("unsupported method {other}"),
                    ));
                }
            };
            let mut builder = self.client.request(method, &req.url);
            for (name, value) in &req.headers {
                builder = builder.header(name, value);
            }
            if let Some(body) = req.body {
                builder = builder.body(body);
            }
            let response = builder.send().await.map_err(classify_reqwest_error)?;
            let status = response.status().as_u16();
            let headers = response
                .headers()
                .iter()
                .filter_map(|(name, value)| {
                    value
                        .to_str()
                        .ok()
                        .map(|text| (name.as_str().to_string(), text.to_string()))
                })
                .collect();
            let body = response.bytes().await.map_err(classify_reqwest_error)?;
            Ok(HttpResponse {
                status,
                body: body.to_vec(),
                headers,
            })
        })
    }
}

fn classify_reqwest_error(error: reqwest::Error) -> TransportError {
    let kind = if error.is_timeout() {
        TransportErrorKind::Timeout
    } else if error.is_connect() {
        TransportErrorKind::Connect
    } else {
        TransportErrorKind::Other
    };
    let class = crate::log_redaction::reqwest_error_class(&error);
    let detail = crate::log_redaction::sanitized_reqwest_error(error);
    TransportError::new(kind, detail).with_class(class)
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct RetryPolicy {
    pub max_retries: u32,
    pub base_delay: Duration,
}

impl RetryPolicy {
    pub(crate) const PRODUCTION: Self = Self {
        max_retries: RETRY_MAX,
        base_delay: Duration::from_millis(RETRY_BASE_DELAY_MS),
    };

    #[cfg(test)]
    pub(crate) const NO_DELAY: Self = Self {
        max_retries: RETRY_MAX,
        base_delay: Duration::ZERO,
    };
}

/// Sends a request, retrying transient failures only for idempotent GETs.
/// POSTs (live search, playback handshake) are attempted exactly once.
pub(crate) async fn send_with_retry<T: HhpandaTransport>(
    transport: &T,
    req: &HttpRequest,
    retry: RetryPolicy,
) -> Result<HttpResponse, TransportError> {
    let retry_allowed = req.method == "GET";
    let mut attempt: u32 = 0;
    loop {
        match transport.send(req.clone()).await {
            Ok(response) => {
                if retry_allowed && response.is_retryable_status() && attempt < retry.max_retries {
                    let class = if response.status == 429 {
                        "rate-limited"
                    } else {
                        "http-status"
                    };
                    log::warn!(
                        "[{}] {} HTTP {} ({class}) retry {}/{}",
                        short_url(&req.url),
                        operation_for_url(&req.url),
                        response.status,
                        attempt + 1,
                        retry.max_retries
                    );
                    sleep_backoff(retry.base_delay, attempt).await;
                    attempt += 1;
                    continue;
                }
                return Ok(response);
            }
            Err(error) => {
                if retry_allowed && error.is_retryable() && attempt < retry.max_retries {
                    log::warn!(
                        "[{}] {} failed ({}) retry {}/{}: {}",
                        short_url(&req.url),
                        operation_for_url(&req.url),
                        error.class(),
                        attempt + 1,
                        retry.max_retries,
                        error
                    );
                    sleep_backoff(retry.base_delay, attempt).await;
                    attempt += 1;
                    continue;
                }
                return Err(error);
            }
        }
    }
}

async fn sleep_backoff(base: Duration, attempt: u32) {
    let delay = base.saturating_mul(1u32 << attempt.min(4));
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
}

/// Log-safe URL form: source alias for known sources, `<redacted-url>` for any
/// other external URL, internal dev URLs unchanged. Never carries host/path.
pub(crate) fn short_url(url: &str) -> String {
    crate::log_redaction::redact_url(url)
}

/// Coarse operation label derived from the request URL (never logged raw).
pub(crate) fn operation_for_url(url: &str) -> &'static str {
    let lower = url.to_ascii_lowercase();
    let path = url::Url::parse(url)
        .map(|parsed| parsed.path().to_ascii_lowercase())
        .unwrap_or_default();
    if path.contains("/player/") || path.contains("/embed") {
        return "playback";
    }
    if path.contains("admin-ajax") || path.contains("wp-json") {
        if lower.contains("search=") {
            return "search";
        }
        if lower.contains("modified_after") || lower.contains("orderby=") {
            return "sync";
        }
        return "list";
    }
    if path.is_empty() || path == "/" {
        return "fetch-home";
    }
    "detail"
}
