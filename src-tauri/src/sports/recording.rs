//! Live sports recording sessions (Slice R2).
//!
//! Sessions live in the Rust process, independent from the player/UI: starting,
//! listing and stopping never touches mpv or the stream relay, and recording
//! keeps running when the frontend changes track/tab or unmounts. Each session
//! records one match's live HLS `.ts` segments byte-for-byte via R1
//! `record_live`; when the current source dies it switches to the next green
//! source (same commentary language first, then best green fallback) and
//! appends a fresh sequence epoch into the same `.part`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{Emitter, Manager, State};

use super::client;
use super::commands::lookup_sports_source_for_open;
use super::error::ErrorCode;
use super::recorder::{
    part_path_for, publish_recording, record_live, with_ts_extension, FreeSpaceFn,
    FreshPlanResolver, RecorderConfig, RecorderControl, RecorderError, RecorderEvent,
    RecorderResolver, RecorderStopReason, BODY_IDLE_TIMEOUT, DISK_CHECK_INTERVAL, DISK_STOP_BYTES,
    DISK_WARN_BYTES, HEADER_TIMEOUT, MAX_RESOLVE_RETRIES, RETRY_BASE_DELAY,
};
use super::sources::{self, SportsMatchInfo};
use super::time;
use crate::source_registry::{self, SportsSourcePlan, SportsSourceRecord};

pub(crate) const SPORTS_RECORDING_EVENT: &str = "sports-recording-event";
pub(crate) const DEFAULT_PROGRESS_INTERVAL: Duration = Duration::from_secs(1);
const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(2);
const MAX_MATCH_NAME_CHARS: usize = 160;
const MAX_SOURCE_NAME_CHARS: usize = 120;

