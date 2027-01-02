//! Integration tests for Slice R2: independent live sports recording sessions,
//! auto source switching (same language first, fallback best green), sequence
//! reset on source change, disk guard events, and event redaction.

use std::collections::VecDeque;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::error::{ErrorCode, SportsError};
use super::recorder::{RecorderResolver, RecorderStopReason};
use super::recording::{
    RecordingRuntimeConfig, RecordingSource, RecordingStartRequest, SportsRecordingEvent,
    SportsRecordingManager,
};
use super::sources::ResolvedSportsPlan;
use crate::source_registry::SportsSourcePlan;

// ---------------------------------------------------------------------------
// Tiny local upstream (playlist + segments)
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
    requests: Arc<Mutex<Vec<MockRequest>>>,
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
        let requests = Arc::new(Mutex::new(Vec::new()));
        for _ in 0..WORKERS {
            let server = Arc::clone(&server);
            let handler = Arc::clone(&handler);
            let requests = Arc::clone(&requests);
            std::thread::spawn(move || loop {
                let Ok(request) = server.recv() else { continue };
                let mock = MockRequest {
                    path: request.url().to_string(),
                };
                requests
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(mock.clone());
                let reply = handler(&mock);
                let response =
                    tiny_http::Response::from_data(reply.body).with_status_code(reply.status);
                let _ = request.respond(response);
            });
        }
        Self { port, requests }
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{}", self.port, path)
    }

    fn paths(&self) -> Vec<String> {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .map(|request| request.path.clone())
            .collect()
    }
}

static TEST_DIR_COUNTER: AtomicUsize = AtomicUsize::new(0);

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let n = TEST_DIR_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "drplay-sports-recording-test-{}-{}",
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
                "recording_test",
                "unsupported test plan",
            )),
        };
        Box::pin(async move { result })
    }
}

fn test_source(
    id: &str,
    name: &str,
    language: Option<&str>,
    health: Option<&str>,
    quality_hint: Option<&str>,
    url: String,
    referer: Option<&str>,
) -> RecordingSource {
    RecordingSource {
        source_id: id.to_string(),
        internal_id: format!("internal:{id}"),
        name: name.to_string(),
        language: language.map(str::to_string),
        health: health.map(str::to_string),
        quality_hint: quality_hint.map(str::to_string),
        plan: SportsSourcePlan::Hls {
            url,
            referer: referer.map(str::to_string),
        },
    }
}

fn test_config(
    dir: &TestDir,
    free_space: Option<Arc<dyn Fn(&std::path::Path) -> Option<u64> + Send + Sync>>,
) -> RecordingRuntimeConfig {
    let mut config = RecordingRuntimeConfig::production(dir.path().clone());
    config.poll_interval = Duration::from_millis(5);
    config.headers_timeout = Duration::from_secs(3);
    config.body_idle_timeout = Duration::from_secs(3);
    config.max_resolve_retries = 1;
    config.retry_base_delay = Duration::from_millis(1);
    config.progress_interval = Duration::from_millis(10);
    config.free_space = free_space.unwrap_or_else(|| Arc::new(|_| None));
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

fn part_and_final_files(dir: &TestDir) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut parts = Vec::new();
    let mut finals = Vec::new();
    for entry in std::fs::read_dir(dir.path()).expect("read dir") {
        let path = entry.expect("entry").path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if name.ends_with(".ts.part") {
            parts.push(path);
        } else if name.ends_with(".ts") {
            finals.push(path);
        }
    }
    (parts, finals)
}

// ---------------------------------------------------------------------------
// Session lifecycle / progress / stop
// ---------------------------------------------------------------------------

