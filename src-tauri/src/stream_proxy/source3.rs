//! Video source 3 stream relay route (`v3/`) of the localhost proxy.
//!
//! - `media_kind = "hls"` (KK): fetch master/variant/media playlist
//!   server-side, rewrite every segment URI and URI-bearing tag to local relay
//!   paths, and proxy resources with Range forwarding.
//! - `media_kind = "wrapped_hls"` (VM): parse the embed page for the HLS URL,
//!   fetch the media playlist, and unwrap each PNG-wrapped MPEG-TS segment
//!   before serving `video/mp2t` (with Range over the unwrapped TS).
//! - Optional VM subtitle VTT is proxied through `.../subtitle.vtt`.
//!
//! Sessions are only created server-side from a registry record (never a
//! frontend-supplied URL), carry a random id, expire after [`SESSION_TTL`] and
//! are capped at [`MAX_SESSIONS`] (LRU). Remote URLs/hosts/embeds never appear
//! in client responses or logs; logs use the `video-source-3` alias.

use std::collections::{HashMap, VecDeque};
use std::io;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::{BodyExt, Full};
use hyper::header::HeaderValue;
use hyper::{header, Response, StatusCode};
use serde::Serialize;
use url::Url;

use super::response::{message_response, text_response};
use super::types::{ProxyBody, ProxyContext};
use crate::source_registry::Source3EpisodeRecord;

pub(crate) const SESSION_TTL: Duration = Duration::from_secs(45 * 60);
pub(crate) const MAX_SESSIONS: usize = 64;
const MAX_PLAYLIST_BYTES: usize = 8 * 1024 * 1024;
const MAX_EMBED_BYTES: usize = 2 * 1024 * 1024;
const MAX_SUBTITLE_BYTES: usize = 4 * 1024 * 1024;
const MAX_RESOURCES: usize = 100_000;
const MAX_UPSTREAM_SEGMENT_BYTES: usize = 16 * 1024 * 1024;
const MAX_WRAPPER_PREFIX_BYTES: usize = 64 * 1024;
const TS_PACKET_SIZE: usize = 188;
const TS_SYNC_BYTE: u8 = 0x47;
const TS_SYNC_RUN: usize = 4;
const TS_TIMESTAMP_MASK: u64 = (1u64 << 33) - 1;
const TS_TIMESTAMP_HALF_RANGE: u64 = 1u64 << 32;
const HLS_TICKS_PER_SECOND: f64 = 90_000.0;
/// KK inserts a fixed-length ad reel (9 segments, 34.70s EXTINF, identical
/// bytes across episodes and both KK servers) between two
/// `#EXT-X-DISCONTINUITY` markers; its raw PTS resets to ~1.4s. Main content
/// with a per-segment sponsor banner overlay also resets PTS per segment, but
/// its block duration varies and is never bounded by a second marker after
/// exactly this duration, so it is intentionally not filtered.
const AD_BLOCK_DURATION_SECS: f64 = 34.7;
const AD_BLOCK_DURATION_TOLERANCE_SECS: f64 = 0.5;
const AD_BLOCK_MIN_SEGMENTS: usize = 2;
const AD_PTS_RESET_MIN_SECS: u64 = 5;
const AD_PTS_RESET_MIN_TICKS: u64 = AD_PTS_RESET_MIN_SECS * 90_000;
const MAX_AD_CANDIDATE_BLOCKS: usize = 8;
pub(crate) const MAX_SEGMENT_CACHE_ENTRIES: usize = 3;
pub(crate) const MAX_SEGMENT_CACHE_BYTES: usize = 24 * 1024 * 1024;

const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HEADERS_TIMEOUT: Duration = Duration::from_secs(20);
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_UPSTREAM_RETRIES: usize = 2;
const RETRY_BASE_DELAY_MS: u64 = 200;
const SHORT_SID_CHARS: usize = 8;

const HLS_CONTENT_TYPE: &str = "application/vnd.apple.mpegurl";
const SEGMENT_CONTENT_TYPE: &str = "video/mp2t";
const MAP_CONTENT_TYPE: &str = "video/mp4";
const FALLBACK_BINARY_CONTENT_TYPE: &str = "application/octet-stream";
const SUBTITLE_CONTENT_TYPE: &str = "text/vtt; charset=utf-8";
const ENTRY_ACTION: &str = "entry.m3u8";
const SUBTITLE_ACTION: &str = "subtitle.vtt";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Source3StreamHandle {
    pub url: String,
    pub engine: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle_url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResourceKind {
    Segment,
    Map,
    Key,
    Media,
}

impl ResourceKind {
    fn route_name(self) -> &'static str {
        match self {
            Self::Segment => "seg",
            Self::Map => "map",
            Self::Key => "key",
            Self::Media => "media",
        }
    }

    fn from_route(value: &str) -> Option<Self> {
        match value {
            "seg" => Some(Self::Segment),
            "map" => Some(Self::Map),
            "key" => Some(Self::Key),
            "media" => Some(Self::Media),
            _ => None,
        }
    }

    fn forced_content_type(self) -> Option<&'static str> {
        match self {
            Self::Segment => Some(SEGMENT_CONTENT_TYPE),
            Self::Map => Some(MAP_CONTENT_TYPE),
            Self::Key | Self::Media => None,
        }
    }

    fn counter_slot(self) -> usize {
        match self {
            Self::Segment => 0,
            Self::Map => 1,
            Self::Key => 2,
            Self::Media => 3,
        }
    }
}

#[derive(Debug, Clone)]
struct Resource {
    url: Url,
    kind: ResourceKind,
    /// Nominal start tick (90 kHz) of a KK segment on the EXTINF timeline,
    /// only populated for playlists carrying `#EXT-X-DISCONTINUITY`.
    nominal_start_ticks: Option<u64>,
}

#[derive(Default)]
struct SegmentCache {
    entries: VecDeque<(usize, Arc<Vec<u8>>)>,
    bytes: usize,
}

impl SegmentCache {
    fn get(&mut self, index: usize) -> Option<Arc<Vec<u8>>> {
        let pos = self.entries.iter().position(|(idx, _)| *idx == index)?;
        let entry = self.entries.remove(pos)?;
        let value = Arc::clone(&entry.1);
        self.entries.push_back(entry);
        Some(value)
    }

    fn put(&mut self, index: usize, data: Arc<Vec<u8>>, max_entries: usize, max_bytes: usize) {
        if max_entries == 0 || max_bytes == 0 || data.len() > max_bytes {
            return;
        }
        if let Some(pos) = self.entries.iter().position(|(idx, _)| *idx == index) {
            if let Some((_, old)) = self.entries.remove(pos) {
                self.bytes = self.bytes.saturating_sub(old.len());
            }
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= max_entries || self.bytes + data.len() > max_bytes)
        {
            if let Some((_, old)) = self.entries.pop_front() {
                self.bytes = self.bytes.saturating_sub(old.len());
            }
        }
        self.bytes += data.len();
        self.entries.push_back((index, data));
    }
}

struct PlaylistSession {
    entry: String,
    resources: Vec<Resource>,
    wrapped_ts: bool,
    subtitle_url: Option<String>,
    cache: Mutex<SegmentCache>,
}

struct Session {
    playlist: Arc<PlaylistSession>,
    last_access: Instant,
}

