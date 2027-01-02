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
use std::path::{Path, PathBuf};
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
use super::recordings_library::{
    build_recording_filename, ensure_directory_ready, format_recording_date, load_settings_path,
    manifest_key_path, normalize_directory_input, save_settings_path, saved_list_for,
    RecordingManifestEntry, RecordingsManifest, SportsRecordingSettings,
    SportsSavedRecordingsList,
};
use super::sources::{self, SportsMatchInfo};
use super::time;
use crate::source_registry::{self, SportsSourcePlan, SportsSourceRecord};

pub(crate) const SPORTS_RECORDING_EVENT: &str = "sports-recording-event";
pub(crate) const DEFAULT_PROGRESS_INTERVAL: Duration = Duration::from_secs(1);
/// Grace window after a user stop before the recorder finalizes `.ts.part` to
/// `.ts`; the Undo toast action cancels the pending stop and keeps recording.
pub(crate) const STOP_UNDO_GRACE_MS: u64 = 6_000;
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

#[derive(Debug, Clone, Default)]
pub(crate) struct RecordingMetaInput {
    pub kickoff_epoch: Option<i64>,
    pub home_team: Option<String>,
    pub away_team: Option<String>,
    pub league_name: Option<String>,
    pub score_home: Option<u32>,
    pub score_away: Option<u32>,
}

pub(crate) struct RecordingRuntimeConfig {
    pub base_dir: PathBuf,
    pub settings_path: Option<PathBuf>,
    pub manifest_path: Option<PathBuf>,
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
            settings_path: None,
            manifest_path: None,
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
    started_at_epoch: i64,
    date: String,
    meta: RecordingMetaInput,
    final_path: PathBuf,
    size: u64,
    status: RecordingStatus,
    disk_low: bool,
    /// Monotonic token invalidating an earlier pending undo-grace stop.
    stop_token: u64,
    control: Arc<RecorderControl>,
}

impl RecordingEntry {
    fn elapsed_ms(&self, now: Instant) -> u64 {
        let millis = now.saturating_duration_since(self.started_at).as_millis();
        u64::try_from(millis).unwrap_or(u64::MAX)
    }

