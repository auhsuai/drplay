//! Tests for Slice R4: persistent scheduled recordings, kickoff trigger,
//! bounded retry/backoff, quality-first source choice with VN-BLV tie-break,
//! stop at finished + 10 minutes / hard 4-hour cap, failure/skip/cancel states,
//! restart reload, and event emission.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::recording::{
    RecordingSource, RecordingStatus, SportsRecordingInfo, SportsRecordingManager,
};
use super::recording_schedule::{
    RecordingSchedule, RecordingScheduleStatus, ResolvedScheduleSources, ScheduleMatchStatus,
    ScheduleRecorder, ScheduleRecordingOutcome, ScheduleRuntimeConfig, ScheduleSourceResolver,
    ScheduleStartRequest, SportsRecordingScheduleManager, SportsScheduleEvent,
    SCHEDULE_FINISHED_GRACE_SECS, SCHEDULE_HARD_CAP_SECS, SCHEDULE_RETRY_BASE_SECS,
    SCHEDULE_RETRY_WINDOW_SECS,
};
use super::time;
use crate::source_registry::SportsSourcePlan;

static TEST_DIR_COUNTER: AtomicUsize = AtomicUsize::new(0);

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let n = TEST_DIR_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "drplay-sports-schedule-test-{}-{}",
            std::process::id(),
            n
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test dir");
        Self(dir)
    }

    fn path(&self) -> &PathBuf {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone, Default)]
struct MockRecorderState {
    active: HashMap<String, String>,
    outcomes: HashMap<String, ScheduleRecordingOutcome>,
    started: Vec<ScheduleStartRequest>,
    stopped: Vec<String>,
    start_error: Option<String>,
    counter: u32,
}

struct MockRecorder {
    state: Arc<Mutex<MockRecorderState>>,
}

impl MockRecorder {
    fn new() -> (Self, Arc<Mutex<MockRecorderState>>) {
        let state = Arc::new(Mutex::new(MockRecorderState::default()));
        (
            Self {
                state: Arc::clone(&state),
            },
            state,
        )
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, MockRecorderState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn simulate_fail(&self, match_id: &str, code: &str, detail: &str) {
        let mut state = self.lock();
        let Some(recording_id) = state.active.remove(match_id) else {
            panic!("no active recording for {match_id}");
        };
        state.outcomes.insert(
            recording_id,
            ScheduleRecordingOutcome::Failed {
                code: code.to_string(),
                detail: detail.to_string(),
            },
        );
    }
}

impl ScheduleRecorder for MockRecorder {
    fn active_recording_id(&self, match_id: &str) -> Option<String> {
        self.lock().active.get(match_id).cloned()
    }

    fn start<'a>(
        &'a self,
        request: ScheduleStartRequest,
    ) -> Pin<Box<dyn Future<Output = Result<SportsRecordingInfo, String>> + Send + 'a>> {
        Box::pin(async move {
            let mut state = self.lock();
            if let Some(error) = state.start_error.clone() {
                return Err(error);
            }
            let picked = super::recording::pick_start_source(&request.sources, None)?;
            state.counter += 1;
            let recording_id = format!("rec_{}", state.counter);
            state.started.push(request.clone());
            state
                .active
                .insert(request.match_id.clone(), recording_id.clone());
            Ok(SportsRecordingInfo {
                recording_id,
                match_id: request.match_id,
                match_name: request.match_name,
                source_id: picked.source_id,
                source_name: picked.name,
                language: picked.language,
                elapsed_ms: 0,
                size: 0,
                status: RecordingStatus::Recording,
                disk_low: false,
            })
        })
    }

    fn stop(&self, recording_id: &str) -> Result<(), String> {
        let mut state = self.lock();
        state.stopped.push(recording_id.to_string());
        let match_id = state
            .active
            .iter()
            .find(|(_, active_id)| active_id.as_str() == recording_id)
            .map(|(match_id, _)| match_id.clone());
        if let Some(match_id) = match_id {
            state.active.remove(&match_id);
            state.outcomes.insert(
                recording_id.to_string(),
                ScheduleRecordingOutcome::Stopped {
                    path: format!("C:/recordings/{match_id}.ts"),
                    reason: "stopRequested".to_string(),
                    size: 42,
                },
            );
        }
        Ok(())
    }

    fn take_outcome(&self, recording_id: &str) -> Option<ScheduleRecordingOutcome> {
        self.lock().outcomes.remove(recording_id)
    }
}