pub(crate) type RecordingEventSink = Arc<dyn Fn(SportsRecordingEvent) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RecordingStatus {
    Recording,
    Stopping,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SportsRecordingInfo {
    pub recording_id: String,
    pub match_id: String,
    pub match_name: String,
    pub source_id: String,
    pub source_name: String,
    pub language: Option<String>,
    pub elapsed_ms: u64,
    pub size: u64,
    pub status: RecordingStatus,
    pub disk_low: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum SportsRecordingEvent {
    #[serde(rename_all = "camelCase")]
    Started { recording: SportsRecordingInfo },
    #[serde(rename_all = "camelCase")]
    Progress { recordings: Vec<SportsRecordingInfo> },
    #[serde(rename_all = "camelCase")]
    Switched {
        recording_id: String,
        match_id: String,
        match_name: String,
        from_source_name: String,
        to_source_name: String,
        source_id: String,
        language: Option<String>,
        elapsed_ms: u64,
        size: u64,
    },
    #[serde(rename_all = "camelCase")]
    DiskLow {
        recording_id: String,
        match_id: String,
        match_name: String,
        free_bytes: u64,
        size: u64,
        stopping: bool,
    },
    #[serde(rename_all = "camelCase")]
    Stopped {
        recording_id: String,
        match_id: String,
        match_name: String,
        path: String,
        size: u64,
        reason: RecorderStopReason,
        elapsed_ms: u64,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        recording_id: String,
        match_id: String,
        match_name: String,
        code: String,
        detail: String,
        size: u64,
        elapsed_ms: u64,
    },
}

/// One playable recording candidate. `source_id` is the opaque id used by the
/// frontend; the raw `plan` (URL/referer/token) never leaves Rust.
#[derive(Debug, Clone)]
pub(crate) struct RecordingSource {
    pub source_id: String,
    pub internal_id: String,
    pub name: String,
    pub language: Option<String>,
    pub health: Option<String>,
    pub quality_hint: Option<String>,
    pub plan: SportsSourcePlan,
}

#[derive(Debug, Clone)]
pub(crate) struct RecordingStartRequest {
    pub match_id: String,
    pub match_name: String,
    /// All candidates known for the match at start (primary + fallbacks).
    pub sources: Vec<RecordingSource>,
    /// User-picked source; `None` picks the best green source.
    pub preferred_source_id: Option<String>,
}

pub(crate) struct RecordingRuntimeConfig {
    pub base_dir: PathBuf,
    pub poll_interval: Duration,
    pub headers_timeout: Duration,
    pub body_idle_timeout: Duration,
    pub max_resolve_retries: u32,
    pub retry_base_delay: Duration,
    pub disk_warn_bytes: u64,
    pub disk_stop_bytes: u64,
    pub disk_check_interval: Duration,
    pub free_space: FreeSpaceFn,
    pub progress_interval: Duration,
}

impl RecordingRuntimeConfig {
    pub(crate) fn production(base_dir: PathBuf) -> Self {
        Self {
            base_dir,
            poll_interval: DEFAULT_POLL_INTERVAL,
            headers_timeout: HEADER_TIMEOUT,
            body_idle_timeout: BODY_IDLE_TIMEOUT,
            max_resolve_retries: MAX_RESOLVE_RETRIES,
            retry_base_delay: RETRY_BASE_DELAY,
            disk_warn_bytes: DISK_WARN_BYTES,
            disk_stop_bytes: DISK_STOP_BYTES,
            disk_check_interval: DISK_CHECK_INTERVAL,
            free_space: Arc::new(crate::file_download::free_space_available),
            progress_interval: DEFAULT_PROGRESS_INTERVAL,
        }
    }
}

struct RecordingEntry {
    recording_id: String,
    match_id: String,
    match_name: String,
    source_id: String,
    source_name: String,
    language: Option<String>,
    started_at: Instant,
    size: u64,
    status: RecordingStatus,
    disk_low: bool,
    control: Arc<RecorderControl>,
}

impl RecordingEntry {
    fn elapsed_ms(&self, now: Instant) -> u64 {
        let millis = now.saturating_duration_since(self.started_at).as_millis();
        u64::try_from(millis).unwrap_or(u64::MAX)
    }

    fn info(&self, now: Instant) -> SportsRecordingInfo {
        SportsRecordingInfo {
            recording_id: self.recording_id.clone(),
            match_id: self.match_id.clone(),
            match_name: self.match_name.clone(),
            source_id: self.source_id.clone(),
            source_name: self.source_name.clone(),
            language: self.language.clone(),
            elapsed_ms: self.elapsed_ms(now),
            size: self.size,
            status: self.status,
            disk_low: self.disk_low,
        }
    }
}

#[derive(Default)]
struct RecordingInner {
    entries: HashMap<String, RecordingEntry>,
    match_index: HashMap<String, String>,
}

pub struct SportsRecordingManager {
    config: RecordingRuntimeConfig,
    resolver: Arc<dyn RecorderResolver>,
    event_sink: RecordingEventSink,
    inner: Mutex<RecordingInner>,
}

struct UnavailableResolver;

impl RecorderResolver for UnavailableResolver {
    fn resolve<'a>(
        &'a self,
        _plan: &'a SportsSourcePlan,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<super::sources::ResolvedSportsPlan, super::error::SportsError>,
                > + Send
                + 'a,
        >,
    > {
        Box::pin(async {
            Err(super::error::SportsError::new(
                ErrorCode::ProviderFailed,
                "recording",
                "recording resolver unavailable",
            ))
        })
    }
}

impl SportsRecordingManager {
    pub(crate) fn new(
        config: RecordingRuntimeConfig,
        resolver: Arc<dyn RecorderResolver>,
        event_sink: RecordingEventSink,
    ) -> Arc<Self> {
        Arc::new(Self {
            config,
            resolver,
            event_sink,
            inner: Mutex::new(RecordingInner::default()),
        })
    }

    fn lock(&self) -> MutexGuard<'_, RecordingInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn emit(&self, event: SportsRecordingEvent) {
        (self.event_sink)(event);
    }

    fn emit_progress(&self) {
        self.emit(SportsRecordingEvent::Progress {
            recordings: self.list(),
        });
    }

    pub(crate) fn list(&self) -> Vec<SportsRecordingInfo> {
        let now = Instant::now();
        let inner = self.lock();
        let mut items: Vec<SportsRecordingInfo> = inner
            .entries
            .values()
            .map(|entry| entry.info(now))
            .collect();
        items.sort_by(|a, b| a.recording_id.cmp(&b.recording_id));
        items
    }

    pub(crate) async fn start(
        self: &Arc<Self>,
        request: RecordingStartRequest,
    ) -> Result<SportsRecordingInfo, String> {
        let match_id = request.match_id.trim().to_string();
        if match_id.is_empty() {
            return Err("invalid_input [recording] match_id must not be empty".to_string());
        }
        let match_name = sanitize_match_name(&request.match_name, &match_id);
        let primary = pick_start_source(&request.sources, request.preferred_source_id.as_deref())?;
        if let Err(error) = tokio::fs::create_dir_all(&self.config.base_dir).await {
            log::warn!("[sports-recording] could not create recordings directory: {error}");
            return Err("io [recording] could not create recordings folder".to_string());
        }
        let recording_id = format!(
            "rec_{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        );
        let dest_path = self
            .config
            .base_dir
            .join(default_recording_filename(&match_name, &match_id));
        let control = Arc::new(RecorderControl::new());
        let started_at = Instant::now();
        let info = {
            let mut inner = self.lock();
            if let Some(existing) = inner.match_index.get(&match_id) {
                return Err(format!(
                    "already_recording [recording] match is already recording ({existing})"
                ));
            }
            let entry = RecordingEntry {
                recording_id: recording_id.clone(),
                match_id: match_id.clone(),
                match_name: match_name.clone(),
                source_id: primary.source_id.clone(),
                source_name: primary.name.clone(),
                language: primary.language.clone(),
                started_at,
                size: 0,
                status: RecordingStatus::Recording,
                disk_low: false,
                control: Arc::clone(&control),
            };
            let info = entry.info(started_at);
            inner.entries.insert(recording_id.clone(), entry);
            inner.match_index.insert(match_id.clone(), recording_id.clone());
            info
        };
        self.emit(SportsRecordingEvent::Started {
            recording: info.clone(),
        });
        let manager = Arc::clone(self);
        let sources = request.sources;
        tokio::spawn(async move {
            run_recording_task(
                manager,
                recording_id,
                match_id,
                match_name,
                dest_path,
                sources,
                primary,
                control,
            )
            .await;
        });
        Ok(info)
    }

    pub(crate) fn stop(&self, recording_id: &str) -> Result<(), String> {
        let id = recording_id.trim();
        if id.is_empty() {
            return Err("invalid_input [recording] recording_id must not be empty".to_string());
        }
        let mut inner = self.lock();
        let Some(entry) = inner.entries.get_mut(id) else {
            return Err("not_found [recording] recording is not active".to_string());
        };
        entry.status = RecordingStatus::Stopping;
        entry.control.request_stop();
        Ok(())
    }

    fn handle_recorder_event(
        &self,
        recording_id: &str,
        match_id: &str,
        match_name: &str,
        event: RecorderEvent,
    ) {
        match event {
            RecorderEvent::Recording { bytes_written, .. } => {
                let mut inner = self.lock();
                if let Some(entry) = inner.entries.get_mut(recording_id) {
                    entry.size = bytes_written;
                }
            }
            RecorderEvent::DiskLow {
                free_bytes,
                bytes_written,
                stopping,
                ..
            } => {
                let size = {
                    let mut inner = self.lock();
                    if let Some(entry) = inner.entries.get_mut(recording_id) {
                        entry.size = entry.size.max(bytes_written);
                        entry.disk_low = true;
                        entry.size
                    } else {
                        bytes_written
                    }
                };
                self.emit(SportsRecordingEvent::DiskLow {
                    recording_id: recording_id.to_string(),
                    match_id: match_id.to_string(),
                    match_name: match_name.to_string(),
                    free_bytes,
                    size,
                    stopping,
                });
            }
            // Per-attempt R1 failures are handled by the orchestrator below so
            // intermediate source failures become Switched, not Failed.
            RecorderEvent::Gap { .. }
            | RecorderEvent::Stopped { .. }
            | RecorderEvent::Failed { .. } => {}
        }
    }

    fn take_entry(&self, recording_id: &str) -> Option<(RecordingEntry, u64)> {
        let mut inner = self.lock();
        let entry = inner.entries.remove(recording_id)?;
        inner.match_index.remove(&entry.match_id);
        let elapsed = entry.elapsed_ms(Instant::now());
        Some((entry, elapsed))
    }

    fn finish_stopped(&self, recording_id: &str, outcome: super::recorder::RecorderOutcome) {
        let Some((entry, elapsed_ms)) = self.take_entry(recording_id) else {
            return;
        };
        self.emit(SportsRecordingEvent::Stopped {
            recording_id: entry.recording_id,
            match_id: entry.match_id,
            match_name: entry.match_name,
            path: outcome.path.to_string_lossy().into_owned(),
            size: outcome.size,
            reason: outcome.stop_reason,
            elapsed_ms,
        });
        self.emit_progress();
    }

    fn finish_stopped_at_part(&self, recording_id: &str, path: String) {
        let Some((entry, elapsed_ms)) = self.take_entry(recording_id) else {
            return;
        };
        self.emit(SportsRecordingEvent::Stopped {
            recording_id: entry.recording_id,
            match_id: entry.match_id,
            match_name: entry.match_name,
            path,
            size: entry.size,
            reason: RecorderStopReason::StopRequested,
            elapsed_ms,
        });
        self.emit_progress();
    }

    fn finish_failed(&self, recording_id: &str, error: &RecorderError) {
        let Some((entry, elapsed_ms)) = self.take_entry(recording_id) else {
            return;
        };
        let detail = crate::log_redaction::redact_text(&error.detail);
        log::warn!(
            "[sports-recording] recording {} failed ({}): {}",
            entry.recording_id,
            error.code,
            detail
        );
        self.emit(SportsRecordingEvent::Failed {
            recording_id: entry.recording_id,
            match_id: entry.match_id,
            match_name: entry.match_name,
            code: error.code.to_string(),
            detail,
            size: entry.size,
            elapsed_ms,
        });
        self.emit_progress();
    }
}

fn source_quality_rank(hint: Option<&str>) -> u8 {
    let Some(hint) = hint else { return 0 };
    let lower = hint.trim().to_ascii_lowercase();
    if lower.contains("2160") || lower.contains("4k") || lower.contains("uhd") {
        4
    } else if lower.contains("1080") || lower.contains("fhd") {
        3
    } else if lower.contains("720") || lower == "hd" {
        2
    } else if lower.contains("576") || lower.contains("480") || lower == "sd" {
        1
    } else {
        0
    }
}

fn better_quality(a: &RecordingSource, b: &RecordingSource) -> std::cmp::Ordering {
    source_quality_rank(b.quality_hint.as_deref())
        .cmp(&source_quality_rank(a.quality_hint.as_deref()))
        .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        .then_with(|| a.name.cmp(&b.name))
        .then_with(|| a.internal_id.cmp(&b.internal_id))
}

fn best_green<'a>(
    sources: &'a [RecordingSource],
    tried: &HashSet<String>,
) -> Option<&'a RecordingSource> {
    sources
        .iter()
        .filter(|source| {
            source.health.as_deref() == Some("green")
                && !tried.contains(&source.source_id)
                && !tried.contains(&source.internal_id)
        })
        .min_by(|a, b| better_quality(a, b))
}