    fn manifest_entry(
        &self,
        path: &Path,
        duration_ms: u64,
        size: u64,
        complete: bool,
    ) -> RecordingManifestEntry {
        RecordingManifestEntry {
            path: path.to_string_lossy().into_owned(),
            match_id: self.match_id.clone(),
            match_name: self.match_name.clone(),
            home_team: self.meta.home_team.clone(),
            away_team: self.meta.away_team.clone(),
            league_name: self.meta.league_name.clone(),
            score_home: self.meta.score_home,
            score_away: self.meta.score_away,
            source_name: self.source_name.clone(),
            language: self.language.clone(),
            date: self.date.clone(),
            kickoff_epoch: self.meta.kickoff_epoch,
            started_at_epoch: self.started_at_epoch,
            duration_ms,
            size,
            complete,
        }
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

#[derive(Debug, Clone)]
pub(crate) enum RecordingOutcome {
    Stopped {
        path: String,
        reason: RecorderStopReason,
        size: u64,
    },
    Failed {
        code: String,
        detail: String,
    },
}

const MAX_STORED_OUTCOMES: usize = 64;

struct RecordingInner {
    entries: HashMap<String, RecordingEntry>,
    match_index: HashMap<String, String>,
    outcomes: HashMap<String, RecordingOutcome>,
    recordings_dir: PathBuf,
    manifest: RecordingsManifest,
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
        let mut recordings_dir = config.base_dir.clone();
        if let Some(settings_path) = config.settings_path.as_deref() {
            if let Some(saved) = load_settings_path(settings_path) {
                if saved.is_absolute() {
                    match std::fs::create_dir_all(&saved) {
                        Ok(()) => recordings_dir = saved,
                        Err(error) => log::warn!(
                            "[sports-recording] saved recordings folder unavailable: {}",
                            error.kind()
                        ),
                    }
                }
            }
        }
        let manifest = RecordingsManifest::load(config.manifest_path.clone());
        Arc::new(Self {
            config,
            resolver,
            event_sink,
            inner: Mutex::new(RecordingInner {
                entries: HashMap::new(),
                match_index: HashMap::new(),
                outcomes: HashMap::new(),
                recordings_dir,
                manifest,
            }),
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

    pub(crate) fn active_recording_id_for_match(&self, match_id: &str) -> Option<String> {
        let inner = self.lock();
        inner.match_index.get(match_id).cloned()
    }

    pub(crate) fn take_outcome(&self, recording_id: &str) -> Option<RecordingOutcome> {
        self.lock().outcomes.remove(recording_id)
    }

    fn store_outcome(inner: &mut RecordingInner, recording_id: &str, outcome: RecordingOutcome) {
        if inner.outcomes.len() >= MAX_STORED_OUTCOMES {
            inner.outcomes.clear();
        }
        inner.outcomes.insert(recording_id.to_string(), outcome);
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
        self.start_with_meta(request, RecordingMetaInput::default())
            .await
    }

    pub(crate) async fn start_with_meta(
        self: &Arc<Self>,
        request: RecordingStartRequest,
        mut meta: RecordingMetaInput,
    ) -> Result<SportsRecordingInfo, String> {
        let match_id = request.match_id.trim().to_string();
        if match_id.is_empty() {
            return Err("invalid_input [recording] match_id must not be empty".to_string());
        }
        let match_name = sanitize_match_name(&request.match_name, &match_id);
        let primary = pick_start_source(&request.sources, request.preferred_source_id.as_deref())?;
        let now_epoch = time::now_epoch();
        if let Some(info) = match_info_from_registry(&match_id).1 {
            meta.kickoff_epoch = meta.kickoff_epoch.or(Some(info.kickoff_epoch));
            meta.home_team = meta.home_team.or(Some(info.home_team));
            meta.away_team = meta.away_team.or(Some(info.away_team));
        }
        if meta.kickoff_epoch.is_none() {
            meta.kickoff_epoch = source_registry::sports_match(&match_id)
                .and_then(|record| record.kickoff_utc)
                .and_then(|raw| time::parse_iso_utc(&raw));
        }
        meta.home_team = sanitize_meta_text(meta.home_team, MAX_MATCH_NAME_CHARS);
        meta.away_team = sanitize_meta_text(meta.away_team, MAX_MATCH_NAME_CHARS);
        meta.league_name = sanitize_meta_text(meta.league_name, MAX_MATCH_NAME_CHARS);
        if meta.home_team.is_none() || meta.away_team.is_none() {
            if let Some((home, away)) = parse_teams_from_name(&match_name) {
                if meta.home_team.is_none() {
                    meta.home_team = Some(home);
                }
                if meta.away_team.is_none() {
                    meta.away_team = Some(away);
                }
            }
        }
        // Filename date: kickoff date in UTC when known, otherwise recording day.
        let date = format_recording_date(meta.kickoff_epoch.unwrap_or(now_epoch));
        let dir = self.lock().recordings_dir.clone();
        if let Err(error) = tokio::fs::create_dir_all(&dir).await {
            log::warn!(
                "[sports-recording] could not create recordings directory: {}",
                error.kind()
            );
            return Err("io [recording] could not create recordings folder".to_string());
        }
        let recording_id = format!(
            "rec_{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        );
        let control = Arc::new(RecorderControl::new());
        let started_at = Instant::now();
        let (info, dest_path, manifest_save) = {
            let mut inner = self.lock();
            if let Some(existing) = inner.match_index.get(&match_id) {
                return Err(format!(
                    "already_recording [recording] match is already recording ({existing})"
                ));
            }
            let dest_path = build_recording_filename(&dir, &date, &match_name, &primary.name);
            let entry = RecordingEntry {
                recording_id: recording_id.clone(),
                match_id: match_id.clone(),
                match_name: match_name.clone(),
                source_id: primary.source_id.clone(),
                source_name: primary.name.clone(),
                language: primary.language.clone(),
                started_at,
                started_at_epoch: now_epoch,
                date: date.clone(),
                meta: meta.clone(),
                final_path: dest_path.clone(),
                size: 0,
                status: RecordingStatus::Recording,
                disk_low: false,
                stop_token: 0,
                control: Arc::clone(&control),
            };
            let manifest_entry = entry.manifest_entry(&dest_path, 0, 0, false);
            inner.manifest.upsert(manifest_entry);
            let manifest_save = inner.manifest.save();
            let info = entry.info(started_at);
            inner.entries.insert(recording_id.clone(), entry);
            inner.match_index.insert(match_id.clone(), recording_id.clone());
            (info, dest_path, manifest_save)
        };
        if let Err(error) = manifest_save {
            log::warn!("[sports-recordings] manifest save failed: {error}");
        }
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
        entry.stop_token = entry.stop_token.wrapping_add(1);
        entry.control.request_stop();
        Ok(())
    }

    /// User stop with a short undo grace: the recorder keeps running until the
    /// grace expires unless `undo_stop` cancels it first.
    pub(crate) fn stop_with_undo_grace(
        self: &Arc<Self>,
        recording_id: &str,
        grace: Duration,
    ) -> Result<(), String> {
        let id = recording_id.trim();
        if id.is_empty() {
            return Err("invalid_input [recording] recording_id must not be empty".to_string());
        }
        let token = {
            let mut inner = self.lock();
            let Some(entry) = inner.entries.get_mut(id) else {
                return Err("not_found [recording] recording is not active".to_string());
            };
            entry.status = RecordingStatus::Stopping;
            entry.stop_token = entry.stop_token.wrapping_add(1);
            entry.stop_token
        };
        let manager = Arc::clone(self);
        let recording_id = id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            let mut inner = manager.lock();
            if let Some(entry) = inner.entries.get_mut(&recording_id) {
                if entry.stop_token == token && entry.status == RecordingStatus::Stopping {
                    entry.control.request_stop();
                }
            }
        });
        Ok(())
    }

    /// Undo a pending stop within the grace window: the same recorder task
    /// keeps writing to the same `.ts.part` without interruption.
    pub(crate) fn undo_stop(&self, recording_id: &str) -> Result<(), String> {
        let id = recording_id.trim();
        if id.is_empty() {
            return Err("invalid_input [recording] recording_id must not be empty".to_string());
        }
        {
            let mut inner = self.lock();
            let Some(entry) = inner.entries.get_mut(id) else {
                return Err("not_found [recording] recording is not active".to_string());
            };
            if entry.status != RecordingStatus::Stopping {
                return Err("invalid_state [recording] recording is not stopping".to_string());
            }
            entry.status = RecordingStatus::Recording;
            entry.stop_token = entry.stop_token.wrapping_add(1);
        }
        self.emit_progress();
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
        let manifest_entry = entry.manifest_entry(&outcome.path, elapsed_ms, outcome.size, true);
        let save_result = {
            let mut inner = self.lock();
            inner
                .manifest
                .replace_path(&entry.final_path, manifest_entry);
            Self::store_outcome(
                &mut inner,
                recording_id,
                RecordingOutcome::Stopped {
                    path: outcome.path.to_string_lossy().into_owned(),
                    reason: outcome.stop_reason,
                    size: outcome.size,
                },
            );
            inner.manifest.save()
        };
        if let Err(error) = save_result {
            log::warn!("[sports-recordings] manifest save failed: {error}");
        }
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
        let lower = path.to_ascii_lowercase();
        let complete = lower.ends_with(".ts") && !lower.ends_with(".ts.part");
        let manifest_path = manifest_key_path(Path::new(&path));
        let manifest_entry = entry.manifest_entry(&manifest_path, elapsed_ms, entry.size, complete);
        let outcome_path = path.clone();
        let outcome_size = entry.size;
        let save_result = {
            let mut inner = self.lock();
            inner
                .manifest
                .replace_path(&entry.final_path, manifest_entry);
            Self::store_outcome(
                &mut inner,
                recording_id,
                RecordingOutcome::Stopped {
                    path: outcome_path,
                    reason: RecorderStopReason::StopRequested,
                    size: outcome_size,
                },
            );
            inner.manifest.save()
        };
        if let Err(error) = save_result {
            log::warn!("[sports-recordings] manifest save failed: {error}");
        }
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
        let manifest_path = manifest_key_path(&entry.final_path);
        let manifest_entry =
            entry.manifest_entry(&manifest_path, elapsed_ms, entry.size, false);
        let detail = crate::log_redaction::redact_text(&error.detail);
        let save_result = {
            let mut inner = self.lock();
            inner
                .manifest
                .replace_path(&entry.final_path, manifest_entry);
            Self::store_outcome(
                &mut inner,
                recording_id,
                RecordingOutcome::Failed {
                    code: error.code.to_string(),
                    detail: detail.clone(),
                },
            );
            inner.manifest.save()
        };
        if let Err(error) = save_result {
            log::warn!("[sports-recordings] manifest save failed: {error}");
        }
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

    pub(crate) fn settings(&self) -> Result<SportsRecordingSettings, String> {
        let dir = self.lock().recordings_dir.clone();
        Ok(SportsRecordingSettings {
            recordings_dir: dir.to_string_lossy().into_owned(),
            free_bytes: (self.config.free_space)(&dir),
        })
    }

    pub(crate) async fn set_directory(
        &self,
        raw: &str,
    ) -> Result<SportsRecordingSettings, String> {
        let dir = normalize_directory_input(raw)?;
        ensure_directory_ready(&dir).await?;
        if let Some(settings_path) = self.config.settings_path.as_deref() {
            save_settings_path(settings_path, &dir)?;
        }
        self.lock().recordings_dir = dir.clone();
        Ok(SportsRecordingSettings {
            recordings_dir: dir.to_string_lossy().into_owned(),
            free_bytes: (self.config.free_space)(&dir),
        })
    }

    pub(crate) fn saved_list(&self) -> Result<SportsSavedRecordingsList, String> {
        let (dir, manifest) = {
            let inner = self.lock();
            (inner.recordings_dir.clone(), inner.manifest.clone())
        };
        saved_list_for(&dir, &manifest, &self.config.free_space)
    }

    pub(crate) fn delete_saved(&self, raw_path: &str) -> Result<(), String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err("invalid_input [recordings] path must not be empty".to_string());
        }
        let target = PathBuf::from(trimmed);
        let (dir, active_paths) = {
            let inner = self.lock();
            let mut active = Vec::new();
            for entry in inner.entries.values() {
                active.push(entry.final_path.clone());
                active.push(part_path_for(&entry.final_path));
            }
            (inner.recordings_dir.clone(), active)
        };
        for active_path in &active_paths {
            if paths_refer_same_file(&target, active_path) {
                return Err(
                    "conflict [recordings] recording is still in progress".to_string()
                );
            }
        }
        let canonical_dir = std::fs::canonicalize(&dir).map_err(|error| {
            log::warn!(
                "[sports-recordings] delete dir unavailable: {}",
                error.kind()
            );
            "not_found [recordings] recordings folder is not available".to_string()
        })?;
        let Some(target_parent) = target.parent() else {
            return Err(
                "invalid_input [recordings] file is outside the recordings folder".to_string(),
            );
        };
        let canonical_parent = std::fs::canonicalize(target_parent).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                "invalid_input [recordings] file is outside the recordings folder".to_string()
            } else {
                log::warn!(
                    "[sports-recordings] delete parent unavailable: {}",
                    error.kind()
                );
                "io [recordings] could not access recording file".to_string()
            }
        })?;
        if canonical_parent != canonical_dir {
            return Err(
                "invalid_input [recordings] file is outside the recordings folder".to_string(),
            );
        }
        let Some(file_name) = target.file_name() else {
            return Err("invalid_input [recordings] target is not a file".to_string());
        };
        let candidate = canonical_dir.join(file_name);
        let canonical_target = std::fs::canonicalize(&candidate).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                "not_found [recordings] recording file not found".to_string()
            } else {
                log::warn!(
                    "[sports-recordings] delete target unavailable: {}",
                    error.kind()
                );
                "io [recordings] could not access recording file".to_string()
            }
        })?;
        if canonical_target.parent() != Some(canonical_dir.as_path()) {
            return Err(
                "invalid_input [recordings] file is outside the recordings folder".to_string(),
            );
        }
        let metadata = std::fs::metadata(&canonical_target).map_err(|error| {
            log::warn!(
                "[sports-recordings] delete metadata failed: {}",
                error.kind()
            );
            "io [recordings] could not access recording file".to_string()
        })?;
        if !metadata.is_file() {
            return Err("invalid_input [recordings] target is not a file".to_string());
        }
        let lower = canonical_target
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if !(lower.ends_with(".ts") || lower.ends_with(".ts.part")) {
            return Err(
                "invalid_input [recordings] only recording files can be deleted".to_string(),
            );
        }
        std::fs::remove_file(&canonical_target).map_err(|error| {
            log::warn!("[sports-recordings] delete failed: {}", error.kind());
            "io [recordings] could not delete recording file".to_string()
        })?;
        let mut inner = self.lock();
        if inner.manifest.remove_file(&canonical_target) {
            let save_result = inner.manifest.save();
            drop(inner);
            if let Err(error) = save_result {
                log::warn!("[sports-recordings] manifest save failed: {error}");
            }
        }
        Ok(())
    }
}