#[derive(Default)]
struct MockSources {
    results: Arc<Mutex<VecDeque<Result<ResolvedScheduleSources, String>>>>,
    calls: Arc<AtomicUsize>,
}

impl MockSources {
    fn push_ok(&self, sources: Vec<RecordingSource>) {
        self.results
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_back(Ok(ResolvedScheduleSources {
                derived_name: "Man Utd vs Arsenal".to_string(),
                sources,
            }));
    }

    fn push_err(&self, error: &str) {
        self.results
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_back(Err(error.to_string()));
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

struct MockSourceResolver {
    mock: Arc<MockSources>,
}

impl ScheduleSourceResolver for MockSourceResolver {
    fn resolve<'a>(
        &'a self,
        _schedule: &'a RecordingSchedule,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedScheduleSources, String>> + Send + 'a>> {
        Box::pin(async move {
            self.mock.calls.fetch_add(1, Ordering::SeqCst);
            self.mock
                .results
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .pop_front()
                .unwrap_or_else(|| Err("source_unavailable [schedule] no queued source".to_string()))
        })
    }
}

struct MockStatus {
    value: Arc<Mutex<Option<String>>>,
    calls: Arc<AtomicUsize>,
}

impl MockStatus {
    fn new() -> Self {
        Self {
            value: Arc::new(Mutex::new(None)),
            calls: Arc::new(AtomicUsize::new(0)),
        }
    }

    fn set(&self, value: Option<&str>) {
        *self
            .value
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = value.map(str::to_string);
    }
}

impl ScheduleMatchStatus for MockStatus {
    fn status<'a>(
        &'a self,
        _match_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.value
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        })
    }
}

type EventLog = Arc<Mutex<Vec<SportsScheduleEvent>>>;

fn event_sink() -> (
    Arc<dyn Fn(SportsScheduleEvent) + Send + Sync>,
    EventLog,
) {
    let events: EventLog = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let callback: Arc<dyn Fn(SportsScheduleEvent) + Send + Sync> = Arc::new(move |event| {
        sink.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(event);
    });
    (callback, events)
}

