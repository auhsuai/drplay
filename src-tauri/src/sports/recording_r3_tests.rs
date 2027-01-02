//! Tests for Slice R3: official recording filenames, configurable recordings
//! directory with persistence, saved recordings scan/metadata/incomplete
//! handling, replayable local metadata and safe deletion.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::error::{ErrorCode, SportsError};
use super::recorder::{part_path_for, RecorderResolver, RecorderStopReason};
use super::recording::{
    RecordingMetaInput, RecordingRuntimeConfig, RecordingSource, RecordingStartRequest,
    SportsRecordingEvent, SportsRecordingManager,
};
use super::recordings_library::{
    build_recording_filename, format_recording_date, scan_recordings, RecordingsManifest,
};
use super::sources::ResolvedSportsPlan;
use super::time;
use crate::source_registry::SportsSourcePlan;

// ---------------------------------------------------------------------------
// Tiny local upstream (same shape as R2 recording_tests)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct MockRequest {
    path: String,
}

#[derive(Debug, Clone)]
struct MockReply {
    status: u16,
    body: Vec<u8>,
}

impl MockReply {
    fn ok(body: impl Into<Vec<u8>>) -> Self {
        Self {
            status: 200,
            body: body.into(),
        }
    }

    fn status(status: u16, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            body: body.into(),
        }
    }
}

type Handler = Arc<dyn Fn(&MockRequest) -> MockReply + Send + Sync>;

struct MockServer {
    port: u16,
}

impl MockServer {
    fn start(handler: Handler) -> Self {
        const WORKERS: usize = 4;
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").expect("mock server binds"));
        let port = server
            .server_addr()
            .to_ip()
            .expect("mock server address")
            .port();
        for _ in 0..WORKERS {
            let server = Arc::clone(&server);
            let handler = Arc::clone(&handler);
            std::thread::spawn(move || loop {
                let Ok(request) = server.recv() else { continue };
                let mock = MockRequest {
                    path: request.url().to_string(),
                };
                let reply = handler(&mock);
                let response =
                    tiny_http::Response::from_data(reply.body).with_status_code(reply.status);
                let _ = request.respond(response);
            });
        }
        Self { port }
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{}", self.port, path)
    }
}

static TEST_DIR_COUNTER: AtomicUsize = AtomicUsize::new(0);

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let n = TEST_DIR_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "drplay-sports-recording-r3-test-{}-{}",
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

fn playlist(seq: u64, uris: &[&str], endlist: bool) -> String {
    let mut text = format!(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:{seq}\n"
    );
    for uri in uris {
        text.push_str("#EXTINF:4.0,\n");
        text.push_str(uri);
        text.push('\n');
    }
    if endlist {
        text.push_str("#EXT-X-ENDLIST\n");
    }
    text
}

struct PassthroughResolver;

impl RecorderResolver for PassthroughResolver {
    fn resolve<'a>(
        &'a self,
        plan: &'a SportsSourcePlan,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedSportsPlan, SportsError>> + Send + 'a>> {
        let result = match plan {
            SportsSourcePlan::Hls { url, referer } => Ok(ResolvedSportsPlan {
                url: url.clone(),
                referer: referer.clone(),
            }),
            _ => Err(SportsError::new(
                ErrorCode::ProviderFailed,
                "recording_r3_test",
                "unsupported test plan",
            )),
        };
        Box::pin(async move { result })
    }
}

fn test_source(id: &str, name: &str, language: Option<&str>, url: String) -> RecordingSource {
    RecordingSource {
        source_id: id.to_string(),
        internal_id: format!("internal:{id}"),
        name: name.to_string(),
        language: language.map(str::to_string),
        health: Some("green".to_string()),
        quality_hint: Some("HD".to_string()),
        plan: SportsSourcePlan::Hls { url, referer: None },
    }
}