enum LookupError {
    NotFound,
    Expired,
}

struct HubOptions {
    ttl: Duration,
    max_sessions: usize,
    cache_max_entries: usize,
    cache_max_bytes: usize,
    max_segment_bytes: usize,
    retry_base_delay: Duration,
}

impl HubOptions {
    fn production() -> Self {
        Self {
            ttl: SESSION_TTL,
            max_sessions: MAX_SESSIONS,
            cache_max_entries: MAX_SEGMENT_CACHE_ENTRIES,
            cache_max_bytes: MAX_SEGMENT_CACHE_BYTES,
            max_segment_bytes: MAX_UPSTREAM_SEGMENT_BYTES,
            retry_base_delay: Duration::from_millis(RETRY_BASE_DELAY_MS),
        }
    }
}

struct UpstreamReply {
    status: u16,
    content_type: Option<String>,
    content_range: Option<String>,
    accept_ranges: Option<String>,
    final_url: Url,
    body: Vec<u8>,
}

pub(crate) struct Source3StreamHub {
    client: reqwest::Client,
    sessions: Mutex<HashMap<String, Session>>,
    options: HubOptions,
}

impl Source3StreamHub {
    pub(crate) fn new() -> Result<Arc<Self>, String> {
        Self::with_options(HubOptions::production())
    }

    #[cfg(test)]
    pub(crate) fn with_test_options(
        ttl: Duration,
        max_sessions: usize,
        cache_max_entries: usize,
        cache_max_bytes: usize,
        max_segment_bytes: usize,
    ) -> Result<Arc<Self>, String> {
        Self::with_options(HubOptions {
            ttl,
            max_sessions,
            cache_max_entries,
            cache_max_bytes,
            max_segment_bytes,
            retry_base_delay: Duration::ZERO,
        })
    }

    fn with_options(options: HubOptions) -> Result<Arc<Self>, String> {
        let client = reqwest::Client::builder()
            .user_agent(crate::source3::client::USER_AGENT)
            .use_rustls_tls()
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
            .build()
            .map_err(|_| "video-source-3 relay client init failed".to_string())?;
        Ok(Arc::new(Self {
            client,
            sessions: Mutex::new(HashMap::new()),
            options,
        }))
    }

    pub(crate) async fn open_stream(
        &self,
        record: &Source3EpisodeRecord,
        port: u16,
        capability: &str,
    ) -> Result<Source3StreamHandle, String> {
        let prefix_sid = uuid::Uuid::new_v4().simple().to_string();
        let prefix = format!("/stream/{capability}/v3/{prefix_sid}");
        let (start_url, wrapped_ts) = match record.media_kind.as_str() {
            "hls" => {
                let raw = record
                    .m3u8_url
                    .as_deref()
                    .ok_or_else(|| "video-source-3: missing m3u8_url".to_string())?;
                (parse_http_url(raw, "m3u8_url")?, false)
            }
            "wrapped_hls" => {
                let raw = record
                    .embed_url
                    .as_deref()
                    .ok_or_else(|| "video-source-3: missing embed_url".to_string())?;
                let embed_url = parse_http_url(raw, "embed_url")?;
                let html = self.fetch_text(embed_url, MAX_EMBED_BYTES, "embed").await?;
                let hls = extract_vm_hls_url(&html)?;
                (parse_http_url(&hls, "vm_hls_url")?, true)
            }
            _ => {
                return Err("video-source-3: unsupported media kind".to_string());
            }
        };

        let playlist = self
            .build_playlist_session(start_url, &prefix, wrapped_ts, record.subtitle_url.clone())
            .await?;
        let playlist = Arc::new(playlist);
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        self.prune_locked(&mut sessions, now);
        while sessions.len() >= self.options.max_sessions.max(1) {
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
            prefix_sid.clone(),
            Session {
                playlist,
                last_access: now,
            },
        );
        drop(sessions);

        let subtitle_url = record
            .subtitle_url
            .as_ref()
            .filter(|value| !value.trim().is_empty())
            .map(|_| format!("http://127.0.0.1:{port}{prefix}/{SUBTITLE_ACTION}"));
        Ok(Source3StreamHandle {
            url: format!("http://127.0.0.1:{port}{prefix}/{ENTRY_ACTION}"),
            engine: "hls".to_string(),
            server_label: (!record.server_label.trim().is_empty())
                .then(|| record.server_label.clone()),
            title: (!record.episode_label.trim().is_empty()).then(|| record.episode_label.clone()),
            subtitle_url,
        })
    }

    pub(crate) fn close_session(&self, sid: &str) -> bool {
        lock_sessions(&self.sessions).remove(sid).is_some()
    }

    #[cfg(test)]
    pub(crate) fn session_count(&self) -> usize {
        lock_sessions(&self.sessions).len()
    }

    fn prune_locked(&self, sessions: &mut HashMap<String, Session>, now: Instant) {
        sessions.retain(|_, session| {
            now.saturating_duration_since(session.last_access) <= self.options.ttl
        });
    }

    fn lookup_session(&self, sid: &str) -> Result<Arc<PlaylistSession>, LookupError> {
        let now = Instant::now();
        let mut sessions = lock_sessions(&self.sessions);
        let Some(session) = sessions.get_mut(sid) else {
            return Err(LookupError::NotFound);
        };
        if now.saturating_duration_since(session.last_access) > self.options.ttl {
            sessions.remove(sid);
            return Err(LookupError::Expired);
        }
        session.last_access = now;
        Ok(Arc::clone(&session.playlist))
    }

    fn lookup_resource(
        &self,
        sid: &str,
        kind: ResourceKind,
        index: usize,
    ) -> Result<(Arc<PlaylistSession>, Resource), LookupError> {
        let playlist = self.lookup_session(sid)?;
        let Some(resource) = playlist
            .resources
            .iter()
            .filter(|resource| resource.kind == kind)
            .nth(index)
            .cloned()
        else {
            return Err(LookupError::NotFound);
        };
        Ok((playlist, resource))
    }

    async fn build_playlist_session(
        &self,
        start_url: Url,
        prefix: &str,
        wrapped_ts: bool,
        subtitle_url: Option<String>,
    ) -> Result<PlaylistSession, String> {
        let (first_url, first_text) = self
            .fetch_playlist(start_url, MAX_PLAYLIST_BYTES, "playlist")
            .await?;
        let (playlist_url, text) = if is_master_playlist(&first_text) {
            let variant_ref = first_variant_uri(&first_text)
                .ok_or_else(|| "video-source-3: master playlist has no variant uri".to_string())?;
            let variant_url = resolve_media_url(&first_url, variant_ref)?;
            let (final_url, variant_text) = self
                .fetch_playlist(variant_url, MAX_PLAYLIST_BYTES, "variant")
                .await?;
            if is_master_playlist(&variant_text) {
                return Err("video-source-3: nested master playlist is not supported".to_string());
            }
            (final_url, variant_text)
        } else {
            (first_url, first_text)
        };
        let ad_segments = self.detect_ad_segments(&playlist_url, &text).await;
        let (entry, resources) = rewrite_playlist(&playlist_url, &text, prefix, &ad_segments)?;
        Ok(PlaylistSession {
            entry,
            resources,
            wrapped_ts,
            subtitle_url,
            cache: Mutex::new(SegmentCache::default()),
        })
    }

