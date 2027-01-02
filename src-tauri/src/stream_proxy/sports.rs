//! Live sports HLS relay route (`sports/`) of the localhost proxy.
//!
//! - `GET /stream/{capability}/sports/{sid}/entry.m3u8` fetches the upstream
//!   master/media playlist FRESH on every request (never a snapshot), picks the
//!   highest-bandwidth variant below [`MAX_VARIANT_BANDWIDTH_BPS`], and rewrites
//!   every segment / URI tag to a local relay path.
//! - `.../seg/{index}`, `.../map/{index}`, `.../key/{index}` proxy one upstream
//!   resource with the session's Referer header and `Range` forwarding.
//!
//! Sessions are created server-side only from a freshly resolved target, ids
//! are random, keepalive is refreshed by every playlist/segment request, and
//! switching source for the same match grace-closes the previous session for
//! [`GRACE_CLOSE_DURATION`] so in-flight segments do not 404. Upstream URLs and
//! Referers never appear in responses or logs.

use std::collections::HashMap;
use std::convert::Infallible;
use std::io;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper::header::{self, HeaderValue};
use hyper::{Response, StatusCode};
use serde::Serialize;
use url::Url;

use super::response::message_response;
use super::types::{ProxyBody, ProxyContext};

/// Idle lifetime since the last playlist/segment request; every request
/// refreshes it so short client pauses between segments never kill a stream.
pub(crate) const SESSION_TTL: Duration = Duration::from_secs(45 * 60);
/// When switching source for the same match, the old session keeps serving
/// segments for this long to avoid 404s on already-buffered playlist entries.
pub(crate) const GRACE_CLOSE_DURATION: Duration = Duration::from_secs(30);
pub(crate) const MAX_SESSIONS: usize = 64;
/// Ceiling for variant selection: 1080p live sports fits under 8 Mbps; higher
/// variants stall more often on residential links.
pub(crate) const MAX_VARIANT_BANDWIDTH_BPS: u64 = 8_000_000;
const MAX_RESOURCES: usize = 100_000;
const MAX_PLAYLIST_BYTES: usize = 8 * 1024 * 1024;
const MAX_SID_LEN: usize = 64;
const SHORT_SID_CHARS: usize = 8;
const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const PLAYLIST_TIMEOUT: Duration = Duration::from_secs(20);
const BODY_IDLE_FALLBACK: Duration = Duration::from_secs(20);
const MAX_UPSTREAM_RETRIES: usize = 2;
const RETRY_BASE_DELAY: Duration = Duration::from_millis(200);
const PLAYLIST_ACCEPT: &str = "application/vnd.apple.mpegurl,application/x-mpegURL,*/*;q=0.8";
const HLS_CONTENT_TYPE: &str = "application/vnd.apple.mpegurl";
const SEGMENT_CONTENT_TYPE: &str = "video/mp2t";
const MAP_CONTENT_TYPE: &str = "video/mp4";
const FALLBACK_CONTENT_TYPE: &str = "application/octet-stream";
const ENTRY_ACTION: &str = "entry.m3u8";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SportsStreamHandle {
    pub url: String,
    pub match_id: String,
    pub source_id: String,
}

/// Relay health for one live sports session: active, the count of consecutive
/// upstream segment failures since the last successful segment, and the
/// estimated delay behind the live edge when the manifest carries
/// `EXT-X-PROGRAM-DATE-TIME` (null when it does not).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SportsStreamHealth {
    pub active: bool,
    pub consecutive_failures: u32,
    pub live_latency_ms: Option<i64>,
}

/// PDT window parsed from a media playlist: first and last program date time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct LivePdtWindow {
    pub first_ms: i64,
    pub last_ms: i64,
}

/// Extracts first/last `#EXT-X-PROGRAM-DATE-TIME` tags (ISO-8601 with any
/// offset and optional fractional seconds). Malformed tags are ignored; no
/// valid tag returns None instead of inventing a delay.
pub(crate) fn parse_program_date_time(text: &str) -> Option<LivePdtWindow> {
    let mut first = None;
    let mut last = None;
    for raw in text.lines() {
        let Some(value) = raw
            .trim()
            .strip_prefix("#EXT-X-PROGRAM-DATE-TIME:")
        else {
            continue;
        };
        let Some(ms) = parse_pdt_ms(value.trim()) else {
            continue;
        };
        if first.is_none() {
            first = Some(ms);
        }
        last = Some(ms);
    }
    Some(LivePdtWindow {
        first_ms: first?,
        last_ms: last?,
    })
}