fn events_snapshot(events: &EventLog) -> Vec<SportsScheduleEvent> {
    events
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

fn source(id: &str, name: &str, language: Option<&str>, quality: &str) -> RecordingSource {
    RecordingSource {
        source_id: id.to_string(),
        internal_id: format!("internal:{id}"),
        name: name.to_string(),
        language: language.map(str::to_string),
        health: Some("green".to_string()),
        quality_hint: Some(quality.to_string()),
        plan: SportsSourcePlan::Hls {
            url: format!("http://127.0.0.1/{id}.m3u8"),
            referer: None,
        },
    }
}

struct Harness {
    _dir: TestDir,
    now: Arc<Mutex<i64>>,
    recorder: MockRecorder,
    recorder_state: Arc<Mutex<MockRecorderState>>,
    resolver: Arc<MockSources>,
    status: MockStatus,
    events: EventLog,
    manager: Arc<SportsRecordingScheduleManager>,
    path: PathBuf,
}

impl Harness {
    fn new(now_epoch: i64) -> Self {
        let dir = TestDir::new();
        let path = dir.path().join("schedules.json");
        let now = Arc::new(Mutex::new(now_epoch));
        let config = Self::config_for(&path, &now);
        Self::build(dir, path, now, config)
    }

    fn config_for(path: &PathBuf, now: &Arc<Mutex<i64>>) -> ScheduleRuntimeConfig {
        let now = Arc::clone(now);
        let mut config = ScheduleRuntimeConfig::production(Some(path.clone()));
        config.clock = Arc::new(move || {
            *now.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        });
        config.status_poll_secs = 0;
        config
    }

    fn build(
        dir: TestDir,
        path: PathBuf,
        now: Arc<Mutex<i64>>,
        config: ScheduleRuntimeConfig,
    ) -> Self {
        let (recorder, recorder_state) = MockRecorder::new();
        let resolver = Arc::new(MockSources::default());
        let status = MockStatus::new();
        let (sink, events) = event_sink();
        let manager = SportsRecordingScheduleManager::new(
            config.clone(),
            Arc::new(MockRecorder {
                state: Arc::clone(&recorder_state),
            }),
            Arc::new(MockSourceResolver {
                mock: Arc::clone(&resolver),
            }),
            Arc::new(MockStatus {
                value: Arc::clone(&status.value),
                calls: Arc::clone(&status.calls),
            }),
            sink,
        );
        let _ = config;
        Self {
            _dir: dir,
            now,
            recorder,
            recorder_state,
            resolver,
            status,
            events,
            manager,
            path,
        }
    }

    fn set_now(&self, epoch: i64) {
        *self
            .now
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = epoch;
    }

    fn reload(&self) -> Arc<SportsRecordingScheduleManager> {
        let config = Self::config_for(&self.path, &self.now);
        let (sink, _events) = event_sink();
        let resolver = Arc::new(MockSources::default());
        let status = MockStatus::new();
        SportsRecordingScheduleManager::new(
            config,
            Arc::new(MockRecorder {
                state: Arc::new(Mutex::new(MockRecorderState::default())),
            }),
            Arc::new(MockSourceResolver {
                mock: resolver,
            }),
            Arc::new(MockStatus {
                value: Arc::clone(&status.value),
                calls: Arc::clone(&status.calls),
            }),
            sink,
        )
    }

    fn schedule(&self, match_id: &str, kickoff_epoch: i64) -> RecordingSchedule {
        self.manager
            .add_schedule(
                match_id,
                "Man Utd vs Arsenal",
                Some("Man Utd".to_string()),
                Some("Arsenal".to_string()),
                Some("Premier League".to_string()),
                Some("epl".to_string()),
                &time::format_iso_utc(kickoff_epoch),
            )
            .expect("add schedule")
    }

    fn find(&self, match_id: &str) -> Option<RecordingSchedule> {
        self.manager
            .list()
            .into_iter()
            .find(|schedule| schedule.match_id == match_id)
    }
}

// ---------------------------------------------------------------------------
// Persistence, idempotent add/cancel, validation
// ---------------------------------------------------------------------------

#[test]
fn add_persists_and_reloads_across_restart_and_duplicate_updates_in_place() {
    let harness = Harness::new(1_000_000);
    let kickoff = 1_000_600;
    let first = harness.schedule("m1", kickoff);
    assert_eq!(first.status, RecordingScheduleStatus::Scheduled);
    assert_eq!(first.match_name, "Man Utd vs Arsenal");
    assert_eq!(first.home_team.as_deref(), Some("Man Utd"));
    assert_eq!(first.league_name.as_deref(), Some("Premier League"));
    assert_eq!(first.kickoff_epoch, kickoff);
    assert_eq!(first.kickoff_utc, time::format_iso_utc(kickoff));

    // Idempotent update: same match updates metadata, never duplicates.
    let updated = harness
        .manager
        .add_schedule(
            "m1",
            "Man Utd vs Arsenal FC",
            Some("Man Utd".to_string()),
            Some("Arsenal".to_string()),
            Some("Premier League".to_string()),
            Some("epl".to_string()),
            &time::format_iso_utc(kickoff),
        )
        .expect("update schedule");
    assert_eq!(updated.match_name, "Man Utd vs Arsenal FC");
    assert_eq!(updated.created_at_epoch, first.created_at_epoch);
    assert_eq!(harness.manager.list().len(), 1);
    assert!(harness.path.is_file());

    harness.schedule("m2", kickoff + 3600);
    assert_eq!(harness.manager.list().len(), 2);
    harness.manager.cancel("m2").expect("cancel m2");
    harness.manager.cancel("m2").expect("cancel idempotent");
    assert_eq!(harness.manager.list().len(), 1);

    // A fresh manager for the same app data loads the persisted schedule.
    let reloaded = harness.reload();
    let list = reloaded.list();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].match_id, "m1");
    assert_eq!(list[0].match_name, "Man Utd vs Arsenal FC");
    assert_eq!(list[0].status, RecordingScheduleStatus::Scheduled);
    assert_eq!(list[0].league_key.as_deref(), Some("epl"));
}