fn test_config(dir: &TestDir, free_bytes: Option<u64>) -> RecordingRuntimeConfig {
    let state_dir = dir.path().join(".state");
    let mut config = RecordingRuntimeConfig::production(dir.path().clone());
    config.poll_interval = Duration::from_millis(5);
    config.headers_timeout = Duration::from_secs(3);
    config.body_idle_timeout = Duration::from_secs(3);
    config.max_resolve_retries = 1;
    config.retry_base_delay = Duration::from_millis(1);
    config.progress_interval = Duration::from_millis(10);
    config.free_space = Arc::new(move |_| free_bytes);
    config.settings_path = Some(state_dir.join("settings.json"));
    config.manifest_path = Some(state_dir.join("manifest.json"));
    config
}

fn event_sink() -> (
    Arc<dyn Fn(SportsRecordingEvent) + Send + Sync>,
    Arc<Mutex<Vec<SportsRecordingEvent>>>,
) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let callback: Arc<dyn Fn(SportsRecordingEvent) + Send + Sync> = Arc::new(move |event| {
        sink.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(event);
    });
    (callback, events)
}

fn events_snapshot(events: &Arc<Mutex<Vec<SportsRecordingEvent>>>) -> Vec<SportsRecordingEvent> {
    events
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

async fn wait_for_event<F>(events: &Arc<Mutex<Vec<SportsRecordingEvent>>>, matches: F)
where
    F: Fn(&SportsRecordingEvent) -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if events_snapshot(events).iter().any(&matches) {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected recording event never arrived; got {:?}",
            events_snapshot(events)
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn wait_until_empty(manager: &SportsRecordingManager) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if manager.list().is_empty() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "recording did not finish; list={:?}",
            manager.list()
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn match_meta() -> RecordingMetaInput {
    RecordingMetaInput {
        kickoff_epoch: time::parse_iso_utc("2027-01-02T19:30:00Z"),
        home_team: Some("Man Utd".to_string()),
        away_team: Some("Arsenal".to_string()),
        league_name: Some("Premier League".to_string()),
        score_home: Some(2),
        score_away: Some(1),
    }
}

// ---------------------------------------------------------------------------
// Official filename format, sanitize, collision
// ---------------------------------------------------------------------------

#[test]
fn filename_follows_official_format_sanitizes_and_avoids_collisions() {
    let dir = TestDir::new();
    let d = dir.path();

    let epoch = time::parse_iso_utc("2027-01-02T19:30:00Z").expect("kickoff");
    assert_eq!(format_recording_date(epoch), "2027-01-02");

    let first = build_recording_filename(d, "2027-01-02", "Man Utd vs Arsenal", "VN-GaVang");
    assert_eq!(
        first.file_name().and_then(|v| v.to_str()),
        Some("2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts")
    );

    let vietnamese = build_recording_filename(d, "2027-01-02", "Việt Nam vs Thái Lan", "VN-GaVang");
    assert_eq!(
        vietnamese.file_name().and_then(|v| v.to_str()),
        Some("2027-01-02 Việt Nam vs Thái Lan - VN-GaVang.ts")
    );

    let bad = build_recording_filename(
        d,
        "2027-01-02",
        "Man: Utd? vs \"Arsenal\"... ",
        "VN:GaVang ",
    );
    let bad_name = bad.file_name().and_then(|v| v.to_str()).expect("name");
    assert!(!bad_name
        .chars()
        .any(|ch| matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')));
    assert!(!bad_name.contains("  "), "{bad_name}");
    assert!(bad_name.ends_with(".ts"), "{bad_name}");
    let stem = bad_name.trim_end_matches(".ts");
    assert!(
        !stem.ends_with('.') && !stem.ends_with(' '),
        "trailing dot/space kept: {bad_name:?}"
    );

    // Existing final or part file forces a deterministic ` (2)` suffix.
    std::fs::write(&first, b"existing").expect("write first");
    let second = build_recording_filename(d, "2027-01-02", "Man Utd vs Arsenal", "VN-GaVang");
    assert_eq!(
        second.file_name().and_then(|v| v.to_str()),
        Some("2027-01-02 Man Utd vs Arsenal - VN-GaVang (2).ts")
    );
    std::fs::write(part_path_for(&second), b"in progress").expect("write part");
    let third = build_recording_filename(d, "2027-01-02", "Man Utd vs Arsenal", "VN-GaVang");
    assert_eq!(
        third.file_name().and_then(|v| v.to_str()),
        Some("2027-01-02 Man Utd vs Arsenal - VN-GaVang (3).ts")
    );

    let long = build_recording_filename(d, "2027-01-02", &"A".repeat(400), &"B".repeat(200));
    let long_name = long
        .file_name()
        .and_then(|v| v.to_str())
        .expect("long name");
    assert!(
        long_name.chars().count() <= 165,
        "{}",
        long_name.chars().count()
    );
    assert!(long_name.ends_with(".ts"));
}

// ---------------------------------------------------------------------------
// Start/stop produces official filename + complete saved metadata
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stop_finalizes_official_name_and_updates_saved_metadata() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/live/entry.m3u8" => MockReply::ok(playlist(0, &["/seg/0"], false)),
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sink, events) = event_sink();
    let manager = SportsRecordingManager::new(
        test_config(&dir, Some(2_000_000_000)),
        Arc::new(PassthroughResolver),
        sink,
    );
    let info = manager
        .start_with_meta(
            RecordingStartRequest {
                match_id: "m1".to_string(),
                match_name: "Man Utd vs Arsenal".to_string(),
                sources: vec![test_source(
                    "ss_a",
                    "VN-GaVang",
                    Some("vi"),
                    server.url("/live/entry.m3u8"),
                )],
                preferred_source_id: None,
            },
            match_meta(),
        )
        .await
        .expect("start recording");

    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Progress { recordings } => recordings.iter().any(|item| {
            item.recording_id == info.recording_id && item.size >= 3 && item.elapsed_ms > 0
        }),
        _ => false,
    })
    .await;
    manager.stop(&info.recording_id).expect("stop");
    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Stopped { recording_id, .. } => recording_id == &info.recording_id,
        _ => false,
    })
    .await;
    wait_until_empty(&manager).await;

    let saved = manager.saved_list().expect("saved list");
    assert_eq!(saved.directory, dir.path().to_string_lossy());
    assert_eq!(saved.free_bytes, Some(2_000_000_000));
    assert_eq!(saved.recordings.len(), 1);
    let item = &saved.recordings[0];
    assert_eq!(
        item.file_name,
        "2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts"
    );
    assert_eq!(
        item.display_name,
        "2027-01-02 Man Utd vs Arsenal - VN-GaVang"
    );
    assert_eq!(item.match_name, "Man Utd vs Arsenal");
    assert_eq!(item.home_team.as_deref(), Some("Man Utd"));
    assert_eq!(item.away_team.as_deref(), Some("Arsenal"));
    assert_eq!(item.league_name.as_deref(), Some("Premier League"));
    assert_eq!(item.score_home, Some(2));
    assert_eq!(item.score_away, Some(1));
    assert_eq!(item.source_name.as_deref(), Some("VN-GaVang"));
    assert_eq!(item.language.as_deref(), Some("vi"));
    assert_eq!(item.date.as_deref(), Some("2027-01-02"));
    assert_eq!(item.year, Some(2027));
    assert_eq!(item.size_bytes, 3);
    assert!(!item.incomplete);
    assert!(item.duration_ms > 0, "duration_ms={}", item.duration_ms);
    assert_eq!(std::fs::read(&item.path).expect("read final"), b"AAA");
}

