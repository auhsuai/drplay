//! sieutamphim stream relay route (`stp/`) of the localhost proxy.
//!
//! - hx: `GET/HEAD /stream/{capability}/v2/{sid}/video.mp4` is a virtual MP4
//!   assembled on demand from the Abyss v5 chunk API (`/sora/<size>/<token>`).
//!   Byte ranges are mapped to chunk-relative upstream ranges and streamed
//!   chunk by chunk, so Range/seek across chunk boundaries works without
//!   buffering the whole file.
//! - kp: `GET /stream/{capability}/v2/{sid}/entry.m3u8` returns the media
//!   playlist with every remote URI rewritten to a local relay path;
//!   `.../seg/{index}` (plus `key`/`map` passthrough) proxies one resource
//!   with `Range` forwarding and a forced content type.
//!
//! Sessions are only ever created server-side from a resolved
//! [`StpResolveResult`] (never from a frontend-supplied URL), carry a random
//! unguessable id, expire after [`SESSION_TTL`] since the last access and the
//! session map is capped at [`MAX_SESSIONS`] (LRU evicted). Remote URLs and
//! chunk tokens never appear in client responses or logs.

use std::collections::HashMap;
use std::convert::Infallible;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper::header::{self, HeaderValue};
use hyper::{Response, StatusCode};
use serde::Serialize;
use url::Url;

use super::response::{message_response, text_response};
use super::types::{ProxyBody, ProxyContext, RetryPolicy};
use crate::sieutamphim::crypto::{self, chunk_token};
use crate::sieutamphim::{StpResolveResult, USER_AGENT};

/// Idle lifetime of a relay session, refreshed on every access. Expired
/// sessions answer 404 and are pruned on open/lookup.
pub(crate) const SESSION_TTL: Duration = Duration::from_secs(45 * 60);
/// Hard cap on live sessions; the least-recently-used session is evicted first.
pub(crate) const MAX_SESSIONS: usize = 64;
const MAX_RESOURCES: usize = 100_000;
const MAX_PLAYLIST_BYTES: usize = 8 * 1024 * 1024;
const MAX_SID_LEN: usize = 64;
const MAX_HOST_LEN: usize = 128;
/// Bounded attempts per chunk piece. Each attempt rotates to the next service
/// host, so transient errors/5xx/timeouts fail over across hosts. T9 showed
/// several consecutive slow hosts in the rotation window, so 8 attempts gives
/// the failover chain a chance to reach a healthy host while staying finite.
pub(crate) const MAX_CHUNK_ATTEMPTS: usize = 8;
/// hx watchdog: minimum sustained throughput for one chunk piece. T9 1080p
/// needs ~0.304 MB/s (2.432 Mbps); bad CDN chunks trickled at 0.03-0.67 MB/s
/// while healthy hosts did 4.87-48.78 MB/s. ~1 MiB/s keeps ~3.4x headroom over
/// the required bitrate and still catches the observed slow range.
const HX_CHUNK_MIN_THROUGHPUT_BYTES_PER_SEC: u64 = 1024 * 1024;
/// Window over which the average hx throughput is evaluated. Long enough to
/// ignore a short burst/latency, short enough to fail over before mpv's 60s
/// cache drains.
const HX_CHUNK_THROUGHPUT_WINDOW: Duration = Duration::from_secs(5);
/// Tiny/nearly-complete pieces finish instead of failing over under the
/// watchdog: aborting the tail of a 16 MiB chunk saves no meaningful time.
const HX_CHUNK_WATCHDOG_MIN_REMAINING_BYTES: u64 = 256 * 1024;

#[derive(Debug, Clone, Copy)]
pub(crate) struct HxWatchdogConfig {
    pub(crate) window: Duration,
    pub(crate) min_bytes_per_sec: u64,
    pub(crate) min_remaining_bytes: u64,
}

impl HxWatchdogConfig {
    const PRODUCTION: Self = Self {
        window: HX_CHUNK_THROUGHPUT_WINDOW,
        min_bytes_per_sec: HX_CHUNK_MIN_THROUGHPUT_BYTES_PER_SEC,
        min_remaining_bytes: HX_CHUNK_WATCHDOG_MIN_REMAINING_BYTES,
    };
}
/// Retries after the initial attempt for kp upstream GETs (timeout/429/5xx).
const MAX_UPSTREAM_RETRIES: usize = 2;
const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Deadline for upstream response headers when the proxy context has no value.
const RELAY_HEADERS_TIMEOUT_FALLBACK: Duration = Duration::from_secs(20);
const PLAYLIST_TIMEOUT: Duration = Duration::from_secs(20);
const PLAYLIST_RETRY_BASE_DELAY: Duration = Duration::from_millis(200);
const DEFAULT_CHUNK_SIZE: u64 = crypto::CHUNK_SIZE;

const HX_ENTRY: &str = "video.mp4";
const KP_ENTRY: &str = "entry.m3u8";
const HLS_PLAYLIST_CONTENT_TYPE: &str = "application/vnd.apple.mpegurl";
const VIDEO_MP4_CONTENT_TYPE: &str = "video/mp4";
const SEGMENT_CONTENT_TYPE: &str = "video/mp2t";
const MAP_CONTENT_TYPE: &str = "video/mp4";
const FALLBACK_KEY_CONTENT_TYPE: &str = "application/octet-stream";
const ABYSS_REFERER: &str = "https://abysscdn.com/";
const ABYSS_ACCEPT_ENCODING: &str = "identity";
const PLAYLIST_ACCEPT: &str = "application/vnd.apple.mpegurl,application/x-mpegURL,*/*;q=0.8";
const SHORT_SID_CHARS: usize = 8;

/// Handle returned to the frontend: the localhost URL mpv loads plus the
/// resolved playback metadata (camelCase, matching the other commands).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StpStreamHandle {
    pub url: String,
    pub engine: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// Builds the upstream URL for one chunk token. Production uses the real
/// `https://<host>/sora/<size>/<token>` endpoint; tests map hosts to local
/// mock servers.
pub(crate) type ChunkUrlBuilder = Arc<dyn Fn(&str, u64, &str) -> String + Send + Sync>;

#[derive(Clone)]
struct HxSession {
    size: u64,
    md5_id: u64,
    res_id: u64,
    chunk_size: u64,
    hosts: Vec<String>,
    headers: Vec<(reqwest::header::HeaderName, reqwest::header::HeaderValue)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResourceKind {
    Segment,
    Map,
    Key,
}

impl ResourceKind {
    fn route_name(self) -> &'static str {
        match self {
            Self::Segment => "seg",
            Self::Map => "map",
            Self::Key => "key",
        }
    }

    fn from_route(name: &str) -> Option<Self> {
        match name {
            "seg" => Some(Self::Segment),
            "map" => Some(Self::Map),
            "key" => Some(Self::Key),
            _ => None,
        }
    }