#[tokio::test]
async fn start_lists_progress_and_stop_finalizes_independent_session() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/live/entry.m3u8" => MockReply::ok(playlist(0, &["/seg/0"], false)),
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sink, events) = event_sink();
    let manager = SportsRecordingManager::new(
        test_config(&dir, None),
        Arc::new(PassthroughResolver),
        sink,
    );
    let info = manager
        .start(RecordingStartRequest {
            match_id: "m1".to_string(),
            match_name: "Man Utd vs Arsenal".to_string(),
            sources: vec![test_source(
                "ss_a",
                "VN-GaVang",
                Some("vi"),
                Some("green"),
                Some("HD"),
                server.url("/live/entry.m3u8"),
                None,
            )],
            preferred_source_id: None,
        })
        .await
        .expect("start recording");

    assert!(!info.recording_id.is_empty());
    assert_eq!(info.match_id, "m1");
    assert_eq!(info.match_name, "Man Utd vs Arsenal");
    assert_eq!(info.source_id, "ss_a");
    assert_eq!(info.source_name, "VN-GaVang");
    assert_eq!(info.language.as_deref(), Some("vi"));
    assert_eq!(info.status, super::recording::RecordingStatus::Recording);

    let duplicate = manager
        .start(RecordingStartRequest {
            match_id: "m1".to_string(),
            match_name: "Man Utd vs Arsenal".to_string(),
            sources: vec![test_source(
                "ss_a",
                "VN-GaVang",
                Some("vi"),
                Some("green"),
                Some("HD"),
                server.url("/live/entry.m3u8"),
                None,
            )],
            preferred_source_id: None,
        })
        .await
        .expect_err("same match must not start twice");
    assert!(duplicate.contains("already_recording"), "{duplicate}");

    let listed = manager.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].recording_id, info.recording_id);

    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Progress { recordings } => recordings.iter().any(|item| {
            item.recording_id == info.recording_id && item.size >= 3 && item.elapsed_ms > 0
        }),
        _ => false,
    })
    .await;

    manager
        .stop(&info.recording_id)
        .expect("stop request accepted");
    assert!(manager.stop("rec_missing").is_err());

    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Stopped {
            recording_id,
            reason,
            size,
            ..
        } => recording_id == &info.recording_id && *reason == RecorderStopReason::StopRequested && *size == 3,
        _ => false,
    })
    .await;
    wait_until_empty(&manager).await;

    let (parts, finals) = part_and_final_files(&dir);
    assert!(parts.is_empty(), "graceful stop leaves no .part");
    assert_eq!(finals.len(), 1);
    assert_eq!(std::fs::read(&finals[0]).unwrap(), b"AAA");

    // Events never expose upstream URLs/referers.
    let serialized = serde_json::to_string(&events_snapshot(&events)).unwrap();
    for secret in ["127.0.0.1", "/live/entry", "/seg/0", "http://"] {
        assert!(!serialized.contains(secret), "leaked {secret}: {serialized}");
    }
}

#[tokio::test]
async fn start_picks_best_green_source_by_quality_not_commentary_language() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/vi/entry.m3u8" => MockReply::ok(playlist(0, &["/vi/0"], false)),
        "/vi/0" => MockReply::ok(b"VI".to_vec()),
        "/en/entry.m3u8" => MockReply::ok(playlist(0, &["/en/0"], false)),
        "/en/0" => MockReply::ok(b"EN".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sink, _events) = event_sink();
    let manager = SportsRecordingManager::new(
        test_config(&dir, None),
        Arc::new(PassthroughResolver),
        sink,
    );
    let info = manager
        .start(RecordingStartRequest {
            match_id: "m-best".to_string(),
            match_name: "Best Source Match".to_string(),
            sources: vec![
                test_source(
                    "ss_vi_720",
                    "VN 720",
                    Some("vi"),
                    Some("green"),
                    Some("720p"),
                    server.url("/vi/entry.m3u8"),
                    None,
                ),
                test_source(
                    "ss_en_1080",
                    "EN 1080",
                    Some("en"),
                    Some("green"),
                    Some("1080p"),
                    server.url("/en/entry.m3u8"),
                    None,
                ),
                test_source(
                    "ss_orange",
                    "Orange 4K",
                    Some("vi"),
                    Some("orange"),
                    Some("4K"),
                    server.url("/orange/entry.m3u8"),
                    None,
                ),
            ],
            preferred_source_id: None,
        })
        .await
        .expect("start best green");
    assert_eq!(info.source_id, "ss_en_1080");
    assert_eq!(info.source_name, "EN 1080");
    manager.stop(&info.recording_id).ok();
    wait_until_empty(&manager).await;
}

// ---------------------------------------------------------------------------
// Auto switch: same language -> fallback best green -> sequence reset
// ---------------------------------------------------------------------------