fn parse_pdt_ms(raw: &str) -> Option<i64> {
    let seconds = crate::sports::time::parse_iso_rfc3339(raw)?;
    let millis = fractional_millis(raw);
    seconds.checked_mul(1000)?.checked_add(millis)
}

fn fractional_millis(raw: &str) -> i64 {
    let Some((before, after)) = raw.split_once('.') else {
        return 0;
    };
    // Only a fraction attached to the seconds field counts (not an offset).
    if before.len() < 19 {
        return 0;
    }
    let digits: String = after
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .take(3)
        .collect();
    if digits.is_empty() {
        return 0;
    }
    let mut millis = digits.parse::<i64>().unwrap_or(0);
    for _ in digits.len()..3 {
        millis *= 10;
    }
    millis
}

/// Delay behind the live-edge PDT, clamped at zero so clock skew between the
/// upstream packager and the local machine never renders a negative delay.
pub(crate) fn live_latency_ms(live_edge_ms: i64, now_ms: i64) -> i64 {
    now_ms.saturating_sub(live_edge_ms).max(0)
}

fn wall_clock_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SportsResourceKind {
    Segment,
    Map,
    Key,
}

impl SportsResourceKind {
    fn route_name(self) -> &'static str {
        match self {
            Self::Segment => "seg",
            Self::Map => "map",
            Self::Key => "key",
        }
    }

    fn from_route(value: &str) -> Option<Self> {
        match value {
            "seg" => Some(Self::Segment),
            "map" => Some(Self::Map),
            "key" => Some(Self::Key),
            _ => None,
        }
    }

    fn forced_content_type(self) -> Option<&'static str> {
        match self {
            Self::Segment => Some(SEGMENT_CONTENT_TYPE),
            Self::Map => Some(MAP_CONTENT_TYPE),
            Self::Key => None,
        }
    }
}

#[derive(Clone)]
struct SportsResource {
    url: Url,
    kind: SportsResourceKind,
}

struct SessionData {
    match_id: String,
    playlist_url: Url,
    referer: Option<String>,
    resources: Vec<SportsResource>,
    resource_index: HashMap<String, usize>,
    last_access: Instant,
    closing_until: Option<Instant>,
    consecutive_failures: u32,
    /// Last playlist's live-edge program date time (Unix ms), None when the
    /// current manifest has no valid PDT.
    live_edge_ms: Option<i64>,
}

struct SessionView {
    playlist_url: Url,
    referer: Option<String>,
}

struct ResourceView {
    url: Url,
    referer: Option<String>,
}

enum LookupError {
    NotFound,
    Expired,
}

enum ResourceAddError {
    Session,
    TooMany,
}

pub(crate) struct SportsStreamHub {
    client: reqwest::Client,
    sessions: Mutex<HashMap<String, SessionData>>,
    ttl: Duration,
    grace: Duration,
    max_sessions: usize,
    retry_base_delay: Duration,
}

impl SportsStreamHub {
    pub(crate) fn new() -> Result<Arc<Self>, String> {
        Self::with_options(
            SESSION_TTL,
            GRACE_CLOSE_DURATION,
            MAX_SESSIONS,
            RETRY_BASE_DELAY,
        )
    }

    #[cfg(test)]
    pub(crate) fn with_test_options(
        ttl: Duration,
        grace: Duration,
        max_sessions: usize,
    ) -> Result<Arc<Self>, String> {
        Self::with_options(ttl, grace, max_sessions, Duration::ZERO)
    }