    /// Forced client-facing content type. `Key` keeps the upstream type:
    /// AES keys are arbitrary binary and must not be mislabeled.
    fn forced_content_type(self) -> Option<&'static str> {
        match self {
            Self::Segment => Some(SEGMENT_CONTENT_TYPE),
            Self::Map => Some(MAP_CONTENT_TYPE),
            Self::Key => None,
        }
    }
}

#[derive(Clone)]
struct KpResource {
    url: Url,
    kind: ResourceKind,
}

struct KpSession {
    entry: String,
    resources: Vec<KpResource>,
}

enum SessionBody {
    Hx(HxSession),
    Kp(KpSession),
}

struct Session {
    body: SessionBody,
    last_access: Instant,
}

enum LookupError {
    NotFound,
    Expired,
}

/// Shared relay state: the upstream client plus the bounded session map. The
/// same `Arc` is held by the running proxy and by the Tauri commands.
pub(crate) struct SieutamphimStreamHub {
    client: reqwest::Client,
    sessions: Mutex<HashMap<String, Session>>,
    ttl: Duration,
    max_sessions: usize,
    chunk_url: ChunkUrlBuilder,
    watchdog: HxWatchdogConfig,
}

impl SieutamphimStreamHub {
    pub(crate) fn new() -> Result<Arc<Self>, String> {
        Self::with_options(
            SESSION_TTL,
            MAX_SESSIONS,
            Arc::new(|host: &str, size: u64, token: &str| {
                crypto::sora_chunk_url(host, size, token)
            }),
        )
    }

    fn with_options(
        ttl: Duration,
        max_sessions: usize,
        chunk_url: ChunkUrlBuilder,
    ) -> Result<Arc<Self>, String> {
        Self::with_options_and_watchdog(ttl, max_sessions, chunk_url, HxWatchdogConfig::PRODUCTION)
    }

    fn with_options_and_watchdog(
        ttl: Duration,
        max_sessions: usize,
        chunk_url: ChunkUrlBuilder,
        watchdog: HxWatchdogConfig,
    ) -> Result<Arc<Self>, String> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(USER_AGENT)
            .use_rustls_tls()
            .build()
            .map_err(|error| format!("video-source-2 relay client: {error}"))?;
        Ok(Arc::new(Self {
            client,
            sessions: Mutex::new(HashMap::new()),
            ttl,
            max_sessions: max_sessions.max(1),
            chunk_url,
            watchdog,
        }))
    }

    #[cfg(test)]
    pub(crate) fn with_test_chunk_url(
        ttl: Duration,
        max_sessions: usize,
        chunk_url: ChunkUrlBuilder,
    ) -> Result<Arc<Self>, String> {
        Self::with_options(ttl, max_sessions, chunk_url)
    }

    #[cfg(test)]
    pub(crate) fn with_test_chunk_url_and_watchdog(
        ttl: Duration,
        max_sessions: usize,
        chunk_url: ChunkUrlBuilder,
        watchdog: HxWatchdogConfig,
    ) -> Result<Arc<Self>, String> {
        Self::with_options_and_watchdog(ttl, max_sessions, chunk_url, watchdog)
    }

    /// Registers a session built purely from a server-side resolve result and
    /// returns the localhost handle for mpv. Rejects unplayable payloads before
    /// touching the session map. kp fetches + rewrites its playlist here so a
    /// broken playlist fails the open command instead of the first play request.
    pub(crate) async fn open_stream(
        &self,
        resolved: &StpResolveResult,
        port: u16,
        capability: &str,
    ) -> Result<StpStreamHandle, String> {
        let sid = uuid::Uuid::new_v4().simple().to_string();
        let prefix = format!("/stream/{capability}/v2/{sid}");
        let (entry_file, body) = match resolved.engine.as_str() {
            "hx" => (HX_ENTRY, SessionBody::Hx(build_hx_session(resolved)?)),
            "kp" => (
                KP_ENTRY,
                SessionBody::Kp(self.build_kp_session(resolved, &prefix).await?),
            ),
            other => {
                return Err(format!(
                    "video-source-2: unsupported engine {:?}",
                    truncate_log(other, 32)
                ))
            }
        };
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        self.prune_locked(&mut sessions, now);
        while sessions.len() >= self.max_sessions {
            let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, session)| session.last_access)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            sessions.remove(&oldest);
        }
        sessions.insert(
            sid.clone(),
            Session {
                body,
                last_access: now,
            },
        );
        drop(sessions);
        let server = resolved.server.trim();
        Ok(StpStreamHandle {
            url: format!("http://127.0.0.1:{port}{prefix}/{entry_file}"),
            engine: resolved.engine.clone(),
            server: (!server.is_empty()).then(|| resolved.server.clone()),
            quality: resolved.quality.clone(),
            title: resolved.title.clone(),
        })
    }

    pub(crate) fn close_session(&self, sid: &str) -> bool {
        lock_sessions(&self.sessions).remove(sid).is_some()
    }

    fn prune_locked(&self, sessions: &mut HashMap<String, Session>, now: Instant) {
        sessions
            .retain(|_, session| now.saturating_duration_since(session.last_access) <= self.ttl);
    }

    fn hx_session(&self, sid: &str) -> Result<HxSession, LookupError> {
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        let Some(session) = sessions.get_mut(sid) else {
            return Err(LookupError::NotFound);
        };
        if now.saturating_duration_since(session.last_access) > self.ttl {
            sessions.remove(sid);
            return Err(LookupError::Expired);
        }
        let SessionBody::Hx(hx) = &session.body else {
            return Err(LookupError::NotFound);
        };
        let cloned = hx.clone();
        session.last_access = now;
        Ok(cloned)
    }

    fn kp_entry(&self, sid: &str) -> Result<(String, &'static str), LookupError> {
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        let Some(session) = sessions.get_mut(sid) else {
            return Err(LookupError::NotFound);
        };
        if now.saturating_duration_since(session.last_access) > self.ttl {
            sessions.remove(sid);
            return Err(LookupError::Expired);
        }
        let SessionBody::Kp(kp) = &session.body else {
            return Err(LookupError::NotFound);
        };
        let entry = kp.entry.clone();
        session.last_access = now;
        Ok((entry, HLS_PLAYLIST_CONTENT_TYPE))
    }

    fn kp_resource(
        &self,
        sid: &str,
        kind: ResourceKind,
        index: usize,
    ) -> Result<KpResource, LookupError> {
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        let Some(session) = sessions.get_mut(sid) else {
            return Err(LookupError::NotFound);
        };
        if now.saturating_duration_since(session.last_access) > self.ttl {
            sessions.remove(sid);
            return Err(LookupError::Expired);
        }
        let SessionBody::Kp(kp) = &session.body else {
            return Err(LookupError::NotFound);
        };
        let Some(resource) = kp.resources.get(index).cloned() else {
            return Err(LookupError::NotFound);
        };
        if resource.kind != kind {
            return Err(LookupError::NotFound);
        }
        session.last_access = now;
        Ok(resource)
    }

    async fn build_kp_session(
        &self,
        resolved: &StpResolveResult,
        prefix: &str,
    ) -> Result<KpSession, String> {
        let raw = resolved
            .variant_url
            .as_deref()
            .or(resolved.m3u8_url.as_deref())
            .ok_or_else(|| "video-source-2 kp: missing playlist url".to_string())?;
        let start_url = parse_playlist_url(raw)?;
        let (playlist_url, text) = self.fetch_playlist(&start_url).await?;
        let (playlist_url, text) = if is_master_playlist(&text) {
            let variant_ref = first_variant_uri(&text).ok_or_else(|| {
                "video-source-2 kp: master playlist has no variant uri".to_string()
            })?;
            let variant_url = resolve_kp_media_url(&playlist_url, variant_ref)?;
            let (final_url, variant_text) = self.fetch_playlist(&variant_url).await?;
            if is_master_playlist(&variant_text) {
                return Err(
                    "video-source-2 kp: nested master playlist is not supported".to_string()
                );
            }
            (final_url, variant_text)
        } else {
            (playlist_url, text)
        };
        rewrite_kp_playlist(&playlist_url, &text, prefix)
    }

    async fn fetch_playlist(&self, url: &Url) -> Result<(Url, String), String> {
        let target = redacted_target(url);
        let mut attempt = 0usize;
        loop {
            let request = self
                .client
                .get(url.clone())
                .header(reqwest::header::ACCEPT, PLAYLIST_ACCEPT)
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            match tokio::time::timeout(PLAYLIST_TIMEOUT, request.send()).await {
                Err(_elapsed) => {
                    if attempt >= MAX_UPSTREAM_RETRIES {
                        return Err(format!(
                            "video-source-2 kp playlist timed out after {PLAYLIST_TIMEOUT:?} from {target}"
                        ));
                    }
                    log::warn!(
                        "[stream_proxy] sieutamphim kp playlist timeout from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                        attempt + 1
                    );
                }
                Ok(Err(send_error)) => {
                    let detail = redact_urls(format!(
                        "video-source-2 kp playlist request failed from {target}: {send_error}"
                    ));
                    if attempt >= MAX_UPSTREAM_RETRIES {
                        return Err(detail);
                    }
                    log::warn!(
                        "[stream_proxy] {detail} — retry {}/{MAX_UPSTREAM_RETRIES}",
                        attempt + 1
                    );
                }
                Ok(Ok(response)) => {
                    let status = response.status();
                    if is_retryable_status(status) && attempt < MAX_UPSTREAM_RETRIES {
                        log::warn!(
                            "[stream_proxy] sieutamphim kp playlist HTTP {} from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                            status.as_u16(),
                            attempt + 1
                        );
                    } else if !status.is_success() {
                        return Err(format!(
                            "video-source-2 kp playlist HTTP {} from {target}",
                            status.as_u16()
                        ));
                    } else {
                        let final_url = response.url().clone();
                        let body =
                            read_limited_body(response, MAX_PLAYLIST_BYTES, PLAYLIST_TIMEOUT)
                                .await?;
                        let text = String::from_utf8(body).map_err(|_| {
                            "video-source-2 kp playlist body is not utf-8".to_string()
                        })?;
                        return Ok((final_url, text));
                    }
                }
            }
            sleep_playlist_backoff(attempt).await;
            attempt += 1;
        }
    }
}