#[tokio::test]
async fn start_never_overwrites_existing_recording_and_uses_suffix() {
    let dir = TestDir::new();
    let existing = dir
        .path()
        .join("2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts");
    std::fs::write(&existing, b"OLD").expect("existing recording");
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/live/entry.m3u8" => MockReply::ok(playlist(0, &["/seg/0"], true)),
        "/seg/0" => MockReply::ok(b"NEW".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sink, events) = event_sink();
    let manager =
        SportsRecordingManager::new(test_config(&dir, None), Arc::new(PassthroughResolver), sink);
    manager
        .start_with_meta(
            RecordingStartRequest {
                match_id: "m1".to_string(),
                match_name: "Man Utd vs Arsenal".to_string(),
                sources: vec![test_source(
                    "ss_a",
                    "VN-GaVang",
                    Some("vi"),
                    server.url("/live/entry.m3u8"),
                )],
                preferred_source_id: None,
            },
            match_meta(),
        )
        .await
        .expect("start");
    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Stopped { reason, .. } => *reason == RecorderStopReason::EndOfStream,
        _ => false,
    })
    .await;
    wait_until_empty(&manager).await;

    assert_eq!(std::fs::read(&existing).expect("old still there"), b"OLD");
    let collision = dir
        .path()
        .join("2027-01-02 Man Utd vs Arsenal - VN-GaVang (2).ts");
    assert_eq!(std::fs::read(&collision).expect("new file"), b"NEW");
    let saved = manager.saved_list().expect("list");
    assert_eq!(saved.recordings.len(), 2);
}