    /// Best-effort ad detection: a fixed-duration block bounded by two
    /// `#EXT-X-DISCONTINUITY` markers whose raw PTS resets far behind the
    /// nominal EXTINF timeline and jumps forward again after the block. Any
    /// probe failure keeps the segments (G2 normalization only).
    async fn detect_ad_segments(&self, playlist_url: &Url, text: &str) -> Vec<usize> {
        if !text
            .lines()
            .any(|raw| raw.trim_end_matches('\r').trim() == "#EXT-X-DISCONTINUITY")
        {
            return Vec::new();
        }
        let segments = parse_playlist_segments(text);
        let markers: Vec<usize> = segments
            .iter()
            .enumerate()
            .filter(|(_, segment)| segment.discontinuity_before)
            .map(|(index, _)| index)
            .collect();
        if segments.len() < 2 || markers.len() < 2 {
            return Vec::new();
        }
        let mut ad_segments = Vec::new();
        let mut candidates = 0usize;
        let mut probed: HashMap<usize, Option<u64>> = HashMap::new();
        for pair in markers.windows(2) {
            if candidates >= MAX_AD_CANDIDATE_BLOCKS {
                break;
            }
            let (start, end) = (pair[0], pair[1]);
            if start == 0 || end <= start || end >= segments.len() {
                continue;
            }
            if end - start < AD_BLOCK_MIN_SEGMENTS {
                continue;
            }
            let block_duration: f64 = segments[start..end]
                .iter()
                .map(|segment| segment.duration_secs)
                .sum();
            if (block_duration - AD_BLOCK_DURATION_SECS).abs() > AD_BLOCK_DURATION_TOLERANCE_SECS {
                continue;
            }
            candidates += 1;
            let nominal_start_ticks = (segments[..start]
                .iter()
                .map(|segment| segment.duration_secs)
                .sum::<f64>()
                * HLS_TICKS_PER_SECOND)
                .round() as u64;
            let Some(block_pts) = self
                .probe_segment_base_ticks(playlist_url, &segments[start].uri, start, &mut probed)
                .await
            else {
                continue;
            };
            let Some(after_pts) = self
                .probe_segment_base_ticks(playlist_url, &segments[end].uri, end, &mut probed)
                .await
            else {
                continue;
            };
            let resets_behind_timeline =
                nominal_start_ticks.saturating_sub(block_pts) >= AD_PTS_RESET_MIN_TICKS;
            let returns_forward = after_pts.saturating_sub(block_pts) >= AD_PTS_RESET_MIN_TICKS;
            if resets_behind_timeline && returns_forward {
                ad_segments.extend(start..end);
                log::info!(
                    "[video-source-3] playlist ad skipped: {} segment(s)",
                    end - start
                );
            }
        }
        ad_segments.sort_unstable();
        ad_segments.dedup();
        ad_segments
    }

    async fn probe_segment_base_ticks(
        &self,
        playlist_url: &Url,
        reference: &str,
        index: usize,
        cache: &mut HashMap<usize, Option<u64>>,
    ) -> Option<u64> {
        if let Some(cached) = cache.get(&index) {
            return *cached;
        }
        let value = match resolve_media_url(playlist_url, reference) {
            Ok(url) => self.fetch_segment_base_ticks(url).await,
            Err(_) => None,
        };
        cache.insert(index, value);
        value
    }

    async fn fetch_segment_base_ticks(&self, url: Url) -> Option<u64> {
        let reply = match self
            .fetch_upstream(url, None, self.options.max_segment_bytes, "ad_probe")
            .await
        {
            Ok(reply) => reply,
            Err(_) => {
                log::warn!("[video-source-3] playlist ad probe skipped: upstream failed");
                return None;
            }
        };
        if reply.status != 200 {
            log::warn!(
                "[video-source-3] playlist ad probe skipped: upstream HTTP {}",
                reply.status
            );
            return None;
        }
        min_segment_timestamp_ticks(&reply.body)
    }

    async fn fetch_playlist(
        &self,
        url: Url,
        max_bytes: usize,
        operation: &'static str,
    ) -> Result<(Url, String), String> {
        let reply = self
            .fetch_upstream(url.clone(), None, max_bytes, operation)
            .await?;
        if reply.status != 200 {
            return Err(format!("video-source-3 {operation} HTTP {}", reply.status));
        }
        let text = String::from_utf8(reply.body)
            .map_err(|_| format!("video-source-3 {operation} is not utf-8"))?;
        Ok((reply.final_url, text))
    }

    async fn fetch_text(
        &self,
        url: Url,
        max_bytes: usize,
        operation: &'static str,
    ) -> Result<String, String> {
        let reply = self.fetch_upstream(url, None, max_bytes, operation).await?;
        if reply.status != 200 {
            return Err(format!("video-source-3 {operation} HTTP {}", reply.status));
        }
        String::from_utf8(reply.body)
            .map_err(|_| format!("video-source-3 {operation} is not utf-8"))
    }

    async fn fetch_upstream(
        &self,
        url: Url,
        range: Option<&str>,
        max_bytes: usize,
        operation: &'static str,
    ) -> Result<UpstreamReply, String> {
        let mut attempt = 0usize;
        loop {
            let mut request = self
                .client
                .get(url.clone())
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(range) = range {
                request = request.header(reqwest::header::RANGE, range);
            }
            let sent = tokio::time::timeout(HEADERS_TIMEOUT, request.send()).await;
            let response = match sent {
                Err(_) => {
                    if attempt < MAX_UPSTREAM_RETRIES {
                        self.log_retry(operation, "timeout", attempt);
                        sleep_backoff(self.options.retry_base_delay, attempt).await;
                        attempt += 1;
                        continue;
                    }
                    return Err(format!("video-source-3 {operation} timed out"));
                }
                Ok(Err(error)) => {
                    if (error.is_timeout() || error.is_connect()) && attempt < MAX_UPSTREAM_RETRIES
                    {
                        self.log_retry(operation, "request", attempt);
                        sleep_backoff(self.options.retry_base_delay, attempt).await;
                        attempt += 1;
                        continue;
                    }
                    return Err(format!("video-source-3 {operation} request failed"));
                }
                Ok(Ok(response)) => response,
            };
            let status = response.status().as_u16();
            if (status == 429 || (500..600).contains(&status)) && attempt < MAX_UPSTREAM_RETRIES {
                self.log_retry(operation, &format!("HTTP {status}"), attempt);
                sleep_backoff(self.options.retry_base_delay, attempt).await;
                attempt += 1;
                continue;
            }
            let final_url = response.url().clone();
            let headers = response.headers().clone();
            let content_type = headers
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let content_range = headers
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let accept_ranges = headers
                .get(reqwest::header::ACCEPT_RANGES)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let body = read_body_limited(response, max_bytes).await?;
            return Ok(UpstreamReply {
                status,
                content_type,
                content_range,
                accept_ranges,
                final_url,
                body,
            });
        }
    }

    fn log_retry(&self, operation: &str, reason: &str, attempt: usize) {
        log::warn!(
            "[video-source-3] {operation} {reason} retry {}/{}",
            attempt + 1,
            MAX_UPSTREAM_RETRIES
        );
    }
}