fn lock_sessions(
    mutex: &Mutex<HashMap<String, Session>>,
) -> MutexGuard<'_, HashMap<String, Session>> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn short_sid(sid: &str) -> String {
    sid.chars().take(SHORT_SID_CHARS).collect()
}

fn truncate_log(value: &str, limit: usize) -> String {
    let mut out: String = value.chars().take(limit).collect();
    if value.chars().count() > limit {
        out.push('…');
    }
    out
}

/// Log-safe target: source alias for known hosts, `<redacted-url>` otherwise.
/// Never includes host, path or query.
fn redacted_target(url: &Url) -> String {
    crate::log_redaction::redact_url(url.as_str())
}

/// Log-safe chunk target: source alias/redacted domain, never the host or token path.
fn chunk_target(host: &str) -> String {
    crate::log_redaction::redact_text(host)
}

fn redact_urls(message: String) -> String {
    super::upstream::redact_urls(message)
}

fn is_retryable_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 429 | 500 | 502 | 503 | 504)
}

fn is_valid_sid(sid: &str) -> bool {
    !sid.is_empty()
        && sid.len() <= MAX_SID_LEN
        && sid
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn is_valid_chunk_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= MAX_HOST_LEN
        && host.contains('.')
        && !host.starts_with('.')
        && !host.ends_with('.')
        && host.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'.' || byte == b'-'
        })
}

fn parse_index(raw: &str) -> Option<usize> {
    if raw.is_empty() || raw.len() > 9 || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    if raw.len() > 1 && raw.starts_with('0') {
        return None;
    }
    raw.parse::<usize>().ok()
}

fn parse_playlist_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim())
        .map_err(|_| "video-source-2 kp: invalid playlist url".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(format!(
            "video-source-2 kp: refusing playlist scheme {:?}",
            url.scheme()
        ));
    }
    Ok(url)
}

fn resolve_kp_media_url(base: &Url, reference: &str) -> Result<Url, String> {
    let reference = reference.trim();
    if reference.is_empty() {
        return Err("video-source-2 kp: empty media URI in playlist".to_string());
    }
    let joined = base
        .join(reference)
        .map_err(|_| "video-source-2 kp: invalid media URI in playlist".to_string())?;
    if !matches!(joined.scheme(), "http" | "https") || joined.host_str().is_none() {
        return Err(format!(
            "video-source-2 kp: refusing media URL scheme {:?}",
            joined.scheme()
        ));
    }
    Ok(joined)
}

fn is_master_playlist(text: &str) -> bool {
    text.lines()
        .any(|line| line.trim().starts_with("#EXT-X-STREAM-INF"))
}

fn first_variant_uri(text: &str) -> Option<&str> {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
}