#[test]
fn add_rejects_invalid_or_long_past_kickoff() {
    let harness = Harness::new(1_000_000);
    assert!(harness
        .manager
        .add_schedule("  ", "A vs B", None, None, None, None, "2027-01-02T19:30:00Z")
        .unwrap_err()
        .contains("invalid_input"));
    assert!(harness
        .manager
        .add_schedule("m1", "A vs B", None, None, None, None, "not-a-date")
        .unwrap_err()
        .contains("invalid_input"));
    let past = time::format_iso_utc(1_000_000 - SCHEDULE_RETRY_WINDOW_SECS - 10);
    assert!(harness
        .manager
        .add_schedule("m1", "A vs B", None, None, None, None, &past)
        .unwrap_err()
        .contains("invalid_input"));
    assert!(harness.manager.list().is_empty());
}

// ---------------------------------------------------------------------------
// Kickoff trigger + source choice
// ---------------------------------------------------------------------------

#[test]
fn pick_start_source_prefers_quality_then_vn_blv_tie_break() {
    // Equal quality: VN-BLV wins before name/id tie-break.
    let tie = super::recording::pick_start_source(
        &[
            source("en", "Alpha EN", Some("en"), "FHD"),
            source("vi", "Zulu VN", Some("vi"), "1080p"),
        ],
        None,
    )
    .expect("pick tie");
    assert_eq!(tie.source_id, "vi");

    // Higher quality wins regardless of commentary language.
    let higher = super::recording::pick_start_source(
        &[
            source("vi720", "VN 720", Some("vi"), "720p"),
            source("en1080", "EN 1080", Some("en"), "1080p"),
        ],
        None,
    )
    .expect("pick higher");
    assert_eq!(higher.source_id, "en1080");
}

#[tokio::test]
async fn scheduler_waits_for_kickoff_then_starts_best_source_and_emits_event() {
    let kickoff = 1_000_000;
    let harness = Harness::new(kickoff - 5);
    harness.schedule("m1", kickoff);
    harness.resolver.push_ok(vec![
        source("vi720", "VN 720", Some("vi"), "720p"),
        source("en1080", "EN 1080", Some("en"), "1080p"),
        source("vi1080", "VN 1080", Some("vi"), "1080p"),
    ]);

    harness.manager.tick().await;
    assert_eq!(harness.resolver.calls(), 0);
    assert_eq!(
        harness.find("m1").expect("schedule").status,
        RecordingScheduleStatus::Scheduled
    );

    harness.set_now(kickoff);
    harness.manager.tick().await;
    let schedule = harness.find("m1").expect("schedule");
    assert_eq!(schedule.status, RecordingScheduleStatus::Recording);
    assert_eq!(schedule.started_at_epoch, Some(kickoff));
    assert_eq!(schedule.recording_id.as_deref(), Some("rec_1"));
    assert_eq!(harness.resolver.calls(), 1);

    let state = harness
        .recorder_state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    assert_eq!(state.started.len(), 1);
    assert_eq!(state.started[0].match_id, "m1");
    assert_eq!(state.started[0].match_name, "Man Utd vs Arsenal");
    assert_eq!(state.started[0].sources.len(), 3);
    assert_eq!(state.started[0].meta.kickoff_epoch, Some(kickoff));
    assert_eq!(state.started[0].meta.home_team.as_deref(), Some("Man Utd"));
    assert_eq!(state.started[0].meta.league_name.as_deref(), Some("Premier League"));
    assert_eq!(state.active.get("m1").map(String::as_str), Some("rec_1"));
    drop(state);
    assert!(matches!(
        events_snapshot(&harness.events).as_slice(),
        [SportsScheduleEvent::Started {
            schedule: RecordingSchedule {
                status: RecordingScheduleStatus::Recording,
                ..
            },
            recording_id,
        }] if recording_id == "rec_1"
    ));
}

