//! HHPanda stream relay route of the localhost proxy:
//! `GET /stream/{capability}/v1/{sid}/entry.m3u8` returns the rewritten entry
//! playlist (HLS media playlist, or an M3U list of MP4 parts for `parts`),
//! `GET /stream/{capability}/v1/{sid}/{seg|key|map|part}/{index}` proxies one
//! server-side resource with `Range` passthrough.
//!
//! Sessions are only ever created server-side from a resolved
//! [`HhpandaResolveResult`] (never from a frontend-supplied URL), carry a
//! random unguessable id, expire after [`SESSION_TTL`] since the last access
//! and the session map is capped at [`MAX_SESSIONS`] (oldest evicted). Remote
//! URLs never appear in a playlist body returned to the client.
//!
//! Limitation (`parts`): parts are separate TikTok MP4 files served as an M3U
//! playlist, so mpv plays them back-to-back (sequential, not seamless) and
//! seeking across part boundaries is limited to what mpv can do with a
//! playlist of separate files.

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper::header::{self, HeaderValue};
use hyper::{Response, StatusCode};
use serde::Serialize;
use url::Url;

use super::response::message_response;
use super::types::{ProxyBody, ProxyContext};
use crate::hhpanda::{HhpandaPart, HhpandaResolveResult};

/// Idle lifetime of a relay session, refreshed on every access (entry or
/// resource request). Expired sessions answer 404 and are pruned on open/lookup.
pub(crate) const SESSION_TTL: Duration = Duration::from_secs(45 * 60);
/// Hard cap on live sessions; the least-recently-used session is evicted first.
pub(crate) const MAX_SESSIONS: usize = 64;
const MAX_RESOURCES: usize = 100_000;
const MAX_PARTS: usize = 512;
const MAX_PLAYLIST_BYTES: usize = 8 * 1024 * 1024;
const MAX_SID_LEN: usize = 64;

const ENTRY_FILE: &str = "entry.m3u8";
const HLS_PLAYLIST_CONTENT_TYPE: &str = "application/vnd.apple.mpegurl";
const PARTS_PLAYLIST_CONTENT_TYPE: &str = "audio/x-mpegurl";
const SEGMENT_CONTENT_TYPE: &str = "video/mp2t";
const PART_CONTENT_TYPE: &str = "video/mp4";
const MAP_CONTENT_TYPE: &str = "video/mp4";
const FALLBACK_KEY_CONTENT_TYPE: &str = "application/octet-stream";

/// Deadline for upstream response headers (same class as the Drive route).
const RELAY_HEADERS_TIMEOUT_FALLBACK: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Retries after the initial attempt for idempotent GETs (timeout/connect/429/5xx).
const MAX_UPSTREAM_RETRIES: usize = 2;
const MAX_REDIRECTS: usize = 5;
const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const TIKTOK_REFERER: &str = "https://www.tiktok.com/";
const DEFAULT_REMOTE_ORIGIN: &str = "https://streamfree.vip";
const SHORT_SID_CHARS: usize = 8;

/// Handle returned to the frontend: the localhost URL mpv loads plus the
/// resolved playback metadata (camelCase, matching the other commands).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaStreamHandle {
    pub url: String,
    pub engine: String,
    pub qtype: String,
    pub sv: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResourceKind {
    Segment,
    Key,
    Map,
    Part,
}