fn rewrite_kp_playlist(playlist_url: &Url, text: &str, prefix: &str) -> Result<KpSession, String> {
    if text.len() > MAX_PLAYLIST_BYTES {
        return Err("video-source-2 kp: playlist is too large".to_string());
    }
    let mut resources = Vec::new();
    let mut entry = String::with_capacity(text.len() + 256);
    let mut segment_count = 0usize;
    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();
        if trimmed.is_empty() {
            entry.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            if trimmed.contains("URI=\"") {
                let rewritten = rewrite_uri_tag(trimmed, playlist_url, prefix, &mut resources)?;
                entry.push_str(&rewritten);
            } else {
                entry.push_str(line);
            }
            entry.push('\n');
            continue;
        }
        if resources.len() >= MAX_RESOURCES {
            return Err("video-source-2 kp: playlist has too many resources".to_string());
        }
        let url = resolve_kp_media_url(playlist_url, trimmed)?;
        let index = resources.len();
        resources.push(KpResource {
            url,
            kind: ResourceKind::Segment,
        });
        entry.push_str(&format!("{prefix}/seg/{index}"));
        entry.push('\n');
        segment_count += 1;
    }
    if segment_count == 0 {
        return Err("video-source-2 kp: playlist has no segments".to_string());
    }
    Ok(KpSession { entry, resources })
}

/// Rewrites every `URI="..."` attribute of a playlist tag (`EXT-X-KEY`,
/// `EXT-X-MAP`, ...) to a local relay endpoint: map -> `map/{i}`, any other
/// auxiliary URI -> `key/{i}` passthrough. Tags without URIs (including the
/// usual `#EXT-X-KEY:METHOD=NONE`) are kept verbatim.
fn rewrite_uri_tag(
    line: &str,
    playlist_url: &Url,
    prefix: &str,
    resources: &mut Vec<KpResource>,
) -> Result<String, String> {
    let kind = if line.starts_with("#EXT-X-MAP:") {
        ResourceKind::Map
    } else {
        ResourceKind::Key
    };
    let mut out = String::with_capacity(line.len() + 64);
    let mut rest = line;
    loop {
        let Some(start) = rest.find("URI=\"") else {
            out.push_str(rest);
            break;
        };
        let value_start = start + "URI=\"".len();
        out.push_str(&rest[..value_start]);
        let after = &rest[value_start..];
        let Some(end) = after.find('"') else {
            return Err("video-source-2 kp: unterminated URI attribute in playlist".to_string());
        };
        let reference = &after[..end];
        if resources.len() >= MAX_RESOURCES {
            return Err("video-source-2 kp: playlist has too many resources".to_string());
        }
        let url = resolve_kp_media_url(playlist_url, reference)?;
        let index = resources.len();
        resources.push(KpResource { url, kind });
        out.push_str(&format!("{prefix}/{}/{}", kind.route_name(), index));
        out.push('"');
        rest = &after[end + 1..];
    }
    Ok(out)
}

fn build_hx_session(resolved: &StpResolveResult) -> Result<HxSession, String> {
    let size = resolved
        .size
        .filter(|size| *size > 0)
        .ok_or_else(|| "video-source-2 hx: missing or zero size".to_string())?;
    let md5_id = resolved
        .md5_id
        .filter(|value| *value > 0)
        .ok_or_else(|| "video-source-2 hx: missing md5_id".to_string())?;
    let res_id = resolved
        .res_id
        .filter(|value| *value > 0)
        .ok_or_else(|| "video-source-2 hx: missing res_id".to_string())?;
    let chunk_size = resolved.chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE);
    if chunk_size == 0 {
        return Err("video-source-2 hx: chunk size must be positive".to_string());
    }
    let mut hosts = Vec::new();
    for host in &resolved.services {
        let host = host.trim().to_ascii_lowercase();
        if is_valid_chunk_host(&host) && !hosts.contains(&host) {
            hosts.push(host);
        }
    }
    if hosts.is_empty() {
        return Err("video-source-2 hx: no chunk service host available".to_string());
    }
    Ok(HxSession {
        size,
        md5_id,
        res_id,
        chunk_size,
        hosts,
        headers: hx_headers(resolved),
    })
}

fn hx_headers(
    resolved: &StpResolveResult,
) -> Vec<(reqwest::header::HeaderName, reqwest::header::HeaderValue)> {
    let mut out = Vec::new();
    let mut has_referer = false;
    let mut has_accept_encoding = false;
    for (name, value) in &resolved.headers {
        let Ok(header_name) = reqwest::header::HeaderName::from_bytes(name.as_bytes()) else {
            continue;
        };
        let Ok(header_value) = reqwest::header::HeaderValue::from_str(value) else {
            continue;
        };
        if header_name == reqwest::header::REFERER {
            has_referer = true;
        }
        if header_name == reqwest::header::ACCEPT_ENCODING {
            has_accept_encoding = true;
        }
        out.push((header_name, header_value));
    }
    if !has_referer {
        out.push((
            reqwest::header::REFERER,
            reqwest::header::HeaderValue::from_static(ABYSS_REFERER),
        ));
    }
    if !has_accept_encoding {
        out.push((
            reqwest::header::ACCEPT_ENCODING,
            reqwest::header::HeaderValue::from_static(ABYSS_ACCEPT_ENCODING),
        ));
    }
    out
}

/// Reads at most `limit` bytes from a streaming response with an idle deadline.
async fn read_limited_body(
    response: reqwest::Response,
    limit: usize,
    idle_timeout: Duration,
) -> Result<Vec<u8>, String> {
    let mut stream = response.bytes_stream();
    let mut out = Vec::new();
    loop {
        match tokio::time::timeout(idle_timeout, stream.next()).await {
            Err(_elapsed) => {
                return Err(format!(
                    "video-source-2 playlist body idle for {idle_timeout:?}"
                ))
            }
            Ok(None) => return Ok(out),
            Ok(Some(Err(body_error))) => {
                return Err(redact_urls(format!(
                    "video-source-2 playlist body error: {body_error}"
                )))
            }
            Ok(Some(Ok(chunk))) => {
                if out.len() + chunk.len() > limit {
                    return Err("video-source-2 kp playlist is too large".to_string());
                }
                out.extend_from_slice(&chunk);
            }
        }
    }
}

async fn sleep_playlist_backoff(attempt: usize) {
    let delay = PLAYLIST_RETRY_BASE_DELAY.saturating_mul(1u32 << attempt.min(4));
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
}

async fn sleep_retry_backoff(retry: &RetryPolicy, attempt: usize) {
    let delay = retry
        .backoffs
        .get(attempt)
        .or_else(|| retry.backoffs.last())
        .copied()
        .unwrap_or(Duration::ZERO);
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
}

fn relay_headers_timeout(context: &ProxyContext) -> Duration {
    if context.headers_timeout.is_zero() {
        RELAY_HEADERS_TIMEOUT_FALLBACK
    } else {
        context.headers_timeout
    }
}