    fn with_options(
        ttl: Duration,
        grace: Duration,
        max_sessions: usize,
        retry_base_delay: Duration,
    ) -> Result<Arc<Self>, String> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(crate::sports::USER_AGENT)
            .use_rustls_tls()
            .build()
            .map_err(|_| "sports relay client init failed".to_string())?;
        Ok(Arc::new(Self {
            client,
            sessions: Mutex::new(HashMap::new()),
            ttl,
            grace,
            max_sessions: max_sessions.max(1),
            retry_base_delay,
        }))
    }

    pub(crate) async fn open_stream(
        &self,
        upstream_url: &str,
        referer: Option<&str>,
        match_id: &str,
        source_id: &str,
        port: u16,
        capability: &str,
    ) -> Result<SportsStreamHandle, String> {
        let playlist_url = parse_http_url(upstream_url)
            .map_err(|_| "sports stream: invalid playlist url".to_string())?;
        let referer = referer
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let sid = uuid::Uuid::new_v4().simple().to_string();
        let short = short_sid(&sid);

        // Validate reachability now so a dead source errors at open, without
        // keeping the fetched playlist as a snapshot.
        self.resolve_media_playlist(&playlist_url, referer.as_deref(), &short)
            .await
            .map_err(|(_, message)| message)?;

        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        sessions.retain(|_, session| match session.closing_until {
            Some(deadline) => now <= deadline,
            None => now.saturating_duration_since(session.last_access) <= self.ttl,
        });
        for session in sessions.values_mut() {
            if session.match_id == match_id && session.closing_until.is_none() {
                session.closing_until = Some(now + self.grace);
            }
        }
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
            SessionData {
                match_id: match_id.to_string(),
                playlist_url,
                referer,
                resources: Vec::new(),
                resource_index: HashMap::new(),
                last_access: now,
                closing_until: None,
                consecutive_failures: 0,
                live_edge_ms: None,
            },
        );
        drop(sessions);
        Ok(SportsStreamHandle {
            url: format!(
                "http://127.0.0.1:{port}/stream/{capability}/sports/{sid}/{ENTRY_ACTION}"
            ),
            match_id: match_id.to_string(),
            source_id: source_id.to_string(),
        })
    }

    pub(crate) fn close_session(&self, sid: &str) -> bool {
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        let Some(session) = sessions.get_mut(sid) else {
            return false;
        };
        if session.closing_until.is_none() {
            session.closing_until = Some(now + self.grace);
        }
        true
    }

    pub(crate) fn note_resource_failure(&self, sid: &str) {
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        let Some(session) = sessions.get_mut(sid) else {
            return;
        };
        if check_session_active(session, now, self.ttl).is_ok() {
            session.consecutive_failures = session.consecutive_failures.saturating_add(1);
        }
    }

    pub(crate) fn note_resource_success(&self, sid: &str) {
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        let Some(session) = sessions.get_mut(sid) else {
            return;
        };
        if check_session_active(session, now, self.ttl).is_ok() {
            session.consecutive_failures = 0;
        }
    }

    pub(crate) fn stream_health(&self, sid: &str, now: Instant) -> SportsStreamHealth {
        let sessions = lock_sessions(&self.sessions);
        let session = sessions.get(sid).filter(|session| {
            session.closing_until.is_none()
                && now.saturating_duration_since(session.last_access) <= self.ttl
        });
        let active = session.is_some();
        let consecutive_failures = session.map_or(0, |session| session.consecutive_failures);
        let live_latency_ms = session
            .and_then(|session| session.live_edge_ms)
            .map(|edge_ms| live_latency_ms(edge_ms, wall_clock_ms()));
        SportsStreamHealth {
            active,
            consecutive_failures,
            live_latency_ms,
        }
    }

    fn set_live_edge_ms(&self, sid: &str, live_edge_ms: Option<i64>, now: Instant) {
        let _ = self.with_active_session(sid, now, |session| {
            session.live_edge_ms = live_edge_ms;
        });
    }

    fn with_active_session<T>(
        &self,
        sid: &str,
        now: Instant,
        work: impl FnOnce(&mut SessionData) -> T,
    ) -> Result<T, LookupError> {
        let mut sessions = lock_sessions(&self.sessions);
        let status = match sessions.get(sid) {
            Some(session) => check_session_active(session, now, self.ttl),
            None => return Err(LookupError::NotFound),
        };
        if let Err(error) = status {
            sessions.remove(sid);
            return Err(error);
        }
        let session = sessions.get_mut(sid).expect("session checked active");
        session.last_access = now;
        Ok(work(session))
    }

    fn session_view(&self, sid: &str, now: Instant) -> Result<SessionView, LookupError> {
        self.with_active_session(sid, now, |session| SessionView {
            playlist_url: session.playlist_url.clone(),
            referer: session.referer.clone(),
        })
    }

    fn resource_view(
        &self,
        sid: &str,
        kind: SportsResourceKind,
        index: usize,
        now: Instant,
    ) -> Result<ResourceView, LookupError> {
        self.with_active_session(sid, now, |session| {
            let Some(resource) = session.resources.get(index) else {
                return Err(LookupError::NotFound);
            };
            if resource.kind != kind {
                return Err(LookupError::NotFound);
            }
            Ok(ResourceView {
                url: resource.url.clone(),
                referer: session.referer.clone(),
            })
        })?
    }

    fn register_resource(
        &self,
        sid: &str,
        kind: SportsResourceKind,
        url: Url,
        now: Instant,
    ) -> Result<usize, ResourceAddError> {
        self.with_active_session(sid, now, |session| {
            let key = format!("{}|{}", kind.route_name(), url.as_str());
            if let Some(index) = session.resource_index.get(&key) {
                return Ok(*index);
            }
            if session.resources.len() >= MAX_RESOURCES {
                return Err(ResourceAddError::TooMany);
            }
            let index = session.resources.len();
            session.resources.push(SportsResource { url, kind });
            session.resource_index.insert(key, index);
            Ok(index)
        })
        .map_err(|_| ResourceAddError::Session)?
    }

    async fn resolve_media_playlist(
        &self,
        start: &Url,
        referer: Option<&str>,
        short_sid: &str,
    ) -> Result<(Url, String), (u16, String)> {
        let (final_url, text) = self
            .fetch_playlist_text(start, referer, short_sid)
            .await?;
        if is_master_playlist(&text) {
            let variant_url = select_variant_uri(&text, &final_url)
                .ok_or_else(|| (502, "sports master playlist has no variant".to_string()))?;
            let (variant_final, variant_text) = self
                .fetch_playlist_text(&variant_url, referer, short_sid)
                .await?;
            if is_master_playlist(&variant_text) {
                return Err((
                    502,
                    "sports nested master playlist is not supported".to_string(),
                ));
            }
            ensure_m3u8(&variant_text)?;
            Ok((variant_final, variant_text))
        } else {
            ensure_m3u8(&text)?;
            Ok((final_url, text))
        }
    }

    async fn fetch_playlist_text(
        &self,
        url: &Url,
        referer: Option<&str>,
        short_sid: &str,
    ) -> Result<(Url, String), (u16, String)> {
        let target = redacted_target(url);
        let mut attempt = 0usize;
        loop {
            let mut request = self
                .client
                .get(url.clone())
                .header(reqwest::header::ACCEPT, PLAYLIST_ACCEPT)
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(referer) = referer {
                request = request.header(reqwest::header::REFERER, referer);
            }
            match tokio::time::timeout(PLAYLIST_TIMEOUT, request.send()).await {
                Err(_elapsed) => {
                    if attempt >= MAX_UPSTREAM_RETRIES {
                        log::warn!(
                            "[stream_proxy] sports session {short_sid} playlist timed out from {target}"
                        );
                        return Err((504, "sports upstream timed out".to_string()));
                    }
                    log::warn!(
                        "[stream_proxy] sports session {short_sid} playlist timeout from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                        attempt + 1
                    );
                }
                Ok(Err(send_error)) => {
                    let class = crate::log_redaction::reqwest_error_class(&send_error);
                    if attempt >= MAX_UPSTREAM_RETRIES {
                        log::warn!(
                            "[stream_proxy] sports session {short_sid} playlist request failed ({class}) from {target}"
                        );
                        return Err((502, "sports upstream request failed".to_string()));
                    }
                    log::warn!(
                        "[stream_proxy] sports session {short_sid} playlist failed ({class}) from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                        attempt + 1
                    );
                }
                Ok(Ok(response)) => {
                    let status = response.status();
                    if is_retryable_status(status) && attempt < MAX_UPSTREAM_RETRIES {
                        log::warn!(
                            "[stream_proxy] sports session {short_sid} playlist HTTP {} from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                            status.as_u16(),
                            attempt + 1
                        );
                    } else if !status.is_success() {
                        log::warn!(
                            "[stream_proxy] sports session {short_sid} playlist HTTP {} from {target}",
                            status.as_u16()
                        );
                        return Err((502, "sports upstream playlist returned an error".to_string()));
                    } else {
                        let final_url = response.url().clone();
                        let body = match read_limited_body(response, MAX_PLAYLIST_BYTES, PLAYLIST_TIMEOUT)
                            .await
                        {
                            Ok(body) => body,
                            Err(reason) => {
                                log::warn!(
                                    "[stream_proxy] sports session {short_sid} playlist body failed ({reason}) from {target}"
                                );
                                return Err((502, "sports upstream playlist read failed".to_string()));
                            }
                        };
                        let text = String::from_utf8(body).map_err(|_| {
                            (
                                502,
                                "sports upstream returned an invalid playlist".to_string(),
                            )
                        })?;
                        return Ok((final_url, text));
                    }
                }
            }
            sleep_backoff(self.retry_base_delay, attempt).await;
            attempt += 1;
        }
    }
}