impl ResourceKind {
    fn route_name(self) -> &'static str {
        match self {
            Self::Segment => "seg",
            Self::Key => "key",
            Self::Map => "map",
            Self::Part => "part",
        }
    }

    fn from_route(name: &str) -> Option<Self> {
        match name {
            "seg" => Some(Self::Segment),
            "key" => Some(Self::Key),
            "map" => Some(Self::Map),
            "part" => Some(Self::Part),
            _ => None,
        }
    }

    /// Forced client-facing content type. `Key` keeps the upstream type:
    /// AES keys are arbitrary binary and must not be mislabeled.
    fn forced_content_type(self) -> Option<&'static str> {
        match self {
            Self::Segment => Some(SEGMENT_CONTENT_TYPE),
            Self::Part => Some(PART_CONTENT_TYPE),
            Self::Map => Some(MAP_CONTENT_TYPE),
            Self::Key => None,
        }
    }

    /// TikTok CDN parts are fetched with a browser Referer; HLS CDN URLs work
    /// without one.
    fn referer(self) -> Option<&'static str> {
        match self {
            Self::Part => Some(TIKTOK_REFERER),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
struct Resource {
    url: Url,
    kind: ResourceKind,
}

struct Session {
    entry: String,
    content_type: &'static str,
    resources: Vec<Resource>,
    last_access: Instant,
}

struct SessionPlan {
    entry: String,
    content_type: &'static str,
    resources: Vec<Resource>,
}

enum LookupError {
    NotFound,
    Expired,
}

/// Shared relay state: the upstream client plus the bounded session map. The
/// same `Arc` is held by the running proxy and by the Tauri commands.
pub(crate) struct HhpandaStreamHub {
    client: reqwest::Client,
    sessions: Mutex<HashMap<String, Session>>,
    ttl: Duration,
    max_sessions: usize,
}

impl HhpandaStreamHub {
    pub(crate) fn new() -> Result<Arc<Self>, String> {
        Self::with_config(SESSION_TTL, MAX_SESSIONS)
    }

    pub(crate) fn with_config(ttl: Duration, max_sessions: usize) -> Result<Arc<Self>, String> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(BROWSER_USER_AGENT)
            .build()
            .map_err(|error| format!("video-source-1 relay client: {error}"))?;
        Ok(Arc::new(Self {
            client,
            sessions: Mutex::new(HashMap::new()),
            ttl,
            max_sessions: max_sessions.max(1),
        }))
    }

    /// Registers a session built purely from a server-side resolve result and
    /// returns the localhost handle for mpv. Rejects unplayable payloads before
    /// touching the session map.
    pub(crate) fn open_stream(
        &self,
        resolved: &HhpandaResolveResult,
        port: u16,
        capability: &str,
    ) -> Result<HhpandaStreamHandle, String> {
        let sid = uuid::Uuid::new_v4().simple().to_string();
        let prefix = format!("/stream/{capability}/v1/{sid}");
        let plan = build_plan(resolved, &prefix)?;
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
                entry: plan.entry,
                content_type: plan.content_type,
                resources: plan.resources,
                last_access: now,
            },
        );
        drop(sessions);
        Ok(HhpandaStreamHandle {
            url: format!("http://127.0.0.1:{port}{prefix}/{ENTRY_FILE}"),
            engine: resolved.engine.clone(),
            qtype: resolved.qtype.clone(),
            sv: resolved.sv,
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

    fn entry(&self, sid: &str) -> Result<(String, &'static str), LookupError> {
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        let Some(session) = sessions.get_mut(sid) else {
            return Err(LookupError::NotFound);
        };
        if now.saturating_duration_since(session.last_access) > self.ttl {
            sessions.remove(sid);
            return Err(LookupError::Expired);
        }
        session.last_access = now;
        Ok((session.entry.clone(), session.content_type))
    }

    fn resource(
        &self,
        sid: &str,
        kind: ResourceKind,
        index: usize,
    ) -> Result<Resource, LookupError> {
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        let Some(session) = sessions.get_mut(sid) else {
            return Err(LookupError::NotFound);
        };
        if now.saturating_duration_since(session.last_access) > self.ttl {
            sessions.remove(sid);
            return Err(LookupError::Expired);
        }
        let Some(resource) = session.resources.get(index).cloned() else {
            return Err(LookupError::NotFound);
        };
        if resource.kind != kind {
            return Err(LookupError::NotFound);
        }
        session.last_access = now;
        Ok(resource)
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

fn is_retryable_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 429 | 500 | 502 | 503 | 504)
}

pub(super) async fn handle_hhpanda_request(
    context: &Arc<ProxyContext>,
    rest: &str,
    range: Option<HeaderValue>,
) -> Response<ProxyBody> {
    let Some((sid, action)) = rest.split_once('/') else {
        return message_response(StatusCode::BAD_REQUEST, "invalid hhpanda path");
    };
    let valid_sid = !sid.is_empty()
        && sid.len() <= MAX_SID_LEN
        && sid
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if !valid_sid {
        return message_response(StatusCode::NOT_FOUND, "unknown hhpanda session");
    }
    let short = short_sid(sid);
    if action == ENTRY_FILE {
        return match context.hhpanda.entry(sid) {
            Ok((entry, content_type)) => playlist_response(content_type, entry),
            Err(error) => lookup_error_response(&short, error),
        };
    }
    let Some((kind_raw, index_raw)) = action.split_once('/') else {
        return message_response(StatusCode::NOT_FOUND, "unknown hhpanda path");
    };
    let Some(kind) = ResourceKind::from_route(kind_raw) else {
        return message_response(StatusCode::NOT_FOUND, "unknown hhpanda path");
    };
    let Some(index) = parse_index(index_raw) else {
        return message_response(StatusCode::NOT_FOUND, "unknown hhpanda resource");
    };
    let resource = match context.hhpanda.resource(sid, kind, index) {
        Ok(resource) => resource,
        Err(error) => return lookup_error_response(&short, error),
    };
    proxy_resource(context, &short, kind, index, resource, range).await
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

fn lookup_error_response(short_sid: &str, error: LookupError) -> Response<ProxyBody> {
    match error {
        LookupError::NotFound => {
            log::debug!(
                "[stream_proxy] video-source-1 session {short_sid}: not found or wrong resource"
            );
            message_response(StatusCode::NOT_FOUND, "unknown hhpanda session or resource")
        }
        LookupError::Expired => {
            log::debug!("[stream_proxy] video-source-1 session {short_sid}: expired");
            message_response(StatusCode::NOT_FOUND, "hhpanda session expired")
        }
    }
}

fn playlist_response(content_type: &'static str, entry: String) -> Response<ProxyBody> {
    let body = Full::new(bytes::Bytes::from(entry))
        .map_err(|never: std::convert::Infallible| -> io::Error { match never {} })
        .boxed_unsync();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .expect("static playlist response always builds")
}

fn build_plan(resolved: &HhpandaResolveResult, prefix: &str) -> Result<SessionPlan, String> {
    match resolved.engine.as_str() {
        "parts" => build_parts_plan(resolved, prefix),
        "mse" | "native" => build_hls_plan(resolved, prefix),
        other => Err(format!(
            "video-source-1: unsupported engine {:?}",
            truncate_log(other, 32)
        )),
    }
}

fn build_parts_plan(resolved: &HhpandaResolveResult, prefix: &str) -> Result<SessionPlan, String> {
    if resolved.parts.is_empty() {
        return Err("video-source-1: parts payload has no parts".to_string());
    }
    if resolved.parts.len() > MAX_PARTS {
        return Err(format!(
            "video-source-1: too many parts ({})",
            resolved.parts.len()
        ));
    }
    let mut resources = Vec::with_capacity(resolved.parts.len());
    let mut entry = String::from("#EXTM3U\n");
    for (index, part) in resolved.parts.iter().enumerate() {
        let url = parse_remote_part_url(part)?;
        resources.push(Resource {
            url,
            kind: ResourceKind::Part,
        });
        entry.push_str(&format!(
            "#EXTINF:-1,Part {}\n{prefix}/part/{index}\n",
            index + 1
        ));
    }
    Ok(SessionPlan {
        entry,
        content_type: PARTS_PLAYLIST_CONTENT_TYPE,
        resources,
    })
}

fn parse_remote_part_url(part: &HhpandaPart) -> Result<Url, String> {
    let url =
        Url::parse(part.url.trim()).map_err(|_| "video-source-1: invalid part url".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(format!(
            "video-source-1: refusing part url scheme {:?}",
            url.scheme()
        ));
    }
    Ok(url)
}

fn build_hls_plan(resolved: &HhpandaResolveResult, prefix: &str) -> Result<SessionPlan, String> {
    if resolved.playlists.is_empty() {
        return Err("video-source-1: HLS payload has no playlists".to_string());
    }
    let (playlist_key, text) = select_media_playlist(resolved)?;
    if text.len() > MAX_PLAYLIST_BYTES {
        return Err("video-source-1: media playlist is too large".to_string());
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
                let rewritten =
                    rewrite_uri_tag(trimmed, &playlist_key, resolved, prefix, &mut resources)?;
                entry.push_str(&rewritten);
            } else {
                entry.push_str(line);
            }
            entry.push('\n');
            continue;
        }
        if resources.len() >= MAX_RESOURCES {
            return Err("video-source-1: playlist has too many resources".to_string());
        }
        let url = resolve_media_url(&playlist_key, trimmed, resolved.embed_url.as_deref())?;
        let index = resources.len();
        resources.push(Resource {
            url,
            kind: ResourceKind::Segment,
        });
        entry.push_str(&format!("{prefix}/seg/{index}"));
        entry.push('\n');
        segment_count += 1;
    }
    if segment_count == 0 {
        return Err("video-source-1: media playlist has no segments".to_string());
    }
    Ok(SessionPlan {
        entry,
        content_type: HLS_PLAYLIST_CONTENT_TYPE,
        resources,
    })
}

