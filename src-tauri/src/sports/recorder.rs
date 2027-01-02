//! Live sports HLS recorder (Slice R1).
//!
//! Polls the upstream live media playlist by media sequence and appends each
//! new MPEG-TS segment byte-for-byte into `<name>.ts.part`; no re-encoding, no
//! container conversion. Graceful stop flushes and renames the part file to
//! `<name>.ts` in the same directory (never overwriting an existing file).
//! A crash/abandon leaves the `.part` intact and playable up to the last
//! appended segment.
//!
//! Decisions kept small on purpose:
//! - `EXT-X-MAP` (fMP4 init segments) and encrypted `EXT-X-KEY` playlists are
//!   rejected with `unsupported_format` instead of writing a mismatched `.ts`.
//! - Rolling-window gaps advance to the next available segment and report a
//!   `Gap` event; the already-written bytes are never touched.
//! - Token expiry or a failed segment fetch triggers a bounded fresh resolve
//!   (`RecorderResolver`) and rewrites from the same `.part`.

use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::io::AsyncWriteExt;
use url::Url;

use super::client::ReqwestTransport;
use super::error::SportsError;
use super::sources::{resolve_plan_fresh, ResolvedSportsPlan};
use crate::media_download::{parse_hls_playlist, MediaDownloadError};
use crate::source_registry::SportsSourcePlan;
use crate::stream_proxy::select_variant_uri;

pub(crate) const PART_SUFFIX: &str = ".part";
/// Free-space warning threshold: emit a disk-low event but keep recording.
pub(crate) const DISK_WARN_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Free-space stop threshold: stop cleanly and finalize the recording.
pub(crate) const DISK_STOP_BYTES: u64 = 256 * 1024 * 1024;
pub(crate) const DISK_CHECK_INTERVAL: Duration = Duration::from_secs(10);
pub(crate) const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(2);
pub(crate) const HEADER_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(20);
pub(crate) const MAX_RESOLVE_RETRIES: u32 = 3;
pub(crate) const RETRY_BASE_DELAY: Duration = Duration::from_millis(500);
pub(crate) const MAX_PLAYLIST_BYTES: u64 = 2 * 1024 * 1024;
pub(crate) const MAX_SEGMENT_BYTES: u64 = 128 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_REDIRECTS: usize = 5;
const RENAME_RETRIES: u32 = 3;
const RENAME_RETRY_DELAY: Duration = Duration::from_millis(100);
const BACKOFF_SHIFT_CAP: u32 = 4;
const PLAYLIST_ACCEPT: &str = "application/vnd.apple.mpegurl,application/x-mpegURL,*/*;q=0.8";
const SEGMENT_ACCEPT: &str = "video/mp2t,*/*;q=0.8";

pub(crate) type RecorderError = MediaDownloadError;
pub(crate) type FreeSpaceFn = Arc<dyn Fn(&Path) -> Option<u64> + Send + Sync>;

pub(crate) struct RecorderControl {
    stop: AtomicBool,
    notify: tokio::sync::Notify,
}

impl RecorderControl {
    pub(crate) fn new() -> Self {
        Self {
            stop: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }
    }

    pub(crate) fn request_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.notify.notify_one();
    }

    pub(crate) fn is_stop_requested(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    async fn wait_stop(&self) {
        while !self.is_stop_requested() {
            self.notify.notified().await;
        }
    }
}

pub(crate) trait RecorderResolver: Send + Sync {
    fn resolve<'a>(
        &'a self,
        plan: &'a SportsSourcePlan,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedSportsPlan, SportsError>> + Send + 'a>>;
}

/// Production resolver: re-resolves the sports plan through the existing
/// provider pipeline (Thapcam signed link, Cakhia Referer/CDN fallback).
pub(crate) struct FreshPlanResolver {
    transport: ReqwestTransport,
}

impl FreshPlanResolver {
    pub(crate) fn new() -> Result<Self, RecorderError> {
        ReqwestTransport::new()
            .map(|transport| Self { transport })
            .map_err(|error| {
                RecorderError::new(
                    "resolve_failed",
                    format!(
                        "resolve client: {} [{}]",
                        error.code.as_str(),
                        crate::log_redaction::redact_text(&error.detail)
                    ),
                )
            })
    }
}