#[tokio::test]
async fn auto_switch_prefers_same_language_then_falls_back_and_writes_new_source_segments() {
    let dir = TestDir::new();
    let a_hits = Arc::new(AtomicUsize::new(0));
    let b_hits = Arc::new(AtomicUsize::new(0));
    let a_h = Arc::clone(&a_hits);
    let b_h = Arc::clone(&b_hits);
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/a/entry.m3u8" => {
            if a_h.fetch_add(1, Ordering::SeqCst) == 0 {
                MockReply::ok(playlist(0, &["/a/0"], false))
            } else {
                MockReply::status(403, "token expired")
            }
        }
        "/a/0" => MockReply::ok(b"AAA".to_vec()),
        "/b/entry.m3u8" => {
            if b_h.fetch_add(1, Ordering::SeqCst) == 0 {
                MockReply::ok(playlist(0, &["/b/0"], false))
            } else {
                MockReply::status(403, "token expired")
            }
        }
        "/b/0" => MockReply::ok(b"BBB".to_vec()),
        "/c/entry.m3u8" => MockReply::ok(playlist(
            0,
            &["/c/0", "/c/1"],
            true,
        )),
        "/c/0" => MockReply::ok(b"CCC".to_vec()),
        "/c/1" => MockReply::ok(b"DDD".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sink, events) = event_sink();
    let manager = SportsRecordingManager::new(
        test_config(&dir, None),
        Arc::new(PassthroughResolver),
        sink,
    );
    let info = manager
        .start(RecordingStartRequest {
            match_id: "m-switch".to_string(),
            match_name: "Switch Match".to_string(),
            sources: vec![
                test_source(
                    "ss_a",
                    "VN A",
                    Some("vi"),
                    Some("green"),
                    Some("720p"),
                    server.url("/a/entry.m3u8"),
                    None,
                ),
                test_source(
                    "ss_b",
                    "VN B",
                    Some("vi"),
                    Some("green"),
                    Some("480p"),
                    server.url("/b/entry.m3u8"),
                    None,
                ),
                test_source(
                    "ss_c",
                    "EN C",
                    Some("en"),
                    Some("green"),
                    Some("1080p"),
                    server.url("/c/entry.m3u8"),
                    None,
                ),
                test_source(
                    "ss_red",
                    "EN Red",
                    Some("en"),
                    Some("red"),
                    Some("1080p"),
                    server.url("/red/entry.m3u8"),
                    None,
                ),
            ],
            preferred_source_id: Some("ss_a".to_string()),
        })
        .await
        .expect("start chosen source");
    assert_eq!(info.source_id, "ss_a");

    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Stopped { reason, size, .. } => {
            *reason == RecorderStopReason::EndOfStream && *size == 12
        }
        _ => false,
    })
    .await;
    wait_until_empty(&manager).await;

    let events = events_snapshot(&events);
    let switches: Vec<(String, String, String, Option<String>)> = events
        .iter()
        .filter_map(|event| match event {
            SportsRecordingEvent::Switched {
                from_source_name,
                to_source_name,
                source_id,
                language,
                ..
            } => Some((
                from_source_name.clone(),
                to_source_name.clone(),
                source_id.clone(),
                language.clone(),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        switches,
        vec![
            (
                "VN A".to_string(),
                "VN B".to_string(),
                "ss_b".to_string(),
                Some("vi".to_string())
            ),
            (
                "VN B".to_string(),
                "EN C".to_string(),
                "ss_c".to_string(),
                Some("en".to_string())
            ),
        ],
        "same-language green before fallback best green; red never chosen"
    );
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, SportsRecordingEvent::Failed { .. })),
        "intermediate source failures are switches, not final failures"
    );

    let (parts, finals) = part_and_final_files(&dir);
    assert!(parts.is_empty());
    assert_eq!(finals.len(), 1);
    assert_eq!(std::fs::read(&finals[0]).unwrap(), b"AAABBBCCCDDD");

    let paths = server.paths();
    assert_eq!(
        paths.iter().filter(|path| *path == "/a/0").count(),
        1,
        "source A segment written once"
    );
    assert_eq!(
        paths.iter().filter(|path| *path == "/b/0").count(),
        1,
        "source B sequence 0 written despite source A writing sequence 0"
    );
    assert_eq!(paths.iter().filter(|path| *path == "/c/0").count(), 1);
    assert_eq!(paths.iter().filter(|path| *path == "/c/1").count(), 1);
    assert!(!paths.iter().any(|path| path.starts_with("/red/")));
}