/// Rewrites every `URI="..."` attribute of a playlist tag (`EXT-X-KEY`,
/// `EXT-X-SESSION-KEY`, `EXT-X-MAP`, ...) to a local relay endpoint:
/// key/session-key -> `key/{i}` (upstream content type kept), map -> `map/{i}`,
/// any other auxiliary URI -> `key/{i}` as a passthrough resource.
fn rewrite_uri_tag(
    line: &str,
    playlist_key: &str,
    resolved: &HhpandaResolveResult,
    prefix: &str,
    resources: &mut Vec<Resource>,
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
            return Err("video-source-1: unterminated URI attribute in playlist".to_string());
        };
        let reference = &after[..end];
        if resources.len() >= MAX_RESOURCES {
            return Err("video-source-1: playlist has too many resources".to_string());
        }
        let url = resolve_media_url(playlist_key, reference, resolved.embed_url.as_deref())?;
        let index = resources.len();
        resources.push(Resource { url, kind });
        out.push_str(&format!("{prefix}/{}/{}", kind.route_name(), index));
        out.push('"');
        rest = &after[end + 1..];
    }
    Ok(out)
}

fn text_has_media_segments(text: &str) -> bool {
    let mut has_extinf = false;
    let mut has_uri = false;
    let mut has_stream_inf = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with("#EXTINF") {
            has_extinf = true;
        } else if trimmed.starts_with("#EXT-X-STREAM-INF") {
            has_stream_inf = true;
        } else if !trimmed.starts_with('#') {
            has_uri = true;
        }
    }
    has_uri && (has_extinf || !has_stream_inf)
}