async fn sleep_backoff(base: Duration, attempt: usize) {
    let delay = base.saturating_mul(1u32 << attempt.min(4));
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
}

async fn read_body_limited(
    response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    loop {
        match tokio::time::timeout(BODY_IDLE_TIMEOUT, stream.next()).await {
            Err(_) => return Err("video-source-3 upstream body idle".to_string()),
            Ok(None) => return Ok(body),
            Ok(Some(Err(_))) => return Err("video-source-3 upstream body error".to_string()),
            Ok(Some(Ok(chunk))) => {
                if body.len() + chunk.len() > max_bytes {
                    return Err("video-source-3 upstream payload exceeds cap".to_string());
                }
                body.extend_from_slice(&chunk);
            }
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

fn parse_http_url(raw: &str, stage: &'static str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
    {
        return Err(format!("video-source-3: invalid {stage}"));
    }
    let parsed = Url::parse(trimmed).map_err(|_| format!("video-source-3: invalid {stage}"))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(format!("video-source-3: invalid {stage}"));
    }
    Ok(parsed)
}

fn resolve_media_url(base: &Url, reference: &str) -> Result<Url, String> {
    let trimmed = reference.trim();
    if trimmed.is_empty() {
        return Err("video-source-3: empty media URI".to_string());
    }
    let joined = base
        .join(trimmed)
        .map_err(|_| "video-source-3: invalid media URI".to_string())?;
    if !matches!(joined.scheme(), "http" | "https") || joined.host_str().is_none() {
        return Err("video-source-3: invalid media URI".to_string());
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

struct PlaylistSegmentLite {
    uri: String,
    duration_secs: f64,
    discontinuity_before: bool,
}

fn parse_playlist_segments(text: &str) -> Vec<PlaylistSegmentLite> {
    let mut segments = Vec::new();
    let mut pending_duration_secs = 0.0f64;
    let mut pending_discontinuity = false;
    for raw_line in text.lines() {
        let trimmed = raw_line.trim_end_matches('\r').trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "#EXT-X-DISCONTINUITY" {
            pending_discontinuity = true;
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("#EXTINF:") {
            pending_duration_secs = rest
                .split(',')
                .next()
                .and_then(|value| value.trim().parse::<f64>().ok())
                .filter(|value| value.is_finite() && *value > 0.0)
                .unwrap_or(0.0);
            continue;
        }
        if trimmed.starts_with('#') {
            continue;
        }
        segments.push(PlaylistSegmentLite {
            uri: trimmed.to_string(),
            duration_secs: pending_duration_secs,
            discontinuity_before: pending_discontinuity,
        });
        pending_duration_secs = 0.0;
        pending_discontinuity = false;
    }
    segments
}

fn emit_pending_lines(
    pending: &[String],
    drop_discontinuity: bool,
    playlist_url: &Url,
    prefix: &str,
    resources: &mut Vec<Resource>,
    counts: &mut [usize; 4],
    entry: &mut String,
) -> Result<(), String> {
    for line in pending {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            entry.push('\n');
            continue;
        }
        if drop_discontinuity && trimmed == "#EXT-X-DISCONTINUITY" {
            continue;
        }
        if trimmed.contains("URI=\"") {
            let rewritten = rewrite_uri_tag(trimmed, playlist_url, prefix, resources, counts)?;
            entry.push_str(&rewritten);
        } else {
            entry.push_str(line);
        }
        entry.push('\n');
    }
    Ok(())
}

fn rewrite_playlist(
    playlist_url: &Url,
    text: &str,
    prefix: &str,
    skip_segments: &[usize],
) -> Result<(String, Vec<Resource>), String> {
    if text.len() > MAX_PLAYLIST_BYTES {
        return Err("video-source-3: playlist is too large".to_string());
    }
    let has_discontinuity = text
        .lines()
        .any(|raw| raw.trim_end_matches('\r').trim() == "#EXT-X-DISCONTINUITY");
    let mut resources: Vec<Resource> = Vec::new();
    let mut counts = [0usize; 4];
    let mut entry = String::with_capacity(text.len() + 256);
    let mut segment_count = 0usize;
    let mut original_index = 0usize;
    let mut cumulative_secs = 0.0f64;
    let mut pending_duration_secs: Option<f64> = None;
    let mut pending_lines: Vec<String> = Vec::new();
    let mut prev_was_skipped = false;
    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();
        if trimmed.is_empty() {
            pending_lines.push(String::new());
            continue;
        }
        if trimmed.starts_with('#') {
            if let Some(rest) = trimmed.strip_prefix("#EXTINF:") {
                let secs = rest
                    .split(',')
                    .next()
                    .and_then(|value| value.trim().parse::<f64>().ok())
                    .filter(|value| value.is_finite() && *value > 0.0)
                    .unwrap_or(0.0);
                pending_duration_secs = Some(secs);
            }
            pending_lines.push(line.to_string());
            continue;
        }
        let this_index = original_index;
        original_index += 1;
        let duration_secs = pending_duration_secs.take().unwrap_or(0.0);
        if skip_segments.binary_search(&this_index).is_ok() {
            pending_lines.clear();
            prev_was_skipped = true;
            continue;
        }
        emit_pending_lines(
            &pending_lines,
            prev_was_skipped,
            playlist_url,
            prefix,
            &mut resources,
            &mut counts,
            &mut entry,
        )?;
        pending_lines.clear();
        prev_was_skipped = false;
        if resources.len() >= MAX_RESOURCES {
            return Err("video-source-3: playlist has too many resources".to_string());
        }
        let url = resolve_media_url(playlist_url, trimmed)?;
        let slot = ResourceKind::Segment.counter_slot();
        let index = counts[slot];
        counts[slot] += 1;
        let nominal_start_ticks =
            has_discontinuity.then(|| (cumulative_secs * HLS_TICKS_PER_SECOND).round() as u64);
        resources.push(Resource {
            url,
            kind: ResourceKind::Segment,
            nominal_start_ticks,
        });
        cumulative_secs += duration_secs;
        entry.push_str(&format!("{prefix}/seg/{index}\n"));
        segment_count += 1;
    }
    if segment_count == 0 {
        return Err("video-source-3: playlist has no segments".to_string());
    }
    emit_pending_lines(
        &pending_lines,
        false,
        playlist_url,
        prefix,
        &mut resources,
        &mut counts,
        &mut entry,
    )?;
    Ok((entry, resources))
}

fn rewrite_uri_tag(
    line: &str,
    playlist_url: &Url,
    prefix: &str,
    resources: &mut Vec<Resource>,
    counts: &mut [usize; 4],
) -> Result<String, String> {
    let kind = if line.starts_with("#EXT-X-MAP:") {
        ResourceKind::Map
    } else if line.starts_with("#EXT-X-MEDIA:") {
        ResourceKind::Media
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
            return Err("video-source-3: unterminated URI attribute".to_string());
        };
        let reference = &after[..end];
        if resources.len() >= MAX_RESOURCES {
            return Err("video-source-3: playlist has too many resources".to_string());
        }
        let url = resolve_media_url(playlist_url, reference)?;
        let slot = kind.counter_slot();
        let index = counts[slot];
        counts[slot] += 1;
        resources.push(Resource {
            url,
            kind,
            nominal_start_ticks: None,
        });
        out.push_str(&format!("{prefix}/{}/{}", kind.route_name(), index));
        out.push('"');
        rest = &after[end + 1..];
    }
    Ok(out)
}

fn extract_js_string(html: &str, name: &str) -> Option<String> {
    let mut from = 0usize;
    while let Some(rel) = html[from..].find(name) {
        let pos = from + rel;
        let before_ok = pos == 0
            || !html.as_bytes()[pos - 1].is_ascii_alphanumeric()
                && html.as_bytes()[pos - 1] != b'_';
        from = pos + name.len();
        if !before_ok {
            continue;
        }
        let rest = &html[from..];
        let rest_trim = rest.trim_start();
        let Some(after_eq) = rest_trim
            .strip_prefix('=')
            .or_else(|| rest_trim.strip_prefix(':'))
        else {
            continue;
        };
        let after_eq = after_eq.trim_start();
        let quote = after_eq.chars().next()?;
        if quote != '"' && quote != '\'' {
            continue;
        }
        let value_rest = &after_eq[quote.len_utf8()..];
        let end = value_rest.find(quote)?;
        return Some(value_rest[..end].to_string());
    }
    None
}

fn extract_js_bool(html: &str, name: &str) -> Option<bool> {
    let mut from = 0usize;
    while let Some(rel) = html[from..].find(name) {
        let pos = from + rel;
        from = pos + name.len();
        let rest = html[from..].trim_start();
        let Some(rest) = rest.strip_prefix(':').or_else(|| rest.strip_prefix('=')) else {
            continue;
        };
        let word: String = rest
            .trim_start()
            .chars()
            .take_while(|ch| ch.is_ascii_alphabetic())
            .collect();
        if word == "true" {
            return Some(true);
        }
        if word == "false" {
            return Some(false);
        }
    }
    None
}

/// Extract the VM HLS URL from an embed page: the unsigned
/// `baseUrl + /stream/ + videoHash + /master.m3u8` form. Signed mode
/// (`enableSignedUrl: true` with a non-empty `signedMasterUrl`) is rejected
/// explicitly; never falls back to an iframe.
pub(crate) fn extract_vm_hls_url(html: &str) -> Result<String, String> {
    let signed_enabled = extract_js_bool(html, "enableSignedUrl").unwrap_or(false);
    if signed_enabled {
        return Err("vm_signed_unsupported".to_string());
    }
    let base =
        extract_js_string(html, "baseUrl").ok_or_else(|| "vm_embed_parse_failed".to_string())?;
    let base_url =
        parse_http_url(&base, "vm_base_url").map_err(|_| "vm_embed_parse_failed".to_string())?;
    let hash =
        extract_js_string(html, "videoHash").ok_or_else(|| "vm_embed_parse_failed".to_string())?;
    if hash.is_empty()
        || hash.len() > 128
        || !hash
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("vm_embed_parse_failed".to_string());
    }
    let combined = format!(
        "{}/stream/{}/master.m3u8",
        base_url.as_str().trim_end_matches('/'),
        hash
    );
    let parsed = parse_http_url(&combined, "vm_master_url")
        .map_err(|_| "vm_embed_parse_failed".to_string())?;
    Ok(parsed.to_string())
}

fn is_png(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A])
}