/// Start rule (2027-01-02 decision): best quality/healthy green source,
/// regardless of commentary language; a user-picked source is honored when
/// not red.
pub(crate) fn pick_start_source(
    sources: &[RecordingSource],
    preferred_source_id: Option<&str>,
) -> Result<RecordingSource, String> {
    if let Some(preferred) = preferred_source_id.map(str::trim).filter(|id| !id.is_empty()) {
        let found = sources
            .iter()
            .find(|source| source.source_id == preferred || source.internal_id == preferred)
            .ok_or_else(|| {
                "source_unavailable [recording] selected source is not available".to_string()
            })?;
        if found.health.as_deref() == Some("red") {
            return Err(
                "source_unavailable [recording] selected source is not watchable".to_string(),
            );
        }
        return Ok(found.clone());
    }
    best_green(sources, &HashSet::new())
        .cloned()
        .ok_or_else(|| "source_unavailable [recording] no green source available".to_string())
}

fn pick_switch_source(
    sources: &[RecordingSource],
    tried: &HashSet<String>,
    current_language: Option<&str>,
) -> Option<RecordingSource> {
    let eligible: Vec<&RecordingSource> = sources
        .iter()
        .filter(|source| {
            source.health.as_deref() == Some("green")
                && !tried.contains(&source.source_id)
                && !tried.contains(&source.internal_id)
        })
        .collect();
    if eligible.is_empty() {
        return None;
    }
    if let Some(language) = current_language {
        let same_language = eligible
            .iter()
            .copied()
            .filter(|source| source.language.as_deref() == Some(language))
            .min_by(|a, b| better_quality(a, b))
            .cloned();
        if same_language.is_some() {
            return same_language;
        }
    }
    eligible
        .into_iter()
        .min_by(|a, b| better_quality(a, b))
        .cloned()
}