#[tokio::test]
async fn exhausted_sources_fail_clearly_keep_part_and_redact_secrets() {
    let dir = TestDir::new();
    let playlist_hits = Arc::new(AtomicUsize::new(0));
    let hits_h = Arc::clone(&playlist_hits);
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/a/entry.m3u8?token=topsecret" => {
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
    let manager = SportsRecordingManager::new(
        test_config(&dir, None),
        Arc::new(PassthroughResolver),
        sink,
    );
    let info = manager
        .start(RecordingStartRequest {
            match_id: "m-dead".to_string(),
            match_name: "Dead Match".to_string(),
            sources: vec![test_source(
                "ss_a",
                "VN A",
                Some("vi"),
                Some("green"),
                Some("HD"),
                server.url("/a/entry.m3u8?token=topsecret"),
                Some("https://ref.secret/secret-ref?token=refsecret"),
            )],
            preferred_source_id: None,
        })
        .await
        .expect("start");

    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Failed {
            recording_id,
            code,
            detail,
            size,
            ..
        } => {
            recording_id == &info.recording_id
                && code == "http_status"
                && *size == 3
                && !detail.contains("127.0.0.1")
                && !detail.contains("topsecret")
                && !detail.contains("refsecret")
                && !detail.contains("secret")
        }
        _ => false,
    })
    .await;
    wait_until_empty(&manager).await;

    let (parts, finals) = part_and_final_files(&dir);
    assert_eq!(finals.len(), 0, "failed recording is never renamed to .ts");
    assert_eq!(parts.len(), 1, "failed recording keeps .part");
    assert_eq!(std::fs::read(&parts[0]).unwrap(), b"AAA");

    let serialized = serde_json::to_string(&events_snapshot(&events)).unwrap();
    for secret in [
        "127.0.0.1",
        "topsecret",
        "refsecret",
        "secret",
        "http://",
        "Referer",
    ] {
        assert!(!serialized.contains(secret), "leaked {secret}: {serialized}");
    }
}

// ---------------------------------------------------------------------------
// Stop undo grace
// ---------------------------------------------------------------------------

#[tokio::test]
async fn undo_stop_cancels_pending_grace_and_grace_expiry_finalizes() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/live/entry.m3u8" => MockReply::ok(playlist(0, &["/seg/0"], false)),
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sink, events) = event_sink();
    let manager = SportsRecordingManager::new(
        test_config(&dir, None),
        Arc::new(PassthroughResolver),
        sink,
    );
    let info = manager
        .start(RecordingStartRequest {
            match_id: "m-undo".to_string(),
            match_name: "Undo Match".to_string(),
            sources: vec![test_source(
                "ss_a",
                "VN A",
                Some("vi"),
                Some("green"),
                Some("HD"),
                server.url("/live/entry.m3u8"),
                None,
            )],
            preferred_source_id: None,
        })
        .await
        .expect("start");

    manager
        .stop_with_undo_grace(&info.recording_id, Duration::from_millis(80))
        .expect("grace stop requested");
    manager
        .undo_stop(&info.recording_id)
        .expect("undo stop cancels grace");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let still_active = manager
        .list()
        .into_iter()
        .find(|item| item.recording_id == info.recording_id)
        .expect("recording stays active after undo");
    assert_eq!(still_active.status, super::recording::RecordingStatus::Recording);

    manager.stop(&info.recording_id).expect("immediate stop");
    wait_until_empty(&manager).await;

    let info2 = manager
        .start(RecordingStartRequest {
            match_id: "m-undo2".to_string(),
            match_name: "Undo Match 2".to_string(),
            sources: vec![test_source(
                "ss_a",
                "VN A",
                Some("vi"),
                Some("green"),
                Some("HD"),
                server.url("/live/entry.m3u8"),
                None,
            )],
            preferred_source_id: None,
        })
        .await
        .expect("start second");
    manager
        .stop_with_undo_grace(&info2.recording_id, Duration::from_millis(30))
        .expect("grace stop requested");
    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Stopped { recording_id, .. } => recording_id == &info2.recording_id,
        _ => false,
    })
    .await;
    wait_until_empty(&manager).await;
}