/// Picks the media playlist to serve: the master's referenced variant(s) that
/// actually contain segments, then any playlist in the map with segments.
/// (A master with a single variant is collapsed to that variant.)
fn select_media_playlist(resolved: &HhpandaResolveResult) -> Result<(String, String), String> {
    let playlists = &resolved.playlists;
    let mut candidates: Vec<String> = Vec::new();
    if let Some(master_key) = &resolved.master {
        if let Some(master_text) = playlists.get(master_key) {
            for line in master_text.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if let Some(reference_key) = resolve_playlist_key(master_key, trimmed, playlists) {
                    if !candidates.contains(&reference_key) {
                        candidates.push(reference_key);
                    }
                }
            }
            if text_has_media_segments(master_text) && !candidates.contains(master_key) {
                candidates.push(master_key.clone());
            }
        }
    }
    for key in playlists.keys() {
        if !candidates.contains(key) {
            candidates.push(key.clone());
        }
    }
    for key in candidates {
        if let Some(text) = playlists.get(&key) {
            if text_has_media_segments(text) {
                return Ok((key, text.clone()));
            }
        }
    }
    Err("video-source-1: no playable HLS media playlist with segments".to_string())
}

/// Maps a playlist reference (relative or absolute) to a key in `playlists`.
fn resolve_playlist_key(
    current_key: &str,
    reference: &str,
    playlists: &BTreeMap<String, String>,
) -> Option<String> {
    let reference = reference.trim();
    if reference.is_empty() {
        return None;
    }
    if playlists.contains_key(reference) {
        return Some(reference.to_string());
    }
    let base = Url::parse(&format!(
        "https://local.invalid{}",
        ensure_leading_slash(current_key)
    ))
    .ok()?;
    let joined = base.join(reference).ok()?;
    let path = joined.path();
    if playlists.contains_key(path) {
        return Some(path.to_string());
    }
    let trimmed = path.trim_start_matches('/');
    playlists
        .keys()
        .find(|key| key.trim_start_matches('/') == trimmed)
        .cloned()
}

fn ensure_leading_slash(path: &str) -> String {
    if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    }
}

/// Resolves a playlist media/attribute URI against the playlist's own path
/// (and the embed origin when it is http/https). Only http/https URLs pass.
fn resolve_media_url(
    playlist_key: &str,
    reference: &str,
    embed_url: Option<&str>,
) -> Result<Url, String> {
    let reference = reference.trim();
    if reference.is_empty() {
        return Err("video-source-1: empty media URI in playlist".to_string());
    }
    let mut base = embed_url
        .and_then(|raw| Url::parse(raw).ok())
        .filter(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some())
        .unwrap_or_else(|| Url::parse(DEFAULT_REMOTE_ORIGIN).expect("default remote origin"));
    base.set_path(&ensure_leading_slash(playlist_key));
    base.set_query(None);
    base.set_fragment(None);
    let joined = base
        .join(reference)
        .map_err(|_| "video-source-1: invalid media URI in playlist".to_string())?;
    if !matches!(joined.scheme(), "http" | "https") || joined.host_str().is_none() {
        return Err(format!(
            "video-source-1: refusing media URL scheme {:?}",
            joined.scheme()
        ));
    }
    Ok(joined)
}

