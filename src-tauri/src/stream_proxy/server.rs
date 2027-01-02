//! Proxy engine: hyper 1.x HTTP/1 server + reqwest upstream fetch with manual
//! redirect following (Authorization sent only to the configured base origin,
//! non-https hops refused) and retry/backoff on retryable upstream statuses.
//!
//! Why hyper: a body-stream error makes hyper abort the connection (the h1
//! dispatcher maps it to `new_user_body`; the socket is dropped with the
//! connection future), so mpv sees a read error and reconnects. tiny_http
//! 0.12 could not close keep-alive connections from the server side (its
//! close decision came only from the REQUEST header) — that is why vòng-1's
//! idle timeout alone left mpv on a silent socket (incident 2026-09-13).
//! Each connection is its own tokio task; no worker threads to starve.

use std::{convert::Infallible, net::TcpListener, sync::Arc, time::Duration};

use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{header, Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;

use super::hhpanda::HhpandaStreamHub;
use super::response::{message_response, stream_response};
use super::sieutamphim::SieutamphimStreamHub;
use super::source3::Source3StreamHub;
use super::sports::SportsStreamHub;
use super::timing::{self, SharedTiming, TimingEnd, TimingRecord};
pub(crate) use super::types::RetryPolicy;
use super::types::{ProxyBody, ProxyContext, TelegramStreamSource};
use super::upstream::{build_upstream_url, fetch_upstream, is_valid_file_id};
use super::TokenSource;
use crate::drive_resource_key::{
    header_value, is_valid_resource_key, DRIVE_RESOURCE_KEY_QUERY_PARAM,
};

/// Re-exported so the call sites outside this module (`stream_proxy::mod`,
/// `mpv::video_lifecycle::{drive, proxy}`) keep using
/// `crate::stream_proxy::server::ErrorSink`; the definition lives in `types`
/// because `response` shares it.
pub(crate) use super::types::ErrorSink;

/// Pause before retrying after an accept() failure, to avoid a hot error loop.
const ACCEPT_RETRY_DELAY: Duration = Duration::from_millis(200);

/// Answer for every path that is not `/stream/{capability}/{fileId}`: it names
/// the SHAPE only and never echoes the capability value.
const UNKNOWN_PATH: &str = "unknown path; expected /stream/{capability}/{fileId}";

#[cfg(test)]
pub(crate) fn spawn_proxy(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
) -> Result<u16, String> {
    spawn_proxy_with_telegram(
        sink,
        drive_base_url,
        tokens,
        upstream_headers_timeout,
        upstream_body_idle_timeout,
        capability,
        None,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn spawn_proxy_with_retry(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
    retry: RetryPolicy,
) -> Result<u16, String> {
    spawn_proxy_inner(
        sink,
        drive_base_url,
        tokens,
        upstream_headers_timeout,
        upstream_body_idle_timeout,
        capability,
        None,
        HhpandaStreamHub::new()?,
        SieutamphimStreamHub::new()?,
        Source3StreamHub::new()?,
        SportsStreamHub::new()?,
        retry,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_proxy_with_telegram(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
    telegram: Option<Arc<dyn TelegramStreamSource>>,
) -> Result<u16, String> {
    spawn_proxy_inner(
        sink,
        drive_base_url,
        tokens,
        upstream_headers_timeout,
        upstream_body_idle_timeout,
        capability,
        telegram,
        HhpandaStreamHub::new()?,
        SieutamphimStreamHub::new()?,
        Source3StreamHub::new()?,
        SportsStreamHub::new()?,
        RetryPolicy::default(),
    )
}

/// Test-only entry point kept for the HHPanda relay tests/live test: shares
/// the HHPanda session hub and builds a private sieutamphim hub.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_proxy_with_telegram_and_hhpanda(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
    telegram: Option<Arc<dyn TelegramStreamSource>>,
    hhpanda: Arc<HhpandaStreamHub>,
) -> Result<u16, String> {
    spawn_proxy_inner(
        sink,
        drive_base_url,
        tokens,
        upstream_headers_timeout,
        upstream_body_idle_timeout,
        capability,
        telegram,
        hhpanda,
        SieutamphimStreamHub::new()?,
        Source3StreamHub::new()?,
        SportsStreamHub::new()?,
        RetryPolicy::default(),
    )
}

/// Production entry point: shares all relay session hubs (HHPanda,
/// sieutamphim, Video source 3, sports) with the Tauri commands.
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_proxy_with_telegram_and_relays(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
    telegram: Option<Arc<dyn TelegramStreamSource>>,
    hhpanda: Arc<HhpandaStreamHub>,
    sieutamphim: Arc<SieutamphimStreamHub>,
    source3: Arc<Source3StreamHub>,
    sports: Arc<SportsStreamHub>,
) -> Result<u16, String> {
    spawn_proxy_inner(
        sink,
        drive_base_url,
        tokens,
        upstream_headers_timeout,
        upstream_body_idle_timeout,
        capability,
        telegram,
        hhpanda,
        sieutamphim,
        source3,
        sports,
        RetryPolicy::default(),
    )
}

/// Test entry point with a shrunk retry policy and an injected session hub.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn spawn_proxy_with_hhpanda_and_retry(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
    telegram: Option<Arc<dyn TelegramStreamSource>>,
    hhpanda: Arc<HhpandaStreamHub>,
    retry: RetryPolicy,
) -> Result<u16, String> {
    spawn_proxy_inner(
        sink,
        drive_base_url,
        tokens,
        upstream_headers_timeout,
        upstream_body_idle_timeout,
        capability,
        telegram,
        hhpanda,
        SieutamphimStreamHub::new()?,
        Source3StreamHub::new()?,
        SportsStreamHub::new()?,
        retry,
    )
}

/// Test entry point for the sieutamphim relay: injected signal hub, shrunk retry.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn spawn_proxy_with_sieutamphim_and_retry(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
    sieutamphim: Arc<SieutamphimStreamHub>,
    retry: RetryPolicy,
) -> Result<u16, String> {
    spawn_proxy_inner(
        sink,
        drive_base_url,
        tokens,
        upstream_headers_timeout,
        upstream_body_idle_timeout,
        capability,
        None,
        HhpandaStreamHub::new()?,
        sieutamphim,
        Source3StreamHub::new()?,
        SportsStreamHub::new()?,
        retry,
    )
}

/// Test entry point for the Video source 3 relay: injected hub, shrunk retry.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_proxy_with_source3_and_retry(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
    source3: Arc<Source3StreamHub>,
    retry: RetryPolicy,
) -> Result<u16, String> {
    spawn_proxy_inner(
        sink,
        drive_base_url,
        tokens,
        upstream_headers_timeout,
        upstream_body_idle_timeout,
        capability,
        None,
        HhpandaStreamHub::new()?,
        SieutamphimStreamHub::new()?,
        source3,
        SportsStreamHub::new()?,
        retry,
    )
}

/// Test entry point for the live sports relay: injected hub, shrunk retry.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn spawn_proxy_with_sports_and_retry(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
    sports: Arc<SportsStreamHub>,
    retry: RetryPolicy,
) -> Result<u16, String> {
    spawn_proxy_inner(
        sink,
        drive_base_url,
        tokens,
        upstream_headers_timeout,
        upstream_body_idle_timeout,
        capability,
        None,
        HhpandaStreamHub::new()?,
        SieutamphimStreamHub::new()?,
        Source3StreamHub::new()?,
        sports,
        retry,
    )
}