#[tokio::test]
async fn failed_recording_keeps_part_and_scan_reports_incomplete_with_metadata() {
    let dir = TestDir::new();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_h = Arc::clone(&hits);
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/live/entry.m3u8" => {
            if hits_h.fetch_add(1, Ordering::SeqCst) == 0 {
                MockReply::ok(playlist(0, &["/seg/0"], false))
            } else {
                MockReply::status(403, "expired")
            }
        }
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sink, events) = event_sink();
    let manager =
        SportsRecordingManager::new(test_config(&dir, None), Arc::new(PassthroughResolver), sink);
    let info = manager
        .start_with_meta(
            RecordingStartRequest {
                match_id: "m-dead".to_string(),
                match_name: "Man Utd vs Arsenal".to_string(),
                sources: vec![test_source(
                    "ss_a",
                    "VN-GaVang",
                    Some("vi"),
                    server.url("/live/entry.m3u8"),
                )],
                preferred_source_id: None,
            },
            match_meta(),
        )
        .await
        .expect("start");
    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Failed { recording_id, .. } => recording_id == &info.recording_id,
        _ => false,
    })
    .await;
    wait_until_empty(&manager).await;

    let saved = manager.saved_list().expect("saved list");
    assert_eq!(saved.recordings.len(), 1);
    let item = &saved.recordings[0];
    assert!(item.incomplete, "failed .part must be incomplete");
    assert_eq!(
        item.file_name,
        "2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts.part"
    );
    assert!(item.path.ends_with(".ts.part"));
    assert_eq!(item.size_bytes, 3);
    assert_eq!(item.match_name, "Man Utd vs Arsenal");
    assert_eq!(item.source_name.as_deref(), Some("VN-GaVang"));
    assert_eq!(item.language.as_deref(), Some("vi"));
    assert_eq!(item.date.as_deref(), Some("2027-01-02"));
    assert!(item.duration_ms > 0, "duration_ms={}", item.duration_ms);
}

// ---------------------------------------------------------------------------
// Scan derives metadata from filename + size when manifest is missing
// ---------------------------------------------------------------------------