fn png_iend_end(bytes: &[u8]) -> Result<usize, String> {
    if !is_png(bytes) || bytes.len() < 8 + 12 {
        return Err("segment_wrapper_invalid".to_string());
    }
    let mut cursor = 8usize;
    loop {
        if cursor > MAX_WRAPPER_PREFIX_BYTES {
            return Err("segment_wrapper_too_large".to_string());
        }
        if cursor + 12 > bytes.len() {
            return Err("segment_wrapper_invalid".to_string());
        }
        let len = u32::from_be_bytes([
            bytes[cursor],
            bytes[cursor + 1],
            bytes[cursor + 2],
            bytes[cursor + 3],
        ]) as usize;
        let chunk_type = &bytes[cursor + 4..cursor + 8];
        let end = cursor
            .checked_add(12)
            .and_then(|v| v.checked_add(len))
            .ok_or_else(|| "segment_wrapper_invalid".to_string())?;
        if end > MAX_WRAPPER_PREFIX_BYTES {
            return Err("segment_wrapper_too_large".to_string());
        }
        if end > bytes.len() {
            return Err("segment_wrapper_invalid".to_string());
        }
        if chunk_type == b"IEND" {
            return Ok(end);
        }
        cursor = end;
    }
}

fn valid_ts_run(bytes: &[u8], start: usize) -> bool {
    (0..TS_SYNC_RUN).all(|k| {
        start
            .checked_add(k * TS_PACKET_SIZE)
            .and_then(|idx| bytes.get(idx))
            .is_some_and(|byte| *byte == TS_SYNC_BYTE)
    })
}

/// Unwrap a VM segment: PNG image + pad + MPEG-TS payload (or raw TS).
/// The TS start is discovered by scanning a sync run after the PNG IEND; it is
/// never hardcoded. Returns the TS bytes only.
pub(crate) fn unwrap_vm_segment(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let scan_start = if is_png(bytes) {
        png_iend_end(bytes)?
    } else if bytes.first() == Some(&TS_SYNC_BYTE) {
        0
    } else {
        return Err("segment_not_wrapped".to_string());
    };
    let min_ts = TS_PACKET_SIZE * TS_SYNC_RUN;
    if bytes.len() < scan_start + min_ts {
        return Err("segment_ts_invalid".to_string());
    }
    let max_scan_end = MAX_WRAPPER_PREFIX_BYTES.min(bytes.len() - min_ts);
    if scan_start > max_scan_end {
        return Err("segment_ts_invalid".to_string());
    }
    for pos in scan_start..=max_scan_end {
        if !valid_ts_run(bytes, pos) {
            continue;
        }
        let ts_len = bytes.len() - pos;
        if ts_len % TS_PACKET_SIZE != 0 {
            return Err("segment_ts_invalid".to_string());
        }
        let packets = ts_len / TS_PACKET_SIZE;
        for packet in 0..packets {
            if bytes[pos + packet * TS_PACKET_SIZE] != TS_SYNC_BYTE {
                return Err("segment_ts_invalid".to_string());
            }
        }
        return Ok(bytes[pos..].to_vec());
    }
    Err("segment_ts_invalid".to_string())
}

#[derive(Debug, Clone, Copy, Default)]
struct TsPacketLayout {
    pcr_offset: Option<usize>,
    pts_offset: Option<usize>,
    dts_offset: Option<usize>,
}