fn lock_sessions(
    mutex: &Mutex<HashMap<String, SessionData>>,
) -> MutexGuard<'_, HashMap<String, SessionData>> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn check_session_active(
    session: &SessionData,
    now: Instant,
    ttl: Duration,
) -> Result<(), LookupError> {
    if let Some(deadline) = session.closing_until {
        if now > deadline {
            return Err(LookupError::NotFound);
        }
        return Ok(());
    }
    if now.saturating_duration_since(session.last_access) > ttl {
        return Err(LookupError::Expired);
    }
    Ok(())
}

fn short_sid(sid: &str) -> String {
    sid.chars().take(SHORT_SID_CHARS).collect()
}

fn redacted_target(url: &Url) -> String {
    crate::log_redaction::redact_url(url.as_str())
}

pub(crate) fn session_id_from_url(url: &str) -> Option<&str> {
    let (_, tail) = url.split_once("/sports/")?;
    let sid = tail.split('/').next()?;
    is_valid_sid(sid).then_some(sid)
}

fn is_valid_sid(sid: &str) -> bool {
    !sid.is_empty()
        && sid.len() <= MAX_SID_LEN
        && sid
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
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

fn parse_http_url(raw: &str) -> Result<Url, ()> {
    let url = Url::parse(raw.trim()).map_err(|_| ())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(());
    }
    Ok(url)
}