#[test]
fn scan_lists_ts_and_part_derives_metadata_and_ignores_other_files() {
    let dir = TestDir::new();
    let complete = dir
        .path()
        .join("2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts");
    let partial = dir
        .path()
        .join("2026-12-25 Việt Nam vs Thái Lan - EN-Sky.ts.part");
    std::fs::write(&complete, b"complete-bytes").expect("write complete");
    std::fs::write(&partial, b"partial-bytes").expect("write partial");
    std::fs::write(dir.path().join("notes.txt"), b"ignore").expect("write notes");
    std::fs::create_dir_all(dir.path().join("nested")).expect("nested dir");
    std::fs::create_dir_all(dir.path().join("fake.ts")).expect("fake ts dir");

    let manifest = RecordingsManifest::default();
    let free_space: super::recorder::FreeSpaceFn = Arc::new(|_| Some(777));
    let recordings = scan_recordings(dir.path(), &manifest, &free_space).expect("scan recordings");
    assert_eq!(recordings.len(), 2, "{recordings:?}");

    let first = recordings
        .iter()
        .find(|item| item.file_name.ends_with("VN-GaVang.ts"))
        .expect("complete item");
    assert_eq!(
        first.display_name,
        "2027-01-02 Man Utd vs Arsenal - VN-GaVang"
    );
    assert_eq!(first.match_name, "Man Utd vs Arsenal");
    assert_eq!(first.home_team.as_deref(), Some("Man Utd"));
    assert_eq!(first.away_team.as_deref(), Some("Arsenal"));
    assert_eq!(first.source_name.as_deref(), Some("VN-GaVang"));
    assert_eq!(first.date.as_deref(), Some("2027-01-02"));
    assert_eq!(first.year, Some(2027));
    assert_eq!(first.size_bytes, 14);
    assert!(!first.incomplete);
    assert!(first.duration_ms > 0, "estimated duration");

    let second = recordings
        .iter()
        .find(|item| item.file_name.ends_with(".ts.part"))
        .expect("partial item");
    assert_eq!(
        second.display_name,
        "2026-12-25 Việt Nam vs Thái Lan - EN-Sky"
    );
    assert_eq!(second.match_name, "Việt Nam vs Thái Lan");
    assert_eq!(second.home_team.as_deref(), Some("Việt Nam"));
    assert_eq!(second.away_team.as_deref(), Some("Thái Lan"));
    assert_eq!(second.source_name.as_deref(), Some("EN-Sky"));
    assert_eq!(second.date.as_deref(), Some("2026-12-25"));
    assert_eq!(second.year, Some(2026));
    assert!(second.incomplete);
    assert!(second.duration_ms > 0);
}

// ---------------------------------------------------------------------------
// Configurable recordings directory persisted + validation + old files kept
// ---------------------------------------------------------------------------

#[tokio::test]
async fn recordings_directory_change_persists_validates_and_keeps_old_files() {
    let dir = TestDir::new();
    let state_dir = dir.path().join(".state");
    let old_dir = dir.path().join("old-recordings");
    let new_dir = dir.path().join("new-recordings");
    std::fs::create_dir_all(&old_dir).expect("old dir");
    let old_file = old_dir.join("2027-01-01 Old Match - VN-A.ts");
    std::fs::write(&old_file, b"OLD").expect("old file");

    let config = test_config(&dir, Some(500));
    let (sink, _) = event_sink();
    // Point initial base dir at old_dir but keep settings in .state.
    let mut config = config;
    config.base_dir = old_dir.clone();
    let manager = SportsRecordingManager::new(config, Arc::new(PassthroughResolver), sink);

    let initial = manager.settings().expect("initial settings");
    assert_eq!(initial.recordings_dir, old_dir.to_string_lossy());
    assert_eq!(initial.free_bytes, Some(500));

    let updated = manager
        .set_directory(&new_dir.to_string_lossy())
        .await
        .expect("set new dir");
    assert_eq!(updated.recordings_dir, new_dir.to_string_lossy());
    assert!(new_dir.is_dir(), "new directory must be created");
    assert!(old_file.is_file(), "old recording must be kept");
    assert!(state_dir.join("settings.json").is_file());

    // A fresh manager for the same app data loads the persisted directory.
    let mut reload_config = test_config(&dir, Some(500));
    reload_config.base_dir = old_dir.clone();
    let (sink2, _) = event_sink();
    let reloaded = SportsRecordingManager::new(reload_config, Arc::new(PassthroughResolver), sink2);
    assert_eq!(
        reloaded.settings().expect("reloaded").recordings_dir,
        new_dir.to_string_lossy()
    );

    // A path that is a regular file is rejected and the active dir is unchanged.
    let invalid_file = dir.path().join("not-a-dir");
    std::fs::write(&invalid_file, b"file").expect("write file");
    let err = manager
        .set_directory(&invalid_file.to_string_lossy())
        .await
        .expect_err("file path rejected");
    assert!(err.contains("invalid_input"), "{err}");
    assert_eq!(
        manager.settings().expect("still new").recordings_dir,
        new_dir.to_string_lossy()
    );

    let empty = manager
        .set_directory("   ")
        .await
        .expect_err("empty rejected");
    assert!(empty.contains("invalid_input"), "{empty}");
}