fn sanitize_match_name(raw: &str, fallback_id: &str) -> String {
    let redacted = crate::log_redaction::redact_text(raw.trim());
    let cleaned: String = redacted
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_MATCH_NAME_CHARS)
        .collect();
    if cleaned.trim().is_empty() {
        format!("Match {}", sources::short_hash(fallback_id))
    } else {
        cleaned.trim().to_string()
    }
}

fn sanitize_source_name(raw: &str) -> String {
    let redacted = crate::log_redaction::redact_text(raw.trim());
    let cleaned: String = redacted
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_SOURCE_NAME_CHARS)
        .collect();
    if cleaned.trim().is_empty() {
        "Source".to_string()
    } else {
        cleaned.trim().to_string()
    }
}

/// Temporary R2 file naming: sanitized match name + short random id so R1's
/// never-overwrite publish stays unique. R3 replaces this helper with the
/// official `YYYY-MM-DD Home vs Away - Source.ts` format + configured folder.
fn default_recording_filename(match_name: &str, match_id: &str) -> String {
    let mut stem = String::new();
    for ch in match_name.chars() {
        if ch.is_alphanumeric() || ch == '-' || ch == '_' || ch == ' ' {
            stem.push(ch);
        } else if ch == ':' || ch == '/' || ch == '\\' || ch == '|' || ch == '?' || ch == '*' {
            stem.push('-');
        }
        if stem.chars().count() >= 80 {
            break;
        }
    }
    let trimmed = stem.trim();
    let base = if trimmed.is_empty() {
        format!("match-{}", sources::short_hash(match_id))
    } else {
        trimmed.to_string()
    };
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    format!("{base} {suffix}.ts")
}

