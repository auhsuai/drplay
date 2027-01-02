//! Scheduled sports recordings (Slice R4).
//!
//! Schedules persist under app data (`sports-recordings/schedules.json`) and
//! survive app restarts. A Rust background loop ticks independently of the
//! webview/player/navigation: at kickoff it resolves the best live source
//! through the existing sports discovery pipeline, starts a recording via the
//! R2 `SportsRecordingManager`, retries with bounded backoff when no green
//! source is open yet, and stops after the match is observed finished + 10
//! minutes or at the hard 4-hour cap. The app must be running and the machine
//! awake; nothing here wakes the OS.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};

use super::client;
use super::commands::{self, ListCache};
use super::recorder::RecorderStopReason;
use super::recording::{
    collect_recording_sources_for, sanitize_match_name, RecordingMetaInput, RecordingOutcome,
    RecordingSource, RecordingStartRequest, SportsRecordingInfo, SportsRecordingManager,
};
use super::recordings_library::write_json_atomic;
use super::sources::SportsMatchInfo;
use super::time;

pub(crate) const SPORTS_RECORDING_SCHEDULE_EVENT: &str = "sports-recording-schedule-event";
pub(crate) const SCHEDULE_TICK_INTERVAL: Duration = Duration::from_secs(5);
pub(crate) const SCHEDULE_RETRY_WINDOW_SECS: i64 = 15 * 60;
pub(crate) const SCHEDULE_RETRY_BASE_SECS: i64 = 30;
pub(crate) const SCHEDULE_RETRY_MAX_SECS: i64 = 120;
pub(crate) const SCHEDULE_MAX_ATTEMPTS: u32 = 8;
pub(crate) const SCHEDULE_HARD_CAP_SECS: i64 = 4 * 60 * 60;
pub(crate) const SCHEDULE_FINISHED_GRACE_SECS: i64 = 10 * 60;
pub(crate) const SCHEDULE_STATUS_POLL_SECS: i64 = 60;
const MAX_SCHEDULE_NAME_CHARS: usize = 160;
const MAX_SCHEDULE_ERROR_CHARS: usize = 240;
const MAX_RUNTIME_BACKOFF_SHIFT: u32 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RecordingScheduleStatus {
    Scheduled,
    Starting,
    Recording,
    Completed,
    Missed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingSchedule {
    pub match_id: String,
    pub match_name: String,
    #[serde(default)]
    pub home_team: Option<String>,
    #[serde(default)]
    pub away_team: Option<String>,
    #[serde(default)]
    pub league_name: Option<String>,
    #[serde(default)]
    pub league_key: Option<String>,
    pub kickoff_utc: String,
    pub kickoff_epoch: i64,
    pub status: RecordingScheduleStatus,
    pub created_at_epoch: i64,
    pub updated_at_epoch: i64,
    #[serde(default)]
    pub recording_id: Option<String>,
    #[serde(default)]
    pub started_at_epoch: Option<i64>,
    #[serde(default)]
    pub finished_at_epoch: Option<i64>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_detail: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum SportsScheduleEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        schedule: RecordingSchedule,
        recording_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Stopped {
        schedule: RecordingSchedule,
        path: String,
        size: u64,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        schedule: RecordingSchedule,
        code: String,
        detail: String,
    },
    #[serde(rename_all = "camelCase")]
    Skipped {
        schedule: RecordingSchedule,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Cancelled { schedule: RecordingSchedule },
}

pub(crate) type ScheduleClockFn = Arc<dyn Fn() -> i64 + Send + Sync>;
pub(crate) type ScheduleEventSink = Arc<dyn Fn(SportsScheduleEvent) + Send + Sync>;

#[derive(Clone)]
pub(crate) struct ScheduleRuntimeConfig {
    pub schedules_path: Option<PathBuf>,
    pub clock: ScheduleClockFn,
    pub retry_window_secs: i64,
    pub retry_base_secs: i64,
    pub retry_max_secs: i64,
    pub max_attempts: u32,
    pub hard_cap_secs: i64,
    pub finished_grace_secs: i64,
    pub status_poll_secs: i64,
    pub tick_interval: Duration,
}

impl ScheduleRuntimeConfig {
    pub(crate) fn production(schedules_path: Option<PathBuf>) -> Self {
        Self {
            schedules_path,
            clock: Arc::new(time::now_epoch),
            retry_window_secs: SCHEDULE_RETRY_WINDOW_SECS,
            retry_base_secs: SCHEDULE_RETRY_BASE_SECS,
            retry_max_secs: SCHEDULE_RETRY_MAX_SECS,
            max_attempts: SCHEDULE_MAX_ATTEMPTS,
            hard_cap_secs: SCHEDULE_HARD_CAP_SECS,
            finished_grace_secs: SCHEDULE_FINISHED_GRACE_SECS,
            status_poll_secs: SCHEDULE_STATUS_POLL_SECS,
            tick_interval: SCHEDULE_TICK_INTERVAL,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ResolvedScheduleSources {
    pub derived_name: String,
    pub sources: Vec<RecordingSource>,
}

#[derive(Clone)]
pub(crate) struct ScheduleStartRequest {
    pub match_id: String,
    pub match_name: String,
    pub sources: Vec<RecordingSource>,
    pub meta: RecordingMetaInput,
}

#[derive(Debug, Clone)]
pub(crate) enum ScheduleRecordingOutcome {
    Stopped {
        path: String,
        reason: String,
        size: u64,
    },
    Failed {
        code: String,
        detail: String,
    },
}

pub(crate) trait ScheduleRecorder: Send + Sync {
    fn active_recording_id(&self, match_id: &str) -> Option<String>;
    fn start<'a>(
        &'a self,
        request: ScheduleStartRequest,
    ) -> Pin<Box<dyn Future<Output = Result<SportsRecordingInfo, String>> + Send + 'a>>;
    fn stop(&self, recording_id: &str) -> Result<(), String>;
    fn take_outcome(&self, recording_id: &str) -> Option<ScheduleRecordingOutcome>;
}

pub(crate) trait ScheduleSourceResolver: Send + Sync {
    fn resolve<'a>(
        &'a self,
        schedule: &'a RecordingSchedule,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedScheduleSources, String>> + Send + 'a>>;
}

pub(crate) trait ScheduleMatchStatus: Send + Sync {
    fn status<'a>(
        &'a self,
        match_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>>;
}

#[derive(Debug, Clone)]
struct ScheduleRuntime {
    attempts: u32,
    next_retry_at_epoch: i64,
    finished_observed_at: Option<i64>,
    stop_requested: bool,
    stop_reason: Option<String>,
    next_status_check_at: i64,
}

impl Default for ScheduleRuntime {
    fn default() -> Self {
        Self {
            attempts: 0,
            next_retry_at_epoch: 0,
            finished_observed_at: None,
            stop_requested: false,
            stop_reason: None,
            next_status_check_at: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct ScheduleFile {
    schedules: Vec<RecordingSchedule>,
}

struct ScheduleInner {
    path: Option<PathBuf>,
    schedules: Vec<RecordingSchedule>,
    runtimes: HashMap<String, ScheduleRuntime>,
}

pub struct SportsRecordingScheduleManager {
    config: ScheduleRuntimeConfig,
    recorder: Arc<dyn ScheduleRecorder>,
    source_resolver: Arc<dyn ScheduleSourceResolver>,
    match_status: Arc<dyn ScheduleMatchStatus>,
    event_sink: ScheduleEventSink,
    inner: Mutex<ScheduleInner>,
}

impl SportsRecordingScheduleManager {
    pub(crate) fn new(
        config: ScheduleRuntimeConfig,
        recorder: Arc<dyn ScheduleRecorder>,
        source_resolver: Arc<dyn ScheduleSourceResolver>,
        match_status: Arc<dyn ScheduleMatchStatus>,
        event_sink: ScheduleEventSink,
    ) -> Arc<Self> {
        let loaded = load_schedule_file(config.schedules_path.as_deref());
        let mut inner = ScheduleInner {
            path: config.schedules_path.clone(),
            schedules: loaded,
            runtimes: HashMap::new(),
        };
        let now = (config.clock)();
        let mut changed = false;
        let mut startup_events = Vec::new();
        for schedule in &mut inner.schedules {
            if !matches!(
                schedule.status,
                RecordingScheduleStatus::Starting | RecordingScheduleStatus::Recording
            ) {
                continue;
            }
            let active_id = schedule.recording_id.clone().filter(|recording_id| {
                recorder.active_recording_id(&schedule.match_id).as_deref()
                    == Some(recording_id.as_str())
            });
            if active_id.is_some() {
                inner.runtimes.insert(
                    schedule.match_id.clone(),
                    ScheduleRuntime {
                        next_status_check_at: now,
                        ..ScheduleRuntime::default()
                    },
                );
            } else {
                schedule.status = RecordingScheduleStatus::Failed;
                schedule.error_code = Some("interrupted".to_string());
                schedule.error_detail =
                    Some("recording was interrupted when the app closed".to_string());
                schedule.finished_at_epoch = Some(now);
                schedule.updated_at_epoch = now;
                changed = true;
                startup_events.push(SportsScheduleEvent::Failed {
                    schedule: schedule.clone(),
                    code: "interrupted".to_string(),
                    detail: "recording was interrupted when the app closed".to_string(),
                });
            }
        }
        if changed {
            save_best_effort(&inner);
        }
        for event in startup_events {
            (event_sink)(event);
        }
        Arc::new(Self {
            config,
            recorder,
            source_resolver,
            match_status,
            event_sink,
            inner: Mutex::new(inner),
        })
    }

    fn lock(&self) -> MutexGuard<'_, ScheduleInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn now(&self) -> i64 {
        (self.config.clock)()
    }

    fn emit(&self, event: SportsScheduleEvent) {
        (self.event_sink)(event);
    }

    pub(crate) fn list(&self) -> Vec<RecordingSchedule> {
        let mut items = self.lock().schedules.clone();
        items.sort_by(|a, b| {
            a.kickoff_epoch
                .cmp(&b.kickoff_epoch)
                .then_with(|| a.match_id.cmp(&b.match_id))
        });
        items
    }

    pub(crate) fn add_schedule(
        &self,
        match_id: &str,
        match_name: &str,
        home_team: Option<String>,
        away_team: Option<String>,
        league_name: Option<String>,
        league_key: Option<String>,
        kickoff_utc: &str,
    ) -> Result<RecordingSchedule, String> {
        let match_id = match_id.trim();
        if match_id.is_empty() {
            return Err("invalid_input [schedule] match_id must not be empty".to_string());
        }
        let kickoff_epoch = time::parse_iso_utc(kickoff_utc)
            .or_else(|| time::parse_iso_rfc3339(kickoff_utc))
            .ok_or_else(|| "invalid_input [schedule] kickoff time is invalid".to_string())?;
        let now = self.now();
        if kickoff_epoch + self.config.retry_window_secs < now {
            return Err("invalid_input [schedule] kickoff has already passed".to_string());
        }
        let match_name = sanitize_schedule_text(match_name, match_id);
        let home_team = sanitize_optional_text(home_team);
        let away_team = sanitize_optional_text(away_team);
        let league_name = sanitize_optional_text(league_name);
        let league_key = league_key.and_then(|value| {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        });
        let kickoff_utc = time::format_iso_utc(kickoff_epoch);
        let mut inner = self.lock();
        let mut schedules = inner.schedules.clone();
        let existing_index = schedules
            .iter()
            .position(|schedule| schedule.match_id == match_id);
        let mut reset_runtime = false;
        let schedule = if let Some(index) = existing_index {
            let existing = &mut schedules[index];
            existing.match_name = match_name;
            existing.home_team = home_team;
            existing.away_team = away_team;
            existing.league_name = league_name;
            existing.league_key = league_key;
            existing.kickoff_utc = kickoff_utc;
            existing.kickoff_epoch = kickoff_epoch;
            existing.updated_at_epoch = now;
            if matches!(
                existing.status,
                RecordingScheduleStatus::Starting
                    | RecordingScheduleStatus::Completed
                    | RecordingScheduleStatus::Missed
                    | RecordingScheduleStatus::Failed
                    | RecordingScheduleStatus::Cancelled
            ) {
                existing.status = RecordingScheduleStatus::Scheduled;
                existing.recording_id = None;
                existing.started_at_epoch = None;
                existing.finished_at_epoch = None;
                existing.error_code = None;
                existing.error_detail = None;
                existing.note = None;
                reset_runtime = true;
            }
            existing.clone()
        } else {
            let schedule = RecordingSchedule {
                match_id: match_id.to_string(),
                match_name,
                home_team,
                away_team,
                league_name,
                league_key,
                kickoff_utc,
                kickoff_epoch,
                status: RecordingScheduleStatus::Scheduled,
                created_at_epoch: now,
                updated_at_epoch: now,
                recording_id: None,
                started_at_epoch: None,
                finished_at_epoch: None,
                error_code: None,
                error_detail: None,
                note: None,
            };
            schedules.push(schedule.clone());
            schedule
        };
        save_schedules(inner.path.as_deref(), &schedules)?;
        inner.schedules = schedules;
        if reset_runtime {
            inner.runtimes.remove(match_id);
        }
        Ok(schedule)
    }

    pub(crate) fn cancel(&self, match_id: &str) -> Result<(), String> {
        let match_id = match_id.trim();
        if match_id.is_empty() {
            return Err("invalid_input [schedule] match_id must not be empty".to_string());
        }
        let now = self.now();
        let (schedule, recording_id) = {
            let mut inner = self.lock();
            let Some(index) = inner
                .schedules
                .iter()
                .position(|schedule| schedule.match_id == match_id)
            else {
                return Ok(());
            };
            let mut schedule = inner.schedules.remove(index);
            inner.runtimes.remove(match_id);
            let recording_id = if schedule.status == RecordingScheduleStatus::Recording {
                schedule.recording_id.clone()
            } else {
                None
            };
            schedule.status = RecordingScheduleStatus::Cancelled;
            schedule.updated_at_epoch = now;
            schedule.finished_at_epoch = Some(now);
            save_locked(&inner)?;
            (schedule, recording_id)
        };
        if let Some(recording_id) = recording_id {
            if let Err(error) = self.recorder.stop(&recording_id) {
                log::warn!(
                    "[sports-schedule] cancel stop failed for {}: {}",
                    schedule.match_id,
                    crate::log_redaction::redact_text(&error)
                );
            }
        }
        self.emit(SportsScheduleEvent::Cancelled { schedule });
        Ok(())
    }

    /// One scheduler pass. Public within the crate so tests can drive time
    /// deterministically without waiting for the production interval.
    pub(crate) async fn tick(&self) {
        let ids: Vec<String> = {
            let inner = self.lock();
            inner
                .schedules
                .iter()
                .map(|schedule| schedule.match_id.clone())
                .collect()
        };
        for match_id in ids {
            self.tick_schedule(&match_id).await;
        }
    }

    async fn tick_schedule(&self, match_id: &str) {
        let now = self.now();
        let snapshot = {
            let inner = self.lock();
            let Some(schedule) = inner
                .schedules
                .iter()
                .find(|schedule| schedule.match_id == match_id)
                .cloned()
            else {
                return;
            };
            let runtime = inner.runtimes.get(match_id).cloned();
            (schedule, runtime)
        };
        let (schedule, runtime) = snapshot;
        match schedule.status {
            RecordingScheduleStatus::Scheduled => {
                self.tick_scheduled(schedule, runtime, now).await;
            }
            RecordingScheduleStatus::Recording => {
                self.tick_recording(schedule, runtime, now).await;
            }
            // `Starting` is only set inside a single `tick_scheduled` while
            // it awaits source resolution; the loop is sequential so seeing it
            // here means the previous pass was aborted (e.g. app closed).
            _ => {}
        }
    }

    async fn tick_scheduled(
        &self,
        schedule: RecordingSchedule,
        runtime: Option<ScheduleRuntime>,
        now: i64,
    ) {
        let match_id = schedule.match_id.clone();
        if now < schedule.kickoff_epoch {
            return;
        }
        let deadline = schedule
            .kickoff_epoch
            .saturating_add(self.config.retry_window_secs);
        if now > deadline {
            self.finish_failed(
                &match_id,
                now,
                RecordingScheduleStatus::Missed,
                "no_source_window",
                "no live source could be started before the retry window ended",
            );
            return;
        }
        if let Some(runtime) = &runtime {
            if runtime.attempts > 0 && runtime.next_retry_at_epoch > now {
                return;
            }
        }
        if self.recorder.active_recording_id(&match_id).is_some() {
            self.finish_skipped(&match_id, now, "alreadyRecording");
            return;
        }
        if let Some(status) = self.match_status.status(&match_id).await {
            if status == "finished" {
                self.finish_failed(
                    &match_id,
                    now,
                    RecordingScheduleStatus::Missed,
                    "match_finished",
                    "match finished before a scheduled recording could start",
                );
                return;
            }
        }
        let generation = {
            let mut inner = self.lock();
            let Some(stored) = inner
                .schedules
                .iter_mut()
                .find(|stored| stored.match_id == match_id)
            else {
                return;
            };
            if stored.status != RecordingScheduleStatus::Scheduled {
                return;
            }
            stored.status = RecordingScheduleStatus::Starting;
            stored.updated_at_epoch = now;
            let generation = stored.updated_at_epoch;
            save_best_effort(&inner);
            generation
        };
        let resolved = self.source_resolver.resolve(&schedule).await;
        let still_starting = {
            let inner = self.lock();
            inner.schedules.iter().any(|stored| {
                stored.match_id == match_id
                    && stored.status == RecordingScheduleStatus::Starting
                    && stored.updated_at_epoch == generation
            })
        };
        if !still_starting {
            return;
        }
        match resolved {
            Ok(resolved) if !resolved.sources.is_empty() => {
                let display_name = if schedule.match_name.trim().is_empty() {
                    resolved.derived_name
                } else {
                    schedule.match_name.clone()
                };
                let meta = RecordingMetaInput {
                    kickoff_epoch: Some(schedule.kickoff_epoch),
                    home_team: schedule.home_team.clone(),
                    away_team: schedule.away_team.clone(),
                    league_name: schedule.league_name.clone(),
                    score_home: None,
                    score_away: None,
                };
                let request = ScheduleStartRequest {
                    match_id: match_id.clone(),
                    match_name: display_name,
                    sources: resolved.sources,
                    meta,
                };
                match self.recorder.start(request).await {
                    Ok(info) => {
                        let updated = {
                            let mut inner = self.lock();
                            let Some(stored) = inner
                                .schedules
                                .iter_mut()
                                .find(|stored| stored.match_id == match_id)
                            else {
                                return;
                            };
                            if stored.status != RecordingScheduleStatus::Starting
                                || stored.updated_at_epoch != generation
                            {
                                drop(inner);
                                if let Err(error) = self.recorder.stop(&info.recording_id) {
                                    log::warn!(
                                        "[sports-schedule] orphan stop failed: {}",
                                        crate::log_redaction::redact_text(&error)
                                    );
                                }
                                return;
                            }
                            stored.status = RecordingScheduleStatus::Recording;
                            stored.recording_id = Some(info.recording_id.clone());
                            stored.started_at_epoch = Some(now);
                            stored.updated_at_epoch = now;
                            stored.error_code = None;
                            stored.error_detail = None;
                            stored.note = None;
                            let updated = stored.clone();
                            inner.runtimes.insert(
                                match_id.clone(),
                                ScheduleRuntime {
                                    attempts: runtime.map(|item| item.attempts).unwrap_or(0),
                                    next_retry_at_epoch: now,
                                    finished_observed_at: None,
                                    stop_requested: false,
                                    stop_reason: None,
                                    next_status_check_at: now,
                                },
                            );
                            save_best_effort(&inner);
                            updated
                        };
                        self.emit(SportsScheduleEvent::Started {
                            schedule: updated,
                            recording_id: info.recording_id,
                        });
                    }
                    Err(error) => {
                        let detail = crate::log_redaction::redact_text(&error);
                        if detail.contains("already_recording") {
                            self.finish_skipped(&match_id, now, "alreadyRecording");
                        } else {
                            self.retry_or_fail(&match_id, &schedule, now, "start_failed", &detail);
                        }
                    }
                }
            }
            Ok(_) => {
                self.retry_or_fail(
                    &match_id,
                    &schedule,
                    now,
                    "no_source",
                    "no green source available",
                );
            }
            Err(error) => {
                let detail = crate::log_redaction::redact_text(&error);
                self.retry_or_fail(&match_id, &schedule, now, "resolve_failed", &detail);
            }
        }
    }

    fn retry_or_fail(
        &self,
        match_id: &str,
        schedule: &RecordingSchedule,
        now: i64,
        code: &str,
        detail: &str,
    ) {
        let detail = truncate_sanitized(detail);
        let attempts = {
            let inner = self.lock();
            inner
                .runtimes
                .get(match_id)
                .map(|runtime| runtime.attempts)
                .unwrap_or(0)
                + 1
        };
        let deadline = schedule
            .kickoff_epoch
            .saturating_add(self.config.retry_window_secs);
        if now >= deadline || attempts >= self.config.max_attempts.max(1) {
            self.finish_failed(
                match_id,
                now,
                RecordingScheduleStatus::Missed,
                code,
                &detail,
            );
            return;
        }
        let shift = (attempts.saturating_sub(1)).min(MAX_RUNTIME_BACKOFF_SHIFT);
        let delay = self
            .config
            .retry_base_secs
            .saturating_mul(1i64 << shift)
            .min(self.config.retry_max_secs.max(1))
            .max(1);
        let next_retry = now.saturating_add(delay);
        {
            let mut inner = self.lock();
            let Some(stored) = inner
                .schedules
                .iter_mut()
                .find(|stored| stored.match_id == match_id)
            else {
                return;
            };
            stored.status = RecordingScheduleStatus::Scheduled;
            stored.updated_at_epoch = now;
            stored.error_code = Some(code.to_string());
            stored.error_detail = Some(detail.clone());
            save_best_effort(&inner);
            let runtime = inner
                .runtimes
                .entry(match_id.to_string())
                .or_default();
            runtime.attempts = attempts;
            runtime.next_retry_at_epoch = next_retry;
            runtime.finished_observed_at = None;
            runtime.stop_requested = false;
            runtime.stop_reason = None;
        }
        log::warn!(
            "[sports-schedule] match {} start attempt {} failed ({}); next retry in {}s",
            match_id,
            attempts,
            code,
            delay
        );
    }

    async fn tick_recording(
        &self,
        schedule: RecordingSchedule,
        runtime: Option<ScheduleRuntime>,
        now: i64,
    ) {
        let match_id = schedule.match_id.clone();
        let Some(recording_id) = schedule.recording_id.clone() else {
            self.finish_failed(
                &match_id,
                now,
                RecordingScheduleStatus::Failed,
                "missing_recording",
                "schedule is recording but has no recording id",
            );
            return;
        };
        let active = self.recorder.active_recording_id(&match_id);
        if active.as_deref() != Some(recording_id.as_str()) {
            if let Some(outcome) = self.recorder.take_outcome(&recording_id) {
                match outcome {
                    ScheduleRecordingOutcome::Stopped {
                        path,
                        reason,
                        size,
                    } => {
                        let final_reason = runtime
                            .and_then(|item| item.stop_reason)
                            .unwrap_or(reason);
                        self.finish_completed(&match_id, now, path, size, final_reason);
                    }
                    ScheduleRecordingOutcome::Failed { code, detail } => {
                        self.finish_failed(
                            &match_id,
                            now,
                            RecordingScheduleStatus::Failed,
                            &code,
                            &detail,
                        );
                    }
                }
            } else {
                self.finish_failed(
                    &match_id,
                    now,
                    RecordingScheduleStatus::Failed,
                    "interrupted",
                    "recording ended without an outcome",
                );
            }
            return;
        }
        if runtime.as_ref().is_some_and(|item| item.stop_requested) {
            return;
        }
        let started_at = schedule.started_at_epoch.unwrap_or(now);
        if now >= started_at.saturating_add(self.config.hard_cap_secs) {
            self.request_stop(&match_id, &recording_id, "maxDuration");
            return;
        }
        let due_status_check = runtime
            .as_ref()
            .map(|item| now >= item.next_status_check_at)
            .unwrap_or(true);
        if due_status_check {
            let status = self.match_status.status(&match_id).await;
            let next_check =
                now.saturating_add(self.config.status_poll_secs.max(0));
            let finished_at = {
                let mut inner = self.lock();
                let Some(stored) = inner
                    .schedules
                    .iter()
                    .find(|stored| stored.match_id == match_id && stored.status == RecordingScheduleStatus::Recording)
                    .cloned()
                else {
                    return;
                };
                if stored.recording_id.as_deref() != Some(recording_id.as_str()) {
                    return;
                }
                let runtime = inner
                    .runtimes
                    .entry(match_id.clone())
                    .or_default();
                runtime.next_status_check_at = next_check;
                if status.as_deref() == Some("finished")
                    && runtime.finished_observed_at.is_none()
                {
                    runtime.finished_observed_at = Some(now);
                }
                runtime.finished_observed_at
            };
            if let Some(finished_at) = finished_at {
                if now >= finished_at.saturating_add(self.config.finished_grace_secs) {
                    self.request_stop(&match_id, &recording_id, "matchFinished");
                }
            }
        } else if let Some(finished_at) = runtime.and_then(|item| item.finished_observed_at) {
            if now >= finished_at.saturating_add(self.config.finished_grace_secs) {
                self.request_stop(&match_id, &recording_id, "matchFinished");
            }
        }
    }

    fn request_stop(&self, match_id: &str, recording_id: &str, reason: &str) {
        let marked = {
            let mut inner = self.lock();
            if let Some(runtime) = inner.runtimes.get_mut(match_id) {
                if runtime.stop_requested {
                    false
                } else {
                    runtime.stop_requested = true;
                    runtime.stop_reason = Some(reason.to_string());
                    true
                }
            } else {
                // Runtime missing (e.g. reattached schedule): still stop.
                inner.runtimes.insert(
                    match_id.to_string(),
                    ScheduleRuntime {
                        stop_requested: true,
                        stop_reason: Some(reason.to_string()),
                        ..ScheduleRuntime::default()
                    },
                );
                true
            }
        };
        if marked {
            if let Err(error) = self.recorder.stop(recording_id) {
                log::warn!(
                    "[sports-schedule] stop failed for {}: {}",
                    match_id,
                    crate::log_redaction::redact_text(&error)
                );
            }
        }
    }

    fn finish_completed(
        &self,
        match_id: &str,
        now: i64,
        path: String,
        size: u64,
        reason: String,
    ) {
        let updated = {
            let mut inner = self.lock();
            let Some(stored) = inner
                .schedules
                .iter_mut()
                .find(|stored| stored.match_id == match_id)
            else {
                return;
            };
            stored.status = RecordingScheduleStatus::Completed;
            stored.finished_at_epoch = Some(now);
            stored.updated_at_epoch = now;
            stored.error_code = None;
            stored.error_detail = None;
            stored.note = Some(reason.clone());
            let updated = stored.clone();
            inner.runtimes.remove(match_id);
            save_best_effort(&inner);
            updated
        };
        self.emit(SportsScheduleEvent::Stopped {
            schedule: updated,
            path,
            size,
            reason,
        });
    }

    fn finish_skipped(&self, match_id: &str, now: i64, reason: &str) {
        let updated = {
            let mut inner = self.lock();
            let Some(stored) = inner
                .schedules
                .iter_mut()
                .find(|stored| stored.match_id == match_id)
            else {
                return;
            };
            stored.status = RecordingScheduleStatus::Completed;
            stored.finished_at_epoch = Some(now);
            stored.updated_at_epoch = now;
            stored.note = Some(reason.to_string());
            let updated = stored.clone();
            inner.runtimes.remove(match_id);
            save_best_effort(&inner);
            updated
        };
        self.emit(SportsScheduleEvent::Skipped {
            schedule: updated,
            reason: reason.to_string(),
        });
    }

    fn finish_failed(
        &self,
        match_id: &str,
        now: i64,
        status: RecordingScheduleStatus,
        code: &str,
        detail: &str,
    ) {
        let detail = truncate_sanitized(&crate::log_redaction::redact_text(detail));
        let updated = {
            let mut inner = self.lock();
            let Some(stored) = inner
                .schedules
                .iter_mut()
                .find(|stored| stored.match_id == match_id)
            else {
                return;
            };
            stored.status = status;
            stored.finished_at_epoch = Some(now);
            stored.updated_at_epoch = now;
            stored.error_code = Some(code.to_string());
            stored.error_detail = Some(detail.clone());
            let updated = stored.clone();
            inner.runtimes.remove(match_id);
            save_best_effort(&inner);
            updated
        };
        log::warn!(
            "[sports-schedule] match {} ended as {:?} ({}): {}",
            match_id,
            status,
            code,
            detail
        );
        self.emit(SportsScheduleEvent::Failed {
            schedule: updated,
            code: code.to_string(),
            detail,
        });
    }
}

fn sanitize_optional_text(raw: Option<String>) -> Option<String> {
    let raw = raw?;
    let redacted = crate::log_redaction::redact_text(raw.trim());
    let cleaned: String = redacted
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_SCHEDULE_NAME_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn sanitize_schedule_text(raw: &str, fallback_id: &str) -> String {
    sanitize_match_name(raw, fallback_id)
}

fn truncate_sanitized(raw: &str) -> String {
    let cleaned: String = raw.chars().filter(|ch| !ch.is_control()).collect();
    cleaned.trim().chars().take(MAX_SCHEDULE_ERROR_CHARS).collect()
}

fn stop_reason_key(reason: RecorderStopReason) -> &'static str {
    match reason {
        RecorderStopReason::StopRequested => "stopRequested",
        RecorderStopReason::EndOfStream => "endOfStream",
        RecorderStopReason::DiskSpaceLow => "diskSpaceLow",
        RecorderStopReason::DiskFull => "diskFull",
    }
}

fn load_schedule_file(path: Option<&std::path::Path>) -> Vec<RecordingSchedule> {
    let Some(path) = path else {
        return Vec::new();
    };
    match std::fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<ScheduleFile>(&text) {
            Ok(file) => file.schedules,
            Err(error) => {
                log::warn!("[sports-schedule] schedules parse failed: {error}");
                Vec::new()
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => {
            log::warn!("[sports-schedule] schedules read failed: {}", error.kind());
            Vec::new()
        }
    }
}

fn save_schedules(
    path: Option<&std::path::Path>,
    schedules: &[RecordingSchedule],
) -> Result<(), String> {
    let Some(path) = path else {
        return Ok(());
    };
    let file = ScheduleFile {
        schedules: schedules.to_vec(),
    };
    let json = serde_json::to_vec_pretty(&file).map_err(|error| {
        log::warn!("[sports-schedule] schedules serialize failed: {error}");
        "io [schedule] could not save recording schedules".to_string()
    })?;
    write_json_atomic(path, &json).map_err(|kind| {
        log::warn!("[sports-schedule] schedules write failed: {kind:?}");
        "io [schedule] could not save recording schedules".to_string()
    })
}

fn save_locked(inner: &ScheduleInner) -> Result<(), String> {
    save_schedules(inner.path.as_deref(), &inner.schedules)
}

fn save_best_effort(inner: &ScheduleInner) {
    if let Err(error) = save_locked(inner) {
        log::warn!("[sports-schedule] {error}");
    }
}

// ---------------------------------------------------------------------------
// Production adapters
// ---------------------------------------------------------------------------

struct ManagerScheduleRecorder {
    manager: Arc<SportsRecordingManager>,
}

impl ScheduleRecorder for ManagerScheduleRecorder {
    fn active_recording_id(&self, match_id: &str) -> Option<String> {
        self.manager.active_recording_id_for_match(match_id)
    }

    fn start<'a>(
        &'a self,
        request: ScheduleStartRequest,
    ) -> Pin<Box<dyn Future<Output = Result<SportsRecordingInfo, String>> + Send + 'a>> {
        Box::pin(async move {
            self.manager
                .start_with_meta(
                    RecordingStartRequest {
                        match_id: request.match_id,
                        match_name: request.match_name,
                        sources: request.sources,
                        preferred_source_id: None,
                    },
                    request.meta,
                )
                .await
        })
    }

    fn stop(&self, recording_id: &str) -> Result<(), String> {
        self.manager.stop(recording_id)
    }

    fn take_outcome(&self, recording_id: &str) -> Option<ScheduleRecordingOutcome> {
        self.manager
            .take_outcome(recording_id)
            .map(|outcome| match outcome {
                RecordingOutcome::Stopped {
                    path,
                    reason,
                    size,
                } => ScheduleRecordingOutcome::Stopped {
                    path,
                    reason: stop_reason_key(reason).to_string(),
                    size,
                },
                RecordingOutcome::Failed { code, detail } => {
                    ScheduleRecordingOutcome::Failed { code, detail }
                }
            })
    }
}

struct LiveScheduleSourceResolver;

impl ScheduleSourceResolver for LiveScheduleSourceResolver {
    fn resolve<'a>(
        &'a self,
        schedule: &'a RecordingSchedule,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedScheduleSources, String>> + Send + 'a>> {
        Box::pin(async move {
            let match_info = match (
                schedule.home_team.as_deref(),
                schedule.away_team.as_deref(),
            ) {
                (Some(home), Some(away))
                    if !home.trim().is_empty() && !away.trim().is_empty() =>
                {
                    Some(SportsMatchInfo {
                        home_team: home.trim().to_string(),
                        away_team: away.trim().to_string(),
                        kickoff_epoch: schedule.kickoff_epoch,
                    })
                }
                _ => None,
            };
            let (derived_name, sources, _preferred) = collect_recording_sources_for(
                &schedule.match_id,
                None,
                Some(&schedule.match_name),
                match_info.as_ref(),
            )
            .await?;
            Ok(ResolvedScheduleSources {
                derived_name,
                sources,
            })
        })
    }
}

struct LiveScheduleMatchStatus {
    cache: ListCache,
}

impl LiveScheduleMatchStatus {
    fn new() -> Self {
        Self {
            cache: ListCache::new(),
        }
    }
}

impl ScheduleMatchStatus for LiveScheduleMatchStatus {
    fn status<'a>(
        &'a self,
        match_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(async move {
            let transport = match client::ReqwestTransport::new() {
                Ok(transport) => transport,
                Err(error) => {
                    log::debug!(
                        "[sports-schedule] status client init failed [{}]",
                        error.code.as_str()
                    );
                    return None;
                }
            };
            let now_epoch = time::now_epoch();
            match commands::list_matches_with(&transport, &self.cache, now_epoch, Instant::now())
                .await
            {
                Ok(result) => result
                    .matches
                    .iter()
                    .find(|item| item.id == match_id)
                    .map(|item| item.status.clone()),
                Err(error) => {
                    log::debug!(
                        "[sports-schedule] match status unavailable [{}]",
                        error.code.as_str()
                    );
                    None
                }
            }
        })
    }
}

#[tauri::command]
pub fn sports_recording_schedule_add(
    state: State<'_, Arc<SportsRecordingScheduleManager>>,
    match_id: String,
    match_name: String,
    home_team: Option<String>,
    away_team: Option<String>,
    league_name: Option<String>,
    league_key: Option<String>,
    kickoff_utc: String,
) -> Result<RecordingSchedule, String> {
    state.add_schedule(
        &match_id,
        &match_name,
        home_team,
        away_team,
        league_name,
        league_key,
        &kickoff_utc,
    )
}

#[tauri::command]
pub fn sports_recording_schedule_cancel(
    state: State<'_, Arc<SportsRecordingScheduleManager>>,
    match_id: String,
) -> Result<(), String> {
    state.cancel(&match_id)
}

#[tauri::command]
pub fn sports_recording_schedules_list(
    state: State<'_, Arc<SportsRecordingScheduleManager>>,
) -> Vec<RecordingSchedule> {
    state.list()
}

/// Production manager wired into Tauri state at startup; spawns the
/// independent background scheduler loop.
pub(crate) fn create_schedule_manager(
    app: &tauri::AppHandle,
    recording_manager: Arc<SportsRecordingManager>,
) -> Arc<SportsRecordingScheduleManager> {
    let schedules_path = match app.path().app_data_dir() {
        Ok(data_dir) => Some(data_dir.join("sports-recordings").join("schedules.json")),
        Err(error) => {
            log::warn!("[sports-schedule] app data dir unavailable: {error}");
            None
        }
    };
    let config = ScheduleRuntimeConfig::production(schedules_path);
    let emit_app = app.clone();
    let event_sink: ScheduleEventSink = Arc::new(move |event| {
        if let Err(error) = emit_app.emit(SPORTS_RECORDING_SCHEDULE_EVENT, event) {
            log::warn!("[sports-schedule] event emit failed: {error}");
        }
    });
    let manager = SportsRecordingScheduleManager::new(
        config,
        Arc::new(ManagerScheduleRecorder {
            manager: recording_manager,
        }),
        Arc::new(LiveScheduleSourceResolver),
        Arc::new(LiveScheduleMatchStatus::new()),
        event_sink,
    );
    spawn_schedule_loop(Arc::clone(&manager));
    manager
}

fn spawn_schedule_loop(manager: Arc<SportsRecordingScheduleManager>) {
    let interval = manager.config.tick_interval.max(Duration::from_millis(1));
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        ticker.tick().await;
        loop {
            ticker.tick().await;
            manager.tick().await;
        }
    });
}