fn resolve_media_url(base: &Url, reference: &str) -> Result<Url, String> {
    let reference = reference.trim();
    if reference.is_empty() {
        return Err("empty media URI in playlist".to_string());
    }
    let joined = base
        .join(reference)
        .map_err(|_| "invalid media URI in playlist".to_string())?;
    if !matches!(joined.scheme(), "http" | "https") || joined.host_str().is_none() {
        return Err("refusing media URL scheme".to_string());
    }
    Ok(joined)
}

fn is_master_playlist(text: &str) -> bool {
    text.lines()
        .any(|line| line.trim().starts_with("#EXT-X-STREAM-INF"))
}

fn ensure_m3u8(text: &str) -> Result<(), (u16, String)> {
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    if trimmed.starts_with("#EXTM3U") {
        Ok(())
    } else {
        Err((502, "sports upstream returned an invalid playlist".to_string()))
    }
}

fn is_retryable_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 429 | 500 | 502 | 503 | 504)
}

async fn sleep_backoff(base: Duration, attempt: usize) {
    let delay = base.saturating_mul(1u32 << attempt.min(4));
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
}

async fn read_limited_body(
    response: reqwest::Response,
    limit: usize,
    idle_timeout: Duration,
) -> Result<Vec<u8>, &'static str> {
    let mut stream = response.bytes_stream();
    let mut out = Vec::new();
    loop {
        match tokio::time::timeout(idle_timeout, stream.next()).await {
            Err(_elapsed) => return Err("body_idle"),
            Ok(None) => return Ok(out),
            Ok(Some(Err(_body_error))) => return Err("body_error"),
            Ok(Some(Ok(chunk))) => {
                if out.len() + chunk.len() > limit {
                    return Err("body_too_large");
                }
                out.extend_from_slice(&chunk);
            }
        }
    }
}