#[allow(clippy::too_many_arguments)]
fn spawn_proxy_inner(
    sink: ErrorSink,
    drive_base_url: String,
    tokens: Arc<dyn TokenSource>,
    upstream_headers_timeout: Duration,
    upstream_body_idle_timeout: Duration,
    capability: String,
    telegram: Option<Arc<dyn TelegramStreamSource>>,
    hhpanda: Arc<HhpandaStreamHub>,
    sieutamphim: Arc<SieutamphimStreamHub>,
    source3: Arc<Source3StreamHub>,
    sports: Arc<SportsStreamHub>,
    retry: RetryPolicy,
) -> Result<u16, String> {
    // Bind synchronously so the port is live the moment spawn_proxy returns.
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("stream proxy: failed to bind 127.0.0.1:0: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("stream proxy: set_nonblocking: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("stream proxy: local_addr: {e}"))?
        .port();
    let listener = tokio::net::TcpListener::from_std(listener)
        .map_err(|e| format!("stream proxy: register with tokio: {e}"))?;
    // Redirects are followed by hand (see fetch_upstream): automatic following
    // strips the Authorization header on cross-origin hops.
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("stream proxy: upstream client: {e}"))?;
    let context = Arc::new(ProxyContext {
        client,
        base_url: drive_base_url,
        capability,
        tokens,
        sink,
        headers_timeout: upstream_headers_timeout,
        body_idle_timeout: upstream_body_idle_timeout,
        telegram,
        hhpanda,
        sieutamphim,
        source3,
        sports,
        telegram_offsets: std::sync::Mutex::new(std::collections::HashMap::new()),
        virtual_caches: std::sync::Mutex::new(std::collections::HashMap::new()),
        retry,
    });
    // Ambient runtime: callers (the Tauri command, tests) are always inside
    // one, and it keeps hyper's I/O driver alive for the process lifetime.
    tokio::spawn(accept_loop(listener, context));
    log::info!("[stream-proxy] listening on 127.0.0.1:{port}");
    Ok(port)
}