fn relay_body_idle_timeout(context: &ProxyContext) -> Duration {
    if context.body_idle_timeout.is_zero() {
        RELAY_HEADERS_TIMEOUT_FALLBACK
    } else {
        context.body_idle_timeout
    }
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

pub(super) async fn handle_stp_request(
    context: &Arc<ProxyContext>,
    rest: &str,
    range: Option<HeaderValue>,
    is_head: bool,
) -> Response<ProxyBody> {
    let Some((sid, action)) = rest.split_once('/') else {
        return message_response(StatusCode::BAD_REQUEST, "invalid sieutamphim path");
    };
    if !is_valid_sid(sid) {
        return message_response(StatusCode::NOT_FOUND, "unknown sieutamphim session");
    }
    let short = short_sid(sid);
    if action == HX_ENTRY {
        return handle_hx_video(context, sid, &short, range, is_head).await;
    }
    if action == KP_ENTRY {
        return match context.sieutamphim.kp_entry(sid) {
            Ok((entry, content_type)) => playlist_response(content_type, entry, is_head),
            Err(error) => lookup_error_response(&short, error),
        };
    }
    let Some((kind_raw, index_raw)) = action.split_once('/') else {
        return message_response(StatusCode::NOT_FOUND, "unknown sieutamphim path");
    };
    let Some(kind) = ResourceKind::from_route(kind_raw) else {
        return message_response(StatusCode::NOT_FOUND, "unknown sieutamphim path");
    };
    let Some(index) = parse_index(index_raw) else {
        return message_response(StatusCode::NOT_FOUND, "unknown sieutamphim resource");
    };
    let resource = match context.sieutamphim.kp_resource(sid, kind, index) {
        Ok(resource) => resource,
        Err(error) => return lookup_error_response(&short, error),
    };
    proxy_kp_resource(context, &short, kind, index, resource, range, is_head).await
}

fn lookup_error_response(short_sid: &str, error: LookupError) -> Response<ProxyBody> {
    match error {
        LookupError::NotFound => {
            log::debug!(
                "[stream_proxy] video-source-2 session {short_sid}: not found or wrong resource"
            );
            message_response(
                StatusCode::NOT_FOUND,
                "unknown sieutamphim session or resource",
            )
        }
        LookupError::Expired => {
            log::debug!("[stream_proxy] video-source-2 session {short_sid}: expired");
            message_response(StatusCode::NOT_FOUND, "sieutamphim session expired")
        }
    }
}

fn empty_body() -> ProxyBody {
    Full::new(Bytes::new())
        .map_err(|never: Infallible| -> io::Error { match never {} })
        .boxed_unsync()
}

fn full_body(bytes: Vec<u8>) -> ProxyBody {
    Full::new(Bytes::from(bytes))
        .map_err(|never: Infallible| -> io::Error { match never {} })
        .boxed_unsync()
}

fn playlist_response(
    content_type: &'static str,
    entry: String,
    is_head: bool,
) -> Response<ProxyBody> {
    let length = entry.len();
    let body = if is_head {
        empty_body()
    } else {
        full_body(entry.into_bytes())
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .expect("static playlist response always builds")
}

fn range_not_satisfiable(size: u64) -> Response<ProxyBody> {
    text_response(
        StatusCode::RANGE_NOT_SATISFIABLE,
        "range not satisfiable",
        &[(header::CONTENT_RANGE, format!("bytes */{size}"))],
    )
}

// ---------------------------------------------------------------------------
// hx virtual MP4 relay
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ByteRange {
    start: u64,
    end: u64,
    has_range: bool,
}

enum RangeError {
    Invalid,
}

fn parse_video_range(raw: Option<&str>, size: u64) -> Result<ByteRange, RangeError> {
    let Some(raw) = raw else {
        return Ok(ByteRange {
            start: 0,
            end: size - 1,
            has_range: false,
        });
    };
    let spec = raw
        .trim()
        .strip_prefix("bytes=")
        .ok_or(RangeError::Invalid)?;
    if spec.contains(',') {
        return Err(RangeError::Invalid);
    }
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return Err(RangeError::Invalid);
    };
    let start_raw = start_raw.trim();
    let end_raw = end_raw.trim();
    if start_raw.is_empty() {
        // Suffix range: `bytes=-N` (last N bytes).
        let suffix: u64 = end_raw.parse().map_err(|_| RangeError::Invalid)?;
        if suffix == 0 {
            return Err(RangeError::Invalid);
        }
        return Ok(ByteRange {
            start: size.saturating_sub(suffix),
            end: size - 1,
            has_range: true,
        });
    }
    let start: u64 = start_raw.parse().map_err(|_| RangeError::Invalid)?;
    if start >= size {
        return Err(RangeError::Invalid);
    }
    let end = if end_raw.is_empty() {
        size - 1
    } else {
        let end: u64 = end_raw.parse().map_err(|_| RangeError::Invalid)?;
        if end < start {
            return Err(RangeError::Invalid);
        }
        end.min(size - 1)
    };
    Ok(ByteRange {
        start,
        end,
        has_range: true,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ChunkPiece {
    idx: u64,
    intra_start: u64,
    intra_end: u64,
    next_offset: u64,
}

fn next_chunk_piece(offset: u64, end: u64, session: &HxSession) -> ChunkPiece {
    let idx = offset / session.chunk_size;
    let chunk_start = idx * session.chunk_size;
    let chunk_len = session.chunk_size.min(session.size - chunk_start);
    let intra_start = offset - chunk_start;
    let piece_end_global = end.min(chunk_start + chunk_len - 1);
    ChunkPiece {
        idx,
        intra_start,
        intra_end: piece_end_global - chunk_start,
        next_offset: piece_end_global + 1,
    }
}

struct FetchedPiece {
    upstream: reqwest::Response,
    /// Bytes to drop from the upstream body (non-zero only when the upstream
    /// answered 200 with the full chunk despite our Range header).
    skip: u64,
    /// Exact number of bytes this piece must contribute to the client body.
    take: u64,
    attempts_used: usize,
    /// Log-safe host alias for failover warnings.
    target: String,
}

async fn fetch_chunk_piece(
    hub: &SieutamphimStreamHub,
    session: &HxSession,
    piece: &ChunkPiece,
    headers_timeout: Duration,
    retry: RetryPolicy,
    short_sid: &str,
    start_attempt: usize,
) -> Result<FetchedPiece, (u16, String)> {
    let token = chunk_token(
        session.md5_id,
        session.res_id,
        session.size,
        session.chunk_size,
        piece.idx,
    );
    let take = piece.intra_end - piece.intra_start + 1;
    let host_count = session.hosts.len();
    let start_index = (piece.idx as usize) % host_count;
    let mut last_status = 502u16;
    let mut last_message =
        "video-source-2 upstream chunk request failed without a response".to_string();
    if start_attempt >= MAX_CHUNK_ATTEMPTS {
        return Err((
            502,
            format!("video-source-2 chunk {} has no attempts left", piece.idx),
        ));
    }
    let mut attempt = start_attempt;
    while attempt < MAX_CHUNK_ATTEMPTS {
        let host = &session.hosts[(start_index + attempt) % host_count];
        let url = (hub.chunk_url)(host, session.size, &token);
        let target = chunk_target(host);
        let mut request = hub.client.get(&url);
        for (name, value) in &session.headers {
            request = request.header(name.clone(), value.clone());
        }
        request = request.header(
            reqwest::header::RANGE,
            format!("bytes={}-{}", piece.intra_start, piece.intra_end),
        );
        let last_attempt = attempt + 1 >= MAX_CHUNK_ATTEMPTS;
        match tokio::time::timeout(headers_timeout, request.send()).await {
            Err(_elapsed) => {
                last_status = 504;
                last_message =
                    format!("video-source-2 upstream chunk timed out after {headers_timeout:?}");
                log::warn!(
                    "[stream_proxy] video-source-2 session {short_sid} chunk {}: timeout from {target} (attempt {}/{MAX_CHUNK_ATTEMPTS})",
                    piece.idx,
                    attempt + 1
                );
            }
            Ok(Err(send_error)) => {
                last_status = 502;
                last_message = redact_urls(format!(
                    "video-source-2 upstream chunk request failed: {send_error}"
                ));
                log::warn!(
                    "[stream_proxy] video-source-2 session {short_sid} chunk {}: {last_message} from {target} (attempt {}/{MAX_CHUNK_ATTEMPTS})",
                    piece.idx,
                    attempt + 1
                );
            }
            Ok(Ok(response)) => {
                let status = response.status();
                if status.is_success() {
                    let skip = if status == reqwest::StatusCode::OK {
                        piece.intra_start
                    } else {
                        0
                    };
                    return Ok(FetchedPiece {
                        upstream: response,
                        skip,
                        take,
                        attempts_used: attempt + 1,
                        target,
                    });
                }
                let code = status.as_u16();
                if is_retryable_status(status) {
                    last_status = 502;
                    last_message = format!("video-source-2 upstream chunk returned HTTP {code}");
                    log::warn!(
                        "[stream_proxy] video-source-2 session {short_sid} chunk {}: upstream status {code} from {target} (attempt {}/{MAX_CHUNK_ATTEMPTS})",
                        piece.idx,
                        attempt + 1
                    );
                } else {
                    log::warn!(
                        "[stream_proxy] video-source-2 session {short_sid} chunk {}: upstream status {code} from {target} — not retryable",
                        piece.idx
                    );
                    return Err((502, format!("video-source-2 upstream returned HTTP {code}")));
                }
            }
        }
        if last_attempt {
            break;
        }
        sleep_retry_backoff(&retry, attempt - start_attempt).await;
        attempt += 1;
    }
    Err((last_status, last_message))
}

async fn handle_hx_video(
    context: &Arc<ProxyContext>,
    sid: &str,
    short_sid: &str,
    range: Option<HeaderValue>,
    is_head: bool,
) -> Response<ProxyBody> {
    let session = match context.sieutamphim.hx_session(sid) {
        Ok(session) => session,
        Err(error) => return lookup_error_response(short_sid, error),
    };
    let range_text = match range {
        None => None,
        Some(value) => match value.to_str() {
            Ok(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
            Ok(_) => None,
            Err(_) => return range_not_satisfiable(session.size),
        },
    };
    let byte_range = match parse_video_range(range_text.as_deref(), session.size) {
        Ok(byte_range) => byte_range,
        Err(RangeError::Invalid) => return range_not_satisfiable(session.size),
    };
    let length = byte_range.end - byte_range.start + 1;
    let status = if byte_range.has_range {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, VIDEO_MP4_CONTENT_TYPE)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, length.to_string());
    if byte_range.has_range {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!(
                "bytes {}-{}/{}",
                byte_range.start, byte_range.end, session.size
            ),
        );
    }
    if is_head {
        return builder
            .body(empty_body())
            .expect("hyper response builder always accepts this body");
    }
    let hub = Arc::clone(&context.sieutamphim);
    let headers_timeout = relay_headers_timeout(context);
    let first_piece = next_chunk_piece(byte_range.start, byte_range.end, &session);
    let first = match fetch_chunk_piece(
        &hub,
        &session,
        &first_piece,
        headers_timeout,
        context.retry,
        short_sid,
        0,
    )
    .await
    {
        Ok(fetched) => fetched,
        Err((code, message)) => {
            log::warn!(
                "[stream_proxy] video-source-2 session {short_sid} chunk {}: responding {code} before headers: {message}",
                first_piece.idx
            );
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY);
            return message_response(status, &message);
        }
    };
    let state = HxStreamState {
        hub,
        retry: context.retry,
        headers_timeout,
        idle_timeout: relay_body_idle_timeout(context),
        short_sid: short_sid.to_string(),
        session,
        end: byte_range.end,
        next_offset: first_piece.next_offset,
        current: Some(ActivePiece::new(first, first_piece)),
        finished: false,
    };
    builder
        .body(hx_stream_body(state))
        .expect("hyper response builder always accepts this body")
}

struct ActivePiece {
    stream: Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>,
    skip: u64,
    remaining: u64,
    /// Range currently being served; on failover this becomes the remaining
    /// sub-range of the same chunk.
    piece: ChunkPiece,
    attempts_used: usize,
    target: String,
    window_start: Instant,
    window_bytes: u64,
}

impl ActivePiece {
    fn new(fetched: FetchedPiece, piece: ChunkPiece) -> Self {
        Self {
            stream: Box::pin(fetched.upstream.bytes_stream()),
            skip: fetched.skip,
            remaining: fetched.take,
            piece,
            attempts_used: fetched.attempts_used,
            target: fetched.target,
            window_start: Instant::now(),
            window_bytes: 0,
        }
    }

    fn take(&self) -> u64 {
        self.piece.intra_end - self.piece.intra_start + 1
    }

    fn emitted(&self) -> u64 {
        self.take().saturating_sub(self.remaining)
    }

    fn can_failover(&self) -> bool {
        self.attempts_used < MAX_CHUNK_ATTEMPTS
    }

    fn watchdog_active(&self, config: &HxWatchdogConfig) -> bool {
        self.can_failover() && self.remaining > config.min_remaining_bytes
    }

    /// True when the current window fell below the throughput floor. A
    /// healthy completed window resets in place and returns false.
    fn watchdog_tripped(&mut self, config: &HxWatchdogConfig, now: Instant) -> bool {
        if !self.watchdog_active(config) {
            return false;
        }
        let elapsed = now.saturating_duration_since(self.window_start);
        if elapsed < config.window {
            return false;
        }
        let required = (config.min_bytes_per_sec as u128 * elapsed.as_millis() as u128) / 1000;
        if (self.window_bytes as u128) < required {
            return true;
        }
        self.window_start = now;
        self.window_bytes = 0;
        false
    }

    fn next_wait_limit(&self, config: &HxWatchdogConfig, idle_timeout: Duration) -> Duration {
        if !self.watchdog_active(config) {
            return idle_timeout;
        }
        let deadline = self.window_start + config.window;
        let until_deadline = deadline.saturating_duration_since(Instant::now());
        idle_timeout.min(until_deadline.max(Duration::from_millis(1)))
    }
}

struct HxStreamState {
    hub: Arc<SieutamphimStreamHub>,
    retry: RetryPolicy,
    headers_timeout: Duration,
    idle_timeout: Duration,
    short_sid: String,
    session: HxSession,
    end: u64,
    next_offset: u64,
    current: Option<ActivePiece>,
    finished: bool,
}

/// Drops the failed upstream body and retries only the bytes not yet emitted,
/// rotating to the next host within the bounded attempt budget.
async fn failover_hx_piece(
    hub: &Arc<SieutamphimStreamHub>,
    session: &HxSession,
    retry: RetryPolicy,
    headers_timeout: Duration,
    short_sid: &str,
    active: ActivePiece,
    reason: &str,
) -> Result<ActivePiece, (u16, String)> {
    let emitted = active.emitted();
    let resume_piece = ChunkPiece {
        idx: active.piece.idx,
        intra_start: active.piece.intra_start + emitted,
        intra_end: active.piece.intra_end,
        next_offset: active.piece.next_offset,
    };
    let attempts_used = active.attempts_used;
    let failed_target = active.target.clone();
    // Dropping the ActivePiece closes the upstream response/connection before
    // the next host request starts.
    drop(active);
    if attempts_used >= MAX_CHUNK_ATTEMPTS {
        log::warn!(
            "[stream_proxy] video-source-2 chunk {}: body failure on final attempt {attempts_used}/{MAX_CHUNK_ATTEMPTS} from {failed_target} after {emitted} bytes: {reason}",
            resume_piece.idx
        );
        return Err((
            502,
            format!(
                "video-source-2 chunk {} failed after {MAX_CHUNK_ATTEMPTS} attempts: {reason}",
                resume_piece.idx
            ),
        ));
    }
    log::warn!(
        "[stream_proxy] video-source-2 chunk {}: failover after {reason} from {failed_target} after {emitted} bytes (attempt {attempts_used}/{MAX_CHUNK_ATTEMPTS} failed)",
        resume_piece.idx
    );
    let fetched = fetch_chunk_piece(
        hub,
        session,
        &resume_piece,
        headers_timeout,
        retry,
        short_sid,
        attempts_used,
    )
    .await?;
    Ok(ActivePiece::new(fetched, resume_piece))
}

fn hx_stream_body(state: HxStreamState) -> ProxyBody {
    let frames = futures_util::stream::unfold(state, |mut state| async move {
        loop {
            if state.finished {
                return None;
            }
            if state.current.is_none() {
                if state.next_offset > state.end {
                    return None;
                }
                let piece = next_chunk_piece(state.next_offset, state.end, &state.session);
                match fetch_chunk_piece(
                    &state.hub,
                    &state.session,
                    &piece,
                    state.headers_timeout,
                    state.retry,
                    &state.short_sid,
                    0,
                )
                .await
                {
                    Ok(fetched) => {
                        state.next_offset = piece.next_offset;
                        state.current = Some(ActivePiece::new(fetched, piece));
                    }
                    Err((code, message)) => {
                        log::warn!(
                            "[stream_proxy] video-source-2 session {} chunk {}: mid-stream upstream failure ({code}): {message}",
                            state.short_sid,
                            piece.idx
                        );
                        state.finished = true;
                        return Some((
                            Err(io::Error::other(format!(
                                "video-source-2 upstream chunk failed: {message}"
                            ))),
                            state,
                        ));
                    }
                }
            }
            let Some(mut active) = state.current.take() else {
                continue;
            };
            let watchdog = state.hub.watchdog;
            let wait_limit = active.next_wait_limit(&watchdog, state.idle_timeout);
            let failure: String;
            match tokio::time::timeout(wait_limit, active.stream.next()).await {
                Err(_elapsed) => {
                    let now = Instant::now();
                    if active.watchdog_active(&watchdog)
                        && now.saturating_duration_since(active.window_start) >= watchdog.window
                    {
                        if active.watchdog_tripped(&watchdog, now) {
                            failure = format!(
                                "throughput below {} B/s over {:?}",
                                watchdog.min_bytes_per_sec, watchdog.window
                            );
                        } else {
                            // The window had enough bytes; re-arm and keep waiting.
                            state.current = Some(active);
                            continue;
                        }
                    } else {
                        failure = format!("upstream body idle for {:?}", state.idle_timeout);
                    }
                }
                Ok(None) => {
                    if active.remaining > 0 {
                        failure = format!("upstream body ended {} bytes early", active.remaining);
                    } else {
                        continue;
                    }
                }
                Ok(Some(Err(body_error))) => {
                    failure =
                        redact_urls(format!("video-source-2 upstream body error: {body_error}"));
                }
                Ok(Some(Ok(mut chunk))) => {
                    let received =
                        (chunk.len() as u64).min(active.skip.saturating_add(active.remaining));
                    active.window_bytes = active.window_bytes.saturating_add(received);
                    let now = Instant::now();
                    let watchdog_due = active.watchdog_active(&watchdog)
                        && now.saturating_duration_since(active.window_start) >= watchdog.window;
                    if watchdog_due && active.watchdog_tripped(&watchdog, now) {
                        failure = format!(
                            "throughput below {} B/s over {:?}",
                            watchdog.min_bytes_per_sec, watchdog.window
                        );
                    } else {
                        if active.skip > 0 {
                            let skip = active.skip;
                            if chunk.len() as u64 <= skip {
                                active.skip -= chunk.len() as u64;
                                state.current = Some(active);
                                continue;
                            }
                            chunk = chunk.slice(skip as usize..);
                            active.skip = 0;
                        }
                        let emit_len = (chunk.len() as u64).min(active.remaining);
                        let frame_bytes = if emit_len < chunk.len() as u64 {
                            chunk.slice(..emit_len as usize)
                        } else {
                            chunk
                        };
                        active.remaining -= emit_len;
                        if active.remaining > 0 {
                            state.current = Some(active);
                        }
                        return Some((Ok(Frame::data(frame_bytes)), state));
                    }
                }
            }
            let failed_idx = active.piece.idx;
            match failover_hx_piece(
                &state.hub,
                &state.session,
                state.retry,
                state.headers_timeout,
                &state.short_sid,
                active,
                &failure,
            )
            .await
            {
                Ok(next) => {
                    state.current = Some(next);
                }
                Err((code, message)) => {
                    log::warn!(
                        "[stream_proxy] video-source-2 chunk {failed_idx}: body failover exhausted ({code}): {message}"
                    );
                    state.finished = true;
                    return Some((
                        Err(io::Error::other(format!(
                            "video-source-2 upstream chunk failed: {message}"
                        ))),
                        state,
                    ));
                }
            }
        }
    });
    StreamBody::new(frames).boxed_unsync()
}

// ---------------------------------------------------------------------------
// kp HLS relay
// ---------------------------------------------------------------------------

async fn proxy_kp_resource(
    context: &Arc<ProxyContext>,
    short_sid: &str,
    kind: ResourceKind,
    index: usize,
    resource: KpResource,
    range: Option<HeaderValue>,
    is_head: bool,
) -> Response<ProxyBody> {
    let range_text = match range {
        None => None,
        Some(value) => match value.to_str() {
            Ok(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
            Ok(_) => None,
            Err(_) => return message_response(StatusCode::BAD_REQUEST, "invalid range header"),
        },
    };
    let headers_timeout = relay_headers_timeout(context);
    let upstream = match fetch_kp_upstream(
        context,
        &resource,
        range_text.as_deref(),
        headers_timeout,
        short_sid,
        kind,
        index,
    )
    .await
    {
        Ok(upstream) => upstream,
        Err((status, message)) => {
            log::warn!(
                "[stream_proxy] video-source-2 session {short_sid} kp {}/{index}: responding {status}: {message}",
                kind.route_name()
            );
            let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
            return message_response(status, &message);
        }
    };
    let status = upstream.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        log::warn!(
            "[stream_proxy] video-source-2 session {short_sid} kp {}/{index}: upstream 416 from {}",
            kind.route_name(),
            redacted_target(&resource.url)
        );
        return message_response(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "video-source-2 upstream range not satisfiable",
        );
    }
    if !status.is_success() {
        log::warn!(
            "[stream_proxy] video-source-2 session {short_sid} kp {}/{index}: upstream status {} from {}",
            kind.route_name(),
            status.as_u16(),
            redacted_target(&resource.url)
        );
        return message_response(
            StatusCode::BAD_GATEWAY,
            "video-source-2 upstream returned an error",
        );
    }
    let mut builder = Response::builder().status(status.as_u16());
    let content_type = kind
        .forced_content_type()
        .map(str::to_string)
        .or_else(|| {
            upstream
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
        })
        .unwrap_or_else(|| FALLBACK_KEY_CONTENT_TYPE.to_string());
    builder = builder.header(header::CONTENT_TYPE, content_type);
    for name in [
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::CONTENT_LENGTH,
    ] {
        if let Some(value) = upstream.headers().get(&name) {
            builder = builder.header(name, value.clone());
        }
    }
    let body = if is_head {
        empty_body()
    } else {
        kp_relay_body(
            upstream,
            relay_body_idle_timeout(context),
            short_sid.to_string(),
            kind,
            index,
        )
    };
    builder
        .body(body)
        .expect("hyper response builder always accepts this body")
}

async fn fetch_kp_upstream(
    context: &Arc<ProxyContext>,
    resource: &KpResource,
    range: Option<&str>,
    headers_timeout: Duration,
    short_sid: &str,
    kind: ResourceKind,
    index: usize,
) -> Result<reqwest::Response, (u16, String)> {
    let target = redacted_target(&resource.url);
    let mut attempt = 0usize;
    loop {
        let mut request = context
            .sieutamphim
            .client
            .get(resource.url.clone())
            .header(reqwest::header::ACCEPT_ENCODING, "identity");
        if let Some(range) = range {
            request = request.header(reqwest::header::RANGE, range);
        }
        let retry_needed = match tokio::time::timeout(headers_timeout, request.send()).await {
            Err(_elapsed) => {
                if attempt >= MAX_UPSTREAM_RETRIES {
                    return Err((
                        504,
                        format!(
                            "video-source-2 upstream did not respond within {headers_timeout:?}"
                        ),
                    ));
                }
                log::warn!(
                    "[stream_proxy] video-source-2 session {short_sid} kp {}/{index}: upstream timeout from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                    kind.route_name(),
                    attempt + 1
                );
                true
            }
            Ok(Err(send_error)) => {
                let detail = redact_urls(format!(
                    "video-source-2 upstream request failed: {send_error}"
                ));
                if attempt >= MAX_UPSTREAM_RETRIES {
                    return Err((502, detail));
                }
                log::warn!(
                    "[stream_proxy] video-source-2 session {short_sid} kp {}/{index}: {detail} from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                    kind.route_name(),
                    attempt + 1
                );
                true
            }
            Ok(Ok(response)) => {
                let status = response.status();
                if is_retryable_status(status) && attempt < MAX_UPSTREAM_RETRIES {
                    log::warn!(
                        "[stream_proxy] video-source-2 session {short_sid} kp {}/{index}: upstream status {} from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                        kind.route_name(),
                        status.as_u16(),
                        attempt + 1
                    );
                    true
                } else {
                    return Ok(response);
                }
            }
        };
        if retry_needed {
            sleep_retry_backoff(&context.retry, attempt).await;
            attempt += 1;
        }
    }
}

fn kp_relay_body(
    upstream: reqwest::Response,
    idle_timeout: Duration,
    short_sid: String,
    kind: ResourceKind,
    index: usize,
) -> ProxyBody {
    let stream = upstream.bytes_stream();
    let frames = futures_util::stream::unfold(
        (Box::pin(stream), false),
        move |(mut stream, done)| {
            let short_sid = short_sid.clone();
            async move {
                if done {
                    return None;
                }
                match tokio::time::timeout(idle_timeout, stream.next()).await {
                    Ok(Some(Ok(chunk))) => Some((Ok(Frame::data(chunk)), (stream, false))),
                    Ok(Some(Err(body_error))) => {
                        let message = redact_urls(format!(
                            "video-source-2 upstream body error: {body_error}"
                        ));
                        log::warn!(
                        "[stream_proxy] video-source-2 session {short_sid} kp {}/{index}: {message}",
                        kind.route_name()
                    );
                        Some((Err(io::Error::other(message)), (stream, true)))
                    }
                    Ok(None) => None,
                    Err(_elapsed) => {
                        log::warn!(
                        "[stream_proxy] video-source-2 session {short_sid} kp {}/{index}: upstream body idle for {idle_timeout:?} — aborting",
                        kind.route_name()
                    );
                        Some((
                            Err(io::Error::new(
                                io::ErrorKind::TimedOut,
                                format!("video-source-2 upstream body idle for {idle_timeout:?}"),
                            )),
                            (stream, true),
                        ))
                    }
                }
            }
        },
    );
    StreamBody::new(frames).boxed_unsync()
}