/// Picks the highest-bandwidth variant whose bandwidth is at or below
/// [`MAX_VARIANT_BANDWIDTH_BPS`]. If every variant is above the ceiling the
/// lowest-bandwidth one is used so playback still has a chance to start.
pub(crate) fn select_variant_uri(master: &str, base: &Url) -> Option<Url> {
    let lines: Vec<&str> = master
        .trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .collect();
    let mut variants: Vec<(u64, u32, &str)> = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let Some(attrs) = line.strip_prefix("#EXT-X-STREAM-INF:") else {
            continue;
        };
        let (bandwidth, height) = crate::sports::parse_stream_inf(attrs);
        let Some(uri) = lines
            .iter()
            .skip(idx + 1)
            .find(|next| !next.is_empty() && !next.starts_with('#'))
        else {
            continue;
        };
        variants.push((bandwidth.unwrap_or(0), height.unwrap_or(0), uri));
    }
    if variants.is_empty() {
        return None;
    }
    let under_cap: Vec<&(u64, u32, &str)> = variants
        .iter()
        .filter(|(bandwidth, _, _)| *bandwidth <= MAX_VARIANT_BANDWIDTH_BPS)
        .collect();
    let chosen = if !under_cap.is_empty() {
        under_cap
            .into_iter()
            .max_by_key(|(bandwidth, height, _)| (*bandwidth, *height))
    } else {
        variants.iter().min_by_key(|(bandwidth, height, _)| (*bandwidth, *height))
    }?;
    let resolved = base.join(chosen.2).ok()?;
    if matches!(resolved.scheme(), "http" | "https") && resolved.host_str().is_some() {
        Some(resolved)
    } else {
        None
    }
}

pub(crate) fn rewrite_sports_playlist(
    playlist_url: &Url,
    text: &str,
    prefix: &str,
    mut register: impl FnMut(SportsResourceKind, Url) -> Result<usize, String>,
) -> Result<String, String> {
    if text.len() > MAX_PLAYLIST_BYTES {
        return Err("playlist is too large".to_string());
    }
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
                let rewritten = rewrite_uri_tag(trimmed, playlist_url, prefix, &mut register)?;
                entry.push_str(&rewritten);
            } else {
                entry.push_str(line);
            }
            entry.push('\n');
            continue;
        }
        let url = resolve_media_url(playlist_url, trimmed)?;
        let index = register(SportsResourceKind::Segment, url)?;
        entry.push_str(&format!("{prefix}/{}/{index}", SportsResourceKind::Segment.route_name()));
        entry.push('\n');
        segment_count += 1;
    }
    if segment_count == 0 {
        return Err("playlist has no segments".to_string());
    }
    Ok(entry)
}