// ---------------------------------------------------------------------------
// Retry/backoff bounded + missed
// ---------------------------------------------------------------------------

#[tokio::test]
async fn retries_with_bounded_backoff_and_marks_missed_after_window() {
    let kickoff = 2_000_000;
    let harness = Harness::new(kickoff);
    // Short window to keep the timeline compact: base 30s, max 60s.
    let mut config = Harness::config_for(&harness.path, &harness.now);
    config.retry_base_secs = SCHEDULE_RETRY_BASE_SECS;
    config.retry_max_secs = 60;
    config.retry_window_secs = 100;
    let (recorder, recorder_state) = MockRecorder::new();
    drop(recorder);
    let resolver = Arc::new(MockSources::default());
    for _ in 0..20 {
        resolver.push_err("source_unavailable [schedule] no live source");
    }
    let status = MockStatus::new();
    let events: EventLog = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = Arc::clone(&events);
        Arc::new(move |event: SportsScheduleEvent| {
            events
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(event);
        }) as Arc<dyn Fn(SportsScheduleEvent) + Send + Sync>
    };
    let manager = SportsRecordingScheduleManager::new(
        config,
        Arc::new(MockRecorder {
            state: Arc::clone(&recorder_state),
        }),
        Arc::new(MockSourceResolver {
            mock: Arc::clone(&resolver),
        }),
        Arc::new(MockStatus {
            value: Arc::clone(&status.value),
            calls: Arc::clone(&status.calls),
        }),
        sink,
    );
    manager
        .add_schedule(
            "m1",
            "Man Utd vs Arsenal",
            Some("Man Utd".to_string()),
            Some("Arsenal".to_string()),
            Some("Premier League".to_string()),
            None,
            &time::format_iso_utc(kickoff),
        )
        .expect("add schedule");

    manager.tick().await;
    assert_eq!(resolver.calls(), 1);
    assert_eq!(
        manager.list()[0].status,
        RecordingScheduleStatus::Scheduled
    );
    assert_eq!(manager.list()[0].error_code.as_deref(), Some("resolve_failed"));

    // Before backoff elapses: no new attempt.
    *harness.now.lock().unwrap() = kickoff + 29;
    manager.tick().await;
    assert_eq!(resolver.calls(), 1);

    // 30s backoff -> attempt 2.
    *harness.now.lock().unwrap() = kickoff + 30;
    manager.tick().await;
    assert_eq!(resolver.calls(), 2);

    // Attempt 2 delay is 60s -> attempt 3 at +90.
    *harness.now.lock().unwrap() = kickoff + 89;
    manager.tick().await;
    assert_eq!(resolver.calls(), 2);
    *harness.now.lock().unwrap() = kickoff + 90;
    manager.tick().await;
    assert_eq!(resolver.calls(), 3);

    // Past retry window: missed without unbounded spinning.
    *harness.now.lock().unwrap() = kickoff + 101;
    manager.tick().await;
    let schedule = manager.list()[0].clone();
    assert_eq!(schedule.status, RecordingScheduleStatus::Missed);
    assert_eq!(schedule.error_code.as_deref(), Some("no_source_window"));
    assert!(schedule.error_detail.as_deref().unwrap_or("").contains("retry window"));
    assert_eq!(schedule.finished_at_epoch, Some(kickoff + 101));
    assert!(matches!(
        events_snapshot(&events).last(),
        Some(SportsScheduleEvent::Failed {
            schedule: RecordingSchedule {
                status: RecordingScheduleStatus::Missed,
                ..
            },
            ..
        })
    ));
    let calls_after_missed = resolver.calls();
    *harness.now.lock().unwrap() = kickoff + 500;
    manager.tick().await;
    assert_eq!(resolver.calls(), calls_after_missed);
    assert_eq!(
        manager.list()[0].status,
        RecordingScheduleStatus::Missed
    );
}