fn paths_refer_same_file(a: &Path, b: &Path) -> bool {
    let parent_a = a
        .parent()
        .map(|path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()));
    let parent_b = b
        .parent()
        .map(|path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()));
    if parent_a != parent_b {
        return false;
    }
    match (a.file_name(), b.file_name()) {
        (Some(name_a), Some(name_b)) => {
            name_a.to_string_lossy().to_lowercase() == name_b.to_string_lossy().to_lowercase()
        }
        _ => a == b,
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

fn language_tie_rank(language: Option<&str>) -> u8 {
    if language == Some(super::types::LANGUAGE_VI) {
        0
    } else {
        1
    }
}

fn better_quality(a: &RecordingSource, b: &RecordingSource) -> std::cmp::Ordering {
    source_quality_rank(b.quality_hint.as_deref())
        .cmp(&source_quality_rank(a.quality_hint.as_deref()))
        // Decision 2027-01-02: quality/stability first, language is only a
        // tie-break so a VN-BLV source wins when quality is equal.
        .then_with(|| {
            language_tie_rank(a.language.as_deref()).cmp(&language_tie_rank(b.language.as_deref()))
        })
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

pub(crate) fn sanitize_match_name(raw: &str, fallback_id: &str) -> String {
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

fn sanitize_meta_text(raw: Option<String>, max_chars: usize) -> Option<String> {
    let raw = raw?;
    let redacted = crate::log_redaction::redact_text(raw.trim());
    let cleaned: String = redacted
        .chars()
        .filter(|ch| !ch.is_control())
        .take(max_chars)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn parse_teams_from_name(match_name: &str) -> Option<(String, String)> {
    let (home, away) = match_name.split_once(" vs ")?;
    let home = home.trim();
    let away = away.trim();
    if home.is_empty() || away.is_empty() {
        None
    } else {
        Some((home.to_string(), away.to_string()))
    }
}

/// Default recordings folder when the user has not saved a custom one yet.
pub(crate) fn default_recordings_dir(app: &tauri::AppHandle) -> PathBuf {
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
                let (updated, manifest_save) = {
                    let mut inner = manager.lock();
                    let Some(entry) = inner.entries.get_mut(&recording_id) else {
                        return;
                    };
                    entry.source_id = next.source_id.clone();
                    entry.source_name = next.name.clone();
                    entry.language = next.language.clone();
                    let final_path = entry.final_path.clone();
                    let updated = entry.info(Instant::now());
                    inner.manifest.update_source(
                        &final_path,
                        &updated.source_name,
                        updated.language.as_deref(),
                    );
                    let save = inner.manifest.save();
                    (updated, save)
                };
                if let Err(error) = manifest_save {
                    log::warn!("[sports-recordings] manifest save failed: {error}");
                }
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

pub(crate) async fn collect_recording_sources_for(
    match_id: &str,
    source_id: Option<&str>,
    fallback_name: Option<&str>,
    fallback_match_info: Option<&SportsMatchInfo>,
) -> Result<(String, Vec<RecordingSource>, Option<String>), String> {
    let (page_url, registry_info) = match_info_from_registry(match_id);
    let match_info = fallback_match_info.cloned().or(registry_info);
    let derived_name = fallback_name
        .map(|name| sanitize_match_name(name, match_id))
        .or_else(|| {
            source_registry::sports_match(match_id).and_then(|record| {
                match (record.home_team, record.away_team) {
                    (Some(home), Some(away))
                        if !home.trim().is_empty() && !away.trim().is_empty() =>
                    {
                        Some(format!("{} vs {}", home.trim(), away.trim()))
                    }
                    _ => None,
                }
            })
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

/// Pre-start disk check shared by the start command and tests.
pub(crate) fn disk_start_error(free_bytes: Option<u64>) -> Option<String> {
    let free = free_bytes?;
    if free < DISK_STOP_BYTES {
        Some("disk_full [recording] not enough free disk space to start recording".to_string())
    } else {
        None
    }
}

#[tauri::command]
pub async fn sports_recording_start(
    state: State<'_, Arc<SportsRecordingManager>>,
    match_id: String,
    source_id: Option<String>,
    match_name: Option<String>,
    home_team: Option<String>,
    away_team: Option<String>,
    league_name: Option<String>,
    kickoff_utc: Option<String>,
    score_home: Option<u32>,
    score_away: Option<u32>,
) -> Result<SportsRecordingInfo, String> {
    let manager = Arc::clone(state.inner());
    let match_id = match_id.trim().to_string();
    if match_id.is_empty() {
        return Err("invalid_input [recording] match_id must not be empty".to_string());
    }
    let free_bytes = manager
        .settings()
        .ok()
        .and_then(|settings| settings.free_bytes);
    if let Some(error) = disk_start_error(free_bytes) {
        return Err(error);
    }
    let source_id = source_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let (derived_name, sources, preferred_source_id) =
        collect_recording_sources_for(&match_id, source_id.as_deref(), None, None).await?;
    let display_name = match match_name.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => sanitize_match_name(name, &match_id),
        _ => derived_name,
    };
    let registry = source_registry::sports_match(&match_id);
    let meta = RecordingMetaInput {
        kickoff_epoch: kickoff_utc
            .as_deref()
            .and_then(time::parse_iso_utc)
            .or_else(|| {
                registry
                    .as_ref()
                    .and_then(|record| record.kickoff_utc.as_deref())
                    .and_then(time::parse_iso_utc)
            }),
        home_team: home_team.or_else(|| registry.as_ref().and_then(|r| r.home_team.clone())),
        away_team: away_team.or_else(|| registry.as_ref().and_then(|r| r.away_team.clone())),
        league_name,
        score_home,
        score_away,
    };
    manager
        .start_with_meta(
            RecordingStartRequest {
                match_id,
                match_name: display_name,
                sources,
                preferred_source_id,
            },
            meta,
        )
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
    let manager = Arc::clone(state.inner());
    manager.stop_with_undo_grace(&recording_id, Duration::from_millis(STOP_UNDO_GRACE_MS))
}

#[tauri::command]
pub fn sports_recording_undo_stop(
    state: State<'_, Arc<SportsRecordingManager>>,
    recording_id: String,
) -> Result<(), String> {
    state.undo_stop(&recording_id)
}

/// Production manager wired into Tauri state at startup. The event sink emits
/// sanitized recording events to the webview; raw plans stay in Rust.
pub(crate) fn create_recording_manager(app: &tauri::AppHandle) -> Arc<SportsRecordingManager> {
    let base_dir = default_recordings_dir(app);
    let mut config = RecordingRuntimeConfig::production(base_dir);
    match app.path().app_data_dir() {
        Ok(data_dir) => {
            let state_dir = data_dir.join("sports-recordings");
            config.settings_path = Some(state_dir.join("settings.json"));
            config.manifest_path = Some(state_dir.join("manifest.json"));
        }
        Err(error) => {
            log::warn!("[sports-recording] app data dir unavailable: {error}");
        }
    }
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
    SportsRecordingManager::new(config, resolver, event_sink)
}