fn inspect_ts_packet(packet: &[u8]) -> Result<TsPacketLayout, &'static str> {
    if packet.len() != TS_PACKET_SIZE || packet[0] != TS_SYNC_BYTE {
        return Err("segment_ts_invalid");
    }
    let afc = (packet[3] >> 4) & 3;
    if afc == 0 {
        return Err("segment_ts_invalid");
    }
    let mut layout = TsPacketLayout::default();
    let mut payload_start = 4usize;
    if afc == 2 || afc == 3 {
        let af_len = packet[4] as usize;
        if 5 + af_len > TS_PACKET_SIZE {
            return Err("segment_ts_invalid");
        }
        if af_len >= 1 && packet[5] & 0x10 != 0 {
            if af_len < 7 {
                return Err("segment_ts_invalid");
            }
            layout.pcr_offset = Some(6);
        }
        payload_start = 5 + af_len;
    }
    let has_payload = afc == 1 || afc == 3;
    let pusi = packet[1] & 0x40 != 0;
    if has_payload && pusi && payload_start < TS_PACKET_SIZE {
        let payload = &packet[payload_start..];
        if payload.len() >= 3 && payload[0..3] == [0, 0, 1] {
            if payload.len() < 9 {
                return Err("segment_ts_invalid");
            }
            if payload[6] & 0xC0 == 0x80 {
                let flags = (payload[7] >> 6) & 3;
                if flags == 2 {
                    if payload.len() < 14 {
                        return Err("segment_ts_invalid");
                    }
                    layout.pts_offset = Some(payload_start + 9);
                } else if flags == 3 {
                    if payload.len() < 19 {
                        return Err("segment_ts_invalid");
                    }
                    layout.pts_offset = Some(payload_start + 9);
                    layout.dts_offset = Some(payload_start + 14);
                }
            }
        }
    }
    Ok(layout)
}

fn decode_pes_timestamp(field: &[u8]) -> u64 {
    (((field[0] & 0x0E) as u64) << 29)
        | ((field[1] as u64) << 22)
        | (((field[2] & 0xFE) as u64) << 14)
        | ((field[3] as u64) << 7)
        | ((field[4] as u64) >> 1)
}

fn add_pes_timestamp(field: &mut [u8], delta: u64) {
    let value = (decode_pes_timestamp(field) + delta) & TS_TIMESTAMP_MASK;
    field[0] = (field[0] & 0xF1) | ((value >> 29) as u8 & 0x0E);
    field[1] = ((value >> 22) & 0xFF) as u8;
    field[2] = (field[2] & 0x01) | ((value >> 14) as u8 & 0xFE);
    field[3] = ((value >> 7) & 0xFF) as u8;
    field[4] = (((value & 0x7F) as u8) << 1) | (field[4] & 0x01);
}

fn decode_pcr_base(field: &[u8]) -> u64 {
    ((field[0] as u64) << 25)
        | ((field[1] as u64) << 17)
        | ((field[2] as u64) << 9)
        | ((field[3] as u64) << 1)
        | ((field[4] as u64) >> 7)
}

fn add_pcr_base(field: &mut [u8], delta: u64) {
    let value = (decode_pcr_base(field) + delta) & TS_TIMESTAMP_MASK;
    field[0] = (value >> 25) as u8;
    field[1] = (value >> 17) as u8;
    field[2] = (value >> 9) as u8;
    field[3] = (value >> 1) as u8;
    field[4] = (field[4] & 0x7F) | (((value & 1) as u8) << 7);
}

fn circular_min_timestamp(values: &[u64]) -> u64 {
    let mut base = values[0] & TS_TIMESTAMP_MASK;
    for &raw in &values[1..] {
        let value = raw & TS_TIMESTAMP_MASK;
        let earlier = base.wrapping_sub(value) & TS_TIMESTAMP_MASK;
        if earlier != 0 && earlier < TS_TIMESTAMP_HALF_RANGE {
            base = value;
        }
    }
    base
}

fn collect_segment_timestamps(bytes: &[u8]) -> Result<(Vec<u64>, Vec<u64>), &'static str> {
    if bytes.is_empty() || bytes.len() % TS_PACKET_SIZE != 0 {
        return Err("segment_ts_invalid");
    }
    let mut pes_timestamps: Vec<u64> = Vec::new();
    let mut pcr_timestamps: Vec<u64> = Vec::new();
    for packet in bytes.chunks_exact(TS_PACKET_SIZE) {
        let layout = inspect_ts_packet(packet)?;
        if let Some(offset) = layout.pts_offset {
            pes_timestamps.push(decode_pes_timestamp(&packet[offset..offset + 5]));
        }
        if let Some(offset) = layout.dts_offset {
            pes_timestamps.push(decode_pes_timestamp(&packet[offset..offset + 5]));
        }
        if let Some(offset) = layout.pcr_offset {
            pcr_timestamps.push(decode_pcr_base(&packet[offset..offset + 6]));
        }
    }
    Ok((pes_timestamps, pcr_timestamps))
}

fn base_timestamp_ticks(pes: &[u64], pcr: &[u64]) -> Option<u64> {
    if !pes.is_empty() {
        Some(circular_min_timestamp(pes))
    } else if !pcr.is_empty() {
        Some(circular_min_timestamp(pcr))
    } else {
        None
    }
}

fn min_segment_timestamp_ticks(bytes: &[u8]) -> Option<u64> {
    let (pes, pcr) = collect_segment_timestamps(bytes).ok()?;
    base_timestamp_ticks(&pes, &pcr)
}

/// Rebase every 33-bit timestamp (PES PTS/DTS and adaptation-field PCR) of a
/// valid MPEG-TS segment onto `nominal_start_ticks`; unknown bytes stay intact.
pub(crate) fn normalize_ts_segment(
    bytes: &[u8],
    nominal_start_ticks: u64,
) -> Result<Vec<u8>, &'static str> {
    let (pes_timestamps, pcr_timestamps) = collect_segment_timestamps(bytes)?;
    let base =
        base_timestamp_ticks(&pes_timestamps, &pcr_timestamps).ok_or("segment_ts_no_timestamps")?;
    let delta = (nominal_start_ticks & TS_TIMESTAMP_MASK).wrapping_sub(base) & TS_TIMESTAMP_MASK;
    if delta == 0 {
        return Ok(bytes.to_vec());
    }
    let mut out = bytes.to_vec();
    for packet in out.chunks_exact_mut(TS_PACKET_SIZE) {
        let layout = inspect_ts_packet(packet)?;
        if let Some(offset) = layout.pts_offset {
            add_pes_timestamp(&mut packet[offset..offset + 5], delta);
        }
        if let Some(offset) = layout.dts_offset {
            add_pes_timestamp(&mut packet[offset..offset + 5], delta);
        }
        if let Some(offset) = layout.pcr_offset {
            add_pcr_base(&mut packet[offset..offset + 6], delta);
        }
    }
    Ok(out)
}

async fn proxy_hls_segment(
    context: &Arc<ProxyContext>,
    short_sid: &str,
    index: usize,
    resource: Resource,
    range: Option<HeaderValue>,
    is_head: bool,
) -> Response<ProxyBody> {
    let range_text = match header_range_text(range) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let reply = match context
        .source3
        .fetch_upstream(
            resource.url.clone(),
            range_text.as_deref(),
            context.source3.options.max_segment_bytes,
            "segment",
        )
        .await
    {
        Ok(reply) => reply,
        Err(_) => {
            log::warn!("[video-source-3] session {short_sid} seg/{index}: upstream failed");
            return message_response(
                StatusCode::BAD_GATEWAY,
                "video-source-3 upstream segment failed",
            );
        }
    };
    if reply.status == 416 {
        let headers = reply
            .content_range
            .map(|v| vec![(header::CONTENT_RANGE, v)])
            .unwrap_or_default();
        return text_response(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "video-source-3 range not satisfiable",
            &headers,
        );
    }
    if reply.status != 200 && reply.status != 206 {
        log::warn!(
            "[video-source-3] session {short_sid} seg/{index}: upstream HTTP {}",
            reply.status
        );
        return message_response(
            StatusCode::BAD_GATEWAY,
            "video-source-3 upstream segment error",
        );
    }
    let length = reply.body.len();
    let body = if is_head {
        empty_body()
    } else {
        full_body(reply.body)
    };
    let mut builder = Response::builder()
        .status(reply.status)
        .header(header::CONTENT_TYPE, SEGMENT_CONTENT_TYPE)
        .header(header::CONTENT_LENGTH, length.to_string());
    if let Some(value) = reply.content_range {
        builder = builder.header(header::CONTENT_RANGE, value);
    }
    builder = builder.header(
        header::ACCEPT_RANGES,
        reply.accept_ranges.unwrap_or_else(|| "bytes".to_string()),
    );
    builder
        .body(body)
        .expect("static segment response always builds")
}