pub(crate) fn default_recordings_dir(app: &tauri::AppHandle) -> PathBuf {
    // R3 replaces this temporary default folder with the user-configured one.
    let base = app
        .path()
        .video_dir()
        .or_else(|_| app.path().app_data_dir())
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join("DrPlay Recordings")
}

#[allow(unused_assignments)]
async fn run_recording_task(
    manager: Arc<SportsRecordingManager>,
    recording_id: String,
    match_id: String,
    match_name: String,
    dest_path: PathBuf,
    sources: Vec<RecordingSource>,
    primary: RecordingSource,
    control: Arc<RecorderControl>,
) {
    let mut current = primary;
    let mut tried: HashSet<String> = HashSet::new();
    tried.insert(current.source_id.clone());
    tried.insert(current.internal_id.clone());
    let mut append_existing = false;
    let mut last_error: Option<RecorderError> = None;

    loop {
        let mut config = RecorderConfig::production(
            recording_id.clone(),
            dest_path.clone(),
            current.plan.clone(),
        );
        config.poll_interval = manager.config.poll_interval;
        config.headers_timeout = manager.config.headers_timeout;
        config.body_idle_timeout = manager.config.body_idle_timeout;
        config.max_resolve_retries = manager.config.max_resolve_retries;
        config.retry_base_delay = manager.config.retry_base_delay;
        config.disk_warn_bytes = manager.config.disk_warn_bytes;
        config.disk_stop_bytes = manager.config.disk_stop_bytes;
        config.disk_check_interval = manager.config.disk_check_interval;
        config.free_space = Arc::clone(&manager.config.free_space);
        config.append_existing_part = append_existing;

        let event_manager = Arc::clone(&manager);
        let event_recording_id = recording_id.clone();
        let event_match_id = match_id.clone();
        let event_match_name = match_name.clone();
        let on_event: Box<dyn FnMut(RecorderEvent) + Send> = Box::new(move |event| {
            event_manager.handle_recorder_event(
                &event_recording_id,
                &event_match_id,
                &event_match_name,
                event,
            );
        });

        let result = {
            let future = record_live(
                config,
                Arc::clone(&manager.resolver),
                Arc::clone(&control),
                on_event,
            );
            tokio::pin!(future);
            let mut ticker = tokio::time::interval(manager.config.progress_interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    outcome = &mut future => break outcome,
                    _ = ticker.tick() => manager.emit_progress(),
                }
            }
        };

        match result {
            Ok(outcome) => {
                manager.finish_stopped(&recording_id, outcome);
                return;
            }
            Err(error) => {
                if control.is_stop_requested() {
                    let final_path = with_ts_extension(&dest_path);
                    let part_path = part_path_for(&final_path);
                    let path = if part_path.exists() {
                        publish_recording(&part_path, &final_path)
                            .await
                            .map(|path| path.to_string_lossy().into_owned())
                            .unwrap_or_else(|_| part_path.to_string_lossy().into_owned())
                    } else {
                        final_path.to_string_lossy().into_owned()
                    };
                    log::warn!(
                        "[sports-recording] recording {} stopped during source failure; part kept",
                        recording_id
                    );
                    manager.finish_stopped_at_part(&recording_id, path);
                    return;
                }
                log::warn!(
                    "[sports-recording] recording {} source failed ({}): {}",
                    recording_id,
                    error.code,
                    crate::log_redaction::redact_text(&error.detail)
                );
                let fatal = matches!(
                    error.code,
                    "disk_full" | "already_exists" | "io" | "publish_failed"
                );
                last_error = Some(error);
                if fatal {
                    break;
                }
                let next = pick_switch_source(&sources, &tried, current.language.as_deref());
                let Some(next) = next else { break };
                tried.insert(next.source_id.clone());
                tried.insert(next.internal_id.clone());
                let updated = {
                    let mut inner = manager.lock();
                    let Some(entry) = inner.entries.get_mut(&recording_id) else {
                        return;
                    };
                    entry.source_id = next.source_id.clone();
                    entry.source_name = next.name.clone();
                    entry.language = next.language.clone();
                    entry.info(Instant::now())
                };
                manager.emit(SportsRecordingEvent::Switched {
                    recording_id: recording_id.clone(),
                    match_id: match_id.clone(),
                    match_name: match_name.clone(),
                    from_source_name: current.name.clone(),
                    to_source_name: updated.source_name,
                    source_id: updated.source_id,
                    language: updated.language,
                    elapsed_ms: updated.elapsed_ms,
                    size: updated.size,
                });
                current = next;
                append_existing = true;
            }
        }
    }

    if let Some(error) = last_error {
        manager.finish_failed(&recording_id, &error);
    } else {
        manager.finish_failed(
            &recording_id,
            &RecorderError::new("failed", "recording ended unexpectedly"),
        );
    }
}