#[tokio::test]
async fn retry_recovers_when_source_becomes_available() {
    let kickoff = 3_000_000;
    let harness = Harness::new(kickoff);
    harness.schedule("m1", kickoff);
    harness.resolver.push_err("source_unavailable [schedule] not live yet");
    harness.resolver.push_ok(vec![source(
        "vi",
        "VN FHD",
        Some("vi"),
        "FHD",
    )]);

    harness.manager.tick().await;
    assert_eq!(harness.resolver.calls(), 1);
    assert_eq!(
        harness.find("m1").expect("schedule").status,
        RecordingScheduleStatus::Scheduled
    );

    harness.set_now(kickoff + SCHEDULE_RETRY_BASE_SECS);
    harness.manager.tick().await;
    assert_eq!(harness.resolver.calls(), 2);
    assert_eq!(
        harness.find("m1").expect("schedule").status,
        RecordingScheduleStatus::Recording
    );
    assert_eq!(harness.find("m1").unwrap().recording_id.as_deref(), Some("rec_1"));
}

#[tokio::test]
async fn start_error_already_recording_skips_safely() {
    let kickoff = 3_500_000;
    let harness = Harness::new(kickoff);
    harness.schedule("m1", kickoff);
    harness.resolver.push_ok(vec![source("vi", "VN FHD", Some("vi"), "FHD")]);
    harness.recorder_state.lock().unwrap().start_error =
        Some("already_recording [recording] match is already recording (rec_9)".to_string());
    harness.manager.tick().await;
    let schedule = harness.find("m1").expect("schedule");
    assert_eq!(schedule.status, RecordingScheduleStatus::Completed);
    assert_eq!(schedule.note.as_deref(), Some("alreadyRecording"));
    assert!(matches!(
        events_snapshot(&harness.events).last(),
        Some(SportsScheduleEvent::Skipped { reason, .. }) if reason == "alreadyRecording"
    ));
}

// ---------------------------------------------------------------------------
// Stopping: finished + 10 minutes, hard cap 4 hours
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stops_ten_minutes_after_observed_finished() {
    let kickoff = 4_000_000;
    let harness = Harness::new(kickoff);
    harness.schedule("m1", kickoff);
    harness.resolver.push_ok(vec![source("vi", "VN FHD", Some("vi"), "FHD")]);
    harness.manager.tick().await;
    assert_eq!(
        harness.find("m1").unwrap().status,
        RecordingScheduleStatus::Recording
    );

    // Match reports finished at kickoff + 60.
    harness.set_now(kickoff + 60);
    harness.status.set(Some("finished"));
    harness.manager.tick().await;
    assert!(harness.recorder_state.lock().unwrap().stopped.is_empty());
    assert_eq!(
        harness.find("m1").unwrap().status,
        RecordingScheduleStatus::Recording
    );

    harness.set_now(kickoff + 60 + SCHEDULE_FINISHED_GRACE_SECS - 1);
    harness.manager.tick().await;
    assert!(harness.recorder_state.lock().unwrap().stopped.is_empty());

    harness.set_now(kickoff + 60 + SCHEDULE_FINISHED_GRACE_SECS);
    harness.manager.tick().await;
    assert_eq!(
        harness.recorder_state.lock().unwrap().stopped,
        vec!["rec_1".to_string()]
    );
    // Still draining until the manager reports the recording gone.
    assert_eq!(
        harness.find("m1").unwrap().status,
        RecordingScheduleStatus::Recording
    );

    harness.set_now(kickoff + 60 + SCHEDULE_FINISHED_GRACE_SECS + 1);
    harness.manager.tick().await;
    let schedule = harness.find("m1").expect("schedule");
    assert_eq!(schedule.status, RecordingScheduleStatus::Completed);
    assert_eq!(schedule.note.as_deref(), Some("matchFinished"));
    assert_eq!(schedule.finished_at_epoch, Some(kickoff + 60 + SCHEDULE_FINISHED_GRACE_SECS + 1));
    assert!(matches!(
        events_snapshot(&harness.events).last(),
        Some(SportsScheduleEvent::Stopped { path, size, reason, .. })
            if path == "C:/recordings/m1.ts" && *size == 42 && reason == "matchFinished"
    ));
    assert!(harness
        .recorder_state
        .lock()
        .unwrap()
        .active
        .is_empty());
}