async fn accept_loop(listener: tokio::net::TcpListener, context: Arc<ProxyContext>) {
    loop {
        let stream = match listener.accept().await {
            Ok((stream, _peer)) => stream,
            Err(accept_error) => {
                log::error!("[stream-proxy] failed to accept connection: {accept_error}");
                tokio::time::sleep(ACCEPT_RETRY_DELAY).await;
                continue;
            }
        };
        let context = Arc::clone(&context);
        tokio::spawn(async move {
            let service = service_fn(move |request| {
                let context = Arc::clone(&context);
                async move { Ok::<_, Infallible>(handle_request(request, context).await) }
            });
            // Errors are routine: the client may hang up, or the idle abort
            // below closes the connection on purpose.
            if let Err(e) = http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await
            {
                log::debug!("[stream-proxy] connection ended: {e}");
            }
        });
    }
}

async fn handle_request(
    request: Request<Incoming>,
    context: Arc<ProxyContext>,
) -> Response<ProxyBody> {
    // HEAD is accepted by the v2 (`stp/`) and v3 (`source3/`) relay routes;
    // every other path keeps the GET-only contract and answers 405 as before.
    let is_head = request.method() == Method::HEAD;
    let relay_head = is_head
        && request.uri().path().starts_with("/stream/")
        && (request.uri().path().contains("/v2/")
            || request.uri().path().contains("/v3/")
            || request.uri().path().contains("/sports/"));
    if request.method() != Method::GET && !relay_head {
        return message_response(StatusCode::METHOD_NOT_ALLOWED, "only GET is supported");
    }
    // uri().path() already excludes the query string. A stream request must be
    // `/stream/{capability}/{fileId}`: the capability is a random per-process
    // secret, so a local process that only knows the (logged) port cannot ask
    // this proxy for the owner's files. Anything else — including a legacy
    // `/stream/{fileId}` path — is an unknown path, answered before any work.
    let Some(rest) = request.uri().path().strip_prefix("/stream/") else {
        return message_response(StatusCode::NOT_FOUND, UNKNOWN_PATH);
    };
    let Some((capability, file_id)) = rest.split_once('/') else {
        return message_response(StatusCode::NOT_FOUND, UNKNOWN_PATH);
    };
    // Never log or otherwise surface the presented capability: this equality
    // test is its only use.
    if capability != context.capability {
        return message_response(StatusCode::NOT_FOUND, UNKNOWN_PATH);
    }
    if let Some(tail) = file_id.strip_prefix("vf/") {
        let range = request.headers().get(header::RANGE).cloned();
        let query = request.uri().query().map(str::to_string);
        return super::virtual_file::handle_virtual_request(
            &context,
            tail,
            range,
            query.as_deref(),
        )
        .await;
    }
    if let Some(tail) = file_id.strip_prefix("tg/") {
        let range = request.headers().get(header::RANGE).cloned();
        let query = request.uri().query().map(str::to_string);
        return super::telegram::handle_telegram_request(&context, tail, range, query.as_deref())
            .await;
    }
    if let Some(tail) = file_id.strip_prefix("v1/") {
        let range = request.headers().get(header::RANGE).cloned();
        return super::hhpanda::handle_hhpanda_request(&context, tail, range).await;
    }
    if let Some(tail) = file_id.strip_prefix("v2/") {
        let range = request.headers().get(header::RANGE).cloned();
        return super::sieutamphim::handle_stp_request(&context, tail, range, is_head).await;
    }
    if let Some(tail) = file_id.strip_prefix("v3/") {
        let range = request.headers().get(header::RANGE).cloned();
        return super::source3::handle_source3_request(&context, tail, range, is_head).await;
    }
    if let Some(tail) = file_id.strip_prefix("sports/") {
        let range = request.headers().get(header::RANGE).cloned();
        return super::sports::handle_sports_request(&context, tail, range, is_head).await;
    }
    if is_head {
        return message_response(StatusCode::METHOD_NOT_ALLOWED, "only GET is supported");
    }
    if !is_valid_file_id(file_id) {
        return message_response(StatusCode::BAD_REQUEST, "invalid file id");
    }
    let resource_key = match parse_resource_key(request.uri().query()) {
        Ok(resource_key) => resource_key,
        Err(()) => return message_response(StatusCode::BAD_REQUEST, "invalid resource key"),
    };
    let resource_key_header = header_value(file_id, resource_key.as_deref());
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    // Timing: t_start is here — the moment the request reached us, before the
    // token is even looked at, so the line explains the whole wait mpv sees.
    // Only file requests are timed: 405/404-path/400 answer before any work
    // and are not "stream" latency (same scope as the error sink).
    let timing = SharedTiming::new(std::sync::Mutex::new(TimingRecord::new(
        file_id,
        range.clone(),
    )));
    match fetch_stream(
        &context,
        file_id,
        range,
        resource_key_header.as_deref(),
        &timing,
    )
    .await
    {
        Ok(response) => response,
        Err((status, message)) => {
            log::warn!("[stream-proxy] file {file_id}: responding {status}: {message}");
            if matches!(status, 502 | 504) {
                (context.sink)(file_id.to_string(), status);
            }
            // Timing: nothing was mirrored, so this is the request's terminal
            // state and the only place its line can be emitted.
            if let Some(record) = timing::lock_record(&timing) {
                record.emit(status, TimingEnd::Error);
            }
            let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
            message_response(status, &message)
        }
    }
}