async fn proxy_kk_normalized_segment(
    context: &Arc<ProxyContext>,
    short_sid: &str,
    index: usize,
    playlist: Arc<PlaylistSession>,
    resource: Resource,
    nominal_start_ticks: u64,
    range: Option<HeaderValue>,
    is_head: bool,
) -> Response<ProxyBody> {
    let range_text = match header_range_text(range) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let cached = {
        let mut cache = playlist
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.get(index)
    };
    let ts = if let Some(ts) = cached {
        ts
    } else {
        let reply = match context
            .source3
            .fetch_upstream(
                resource.url.clone(),
                None,
                context.source3.options.max_segment_bytes,
                "segment",
            )
            .await
        {
            Ok(reply) => reply,
            Err(_) => {
                log::warn!("[video-source-3] session {short_sid} seg/{index}: upstream failed");
                return message_response(
                    StatusCode::BAD_GATEWAY,
                    "video-source-3 upstream segment failed",
                );
            }
        };
        if reply.status != 200 {
            log::warn!(
                "[video-source-3] session {short_sid} seg/{index}: upstream HTTP {}",
                reply.status
            );
            return message_response(
                StatusCode::BAD_GATEWAY,
                "video-source-3 upstream segment error",
            );
        }
        let patched = normalize_ts_segment(&reply.body, nominal_start_ticks);
        let body = match patched {
            Ok(patched) => patched,
            Err(code) => {
                log::warn!(
                    "[video-source-3] session {short_sid} seg/{index}: timestamp normalize skipped ({code})"
                );
                reply.body
            }
        };
        let ts = Arc::new(body);
        let mut cache = playlist
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.put(
            index,
            Arc::clone(&ts),
            context.source3.options.cache_max_entries,
            context.source3.options.cache_max_bytes,
        );
        ts
    };
    let total = ts.len() as u64;
    let parsed_range = match range_text {
        None => None,
        Some(raw) => match parse_range(&raw, total) {
            Some(range) => Some(range),
            None => {
                return text_response(
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    "video-source-3 range not satisfiable",
                    &[(header::CONTENT_RANGE, format!("bytes */{total}"))],
                );
            }
        },
    };
    let (status, start, end) = match parsed_range {
        Some((start, end)) => (StatusCode::PARTIAL_CONTENT, start as usize, end as usize),
        None => (StatusCode::OK, 0, ts.len().saturating_sub(1)),
    };
    let slice = if ts.is_empty() {
        Vec::new()
    } else {
        ts[start..=end].to_vec()
    };
    let length = slice.len();
    let body = if is_head {
        empty_body()
    } else {
        full_body(slice)
    };
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, SEGMENT_CONTENT_TYPE)
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::ACCEPT_RANGES, "bytes");
    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}"),
        );
    }
    builder
        .body(body)
        .expect("static segment response always builds")
}

async fn proxy_vm_segment(
    context: &Arc<ProxyContext>,
    short_sid: &str,
    index: usize,
    playlist: Arc<PlaylistSession>,
    resource: Resource,
    range: Option<HeaderValue>,
    is_head: bool,
) -> Response<ProxyBody> {
    let range_text = match header_range_text(range) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let cached = {
        let mut cache = playlist
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.get(index)
    };
    let ts = if let Some(ts) = cached {
        ts
    } else {
        let reply = match context
            .source3
            .fetch_upstream(
                resource.url.clone(),
                None,
                context.source3.options.max_segment_bytes,
                "vm_segment",
            )
            .await
        {
            Ok(reply) => reply,
            Err(_) => {
                log::warn!("[video-source-3] session {short_sid} seg/{index}: upstream failed");
                return message_response(
                    StatusCode::BAD_GATEWAY,
                    "video-source-3 upstream segment failed",
                );
            }
        };
        if reply.status != 200 {
            log::warn!(
                "[video-source-3] session {short_sid} seg/{index}: upstream HTTP {}",
                reply.status
            );
            return message_response(
                StatusCode::BAD_GATEWAY,
                "video-source-3 upstream segment error",
            );
        }
        let unwrapped = match unwrap_vm_segment(&reply.body) {
            Ok(ts) => ts,
            Err(code) => {
                log::warn!(
                    "[video-source-3] session {short_sid} seg/{index}: unwrap failed ({code})"
                );
                return message_response(
                    StatusCode::BAD_GATEWAY,
                    "video-source-3 segment unwrap failed",
                );
            }
        };
        let ts = Arc::new(unwrapped);
        let mut cache = playlist
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.put(
            index,
            Arc::clone(&ts),
            context.source3.options.cache_max_entries,
            context.source3.options.cache_max_bytes,
        );
        ts
    };
    let total = ts.len() as u64;
    let parsed_range = match range_text {
        None => None,
        Some(raw) => match parse_range(&raw, total) {
            Some(range) => Some(range),
            None => {
                return text_response(
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    "video-source-3 range not satisfiable",
                    &[(header::CONTENT_RANGE, format!("bytes */{total}"))],
                );
            }
        },
    };
    let (status, start, end) = match parsed_range {
        Some((start, end)) => (StatusCode::PARTIAL_CONTENT, start as usize, end as usize),
        None => (StatusCode::OK, 0, ts.len().saturating_sub(1)),
    };
    let slice = if ts.is_empty() {
        Vec::new()
    } else {
        ts[start..=end].to_vec()
    };
    let length = slice.len();
    let body = if is_head {
        empty_body()
    } else {
        full_body(slice)
    };
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, SEGMENT_CONTENT_TYPE)
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::ACCEPT_RANGES, "bytes");
    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}"),
        );
    }
    builder
        .body(body)
        .expect("static segment response always builds")
}