// ---------------------------------------------------------------------------
// Delete only inside the configured recordings directory
// ---------------------------------------------------------------------------

#[tokio::test]
async fn delete_removes_only_files_inside_recordings_directory() {
    let dir = TestDir::new();
    let outside_dir = TestDir::new();
    let inside = dir
        .path()
        .join("2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts");
    let outside = outside_dir.path().join("keep.ts");
    std::fs::write(&inside, b"AAA").expect("inside");
    std::fs::write(&outside, b"KEEP").expect("outside");
    std::fs::write(dir.path().join("notes.txt"), b"note").expect("notes");

    let (sink, _) = event_sink();
    let manager =
        SportsRecordingManager::new(test_config(&dir, None), Arc::new(PassthroughResolver), sink);

    manager
        .delete_saved(&inside.to_string_lossy())
        .expect("delete inside");
    assert!(!inside.exists());
    assert!(outside.exists());

    let outside_err = manager
        .delete_saved(&outside.to_string_lossy())
        .expect_err("outside rejected");
    assert!(outside_err.contains("invalid_input"), "{outside_err}");
    assert!(outside.exists());

    let traversal = dir.path().join("..").join("escape.ts");
    let traversal_err = manager
        .delete_saved(&traversal.to_string_lossy())
        .expect_err("traversal rejected");
    assert!(traversal_err.contains("invalid_input"), "{traversal_err}");

    let non_audio = dir.path().join("notes.txt");
    let non_audio_err = manager
        .delete_saved(&non_audio.to_string_lossy())
        .expect_err("non ts rejected");
    assert!(non_audio_err.contains("invalid_input"), "{non_audio_err}");
    assert!(non_audio.exists());
}

#[tokio::test]
async fn delete_rejects_active_recording_file() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/live/entry.m3u8" => MockReply::ok(playlist(0, &["/seg/0"], false)),
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sink, events) = event_sink();
    let manager =
        SportsRecordingManager::new(test_config(&dir, None), Arc::new(PassthroughResolver), sink);
    let info = manager
        .start_with_meta(
            RecordingStartRequest {
                match_id: "m-active".to_string(),
                match_name: "Man Utd vs Arsenal".to_string(),
                sources: vec![test_source(
                    "ss_a",
                    "VN-GaVang",
                    Some("vi"),
                    server.url("/live/entry.m3u8"),
                )],
                preferred_source_id: None,
            },
            match_meta(),
        )
        .await
        .expect("start");
    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Progress { recordings } => recordings
            .iter()
            .any(|item| item.recording_id == info.recording_id && item.size >= 3),
        _ => false,
    })
    .await;

    let active_final = dir
        .path()
        .join("2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts");
    let err = manager
        .delete_saved(&active_final.to_string_lossy())
        .expect_err("active file rejected");
    assert!(err.contains("conflict"), "{err}");
    manager.stop(&info.recording_id).ok();
    wait_until_empty(&manager).await;
}