/// Reads the optional `resourceKey` query parameter. Absent/blank means "no
/// header"; a malformed non-empty value is rejected without echoing it.
fn parse_resource_key(query: Option<&str>) -> Result<Option<String>, ()> {
    let Some(query) = query else {
        return Ok(None);
    };
    let mut parsed = None;
    for (name, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if name != DRIVE_RESOURCE_KEY_QUERY_PARAM {
            continue;
        }
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !is_valid_resource_key(trimmed) {
            return Err(());
        }
        parsed = Some(trimmed.to_string());
    }
    Ok(parsed)
}

async fn fetch_stream(
    context: &ProxyContext,
    file_id: &str,
    range: Option<String>,
    resource_key_header: Option<&str>,
    timing: &SharedTiming,
) -> Result<Response<ProxyBody>, (u16, String)> {
    // Seed a token up front (single-flight when several requests start cold).
    // A refresh failure is reported as a fixed message: `auth::refresh_google_token`
    // Debug-formats `oauth2`'s `RequestTokenError`, whose `Parse` variant prints
    // the raw token-endpoint body — which can contain `access_token` /
    // `refresh_token` (audit V1). That text is both the 502 body here and the
    // warn log line in `handle_request`, so it is never interpolated.
    let token = match context.tokens.current() {
        Some(token) => token,
        None => Arc::clone(&context.tokens)
            .refresh(false)
            .await
            .map_err(|error| {
                (
                    502u16,
                    format!(
                        "failed to obtain access token (token refresh failed: {})",
                        refresh_failure_reason(&error)
                    ),
                )
            })?,
    };
    let url = build_upstream_url(&context.base_url, file_id)?;
    let mut upstream = fetch_upstream(
        context,
        url.clone(),
        Some(&token),
        range.as_deref(),
        resource_key_header,
    )
    .await?;
    if upstream.response.status() == reqwest::StatusCode::UNAUTHORIZED {
        // Exactly one refresh, then one retry; a second 401 is terminal (502).
        // The failure reason is classified, never echoed (see the cold-start
        // comment above).
        let fresh = Arc::clone(&context.tokens)
            .refresh(true)
            .await
            .map_err(|error| {
                (
                    502u16,
                    format!(
                        "token refresh failed after upstream 401 ({})",
                        refresh_failure_reason(&error)
                    ),
                )
            })?;
        upstream = fetch_upstream(
            context,
            url.clone(),
            Some(&fresh),
            range.as_deref(),
            resource_key_header,
        )
        .await?;
        if upstream.response.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err((
                502,
                "upstream rejected the request again after a token refresh".to_string(),
            ));
        }
    }
    // Timing: upstream headers are in hand — record the hop count of the
    // winning fetch (a 401 retry restarts the chain, so its own count is the
    // one that produced this response).
    if let Some(mut record) = timing::lock_record(timing) {
        record.note_headers(upstream.hops);
    }
    Ok(stream_response(
        context,
        file_id,
        upstream.response,
        Arc::clone(timing),
    ))
}

/// Classify a token-refresh failure without echoing it. The error string comes
/// from `mod::DriveTokenSource::refresh` / `auth::refresh_google_token`, and the
/// latter embeds `oauth2` 5.0.0's `RequestTokenError` Debug output — which can
/// print the token-endpoint response body (audit V1). Only the known,
/// non-secret prefixes produced by our own code are matched; anything else
/// collapses to one generic label, so no part of the original string, digit run
/// or URL can reach a log or a response body.
fn refresh_failure_reason(error: &str) -> &'static str {
    if error.starts_with("not signed in") {
        "not signed in"
    } else if error.starts_with("token refresh timed out") {
        "token endpoint timed out"
    } else if error.starts_with("token vault read timed out")
        || error.starts_with("reading the refresh token from the OS vault failed")
    {
        "credential vault unavailable"
    } else {
        "token endpoint rejected the refresh"
    }
}

#[cfg(test)]
mod spike_tests;

#[cfg(test)]
mod tests;