async fn proxy_resource(
    context: &Arc<ProxyContext>,
    short_sid: &str,
    kind: ResourceKind,
    index: usize,
    resource: Resource,
    range: Option<HeaderValue>,
) -> Response<ProxyBody> {
    let range_text = match range {
        None => None,
        Some(value) => match value.to_str() {
            Ok(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
            Ok(_) => None,
            Err(_) => return message_response(StatusCode::BAD_REQUEST, "invalid range header"),
        },
    };
    let headers_timeout = if context.headers_timeout.is_zero() {
        RELAY_HEADERS_TIMEOUT_FALLBACK
    } else {
        context.headers_timeout
    };
    let upstream = match fetch_upstream(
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
                "[stream_proxy] video-source-1 session {short_sid} {}/{index}: responding {status}: {message}",
                kind.route_name()
            );
            let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
            return message_response(status, &message);
        }
    };
    let status = upstream.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        log::warn!(
            "[stream_proxy] video-source-1 session {short_sid} {}/{index}: upstream 416 from {}",
            kind.route_name(),
            redacted_target(&resource.url)
        );
        return message_response(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "video-source-1 upstream range not satisfiable",
        );
    }
    if !status.is_success() {
        log::warn!(
            "[stream_proxy] video-source-1 session {short_sid} {}/{index}: upstream status {} from {}",
            kind.route_name(),
            status.as_u16(),
            redacted_target(&resource.url)
        );
        return message_response(
            StatusCode::BAD_GATEWAY,
            "video-source-1 upstream returned an error",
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
    let body = relay_body(
        upstream,
        context.body_idle_timeout,
        short_sid.to_string(),
        kind,
        index,
    );
    builder
        .body(body)
        .expect("hyper response builder always accepts this body")
}

async fn fetch_upstream(
    context: &Arc<ProxyContext>,
    resource: &Resource,
    range: Option<&str>,
    headers_timeout: Duration,
    short_sid: &str,
    kind: ResourceKind,
    index: usize,
) -> Result<reqwest::Response, (u16, String)> {
    let target = redacted_target(&resource.url);
    let mut attempt = 0usize;
    loop {
        let mut request = context.hhpanda.client.get(resource.url.clone());
        if let Some(range) = range {
            request = request.header(reqwest::header::RANGE, range);
        }
        if let Some(referer) = kind.referer() {
            request = request.header(reqwest::header::REFERER, referer);
        }
        let delay_needed = match tokio::time::timeout(headers_timeout, request.send()).await {
            Err(_elapsed) => {
                if attempt >= MAX_UPSTREAM_RETRIES {
                    return Err((
                        504,
                        format!(
                            "video-source-1 upstream did not respond within {headers_timeout:?}"
                        ),
                    ));
                }
                log::warn!(
                    "[stream_proxy] video-source-1 session {short_sid} {}/{index}: upstream timeout from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                    kind.route_name(),
                    attempt + 1
                );
                true
            }
            Ok(Err(send_error)) => {
                let detail = super::upstream::redact_urls(format!(
                    "video-source-1 upstream request failed: {send_error}"
                ));
                if attempt >= MAX_UPSTREAM_RETRIES {
                    return Err((502, detail));
                }
                log::warn!(
                    "[stream_proxy] video-source-1 session {short_sid} {}/{index}: {detail} from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                    kind.route_name(),
                    attempt + 1
                );
                true
            }
            Ok(Ok(response)) => {
                let status = response.status();
                if is_retryable_status(status) && attempt < MAX_UPSTREAM_RETRIES {
                    log::warn!(
                        "[stream_proxy] video-source-1 session {short_sid} {}/{index}: upstream status {} from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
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
        debug_assert!(delay_needed);
        tokio::time::sleep(retry_backoff(context, attempt)).await;
        attempt += 1;
    }
}

fn retry_backoff(context: &ProxyContext, attempt: usize) -> Duration {
    let backoffs = &context.retry.backoffs;
    backoffs
        .get(attempt)
        .or_else(|| backoffs.last())
        .copied()
        .unwrap_or(Duration::ZERO)
}

fn relay_body(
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
                        let message = super::upstream::redact_urls(format!(
                            "video-source-1 upstream body error: {body_error}"
                        ));
                        log::warn!(
                            "[stream_proxy] video-source-1 session {short_sid} {}/{index}: {message}",
                            kind.route_name()
                        );
                        Some((Err(io::Error::other(message)), (stream, true)))
                    }
                    Ok(None) => None,
                    Err(_elapsed) => {
                        log::warn!(
                            "[stream_proxy] video-source-1 session {short_sid} {}/{index}: upstream body idle for {idle_timeout:?} — aborting",
                            kind.route_name()
                        );
                        Some((
                            Err(io::Error::new(
                                io::ErrorKind::TimedOut,
                                format!("video-source-1 upstream body idle for {idle_timeout:?}"),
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