#[test]
fn start_disk_precheck_reports_disk_full_only_below_stop_threshold() {
    use super::recorder::{DISK_STOP_BYTES, DISK_WARN_BYTES};
    assert!(super::recording::disk_start_error(None).is_none());
    assert!(super::recording::disk_start_error(Some(DISK_WARN_BYTES)).is_none());
    assert!(super::recording::disk_start_error(Some(DISK_STOP_BYTES - 1))
        .expect("disk full error")
        .contains("disk_full"));
}

// ---------------------------------------------------------------------------
// Disk warning / clean disk-full stop
// ---------------------------------------------------------------------------

#[tokio::test]
async fn disk_low_events_warn_then_stop_cleanly_and_finalize() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/live/entry.m3u8" => MockReply::ok(playlist(0, &["/seg/0"], false)),
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let script = Arc::new(Mutex::new(VecDeque::from([
        Some(10_000u64),
        Some(900),
        Some(50),
        Some(50),
        Some(50),
    ])));
    let script_h = Arc::clone(&script);
    let free_space: Arc<dyn Fn(&std::path::Path) -> Option<u64> + Send + Sync> =
        Arc::new(move |_| {
            let mut guard = script_h
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.len() > 1 {
                guard.pop_front().unwrap()
            } else {
                guard.front().copied().flatten()
            }
        });
    let mut config = test_config(&dir, Some(free_space));
    config.disk_warn_bytes = 1_000;
    config.disk_stop_bytes = 100;
    config.disk_check_interval = Duration::ZERO;
    let (sink, events) = event_sink();
    let manager =
        SportsRecordingManager::new(config, Arc::new(PassthroughResolver), sink);
    let info = manager
        .start(RecordingStartRequest {
            match_id: "m-disk".to_string(),
            match_name: "Disk Match".to_string(),
            sources: vec![test_source(
                "ss_a",
                "VN A",
                Some("vi"),
                Some("green"),
                Some("HD"),
                server.url("/live/entry.m3u8"),
                None,
            )],
            preferred_source_id: None,
        })
        .await
        .expect("start");

    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::DiskLow {
            recording_id,
            free_bytes: 900,
            stopping: false,
            ..
        } => recording_id == &info.recording_id,
        _ => false,
    })
    .await;
    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::DiskLow {
            recording_id,
            free_bytes: 50,
            stopping: true,
            ..
        } => recording_id == &info.recording_id,
        _ => false,
    })
    .await;
    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Stopped {
            recording_id,
            reason: RecorderStopReason::DiskSpaceLow,
            size: 3,
            ..
        } => recording_id == &info.recording_id,
        _ => false,
    })
    .await;
    wait_until_empty(&manager).await;

    let (parts, finals) = part_and_final_files(&dir);
    assert!(parts.is_empty());
    assert_eq!(finals.len(), 1);
    assert_eq!(std::fs::read(&finals[0]).unwrap(), b"AAA");
}

#[tokio::test]
async fn recorder_event_callback_maps_recording_events_without_emitting_failed_per_source() {
    // Guard: the manager filters R1 per-attempt RecorderEvent::Failed and only
    // reports one final Failed/Switched sequence through the public sink.
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/live/entry.m3u8" => MockReply::ok(playlist(0, &["/seg/0"], true)),
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sink, events) = event_sink();
    let manager = SportsRecordingManager::new(
        test_config(&dir, None),
        Arc::new(PassthroughResolver),
        sink,
    );
    manager
        .start(RecordingStartRequest {
            match_id: "m-eos".to_string(),
            match_name: "EOS Match".to_string(),
            sources: vec![test_source(
                "ss_a",
                "Source A",
                Some("en"),
                Some("green"),
                Some("HD"),
                server.url("/live/entry.m3u8"),
                None,
            )],
            preferred_source_id: None,
        })
        .await
        .expect("start");
    wait_for_event(&events, |event| match event {
        SportsRecordingEvent::Stopped { reason, .. } => {
            *reason == RecorderStopReason::EndOfStream
        }
        _ => false,
    })
    .await;
    let events = events_snapshot(&events);
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, SportsRecordingEvent::Stopped { .. }))
            .count(),
        1,
        "only the manager emits one Stopped per finished recording"
    );
}