fn match_info_from_registry(match_id: &str) -> (Option<String>, Option<SportsMatchInfo>) {
    let Some(record) = source_registry::sports_match(match_id) else {
        return (None, None);
    };
    let page_url = record.page_url.clone();
    let info = (|| {
        let home = record.home_team.as_deref()?.trim();
        let away = record.away_team.as_deref()?.trim();
        let kickoff = time::parse_iso_utc(record.kickoff_utc.as_deref()?)?;
        if home.is_empty() || away.is_empty() {
            return None;
        }
        Some(SportsMatchInfo {
            home_team: home.to_string(),
            away_team: away.to_string(),
            kickoff_epoch: kickoff,
        })
    })();
    (page_url, info)
}

async fn collect_recording_sources(
    match_id: &str,
    source_id: Option<&str>,
) -> Result<(String, Vec<RecordingSource>, Option<String>), String> {
    let (page_url, match_info) = match_info_from_registry(match_id);
    let derived_name = source_registry::sports_match(match_id)
        .and_then(|record| match (record.home_team, record.away_team) {
            (Some(home), Some(away))
                if !home.trim().is_empty() && !away.trim().is_empty() =>
            {
                Some(format!("{} vs {}", home.trim(), away.trim()))
            }
            _ => None,
        })
        .map(|name| sanitize_match_name(&name, match_id))
        .unwrap_or_else(|| format!("Match {}", sources::short_hash(match_id)));

    let mut candidates: Vec<RecordingSource> = Vec::new();
    let mut preferred_id: Option<String> = None;
    if let Some(source_id) = source_id {
        let record = lookup_sports_source_for_open(match_id, source_id)?;
        let plan = record.plan.clone().ok_or_else(|| {
            "source_unavailable [recording] selected source cannot be resolved".to_string()
        })?;
        candidates.push(RecordingSource {
            source_id: source_id.trim().to_string(),
            internal_id: record.internal_id.clone(),
            name: sanitize_source_name(&record.name),
            language: record.language.clone(),
            health: record.health.clone(),
            quality_hint: record.quality_hint.clone(),
            plan,
        });
        preferred_id = Some(source_id.trim().to_string());
    }

    let transport = client::ReqwestTransport::new().map_err(|error| {
        log::warn!(
            "[sports-recording] client init failed [{}]",
            error.code.as_str()
        );
        "network_error [recording] could not initialise network client".to_string()
    })?;
    let now_epoch = time::now_epoch();
    let discovered = sources::list_sources_with_match(
        &transport,
        now_epoch,
        match_id,
        page_url.as_deref(),
        match_info.as_ref(),
    )
    .await;
    match discovered {
        Ok(result) => {
            for source in result.sources {
                if source.health.as_deref() != Some("green") {
                    continue;
                }
                let Some(plan) = source.plan.clone() else {
                    continue;
                };
                if candidates
                    .iter()
                    .any(|existing| existing.internal_id == source.id)
                {
                    continue;
                }
                let name = sanitize_source_name(&source.name);
                let provider = crate::log_redaction::alias_for_target(&source.provider);
                let opaque = source_registry::register_sports_source(SportsSourceRecord {
                    match_id: match_id.to_string(),
                    internal_id: source.id.clone(),
                    name: name.clone(),
                    provider,
                    quality_hint: source.quality_hint.clone(),
                    health: source.health.clone(),
                    health_reason: source
                        .health_reason
                        .as_deref()
                        .map(crate::log_redaction::redact_text),
                    language: source.language.clone(),
                    plan: Some(plan.clone()),
                });
                candidates.push(RecordingSource {
                    source_id: opaque,
                    internal_id: source.id,
                    name,
                    language: source.language,
                    health: source.health,
                    quality_hint: source.quality_hint,
                    plan,
                });
            }
        }
        Err(error) => {
            if preferred_id.is_none() {
                log::warn!(
                    "[sports-recording] source discovery failed [{}]",
                    error.code.as_str()
                );
                return Err(format!(
                    "source_unavailable [recording] {}",
                    crate::log_redaction::redact_text(&error.detail)
                ));
            }
            log::warn!(
                "[sports-recording] source discovery failed [{}]; recording selected source only",
                error.code.as_str()
            );
        }
    }
    if candidates.is_empty() {
        return Err("source_unavailable [recording] no green source available".to_string());
    }
    Ok((derived_name, candidates, preferred_id))
}