impl RecorderResolver for FreshPlanResolver {
    fn resolve<'a>(
        &'a self,
        plan: &'a SportsSourcePlan,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedSportsPlan, SportsError>> + Send + 'a>> {
        Box::pin(async move { resolve_plan_fresh(&self.transport, plan).await })
    }
}

pub(crate) struct RecorderConfig {
    pub(crate) recording_id: String,
    /// Final `.ts` path (a missing/other extension is replaced with `.ts`).
    pub(crate) dest_path: PathBuf,
    pub(crate) plan: SportsSourcePlan,
    pub(crate) poll_interval: Duration,
    pub(crate) headers_timeout: Duration,
    pub(crate) body_idle_timeout: Duration,
    pub(crate) max_resolve_retries: u32,
    pub(crate) retry_base_delay: Duration,
    pub(crate) disk_warn_bytes: u64,
    pub(crate) disk_stop_bytes: u64,
    pub(crate) disk_check_interval: Duration,
    pub(crate) free_space: FreeSpaceFn,
    /// R2 source switching: allow appending a fresh source attempt into an
    /// existing `.part` (fresh dedupe epoch) and report the existing size as
    /// part of `bytes_written`.
    pub(crate) append_existing_part: bool,
}

impl RecorderConfig {
    pub(crate) fn production(
        recording_id: impl Into<String>,
        dest_path: PathBuf,
        plan: SportsSourcePlan,
    ) -> Self {
        Self {
            recording_id: recording_id.into(),
            dest_path,
            plan,
            poll_interval: DEFAULT_POLL_INTERVAL,
            headers_timeout: HEADER_TIMEOUT,
            body_idle_timeout: BODY_IDLE_TIMEOUT,
            max_resolve_retries: MAX_RESOLVE_RETRIES,
            retry_base_delay: RETRY_BASE_DELAY,
            disk_warn_bytes: DISK_WARN_BYTES,
            disk_stop_bytes: DISK_STOP_BYTES,
            disk_check_interval: DISK_CHECK_INTERVAL,
            free_space: Arc::new(crate::file_download::free_space_available),
            append_existing_part: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RecorderStopReason {
    StopRequested,
    EndOfStream,
    DiskSpaceLow,
    DiskFull,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub(crate) enum RecorderEvent {
    #[serde(rename_all = "camelCase")]
    Recording {
        recording_id: String,
        bytes_written: u64,
        segments_written: u64,
    },
    #[serde(rename_all = "camelCase")]
    DiskLow {
        recording_id: String,
        free_bytes: u64,
        bytes_written: u64,
        stopping: bool,
    },
    #[serde(rename_all = "camelCase")]
    Gap {
        recording_id: String,
        missed_segments: u64,
        bytes_written: u64,
    },
    #[serde(rename_all = "camelCase")]
    Stopped {
        recording_id: String,
        path: String,
        size: u64,
        segments_written: u64,
        gaps: u64,
        reason: RecorderStopReason,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        recording_id: String,
        code: String,
        detail: String,
        bytes_written: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RecorderOutcome {
    pub path: PathBuf,
    pub size: u64,
    pub segments_written: u64,
    pub gaps: u64,
    pub stop_reason: RecorderStopReason,
}

pub(crate) fn is_disk_full_error(error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::StorageFull {
        return true;
    }
    #[cfg(windows)]
    if error.raw_os_error() == Some(112) {
        return true;
    }
    #[cfg(unix)]
    if error.raw_os_error() == Some(28) {
        return true;
    }
    false
}

// ---------------------------------------------------------------------------
// Live playlist parsing (sequence based)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct LiveSegment {
    sequence: u64,
    url: String,
    discontinuity: bool,
}

#[derive(Debug, Clone)]
struct LivePlaylist {
    segments: Vec<LiveSegment>,
    endlist: bool,
}

fn discontinuity_flags(text: &str, segment_count: usize) -> Vec<bool> {
    let mut flags = Vec::with_capacity(segment_count);
    let mut pending = false;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line == "#EXT-X-DISCONTINUITY" {
            pending = true;
        } else if !line.starts_with('#') {
            flags.push(pending);
            pending = false;
        }
    }
    flags
}

fn parse_live_playlist(text: &str, base_url: &str) -> Result<LivePlaylist, RecorderError> {
    let plan = parse_hls_playlist(text, base_url)?;
    if plan.map.is_some() {
        return Err(RecorderError::unsupported(
            "live recorder supports MPEG-TS playlists without EXT-X-MAP",
        ));
    }
    if plan.key.is_some() {
        return Err(RecorderError::unsupported(
            "live recorder does not support encrypted EXT-X-KEY playlists",
        ));
    }
    let flags = discontinuity_flags(text, plan.segments.len());
    let segments = plan
        .segments
        .into_iter()
        .enumerate()
        .map(|(index, url)| LiveSegment {
            sequence: plan.media_sequence.saturating_add(index as u64),
            url,
            discontinuity: flags.get(index).copied().unwrap_or(false),
        })
        .collect();
    let endlist = text.lines().any(|line| line.trim() == "#EXT-X-ENDLIST");
    Ok(LivePlaylist { segments, endlist })
}

fn is_master_playlist(text: &str) -> bool {
    text.lines()
        .any(|line| line.trim().starts_with("#EXT-X-STREAM-INF"))
}

// ---------------------------------------------------------------------------
// HTTP fetch helpers (one fully-buffered response at a time)
// ---------------------------------------------------------------------------

struct Fetched {
    body: Vec<u8>,
    final_url: String,
}

fn recorder_http_client() -> Result<reqwest::Client, RecorderError> {
    reqwest::Client::builder()
        .user_agent(super::USER_AGENT)
        .use_rustls_tls()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
        .build()
        .map_err(|error| {
            RecorderError::new(
                "network",
                crate::log_redaction::redact_text(&format!("recorder http client: {error}")),
            )
        })
}

#[allow(clippy::too_many_arguments)]
async fn fetch_bytes(
    client: &reqwest::Client,
    url: &str,
    referer: Option<&str>,
    accept: &str,
    what: &'static str,
    limit: u64,
    headers_timeout: Duration,
    idle_timeout: Duration,
    control: &RecorderControl,
) -> Result<Fetched, RecorderError> {
    if control.is_stop_requested() {
        return Err(RecorderError::cancelled());
    }
    let mut request = client
        .get(url)
        .header(reqwest::header::ACCEPT, accept)
        .header(reqwest::header::ACCEPT_ENCODING, "identity");
    if let Some(referer) = referer {
        request = request.header(reqwest::header::REFERER, referer);
    }
    let response = tokio::select! {
        _ = control.wait_stop() => return Err(RecorderError::cancelled()),
        result = tokio::time::timeout(headers_timeout, request.send()) => match result {
            Err(_) => {
                return Err(RecorderError::new(
                    "idle_timeout",
                    format!("{what} request timed out"),
                ));
            }
            Ok(Err(error)) => {
                if error.is_timeout() {
                    return Err(RecorderError::new(
                        "idle_timeout",
                        format!("{what} request timed out"),
                    ));
                }
                return Err(RecorderError::new(
                    "network",
                    crate::log_redaction::redact_text(&format!(
                        "{what} request failed: {}",
                        error.without_url()
                    )),
                ));
            }
            Ok(Ok(response)) => response,
        },
    };
    let status = response.status();
    if !status.is_success() {
        return Err(RecorderError::new(
            "http_status",
            format!("{what} request returned HTTP {}", status.as_u16()),
        ));
    }
    let final_url = response.url().to_string();
    let expected_len = response.content_length();
    if let Some(expected) = expected_len {
        if expected > limit {
            return Err(RecorderError::unsupported(format!(
                "{what} exceeds the supported size limit"
            )));
        }
    }
    let mut response = response;
    let mut body = Vec::new();
    loop {
        let next = tokio::select! {
            _ = control.wait_stop() => return Err(RecorderError::cancelled()),
            result = tokio::time::timeout(idle_timeout, response.chunk()) => match result {
                Err(_) => {
                    return Err(RecorderError::new(
                        "idle_timeout",
                        format!("{what} body stalled"),
                    ));
                }
                Ok(Err(error)) => {
                    return Err(RecorderError::new(
                        "network",
                        crate::log_redaction::redact_text(&format!(
                            "{what} body failed: {}",
                            error.without_url()
                        )),
                    ));
                }
                Ok(Ok(chunk)) => chunk,
            },
        };
        let Some(bytes) = next else { break };
        if (body.len() as u64).saturating_add(bytes.len() as u64) > limit {
            return Err(RecorderError::unsupported(format!(
                "{what} exceeds the supported size limit"
            )));
        }
        body.extend_from_slice(&bytes);
    }
    if let Some(expected) = expected_len {
        if body.len() as u64 != expected {
            return Err(RecorderError::new(
                "size_mismatch",
                format!("{what} body ended early"),
            ));
        }
    }
    Ok(Fetched { body, final_url })
}

async fn sleep_or_stop(control: &RecorderControl, duration: Duration) {
    if duration.is_zero() || control.is_stop_requested() {
        return;
    }
    tokio::select! {
        _ = control.wait_stop() => {}
        _ = tokio::time::sleep(duration) => {}
    }
}

async fn fetch_playlist(
    client: &reqwest::Client,
    url: &str,
    referer: Option<&str>,
    headers_timeout: Duration,
    idle_timeout: Duration,
    control: &RecorderControl,
) -> Result<LivePlaylist, RecorderError> {
    let fetched = fetch_bytes(
        client,
        url,
        referer,
        PLAYLIST_ACCEPT,
        "playlist",
        MAX_PLAYLIST_BYTES,
        headers_timeout,
        idle_timeout,
        control,
    )
    .await?;
    let text = String::from_utf8(fetched.body)
        .map_err(|_| RecorderError::unsupported("live playlist is not UTF-8"))?;
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    if !trimmed.starts_with("#EXTM3U") {
        return Err(RecorderError::unsupported(
            "live playlist is not an M3U8 playlist",
        ));
    }
    if !is_master_playlist(&text) {
        return parse_live_playlist(&text, &fetched.final_url);
    }
    let base = Url::parse(&fetched.final_url)
        .map_err(|_| RecorderError::unsupported("invalid playlist URL"))?;
    let variant = select_variant_uri(&text, &base)
        .ok_or_else(|| RecorderError::unsupported("live master playlist has no variant"))?;
    let variant_fetched = fetch_bytes(
        client,
        variant.as_str(),
        referer,
        PLAYLIST_ACCEPT,
        "playlist",
        MAX_PLAYLIST_BYTES,
        headers_timeout,
        idle_timeout,
        control,
    )
    .await?;
    let variant_text = String::from_utf8(variant_fetched.body)
        .map_err(|_| RecorderError::unsupported("live playlist is not UTF-8"))?;
    let variant_trimmed = variant_text.trim_start_matches('\u{feff}').trim_start();
    if !variant_trimmed.starts_with("#EXTM3U") {
        return Err(RecorderError::unsupported(
            "live playlist is not an M3U8 playlist",
        ));
    }
    if is_master_playlist(&variant_text) {
        return Err(RecorderError::unsupported(
            "nested master playlists are not supported",
        ));
    }
    parse_live_playlist(&variant_text, &variant_fetched.final_url)
}

// ---------------------------------------------------------------------------
// Paths / finalize
// ---------------------------------------------------------------------------

pub(crate) fn with_ts_extension(path: &Path) -> PathBuf {
    let is_ts = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("ts"));
    if is_ts {
        path.to_path_buf()
    } else {
        path.with_extension("ts")
    }
}

pub(crate) fn part_path_for(final_path: &Path) -> PathBuf {
    let mut raw = final_path.as_os_str().to_os_string();
    raw.push(PART_SUFFIX);
    PathBuf::from(raw)
}

fn unique_destination(final_path: &Path) -> PathBuf {
    let parent = final_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let stem = final_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("recording");
    let extension = final_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("ts");
    for index in 2u32..10_000 {
        let candidate = parent.join(format!("{stem} ({index}).{extension}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    final_path.to_path_buf()
}

pub(crate) async fn publish_recording(part: &Path, final_path: &Path) -> Result<PathBuf, RecorderError> {
    let mut last_error = String::new();
    for attempt in 0..RENAME_RETRIES {
        let target = if final_path.exists() {
            unique_destination(final_path)
        } else {
            final_path.to_path_buf()
        };
        match std::fs::rename(part, &target) {
            Ok(()) => return Ok(target),
            Err(error) => {
                last_error = error.to_string();
                if attempt + 1 < RENAME_RETRIES {
                    tokio::time::sleep(RENAME_RETRY_DELAY).await;
                }
            }
        }
    }
    Err(RecorderError::new(
        "publish_failed",
        format!("rename recording file: {last_error}"),
    ))
}

// ---------------------------------------------------------------------------
// Recording loop
// ---------------------------------------------------------------------------

enum PlaylistStep {
    Continue,
    Stop(RecorderStopReason),
    ResolveAgain(RecorderError),
    Error(RecorderError),
}

struct RecorderRun {
    config: RecorderConfig,
    resolver: Arc<dyn RecorderResolver>,
    control: Arc<RecorderControl>,
    on_event: Box<dyn FnMut(RecorderEvent) + Send>,
    client: reqwest::Client,
    final_path: PathBuf,
    part_path: PathBuf,
    file: Option<tokio::fs::File>,
    bytes_written: u64,
    segments_written: u64,
    gaps: u64,
    written_sequences: HashSet<u64>,
    seen_uris: HashSet<String>,
    last_sequence: Option<u64>,
    current_url: String,
    current_referer: Option<String>,
    last_disk_check: Instant,
    disk_low_warned: bool,
    recovery_attempts: u32,
}

impl RecorderRun {
    fn emit(&mut self, event: RecorderEvent) {
        (self.on_event)(event);
    }

    fn disk_base(&self) -> PathBuf {
        self.final_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."))
    }

    async fn sleep_or_stop(&mut self, duration: Duration) {
        sleep_or_stop(&self.control, duration).await;
    }

    async fn fetch_playlist(&mut self) -> Result<LivePlaylist, RecorderError> {
        fetch_playlist(
            &self.client,
            &self.current_url,
            self.current_referer.as_deref(),
            self.config.headers_timeout,
            self.config.body_idle_timeout,
            &self.control,
        )
        .await
    }

    async fn resolve_and_fetch_playlist(&mut self) -> Result<LivePlaylist, RecorderError> {
        let mut last_error: Option<RecorderError> = None;
        let max_attempts = self.config.max_resolve_retries.saturating_add(1);
        for attempt in 0..max_attempts {
            if self.control.is_stop_requested() {
                return Err(RecorderError::cancelled());
            }
            if attempt > 0 {
                let shift = (attempt - 1).min(BACKOFF_SHIFT_CAP);
                let delay = self.config.retry_base_delay.saturating_mul(1u32 << shift);
                log::warn!(
                    "[sports-recorder] recording {} re-resolve retry {}/{}",
                    self.config.recording_id,
                    attempt,
                    self.config.max_resolve_retries
                );
                self.sleep_or_stop(delay).await;
                if self.control.is_stop_requested() {
                    return Err(RecorderError::cancelled());
                }
            }
            let resolve_result = tokio::select! {
                _ = self.control.wait_stop() => return Err(RecorderError::cancelled()),
                result = self.resolver.resolve(&self.config.plan) => result,
            };
            match resolve_result {
                Ok(resolved) => {
                    self.current_url = resolved.url;
                    self.current_referer = resolved.referer;
                    match self.fetch_playlist().await {
                        Ok(playlist) => return Ok(playlist),
                        Err(error)
                            if error.code == "cancelled" && self.control.is_stop_requested() =>
                        {
                            return Err(RecorderError::cancelled());
                        }
                        Err(error) => {
                            log::warn!(
                                "[sports-recorder] recording {} playlist after resolve failed ({}): {}",
                                self.config.recording_id,
                                error.code,
                                error.detail
                            );
                            last_error = Some(error);
                        }
                    }
                }
                Err(error) => {
                    log::warn!(
                        "[sports-recorder] recording {} resolve failed ({} [{}]): {}",
                        self.config.recording_id,
                        error.code.as_str(),
                        crate::log_redaction::redact_text(error.stage),
                        crate::log_redaction::redact_text(&error.detail)
                    );
                    last_error = Some(RecorderError::new(
                        "resolve_failed",
                        format!(
                            "resolve stream: {}",
                            crate::log_redaction::redact_text(&error.detail)
                        ),
                    ));
                }
            }
        }
        Err(last_error.unwrap_or_else(|| {
            RecorderError::new("resolve_failed", "could not resolve a live stream")
        }))
    }

    async fn append_bytes(&mut self, data: &[u8]) -> Result<(), std::io::Error> {
        let Some(file) = self.file.as_mut() else {
            return Err(std::io::Error::other("recording file is closed"));
        };
        file.write_all(data).await?;
        file.flush().await?;
        Ok(())
    }

    async fn process_playlist(&mut self, playlist: &LivePlaylist) -> PlaylistStep {
        let segments = playlist.segments.clone();
        for segment in segments {
            if self.control.is_stop_requested() {
                return PlaylistStep::Stop(RecorderStopReason::StopRequested);
            }
            if self.written_sequences.contains(&segment.sequence)
                || self.seen_uris.contains(&segment.url)
            {
                continue;
            }
            if let Some(last) = self.last_sequence {
                if segment.sequence > last.saturating_add(1) {
                    let missed = segment.sequence - last - 1;
                    self.gaps = self.gaps.saturating_add(missed);
                    log::warn!(
                        "[sports-recorder] recording {} playlist gap: {} segment(s) missed before sequence {}",
                        self.config.recording_id,
                        missed,
                        segment.sequence
                    );
                    self.emit(RecorderEvent::Gap {
                        recording_id: self.config.recording_id.clone(),
                        missed_segments: missed,
                        bytes_written: self.bytes_written,
                    });
                }
            }
            if segment.discontinuity && self.last_sequence.is_some() {
                log::warn!(
                    "[sports-recorder] recording {} discontinuity before sequence {}; appending raw TS as-is",
                    self.config.recording_id,
                    segment.sequence
                );
            }
            let fetched = match fetch_bytes(
                &self.client,
                &segment.url,
                self.current_referer.as_deref(),
                SEGMENT_ACCEPT,
                "segment",
                MAX_SEGMENT_BYTES,
                self.config.headers_timeout,
                self.config.body_idle_timeout,
                &self.control,
            )
            .await
            {
                Ok(fetched) => fetched,
                Err(error) if error.code == "cancelled" && self.control.is_stop_requested() => {
                    return PlaylistStep::Stop(RecorderStopReason::StopRequested);
                }
                Err(error) => {
                    log::warn!(
                        "[sports-recorder] recording {} segment {} failed ({}): {}",
                        self.config.recording_id,
                        segment.sequence,
                        error.code,
                        error.detail
                    );
                    return PlaylistStep::ResolveAgain(error);
                }
            };
            if fetched.body.is_empty() {
                log::warn!(
                    "[sports-recorder] recording {} segment {} was empty",
                    self.config.recording_id,
                    segment.sequence
                );
                return PlaylistStep::ResolveAgain(RecorderError::media_unavailable(
                    "segment was empty",
                ));
            }
            if self.control.is_stop_requested() {
                return PlaylistStep::Stop(RecorderStopReason::StopRequested);
            }
            if let Err(error) = self.append_bytes(&fetched.body).await {
                if is_disk_full_error(&error) {
                    let free = (self.config.free_space)(&self.disk_base()).unwrap_or(0);
                    self.emit(RecorderEvent::DiskLow {
                        recording_id: self.config.recording_id.clone(),
                        free_bytes: free,
                        bytes_written: self.bytes_written,
                        stopping: true,
                    });
                    return PlaylistStep::Stop(RecorderStopReason::DiskFull);
                }
                return PlaylistStep::Error(RecorderError::io(format!(
                    "write recording file: {error}"
                )));
            }
            self.bytes_written = self.bytes_written.saturating_add(fetched.body.len() as u64);
            self.segments_written = self.segments_written.saturating_add(1);
            self.recovery_attempts = 0;
            self.written_sequences.insert(segment.sequence);
            self.seen_uris.insert(segment.url);
            self.last_sequence = Some(match self.last_sequence {
                Some(last) => last.max(segment.sequence),
                None => segment.sequence,
            });
            self.emit(RecorderEvent::Recording {
                recording_id: self.config.recording_id.clone(),
                bytes_written: self.bytes_written,
                segments_written: self.segments_written,
            });
        }
        PlaylistStep::Continue
    }

    async fn finalize(
        &mut self,
        reason: RecorderStopReason,
    ) -> Result<RecorderOutcome, RecorderError> {
        let Some(mut file) = self.file.take() else {
            return Err(RecorderError::io("recording file is closed"));
        };
        file.flush()
            .await
            .map_err(|error| RecorderError::io(format!("flush recording file: {error}")))?;
        file.sync_all()
            .await
            .map_err(|error| RecorderError::io(format!("sync recording file: {error}")))?;
        drop(file);
        let path = publish_recording(&self.part_path, &self.final_path).await?;
        let outcome = RecorderOutcome {
            path: path.clone(),
            size: self.bytes_written,
            segments_written: self.segments_written,
            gaps: self.gaps,
            stop_reason: reason,
        };
        self.emit(RecorderEvent::Stopped {
            recording_id: self.config.recording_id.clone(),
            path: path.to_string_lossy().into_owned(),
            size: self.bytes_written,
            segments_written: self.segments_written,
            gaps: self.gaps,
            reason,
        });
        Ok(outcome)
    }

    async fn run(&mut self) -> Result<RecorderOutcome, RecorderError> {
        if !self.config.append_existing_part
            && (self.final_path.exists() || self.part_path.exists())
        {
            return Err(RecorderError::already_exists());
        }
        let disk_base = self.disk_base();
        if let Some(free) = (self.config.free_space)(&disk_base) {
            if free < self.config.disk_stop_bytes {
                return Err(RecorderError::new(
                    "disk_full",
                    "not enough free disk space to start recording",
                ));
            }
            if free < self.config.disk_warn_bytes {
                self.disk_low_warned = true;
                self.emit(RecorderEvent::DiskLow {
                    recording_id: self.config.recording_id.clone(),
                    free_bytes: free,
                    bytes_written: 0,
                    stopping: false,
                });
            }
        }
        self.last_disk_check = Instant::now();

        let mut playlist = self.resolve_and_fetch_playlist().await?;
        let mut options = tokio::fs::OpenOptions::new();
        options.append(true);
        if self.config.append_existing_part {
            options.create(true);
        } else {
            options.create_new(true);
        }
        let file = options.open(&self.part_path).await.map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                RecorderError::already_exists()
            } else {
                RecorderError::io(format!("create recording part: {error}"))
            }
        })?;
        self.file = Some(file);

        let stop_reason: RecorderStopReason;
        loop {
            if self.control.is_stop_requested() {
                stop_reason = RecorderStopReason::StopRequested;
                break;
            }
            match self.process_playlist(&playlist).await {
                PlaylistStep::Continue => {}
                PlaylistStep::Stop(reason) => {
                    stop_reason = reason;
                    break;
                }
                PlaylistStep::ResolveAgain(error) => {
                    self.recovery_attempts = self.recovery_attempts.saturating_add(1);
                    if self.recovery_attempts > self.config.max_resolve_retries {
                        return Err(error);
                    }
                    if self.control.is_stop_requested() {
                        stop_reason = RecorderStopReason::StopRequested;
                        break;
                    }
                    let shift = (self.recovery_attempts - 1).min(BACKOFF_SHIFT_CAP);
                    let delay = self.config.retry_base_delay.saturating_mul(1u32 << shift);
                    self.sleep_or_stop(delay).await;
                    if self.control.is_stop_requested() {
                        stop_reason = RecorderStopReason::StopRequested;
                        break;
                    }
                    match self.resolve_and_fetch_playlist().await {
                        Ok(fresh) => {
                            playlist = fresh;
                            continue;
                        }
                        Err(error)
                            if error.code == "cancelled" && self.control.is_stop_requested() =>
                        {
                            stop_reason = RecorderStopReason::StopRequested;
                            break;
                        }
                        Err(error) => return Err(error),
                    }
                }
                PlaylistStep::Error(error) => return Err(error),
            }
            if playlist.endlist {
                stop_reason = RecorderStopReason::EndOfStream;
                break;
            }
            if self.control.is_stop_requested() {
                stop_reason = RecorderStopReason::StopRequested;
                break;
            }
            if self.last_disk_check.elapsed() >= self.config.disk_check_interval {
                self.last_disk_check = Instant::now();
                if let Some(free) = (self.config.free_space)(&disk_base) {
                    if free < self.config.disk_stop_bytes {
                        self.emit(RecorderEvent::DiskLow {
                            recording_id: self.config.recording_id.clone(),
                            free_bytes: free,
                            bytes_written: self.bytes_written,
                            stopping: true,
                        });
                        stop_reason = RecorderStopReason::DiskSpaceLow;
                        break;
                    }
                    if free < self.config.disk_warn_bytes {
                        if !self.disk_low_warned {
                            self.disk_low_warned = true;
                            self.emit(RecorderEvent::DiskLow {
                                recording_id: self.config.recording_id.clone(),
                                free_bytes: free,
                                bytes_written: self.bytes_written,
                                stopping: false,
                            });
                        }
                    } else {
                        self.disk_low_warned = false;
                    }
                }
            }
            if self.control.is_stop_requested() {
                stop_reason = RecorderStopReason::StopRequested;
                break;
            }
            self.sleep_or_stop(self.config.poll_interval).await;
            if self.control.is_stop_requested() {
                stop_reason = RecorderStopReason::StopRequested;
                break;
            }
            match self.fetch_playlist().await {
                Ok(next) => playlist = next,
                Err(error) if error.code == "cancelled" && self.control.is_stop_requested() => {
                    stop_reason = RecorderStopReason::StopRequested;
                    break;
                }
                Err(error) => {
                    log::warn!(
                        "[sports-recorder] recording {} playlist poll failed ({}): {}",
                        self.config.recording_id,
                        error.code,
                        error.detail
                    );
                    match self.resolve_and_fetch_playlist().await {
                        Ok(fresh) => playlist = fresh,
                        Err(error)
                            if error.code == "cancelled" && self.control.is_stop_requested() =>
                        {
                            stop_reason = RecorderStopReason::StopRequested;
                            break;
                        }
                        Err(error) => return Err(error),
                    }
                }
            }
        }
        self.finalize(stop_reason).await
    }
}

pub(crate) async fn record_live(
    config: RecorderConfig,
    resolver: Arc<dyn RecorderResolver>,
    control: Arc<RecorderControl>,
    mut on_event: Box<dyn FnMut(RecorderEvent) + Send>,
) -> Result<RecorderOutcome, RecorderError> {
    let recording_id = config.recording_id.clone();
    let client = match recorder_http_client() {
        Ok(client) => client,
        Err(error) => {
            on_event(RecorderEvent::Failed {
                recording_id,
                code: error.code.to_string(),
                detail: error.detail.clone(),
                bytes_written: 0,
            });
            return Err(error);
        }
    };
    let final_path = with_ts_extension(&config.dest_path);
    let part_path = part_path_for(&final_path);
    let existing_bytes = if config.append_existing_part {
        std::fs::metadata(&part_path)
            .map(|metadata| metadata.len())
            .unwrap_or(0)
    } else {
        0
    };
    let mut run = RecorderRun {
        config,
        resolver,
        control,
        on_event,
        client,
        final_path,
        part_path,
        file: None,
        bytes_written: existing_bytes,
        segments_written: 0,
        gaps: 0,
        written_sequences: HashSet::new(),
        seen_uris: HashSet::new(),
        last_sequence: None,
        current_url: String::new(),
        current_referer: None,
        last_disk_check: Instant::now(),
        disk_low_warned: false,
        recovery_attempts: 0,
    };
    match run.run().await {
        Ok(outcome) => Ok(outcome),
        Err(error) => {
            // Keep the `.part` playable up to the last complete segment.
            if let Some(mut file) = run.file.take() {
                let _ = file.flush().await;
                let _ = file.sync_all().await;
            }
            let event = RecorderEvent::Failed {
                recording_id: run.config.recording_id.clone(),
                code: error.code.to_string(),
                detail: error.detail.clone(),
                bytes_written: run.bytes_written,
            };
            (run.on_event)(event);
            Err(error)
        }
    }
}