fn rewrite_uri_tag(
    line: &str,
    playlist_url: &Url,
    prefix: &str,
    register: &mut impl FnMut(SportsResourceKind, Url) -> Result<usize, String>,
) -> Result<String, String> {
    let kind = if line.starts_with("#EXT-X-MAP:") {
        SportsResourceKind::Map
    } else {
        SportsResourceKind::Key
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
            return Err("unterminated URI attribute in playlist".to_string());
        };
        let reference = &after[..end];
        let url = resolve_media_url(playlist_url, reference)?;
        let index = register(kind, url)?;
        out.push_str(&format!("{prefix}/{}/{index}", kind.route_name()));
        out.push('"');
        rest = &after[end + 1..];
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

pub(super) async fn handle_sports_request(
    context: &Arc<ProxyContext>,
    rest: &str,
    range: Option<HeaderValue>,
    is_head: bool,
) -> Response<ProxyBody> {
    let Some((sid, action)) = rest.split_once('/') else {
        return message_response(StatusCode::BAD_REQUEST, "invalid sports path");
    };
    if !is_valid_sid(sid) {
        return message_response(StatusCode::NOT_FOUND, "unknown sports session");
    }
    let short = short_sid(sid);
    if action == ENTRY_ACTION {
        return handle_sports_entry(context, sid, &short, is_head).await;
    }
    let Some((kind_raw, index_raw)) = action.split_once('/') else {
        return message_response(StatusCode::NOT_FOUND, "unknown sports path");
    };
    let Some(kind) = SportsResourceKind::from_route(kind_raw) else {
        return message_response(StatusCode::NOT_FOUND, "unknown sports path");
    };
    let Some(index) = parse_index(index_raw) else {
        return message_response(StatusCode::NOT_FOUND, "unknown sports resource");
    };
    let resource = match context
        .sports
        .resource_view(sid, kind, index, Instant::now())
    {
        Ok(resource) => resource,
        Err(error) => return lookup_error_response(&short, error),
    };
    proxy_sports_resource(context, &short, sid, kind, index, resource, range, is_head).await
}

fn lookup_error_response(short_sid: &str, error: LookupError) -> Response<ProxyBody> {
    match error {
        LookupError::NotFound => {
            log::debug!(
                "[stream_proxy] sports session {short_sid}: not found or wrong resource"
            );
            message_response(
                StatusCode::NOT_FOUND,
                "unknown sports session or resource",
            )
        }
        LookupError::Expired => {
            log::debug!("[stream_proxy] sports session {short_sid}: expired");
            message_response(StatusCode::NOT_FOUND, "sports session expired")
        }
    }
}

async fn handle_sports_entry(
    context: &Arc<ProxyContext>,
    sid: &str,
    short: &str,
    is_head: bool,
) -> Response<ProxyBody> {
    let session = match context.sports.session_view(sid, Instant::now()) {
        Ok(session) => session,
        Err(error) => return lookup_error_response(short, error),
    };
    let (media_url, text) = match context
        .sports
        .resolve_media_playlist(&session.playlist_url, session.referer.as_deref(), short)
        .await
    {
        Ok(result) => result,
        Err((status, message)) => {
            log::warn!(
                "[stream_proxy] sports session {short} entry: responding {status}: {message}"
            );
            let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
            return message_response(status, &message);
        }
    };
    // Track the live-edge program date time from THIS freshly fetched
    // manifest; absence clears the estimate so the UI hides it.
    context.sports.set_live_edge_ms(
        sid,
        parse_program_date_time(&text).map(|window| window.last_ms),
        Instant::now(),
    );
    let prefix = format!("/stream/{}/sports/{sid}", context.capability);
    let hub = &context.sports;
    let rewritten = rewrite_sports_playlist(&media_url, &text, &prefix, |kind, url| {
        hub.register_resource(sid, kind, url, Instant::now())
            .map_err(|error| match error {
                ResourceAddError::Session => "session_unavailable".to_string(),
                ResourceAddError::TooMany => "too_many_resources".to_string(),
            })
    });
    match rewritten {
        Ok(entry) => playlist_response(entry, is_head),
        Err(error) => {
            log::warn!("[stream_proxy] sports session {short} entry rewrite failed: {error}");
            if error == "session_unavailable" {
                message_response(StatusCode::NOT_FOUND, "unknown sports session")
            } else {
                message_response(
                    StatusCode::BAD_GATEWAY,
                    "sports upstream playlist was not playable",
                )
            }
        }
    }
}

async fn proxy_sports_resource(
    context: &Arc<ProxyContext>,
    short_sid: &str,
    sid: &str,
    kind: SportsResourceKind,
    index: usize,
    resource: ResourceView,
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
    let upstream = match fetch_sports_upstream(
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
            context.sports.note_resource_failure(sid);
            log::warn!(
                "[stream_proxy] sports session {short_sid} {}/{index}: responding {status}: {message}",
                kind.route_name()
            );
            let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
            return message_response(status, &message);
        }
    };
    let status = upstream.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        context.sports.note_resource_failure(sid);
        log::warn!(
            "[stream_proxy] sports session {short_sid} {}/{index}: upstream 416 from {}",
            kind.route_name(),
            redacted_target(&resource.url)
        );
        return message_response(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "sports upstream range not satisfiable",
        );
    }
    if !status.is_success() {
        context.sports.note_resource_failure(sid);
        log::warn!(
            "[stream_proxy] sports session {short_sid} {}/{index}: upstream status {} from {}",
            kind.route_name(),
            status.as_u16(),
            redacted_target(&resource.url)
        );
        return message_response(
            StatusCode::BAD_GATEWAY,
            "sports upstream returned an error",
        );
    }
    context.sports.note_resource_success(sid);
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
        .unwrap_or_else(|| FALLBACK_CONTENT_TYPE.to_string());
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
        sports_relay_body(
            upstream,
            relay_body_idle_timeout(context),
            short_sid.to_string(),
            sid.to_string(),
            Arc::clone(&context.sports),
            kind,
            index,
        )
    };
    builder
        .body(body)
        .expect("hyper response builder always accepts this body")
}