#[tauri::command]
pub async fn sports_recording_start(
    state: State<'_, Arc<SportsRecordingManager>>,
    match_id: String,
    source_id: Option<String>,
    match_name: Option<String>,
) -> Result<SportsRecordingInfo, String> {
    let manager = Arc::clone(state.inner());
    let match_id = match_id.trim().to_string();
    if match_id.is_empty() {
        return Err("invalid_input [recording] match_id must not be empty".to_string());
    }
    let source_id = source_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let (derived_name, sources, preferred_source_id) =
        collect_recording_sources(&match_id, source_id.as_deref()).await?;
    let display_name = match match_name.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => sanitize_match_name(name, &match_id),
        _ => derived_name,
    };
    manager
        .start(RecordingStartRequest {
            match_id,
            match_name: display_name,
            sources,
            preferred_source_id,
        })
        .await
}

#[tauri::command]
pub fn sports_recordings_list(
    state: State<'_, Arc<SportsRecordingManager>>,
) -> Vec<SportsRecordingInfo> {
    state.list()
}

#[tauri::command]
pub fn sports_recording_stop(
    state: State<'_, Arc<SportsRecordingManager>>,
    recording_id: String,
) -> Result<(), String> {
    state.stop(&recording_id)
}

/// Production manager wired into Tauri state at startup. The event sink emits
/// sanitized recording events to the webview; raw plans stay in Rust.
pub(crate) fn create_recording_manager(app: &tauri::AppHandle) -> Arc<SportsRecordingManager> {
    let base_dir = default_recordings_dir(app);
    let resolver: Arc<dyn RecorderResolver> = match FreshPlanResolver::new() {
        Ok(resolver) => Arc::new(resolver),
        Err(error) => {
            log::warn!(
                "[sports-recording] resolver init failed ({}); recording unavailable",
                error.code
            );
            Arc::new(UnavailableResolver)
        }
    };
    let emit_app = app.clone();
    let event_sink: RecordingEventSink = Arc::new(move |event| {
        if let Err(error) = emit_app.emit(SPORTS_RECORDING_EVENT, event) {
            log::warn!("[sports-recording] event emit failed: {error}");
        }
    });
    SportsRecordingManager::new(RecordingRuntimeConfig::production(base_dir), resolver, event_sink)
}