async fn proxy_other_resource(
    context: &Arc<ProxyContext>,
    short_sid: &str,
    kind: ResourceKind,
    index: usize,
    resource: Resource,
    range: Option<HeaderValue>,
    is_head: bool,
) -> Response<ProxyBody> {
    let range_text = match header_range_text(range) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let reply = match context
        .source3
        .fetch_upstream(
            resource.url.clone(),
            range_text.as_deref(),
            context.source3.options.max_segment_bytes,
            kind.route_name(),
        )
        .await
    {
        Ok(reply) => reply,
        Err(_) => {
            log::warn!(
                "[video-source-3] session {short_sid} {}/{index}: upstream failed",
                kind.route_name()
            );
            return message_response(
                StatusCode::BAD_GATEWAY,
                "video-source-3 upstream resource failed",
            );
        }
    };
    if reply.status == 416 {
        let headers = reply
            .content_range
            .map(|v| vec![(header::CONTENT_RANGE, v)])
            .unwrap_or_default();
        return text_response(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "video-source-3 range not satisfiable",
            &headers,
        );
    }
    if reply.status != 200 && reply.status != 206 {
        return message_response(
            StatusCode::BAD_GATEWAY,
            "video-source-3 upstream resource error",
        );
    }
    let content_type = kind
        .forced_content_type()
        .map(str::to_string)
        .or(reply.content_type)
        .unwrap_or_else(|| FALLBACK_BINARY_CONTENT_TYPE.to_string());
    let length = reply.body.len();
    let body = if is_head {
        empty_body()
    } else {
        full_body(reply.body)
    };
    let mut builder = Response::builder()
        .status(reply.status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, length.to_string());
    if let Some(value) = reply.content_range {
        builder = builder.header(header::CONTENT_RANGE, value);
    }
    if let Some(value) = reply.accept_ranges {
        builder = builder.header(header::ACCEPT_RANGES, value);
    }
    builder
        .body(body)
        .expect("static resource response always builds")
}

fn header_range_text(range: Option<HeaderValue>) -> Result<Option<String>, Response<ProxyBody>> {
    match range {
        None => Ok(None),
        Some(value) => match value.to_str() {
            Ok(text) if !text.trim().is_empty() => Ok(Some(text.trim().to_string())),
            Ok(_) => Ok(None),
            Err(_) => Err(message_response(
                StatusCode::BAD_REQUEST,
                "invalid range header",
            )),
        },
    }
}

fn parse_range(raw: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = raw.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start_raw, end_raw) = spec.split_once('-')?;
    if start_raw.is_empty() {
        let suffix = end_raw.trim().parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start = start_raw.trim().parse::<u64>().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_raw.trim().is_empty() {
        total - 1
    } else {
        end_raw.trim().parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn empty_body() -> ProxyBody {
    Full::new(Bytes::new())
        .map_err(|never: std::convert::Infallible| -> io::Error { match never {} })
        .boxed_unsync()
}

fn full_body(bytes: Vec<u8>) -> ProxyBody {
    Full::new(Bytes::from(bytes))
        .map_err(|never: std::convert::Infallible| -> io::Error { match never {} })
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

fn subtitle_response(body_bytes: Vec<u8>, is_head: bool) -> Response<ProxyBody> {
    let length = body_bytes.len();
    let body = if is_head {
        empty_body()
    } else {
        full_body(body_bytes)
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, SUBTITLE_CONTENT_TYPE)
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .expect("static subtitle response always builds")
}

fn short_sid(sid: &str) -> &str {
    &sid[..sid.len().min(SHORT_SID_CHARS)]
}

fn is_valid_sid(sid: &str) -> bool {
    !sid.is_empty()
        && sid.len() <= 64
        && sid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn lookup_error_response(short_sid: &str, error: LookupError) -> Response<ProxyBody> {
    match error {
        LookupError::NotFound => {
            log::debug!("[video-source-3] session {short_sid}: not found or wrong resource");
            message_response(
                StatusCode::NOT_FOUND,
                "unknown video-source-3 session or resource",
            )
        }
        LookupError::Expired => {
            log::debug!("[video-source-3] session {short_sid}: expired");
            message_response(StatusCode::NOT_FOUND, "video-source-3 session expired")
        }
    }
}

pub(super) async fn handle_source3_request(
    context: &Arc<ProxyContext>,
    rest: &str,
    range: Option<HeaderValue>,
    is_head: bool,
) -> Response<ProxyBody> {
    let Some((sid, action)) = rest.split_once('/') else {
        return message_response(StatusCode::BAD_REQUEST, "invalid video-source-3 path");
    };
    if !is_valid_sid(sid) {
        return message_response(StatusCode::NOT_FOUND, "unknown video-source-3 session");
    }
    let short = short_sid(sid);
    if action == ENTRY_ACTION {
        return match context.source3.lookup_session(sid) {
            Ok(playlist) => playlist_response(HLS_CONTENT_TYPE, playlist.entry.clone(), is_head),
            Err(error) => lookup_error_response(short, error),
        };
    }
    if action == SUBTITLE_ACTION {
        let playlist = match context.source3.lookup_session(sid) {
            Ok(playlist) => playlist,
            Err(error) => return lookup_error_response(short, error),
        };
        let Some(url) = playlist.subtitle_url.as_deref() else {
            return message_response(
                StatusCode::NOT_FOUND,
                "video-source-3 subtitle not available",
            );
        };
        let parsed = match parse_http_url(url, "subtitle_url") {
            Ok(parsed) => parsed,
            Err(_) => {
                return message_response(
                    StatusCode::NOT_FOUND,
                    "video-source-3 subtitle not available",
                );
            }
        };
        let reply = match context
            .source3
            .fetch_upstream(parsed, None, MAX_SUBTITLE_BYTES, "subtitle")
            .await
        {
            Ok(reply) => reply,
            Err(_) => {
                log::warn!("[video-source-3] session {short} subtitle: upstream failed");
                return message_response(
                    StatusCode::BAD_GATEWAY,
                    "video-source-3 subtitle upstream error",
                );
            }
        };
        if reply.status != 200 {
            if reply.status == 404 || reply.status == 410 {
                return message_response(
                    StatusCode::NOT_FOUND,
                    "video-source-3 subtitle not available",
                );
            }
            return message_response(
                StatusCode::BAD_GATEWAY,
                "video-source-3 subtitle upstream error",
            );
        }
        let trimmed = String::from_utf8_lossy(&reply.body).trim().to_string();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("WEBVTT") {
            return message_response(
                StatusCode::NOT_FOUND,
                "video-source-3 subtitle not available",
            );
        }
        return subtitle_response(reply.body, is_head);
    }
    let Some((kind_raw, index_raw)) = action.split_once('/') else {
        return message_response(StatusCode::NOT_FOUND, "unknown video-source-3 path");
    };
    let Some(kind) = ResourceKind::from_route(kind_raw) else {
        return message_response(StatusCode::NOT_FOUND, "unknown video-source-3 path");
    };
    let Some(index) = index_raw.parse::<usize>().ok() else {
        return message_response(StatusCode::NOT_FOUND, "unknown video-source-3 resource");
    };
    let (playlist, resource) = match context.source3.lookup_resource(sid, kind, index) {
        Ok(found) => found,
        Err(error) => return lookup_error_response(short, error),
    };
    let nominal_start_ticks = resource.nominal_start_ticks;
    if kind == ResourceKind::Segment && playlist.wrapped_ts {
        proxy_vm_segment(context, short, index, playlist, resource, range, is_head).await
    } else if kind == ResourceKind::Segment {
        if let Some(nominal_start_ticks) = nominal_start_ticks {
            proxy_kk_normalized_segment(
                context,
                short,
                index,
                playlist,
                resource,
                nominal_start_ticks,
                range,
                is_head,
            )
            .await
        } else {
            proxy_hls_segment(context, short, index, resource, range, is_head).await
        }
    } else {
        proxy_other_resource(context, short, kind, index, resource, range, is_head).await
    }
}