#[allow(clippy::too_many_arguments)]
async fn fetch_sports_upstream(
    context: &Arc<ProxyContext>,
    resource: &ResourceView,
    range: Option<&str>,
    headers_timeout: Duration,
    short_sid: &str,
    kind: SportsResourceKind,
    index: usize,
) -> Result<reqwest::Response, (u16, String)> {
    let target = redacted_target(&resource.url);
    let mut attempt = 0usize;
    loop {
        let mut request = context
            .sports
            .client
            .get(resource.url.clone())
            .header(reqwest::header::ACCEPT_ENCODING, "identity");
        if let Some(referer) = resource.referer.as_deref() {
            request = request.header(reqwest::header::REFERER, referer);
        }
        if let Some(range) = range {
            request = request.header(reqwest::header::RANGE, range);
        }
        let retry_needed = match tokio::time::timeout(headers_timeout, request.send()).await {
            Err(_elapsed) => {
                if attempt >= MAX_UPSTREAM_RETRIES {
                    return Err((504, "sports upstream timed out".to_string()));
                }
                log::warn!(
                    "[stream_proxy] sports session {short_sid} {}/{index}: upstream timeout from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                    kind.route_name(),
                    attempt + 1
                );
                true
            }
            Ok(Err(send_error)) => {
                let class = crate::log_redaction::reqwest_error_class(&send_error);
                if attempt >= MAX_UPSTREAM_RETRIES {
                    log::warn!(
                        "[stream_proxy] sports session {short_sid} {}/{index}: upstream failed ({class}) from {target}",
                        kind.route_name()
                    );
                    return Err((502, "sports upstream request failed".to_string()));
                }
                log::warn!(
                    "[stream_proxy] sports session {short_sid} {}/{index}: upstream failed ({class}) from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
                    kind.route_name(),
                    attempt + 1
                );
                true
            }
            Ok(Ok(response)) => {
                let status = response.status();
                if is_retryable_status(status) && attempt < MAX_UPSTREAM_RETRIES {
                    log::warn!(
                        "[stream_proxy] sports session {short_sid} {}/{index}: upstream status {} from {target} — retry {}/{MAX_UPSTREAM_RETRIES}",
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
            sleep_backoff(context.sports.retry_base_delay, attempt).await;
            attempt += 1;
        }
    }
}

fn relay_headers_timeout(context: &ProxyContext) -> Duration {
    if context.headers_timeout.is_zero() {
        BODY_IDLE_FALLBACK
    } else {
        context.headers_timeout
    }
}

fn relay_body_idle_timeout(context: &ProxyContext) -> Duration {
    if context.body_idle_timeout.is_zero() {
        BODY_IDLE_FALLBACK
    } else {
        context.body_idle_timeout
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

fn playlist_response(entry: String, is_head: bool) -> Response<ProxyBody> {
    let length = entry.len();
    let body = if is_head {
        empty_body()
    } else {
        full_body(entry.into_bytes())
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, HLS_CONTENT_TYPE)
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .expect("static playlist response always builds")
}

#[allow(clippy::too_many_arguments)]
fn sports_relay_body(
    upstream: reqwest::Response,
    idle_timeout: Duration,
    short_sid: String,
    sid: String,
    hub: Arc<SportsStreamHub>,
    kind: SportsResourceKind,
    index: usize,
) -> ProxyBody {
    let stream = upstream.bytes_stream();
    let frames = futures_util::stream::unfold(
        (Box::pin(stream), false),
        move |(mut stream, done)| {
            let short_sid = short_sid.clone();
            let sid = sid.clone();
            let hub = Arc::clone(&hub);
            async move {
                if done {
                    return None;
                }
                match tokio::time::timeout(idle_timeout, stream.next()).await {
                    Ok(Some(Ok(chunk))) => Some((Ok(Frame::data(chunk)), (stream, false))),
                    Ok(Some(Err(_body_error))) => {
                        hub.note_resource_failure(&sid);
                        log::warn!(
                            "[stream_proxy] sports session {short_sid} {}/{index}: upstream body error",
                            kind.route_name()
                        );
                        Some((
                            Err(io::Error::other("sports upstream body error")),
                            (stream, true),
                        ))
                    }
                    Ok(None) => None,
                    Err(_elapsed) => {
                        hub.note_resource_failure(&sid);
                        log::warn!(
                            "[stream_proxy] sports session {short_sid} {}/{index}: upstream body idle for {idle_timeout:?} — aborting",
                            kind.route_name()
                        );
                        Some((
                            Err(io::Error::new(
                                io::ErrorKind::TimedOut,
                                format!("sports upstream body idle for {idle_timeout:?}"),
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
