//! HTTP transport for the Video source 3 metadata resolver.
//!
//! The resolver talks to the network through [`Source3Transport`] so offline
//! tests can drive the full pipeline with fixtures. The real transport wraps
//! `reqwest` with bounded connect/request timeouts, at most five redirects,
//! and a response-size cap. GETs retry only transient failures (5xx, 429,
//! connect, timeout), at most twice with exponential backoff. Requests never
//! attach an `Origin` header; logs carry only the `video-source-3` alias and
//! coarse operation names, never raw URLs or slugs.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use futures_util::StreamExt;

use super::error::{ErrorCode, Source3Error};

pub(crate) const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_REDIRECTS: usize = 5;
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

const RETRY_MAX: u32 = 2;
const RETRY_BASE_DELAY_MS: u64 = 300;

#[derive(Debug, Clone)]
pub(crate) struct HttpRequest {
    pub(crate) url: String,
    pub(crate) headers: Vec<(String, String)>,
    /// Coarse label for logs (`list`, `detail`, `search-kk`, ...), never raw URL.
    pub(crate) operation: &'static str,
}

impl HttpRequest {
    pub(crate) fn get(url: impl Into<String>, operation: &'static str) -> Self {
        Self {
            url: url.into(),
            headers: Vec::new(),
            operation,
        }
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(crate) struct HttpResponse {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) final_url: Option<String>,
}

impl HttpResponse {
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
    pub(crate) kind: TransportErrorKind,
    pub(crate) detail: String,
    pub(crate) class: &'static str,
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

pub(crate) trait Source3Transport: Send + Sync {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>>;
}

pub(crate) struct ReqwestTransport {
    client: reqwest::Client,
}

impl ReqwestTransport {
    pub(crate) fn new() -> Result<Self, Source3Error> {
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .use_rustls_tls()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
            .build()
            .map_err(|error| {
                Source3Error::new(
                    ErrorCode::Network,
                    "client_init",
                    format!("http client init failed: {error}"),
                )
            })?;
        Ok(Self { client })
    }
}

impl Source3Transport for ReqwestTransport {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>> {
        Box::pin(async move {
            let mut builder = self.client.get(&req.url);
            for (name, value) in &req.headers {
                builder = builder.header(name, value);
            }
            let response = builder.send().await.map_err(classify_reqwest_error)?;
            let status = response.status().as_u16();
            let final_url = Some(response.url().to_string());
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
            let mut body = Vec::new();
            let mut stream = response.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(classify_reqwest_error)?;
                if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
                    return Err(TransportError::new(
                        TransportErrorKind::Other,
                        format!("response exceeds {MAX_RESPONSE_BYTES} bytes"),
                    ));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(HttpResponse {
                status,
                body,
                headers,
                final_url,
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
    pub(crate) max_retries: u32,
    pub(crate) base_delay: Duration,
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

/// Sends a GET request, retrying transient failures (5xx, 429, connect,
/// timeout) at most `max_retries` times with exponential backoff.
pub(crate) async fn send_with_retry<T: Source3Transport>(
    transport: &T,
    req: &HttpRequest,
    retry: RetryPolicy,
) -> Result<HttpResponse, TransportError> {
    let mut attempt: u32 = 0;
    loop {
        match transport.send(req.clone()).await {
            Ok(response) => {
                if response.is_retryable_status() && attempt < retry.max_retries {
                    log::warn!(
                        "[video-source-3] {} HTTP {} retry {}/{}",
                        req.operation,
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
                if error.is_retryable() && attempt < retry.max_retries {
                    log::warn!(
                        "[video-source-3] {} failed ({}) retry {}/{}",
                        req.operation,
                        error.class(),
                        attempt + 1,
                        retry.max_retries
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