#[tokio::test]
async fn stops_at_hard_four_hour_cap_without_finished_status() {
    let kickoff = 5_000_000;
    let harness = Harness::new(kickoff);
    harness.schedule("m1", kickoff);
    harness.resolver.push_ok(vec![source("vi", "VN FHD", Some("vi"), "FHD")]);
    harness.status.set(None);
    harness.manager.tick().await;

    harness.set_now(kickoff + SCHEDULE_HARD_CAP_SECS - 1);
    harness.manager.tick().await;
    assert!(harness.recorder_state.lock().unwrap().stopped.is_empty());

    harness.set_now(kickoff + SCHEDULE_HARD_CAP_SECS);
    harness.manager.tick().await;
    assert_eq!(
        harness.recorder_state.lock().unwrap().stopped,
        vec!["rec_1".to_string()]
    );

    harness.set_now(kickoff + SCHEDULE_HARD_CAP_SECS + 1);
    harness.manager.tick().await;
    let schedule = harness.find("m1").expect("schedule");
    assert_eq!(schedule.status, RecordingScheduleStatus::Completed);
    assert_eq!(schedule.note.as_deref(), Some("maxDuration"));
    assert!(matches!(
        events_snapshot(&harness.events).last(),
        Some(SportsScheduleEvent::Stopped { reason, .. }) if reason == "maxDuration"
    ));
}

// ---------------------------------------------------------------------------
// Manual recording race, failure outcome, cancel cleanup
// ---------------------------------------------------------------------------

#[tokio::test]
async fn manual_recording_already_active_skips_schedule_without_duplicate_start() {
    let kickoff = 6_000_000;
    let harness = Harness::new(kickoff);
    harness.schedule("m1", kickoff);
    harness
        .recorder_state
        .lock()
        .unwrap()
        .active
        .insert("m1".to_string(), "rec_manual".to_string());
    harness.resolver.push_ok(vec![source("vi", "VN FHD", Some("vi"), "FHD")]);

    harness.manager.tick().await;
    let schedule = harness.find("m1").expect("schedule");
    assert_eq!(schedule.status, RecordingScheduleStatus::Completed);
    assert_eq!(schedule.note.as_deref(), Some("alreadyRecording"));
    let state = harness.recorder_state.lock().unwrap();
    assert!(state.started.is_empty());
    assert!(state.stopped.is_empty());
    assert_eq!(state.active.get("m1").map(String::as_str), Some("rec_manual"));
    assert_eq!(harness.resolver.calls(), 0);
}

#[tokio::test]
async fn recording_failure_marks_schedule_failed_and_emits_event() {
    let kickoff = 7_000_000;
    let harness = Harness::new(kickoff);
    harness.schedule("m1", kickoff);
    harness.resolver.push_ok(vec![source("vi", "VN FHD", Some("vi"), "FHD")]);
    harness.manager.tick().await;
    harness.recorder.simulate_fail(
        "m1",
        "network",
        "upstream token expired http://secret.example/live?token=abc",
    );

    harness.set_now(kickoff + 5);
    harness.manager.tick().await;
    let schedule = harness.find("m1").expect("schedule");
    assert_eq!(schedule.status, RecordingScheduleStatus::Failed);
    assert_eq!(schedule.error_code.as_deref(), Some("network"));
    assert!(!schedule
        .error_detail
        .as_deref()
        .unwrap_or("")
        .contains("token=abc"));
    assert!(matches!(
        events_snapshot(&harness.events).last(),
        Some(SportsScheduleEvent::Failed { code, .. }) if code == "network"
    ));
}

#[tokio::test]
async fn cancel_stops_recording_and_cleans_up_runtime() {
    let kickoff = 8_000_000;
    let harness = Harness::new(kickoff);
    harness.schedule("m1", kickoff);
    harness.resolver.push_ok(vec![source("vi", "VN FHD", Some("vi"), "FHD")]);
    harness.manager.tick().await;
    assert_eq!(
        harness.find("m1").unwrap().status,
        RecordingScheduleStatus::Recording
    );

    harness.manager.cancel("m1").expect("cancel recording schedule");
    assert!(harness.find("m1").is_none());
    assert_eq!(
        harness.recorder_state.lock().unwrap().stopped,
        vec!["rec_1".to_string()]
    );
    assert!(matches!(
        events_snapshot(&harness.events).last(),
        Some(SportsScheduleEvent::Cancelled { schedule })
            if schedule.status == RecordingScheduleStatus::Cancelled
                && schedule.match_id == "m1"
    ));
    // Further ticks do nothing after cancel.
    harness.set_now(kickoff + 100);
    harness.manager.tick().await;
    assert!(harness.find("m1").is_none());
    assert_eq!(harness.resolver.calls(), 1);
}

// ---------------------------------------------------------------------------
// Restart behavior
// ---------------------------------------------------------------------------

#[tokio::test]
async fn restart_marks_interrupted_recording_failed_and_keeps_scheduled_ones() {
    let kickoff = 9_000_000;
    let harness = Harness::new(kickoff);
    harness.schedule("m-live", kickoff);
    harness.schedule("m-later", kickoff + 3600);
    harness.resolver.push_ok(vec![source("vi", "VN FHD", Some("vi"), "FHD")]);
    harness.manager.tick().await;
    assert_eq!(
        harness.find("m-live").unwrap().status,
        RecordingScheduleStatus::Recording
    );

    // Restart while m-live was recording: fresh process has no active
    // recording, so it is marked failed/interrupted. m-later stays scheduled.
    harness.set_now(kickoff + 10);
    let (sink, events) = event_sink();
    let config = Harness::config_for(&harness.path, &harness.now);
    let (recorder, recorder_state) = MockRecorder::new();
    drop(recorder);
    let resolver = Arc::new(MockSources::default());
    let status = MockStatus::new();
    let reloaded = SportsRecordingScheduleManager::new(
        config,
        Arc::new(MockRecorder {
            state: Arc::clone(&recorder_state),
        }),
        Arc::new(MockSourceResolver {
            mock: Arc::clone(&resolver),
        }),
        Arc::new(MockStatus {
            value: Arc::clone(&status.value),
            calls: Arc::clone(&status.calls),
        }),
        sink,
    );
    let list = reloaded.list();
    let live = list
        .iter()
        .find(|schedule| schedule.match_id == "m-live")
        .expect("m-live");
    assert_eq!(live.status, RecordingScheduleStatus::Failed);
    assert_eq!(live.error_code.as_deref(), Some("interrupted"));
    let later = list
        .iter()
        .find(|schedule| schedule.match_id == "m-later")
        .expect("m-later");
    assert_eq!(later.status, RecordingScheduleStatus::Scheduled);
    assert!(matches!(
        events_snapshot(&events).as_slice(),
        [SportsScheduleEvent::Failed { schedule, code, .. }]
            if schedule.match_id == "m-live" && code == "interrupted"
    ));

    // The persisted scheduled match still fires after kickoff once reloaded.
    harness.set_now(kickoff + 3600);
    let config = Harness::config_for(&harness.path, &harness.now);
    let (recorder2, recorder_state2) = MockRecorder::new();
    drop(recorder2);
    let resolver2 = Arc::new(MockSources::default());
    resolver2.push_ok(vec![source("vi", "VN FHD", Some("vi"), "FHD")]);
    let status2 = MockStatus::new();
    let (sink2, _) = event_sink();
    let reloaded2 = SportsRecordingScheduleManager::new(
        config,
        Arc::new(MockRecorder {
            state: Arc::clone(&recorder_state2),
        }),
        Arc::new(MockSourceResolver {
            mock: Arc::clone(&resolver2),
        }),
        Arc::new(MockStatus {
            value: Arc::clone(&status2.value),
            calls: Arc::clone(&status2.calls),
        }),
        sink2,
    );
    reloaded2.tick().await;
    assert_eq!(
        reloaded2
            .list()
            .iter()
            .find(|schedule| schedule.match_id == "m-later")
            .expect("m-later")
            .status,
        RecordingScheduleStatus::Recording
    );
    assert_eq!(resolver2.calls(), 1);
}

// Keep the recording module import referenced even if unused on some cfg.
#[allow(dead_code)]
fn _assert_types(_manager: &SportsRecordingManager, _duration: Duration) {}
