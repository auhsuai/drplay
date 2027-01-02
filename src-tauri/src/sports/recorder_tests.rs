//! Integration tests for the live sports recorder (Slice R1): a local
//! tiny_http server stands in for the upstream live playlist and segments.

use std::collections::VecDeque;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::error::{ErrorCode, SportsError};
use super::recorder::{
    is_disk_full_error, record_live, RecorderConfig, RecorderControl, RecorderError, RecorderEvent,
    RecorderOutcome, RecorderResolver, RecorderStopReason,
};
use super::sources::ResolvedSportsPlan;
use crate::source_registry::SportsSourcePlan;

// ---------------------------------------------------------------------------
// Mock upstream server
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct MockRequest {
    path: String,
    headers: Vec<(String, String)>,
}

impl MockRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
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
                let path = request.url().to_string();
                let headers = request
                    .headers()
                    .iter()
                    .map(|h| {
                        (
                            h.field.as_str().as_str().to_string(),
                            h.value.as_str().to_string(),
                        )
                    })
                    .collect::<Vec<_>>();
                let mock = MockRequest { path, headers };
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

    fn requests(&self) -> Vec<MockRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn paths(&self) -> Vec<String> {
        self.requests().into_iter().map(|r| r.path).collect()
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

static TEST_DIR_COUNTER: AtomicUsize = AtomicUsize::new(0);

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let n = TEST_DIR_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "drplay-sports-recorder-test-{}-{}",
            std::process::id(),
            n
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test dir");
        Self(dir)
    }

    fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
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

#[derive(Clone)]
enum ResolveReply {
    Plan {
        url: String,
        referer: Option<String>,
    },
    Fail(SportsError),
}

struct ScriptedResolver {
    replies: Mutex<VecDeque<ResolveReply>>,
    calls: AtomicUsize,
}

impl ScriptedResolver {
    fn new(replies: Vec<ResolveReply>) -> Arc<Self> {
        Arc::new(Self {
            replies: Mutex::new(replies.into()),
            calls: AtomicUsize::new(0),
        })
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl RecorderResolver for ScriptedResolver {
    fn resolve<'a>(
        &'a self,
        _plan: &'a SportsSourcePlan,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedSportsPlan, SportsError>> + Send + 'a>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let reply = {
            let mut guard = self
                .replies
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.len() > 1 {
                guard.pop_front().expect("checked non-empty")
            } else {
                guard.front().cloned().unwrap_or_else(|| {
                    ResolveReply::Fail(SportsError::new(
                        ErrorCode::ProviderFailed,
                        "recorder",
                        "no scripted resolve reply",
                    ))
                })
            }
        };
        Box::pin(async move {
            match reply {
                ResolveReply::Plan { url, referer } => Ok(ResolvedSportsPlan { url, referer }),
                ResolveReply::Fail(error) => Err(error),
            }
        })
    }
}

fn plan_for(server: &MockServer, path: &str, referer: Option<&str>) -> ResolveReply {
    ResolveReply::Plan {
        url: server.url(path),
        referer: referer.map(str::to_string),
    }
}

fn test_config(dir: &TestDir, name: &str, plan_url: &str) -> RecorderConfig {
    let mut config = RecorderConfig::production(
        "rec-test",
        dir.file(name),
        SportsSourcePlan::Hls {
            url: plan_url.to_string(),
            referer: None,
        },
    );
    config.poll_interval = Duration::from_millis(5);
    config.max_resolve_retries = 1;
    config.retry_base_delay = Duration::from_millis(1);
    config.headers_timeout = Duration::from_secs(3);
    config.body_idle_timeout = Duration::from_secs(3);
    config.free_space = Arc::new(|_| None);
    config
}

fn event_sink() -> (
    Box<dyn FnMut(RecorderEvent) + Send>,
    Arc<Mutex<Vec<RecorderEvent>>>,
) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let callback = Box::new(move |event: RecorderEvent| {
        sink.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(event);
    });
    (callback, events)
}

fn events_snapshot(events: &Arc<Mutex<Vec<RecorderEvent>>>) -> Vec<RecorderEvent> {
    events
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

async fn wait_until_recorded(events: &Arc<Mutex<Vec<RecorderEvent>>>) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        if events_snapshot(events).iter().any(|event| {
            matches!(
                event,
                RecorderEvent::Recording {
                    segments_written,
                    ..
                } if *segments_written >= 1
            )
        }) {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "recorder never reported a written segment"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

// ---------------------------------------------------------------------------
// Polling / append / dedupe
// ---------------------------------------------------------------------------

#[tokio::test]
async fn polls_growing_playlist_appends_segments_in_order_without_duplicates() {
    let dir = TestDir::new();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_h = Arc::clone(&hits);
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/live/entry.m3u8" => {
            let n = hits_h.fetch_add(1, Ordering::SeqCst);
            let body = match n {
                0 => playlist(0, &["/seg/0", "/seg/1"], false),
                1 => playlist(1, &["/seg/1", "/seg/2"], false),
                _ => playlist(2, &["/seg/2"], true),
            };
            MockReply::ok(body)
        }
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        "/seg/1" => MockReply::ok(b"BBB".to_vec()),
        "/seg/2" => MockReply::ok(b"CCC".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let resolver = ScriptedResolver::new(vec![plan_for(
        &server,
        "/live/entry.m3u8",
        Some("https://ref.example/"),
    )]);
    let config = test_config(&dir, "match.ts", &server.url("/live/entry.m3u8"));
    let control = Arc::new(RecorderControl::new());
    let (callback, events) = event_sink();

    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(config, resolver.clone(), control, callback),
    )
    .await
    .expect("recorder finishes")
    .expect("recorder succeeds");

    assert_eq!(outcome.path, dir.file("match.ts"));
    assert_eq!(outcome.size, 9);
    assert_eq!(outcome.segments_written, 3);
    assert_eq!(outcome.gaps, 0);
    assert_eq!(outcome.stop_reason, RecorderStopReason::EndOfStream);
    assert_eq!(std::fs::read(dir.file("match.ts")).unwrap(), b"AAABBBCCC");
    assert!(!dir.file("match.ts.part").exists());

    let requests = server.requests();
    let segment_paths: Vec<&str> = requests
        .iter()
        .filter(|req| req.path.starts_with("/seg/"))
        .map(|req| req.path.as_str())
        .collect();
    assert_eq!(segment_paths, vec!["/seg/0", "/seg/1", "/seg/2"]);
    for request in &requests {
        assert_eq!(
            request.header("referer"),
            Some("https://ref.example/"),
            "every upstream request carries the resolved referer (path {})",
            request.path
        );
    }
    assert_eq!(resolver.calls(), 1);

    let events = events_snapshot(&events);
    assert!(events.iter().any(|event| matches!(
        event,
        RecorderEvent::Recording {
            segments_written: 1,
            bytes_written: 3,
            ..
        }
    )));
    assert!(events.iter().any(|event| matches!(
        event,
        RecorderEvent::Stopped {
            size: 9,
            segments_written: 3,
            gaps: 0,
            reason: RecorderStopReason::EndOfStream,
            ..
        }
    )));
}

#[tokio::test]
async fn dedupes_repeated_segments_by_sequence_and_uri() {
    let dir = TestDir::new();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_h = Arc::clone(&hits);
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/entry.m3u8" => {
            let n = hits_h.fetch_add(1, Ordering::SeqCst);
            let body = match n {
                0 => playlist(0, &["/seg/0.ts?tok=a"], false),
                1 => playlist(0, &["/seg/0.ts?tok=b"], false),
                2 => playlist(1, &["/seg/0.ts?tok=a"], false),
                _ => playlist(2, &["/seg/2.ts"], true),
            };
            MockReply::ok(body)
        }
        "/seg/0.ts?tok=a" => MockReply::ok(b"AAA".to_vec()),
        "/seg/0.ts?tok=b" => MockReply::ok(b"BBB".to_vec()),
        "/seg/2.ts" => MockReply::ok(b"CCC".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let resolver = ScriptedResolver::new(vec![plan_for(&server, "/entry.m3u8", None)]);
    let config = test_config(&dir, "match.ts", &server.url("/entry.m3u8"));
    let control = Arc::new(RecorderControl::new());
    let (callback, events) = event_sink();

    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(config, resolver, control, callback),
    )
    .await
    .expect("recorder finishes")
    .expect("recorder succeeds");

    assert_eq!(std::fs::read(dir.file("match.ts")).unwrap(), b"AAACCC");
    assert_eq!(outcome.segments_written, 2);
    let segment_paths: Vec<String> = server
        .paths()
        .into_iter()
        .filter(|path| path.starts_with("/seg/"))
        .collect();
    assert_eq!(segment_paths, vec!["/seg/0.ts?tok=a", "/seg/2.ts"]);
    let _ = events;
}

// ---------------------------------------------------------------------------
// Re-resolve on token expiry / segment failure
// ---------------------------------------------------------------------------

#[tokio::test]
async fn resolves_fresh_when_playlist_token_expires_and_continues_same_part() {
    let dir = TestDir::new();
    let old_hits = Arc::new(AtomicUsize::new(0));
    let old_hits_h = Arc::clone(&old_hits);
    let new_hits = Arc::new(AtomicUsize::new(0));
    let new_hits_h = Arc::clone(&new_hits);
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/old/entry.m3u8" => {
            if old_hits_h.fetch_add(1, Ordering::SeqCst) == 0 {
                MockReply::ok(playlist(0, &["/old/seg/0"], false))
            } else {
                MockReply::status(403, "token expired")
            }
        }
        "/old/seg/0" => MockReply::ok(b"AAA".to_vec()),
        "/new/entry.m3u8" => {
            let n = new_hits_h.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                MockReply::ok(playlist(0, &["/new/seg/0", "/new/seg/1"], false))
            } else {
                MockReply::ok(playlist(1, &["/new/seg/1", "/new/seg/2"], true))
            }
        }
        "/new/seg/0" => MockReply::ok(b"SHOULD-NOT-BE-FETCHED".to_vec()),
        "/new/seg/1" => MockReply::ok(b"BBB".to_vec()),
        "/new/seg/2" => MockReply::ok(b"CCC".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let resolver = ScriptedResolver::new(vec![
        plan_for(&server, "/old/entry.m3u8", Some("https://old.example/")),
        plan_for(&server, "/new/entry.m3u8", Some("https://new.example/")),
    ]);
    let config = test_config(&dir, "match.ts", &server.url("/old/entry.m3u8"));
    let control = Arc::new(RecorderControl::new());
    let (callback, events) = event_sink();

    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(config, resolver.clone(), control, callback),
    )
    .await
    .expect("recorder finishes")
    .expect("recorder recovers");

    assert_eq!(std::fs::read(dir.file("match.ts")).unwrap(), b"AAABBBCCC");
    assert_eq!(outcome.segments_written, 3);
    assert_eq!(outcome.stop_reason, RecorderStopReason::EndOfStream);
    assert_eq!(resolver.calls(), 2);
    let paths = server.paths();
    assert!(!paths.iter().any(|path| path == "/new/seg/0"));
    assert_eq!(paths.iter().filter(|path| *path == "/new/seg/1").count(), 1);
    assert_eq!(paths.iter().filter(|path| *path == "/new/seg/2").count(), 1);
    let new_seg = server
        .requests()
        .into_iter()
        .find(|req| req.path == "/new/seg/1")
        .expect("new segment requested");
    assert_eq!(new_seg.header("referer"), Some("https://new.example/"));
    let old_seg = server
        .requests()
        .into_iter()
        .find(|req| req.path == "/old/seg/0")
        .expect("old segment requested");
    assert_eq!(old_seg.header("referer"), Some("https://old.example/"));
    assert!(events_snapshot(&events)
        .iter()
        .all(|event| !matches!(event, RecorderEvent::Failed { .. })));
}

#[tokio::test]
async fn resolves_fresh_when_segment_fetch_fails_without_writing_garbage() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/old/entry.m3u8" => MockReply::ok(playlist(0, &["/old/seg/0", "/old/seg/1"], false)),
        "/old/seg/0" => MockReply::ok(b"AAA".to_vec()),
        "/old/seg/1" => MockReply::status(403, "token expired"),
        "/new/entry.m3u8" => MockReply::ok(playlist(
            0,
            &["/new/seg/0", "/new/seg/1", "/new/seg/2"],
            true,
        )),
        "/new/seg/0" => MockReply::ok(b"SHOULD-NOT-BE-FETCHED".to_vec()),
        "/new/seg/1" => MockReply::ok(b"BBB".to_vec()),
        "/new/seg/2" => MockReply::ok(b"CCC".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let resolver = ScriptedResolver::new(vec![
        plan_for(&server, "/old/entry.m3u8", Some("https://old.example/")),
        plan_for(&server, "/new/entry.m3u8", Some("https://new.example/")),
    ]);
    let config = test_config(&dir, "match.ts", &server.url("/old/entry.m3u8"));
    let control = Arc::new(RecorderControl::new());
    let (callback, events) = event_sink();

    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(config, resolver.clone(), control, callback),
    )
    .await
    .expect("recorder finishes")
    .expect("recorder recovers from segment failure");

    assert_eq!(std::fs::read(dir.file("match.ts")).unwrap(), b"AAABBBCCC");
    assert_eq!(outcome.segments_written, 3);
    assert_eq!(resolver.calls(), 2);
    let paths = server.paths();
    assert_eq!(paths.iter().filter(|path| *path == "/old/seg/1").count(), 1);
    assert!(!paths.iter().any(|path| path == "/new/seg/0"));
    assert_eq!(paths.iter().filter(|path| *path == "/new/seg/1").count(), 1);
    assert!(events_snapshot(&events)
        .iter()
        .all(|event| !matches!(event, RecorderEvent::Failed { .. })));
}

#[tokio::test]
async fn persistent_segment_failure_stops_after_bounded_retries() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/entry.m3u8" => MockReply::ok(playlist(0, &["/seg/0"], false)),
        "/seg/0" => MockReply::status(403, "token expired"),
        _ => MockReply::status(404, "missing"),
    }));
    let resolver = ScriptedResolver::new(vec![plan_for(&server, "/entry.m3u8", None)]);
    let mut config = test_config(&dir, "match.ts", &server.url("/entry.m3u8"));
    config.max_resolve_retries = 1;
    let (callback, events) = event_sink();

    let error = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(
            config,
            resolver.clone(),
            Arc::new(RecorderControl::new()),
            callback,
        ),
    )
    .await
    .expect("bounded retries finish")
    .expect_err("persistent segment failure must not loop forever");
    assert_eq!(error.code, "http_status");
    assert_eq!(
        resolver.calls(),
        2,
        "initial resolve + one recovery resolve"
    );
    assert!(!dir.file("match.ts").exists());
    let part = std::fs::read(dir.file("match.ts.part")).unwrap_or_default();
    assert!(part.is_empty(), "no failed segment bytes were written");
    assert!(events_snapshot(&events)
        .iter()
        .any(|event| matches!(event, RecorderEvent::Failed { .. })));
}

// ---------------------------------------------------------------------------
// Stop / finalize / crash
// ---------------------------------------------------------------------------

async fn spawn_live_recording(
    dir: &TestDir,
    server: &MockServer,
    name: &str,
) -> (
    tokio::task::JoinHandle<Result<RecorderOutcome, RecorderError>>,
    Arc<RecorderControl>,
    Arc<Mutex<Vec<RecorderEvent>>>,
    Arc<ScriptedResolver>,
) {
    let resolver = ScriptedResolver::new(vec![plan_for(server, "/live/entry.m3u8", None)]);
    let config = test_config(dir, name, &server.url("/live/entry.m3u8"));
    let control = Arc::new(RecorderControl::new());
    let (callback, events) = event_sink();
    let spawn_control = Arc::clone(&control);
    let spawn_resolver = Arc::clone(&resolver);
    let handle =
        tokio::spawn(
            async move { record_live(config, spawn_resolver, spawn_control, callback).await },
        );
    (handle, control, events, resolver)
}

fn long_running_server(playlist_hits: Arc<AtomicUsize>) -> MockServer {
    MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/live/entry.m3u8" => {
            playlist_hits.fetch_add(1, Ordering::SeqCst);
            MockReply::ok(playlist(0, &["/seg/0"], false))
        }
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }))
}

#[tokio::test]
async fn stop_requests_finalize_and_rename_part_to_ts() {
    let dir = TestDir::new();
    let server = long_running_server(Arc::new(AtomicUsize::new(0)));
    let (handle, control, events, _resolver) =
        spawn_live_recording(&dir, &server, "match.ts").await;
    wait_until_recorded(&events).await;

    control.request_stop();
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("stop completes promptly")
        .expect("task joins")
        .expect("graceful stop succeeds");

    assert_eq!(outcome.stop_reason, RecorderStopReason::StopRequested);
    assert_eq!(outcome.path, dir.file("match.ts"));
    assert_eq!(outcome.size, 3);
    assert_eq!(std::fs::read(dir.file("match.ts")).unwrap(), b"AAA");
    assert!(!dir.file("match.ts.part").exists());
    assert!(events_snapshot(&events).iter().any(|event| matches!(
        event,
        RecorderEvent::Stopped {
            reason: RecorderStopReason::StopRequested,
            size: 3,
            ..
        }
    )));
}

#[tokio::test]
async fn finalize_never_overwrites_a_recording_created_meanwhile() {
    let dir = TestDir::new();
    let server = long_running_server(Arc::new(AtomicUsize::new(0)));
    let (handle, control, events, _resolver) =
        spawn_live_recording(&dir, &server, "match.ts").await;
    wait_until_recorded(&events).await;

    // Another file lands at the destination name while recording is running.
    std::fs::write(dir.file("match.ts"), b"OLD").unwrap();
    control.request_stop();
    let outcome = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("stop completes promptly")
        .expect("task joins")
        .expect("graceful stop succeeds");

    assert_eq!(std::fs::read(dir.file("match.ts")).unwrap(), b"OLD");
    assert_ne!(outcome.path, dir.file("match.ts"));
    assert_eq!(std::fs::read(&outcome.path).unwrap(), b"AAA");
    assert_eq!(outcome.path.file_name().unwrap(), "match (2).ts");
    assert!(!dir.file("match.ts.part").exists());
}

#[tokio::test]
async fn start_refuses_to_overwrite_existing_recording_or_part_file() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|_req| MockReply::status(404, "missing")));
    let resolver = ScriptedResolver::new(vec![plan_for(&server, "/live/entry.m3u8", None)]);

    std::fs::write(dir.file("match.ts"), b"OLD").unwrap();
    let config = test_config(&dir, "match.ts", &server.url("/live/entry.m3u8"));
    let error = record_live(
        config,
        resolver.clone(),
        Arc::new(RecorderControl::new()),
        event_sink().0,
    )
    .await
    .expect_err("existing final file must fail");
    assert_eq!(error.code, "already_exists");
    assert_eq!(std::fs::read(dir.file("match.ts")).unwrap(), b"OLD");
    assert_eq!(resolver.calls(), 0);

    std::fs::remove_file(dir.file("match.ts")).unwrap();
    std::fs::write(dir.file("match.ts.part"), b"CRASHED-PART").unwrap();
    let config = test_config(&dir, "match.ts", &server.url("/live/entry.m3u8"));
    let error = record_live(
        config,
        resolver.clone(),
        Arc::new(RecorderControl::new()),
        event_sink().0,
    )
    .await
    .expect_err("existing part file must fail");
    assert_eq!(error.code, "already_exists");
    assert_eq!(
        std::fs::read(dir.file("match.ts.part")).unwrap(),
        b"CRASHED-PART"
    );
    assert_eq!(resolver.calls(), 0);
}

#[tokio::test]
async fn abandoned_task_leaves_part_intact_without_renaming() {
    let dir = TestDir::new();
    let server = long_running_server(Arc::new(AtomicUsize::new(0)));
    let (handle, _control, events, _resolver) =
        spawn_live_recording(&dir, &server, "match.ts").await;
    wait_until_recorded(&events).await;

    handle.abort();
    let _ = handle.await;

    assert!(dir.file("match.ts.part").exists());
    assert_eq!(std::fs::read(dir.file("match.ts.part")).unwrap(), b"AAA");
    assert!(!dir.file("match.ts").exists());
}

// ---------------------------------------------------------------------------
// Gaps / discontinuity / master playlist / unsupported map
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rolling_window_gap_and_discontinuity_keep_written_bytes_intact() {
    let dir = TestDir::new();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_h = Arc::clone(&hits);
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/entry.m3u8" => {
            let n = hits_h.fetch_add(1, Ordering::SeqCst);
            let body = if n == 0 {
                playlist(0, &["/seg/0", "/seg/1"], false)
            } else {
                "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:3\n\
                 #EXTINF:4.0,\n/seg/3\n#EXT-X-DISCONTINUITY\n#EXTINF:4.0,\n/seg/4\n#EXT-X-ENDLIST\n"
                    .to_string()
            };
            MockReply::ok(body)
        }
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        "/seg/1" => MockReply::ok(b"BBB".to_vec()),
        "/seg/3" => MockReply::ok(b"DDD".to_vec()),
        "/seg/4" => MockReply::ok(b"EEE".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let resolver = ScriptedResolver::new(vec![plan_for(&server, "/entry.m3u8", None)]);
    let config = test_config(&dir, "match.ts", &server.url("/entry.m3u8"));
    let (callback, events) = event_sink();

    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(config, resolver, Arc::new(RecorderControl::new()), callback),
    )
    .await
    .expect("recorder finishes")
    .expect("recorder survives gap");

    assert_eq!(
        std::fs::read(dir.file("match.ts")).unwrap(),
        b"AAABBBDDDEEE"
    );
    assert_eq!(outcome.segments_written, 4);
    assert_eq!(outcome.gaps, 1);
    assert_eq!(outcome.stop_reason, RecorderStopReason::EndOfStream);
    let paths = server.paths();
    assert!(!paths.iter().any(|path| path == "/seg/2"));
    assert!(events_snapshot(&events).iter().any(|event| matches!(
        event,
        RecorderEvent::Gap {
            missed_segments: 1,
            ..
        }
    )));
}

#[tokio::test]
async fn master_playlist_selects_variant_and_records_its_segments() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/master.m3u8" => MockReply::ok(
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n/variant.m3u8\n",
        ),
        "/variant.m3u8" => MockReply::ok(playlist(0, &["/seg/0"], true)),
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let resolver = ScriptedResolver::new(vec![plan_for(&server, "/master.m3u8", None)]);
    let config = test_config(&dir, "match.ts", &server.url("/master.m3u8"));
    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(
            config,
            resolver,
            Arc::new(RecorderControl::new()),
            event_sink().0,
        ),
    )
    .await
    .expect("recorder finishes")
    .expect("master playlist works");
    assert_eq!(std::fs::read(dir.file("match.ts")).unwrap(), b"AAA");
    assert_eq!(outcome.segments_written, 1);
    let paths = server.paths();
    assert_eq!(paths.iter().filter(|p| *p == "/master.m3u8").count(), 1);
    assert_eq!(paths.iter().filter(|p| *p == "/variant.m3u8").count(), 1);
    assert_eq!(paths.iter().filter(|p| *p == "/seg/0").count(), 1);
}

#[tokio::test]
async fn ext_x_map_playlist_is_rejected_with_clear_error_and_no_file() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|req| match req.path.as_str() {
        "/entry.m3u8" => MockReply::ok(
            "#EXTM3U\n#EXT-X-MAP:URI=\"/init.mp4\"\n#EXTINF:4.0,\n/seg/0\n#EXT-X-ENDLIST\n",
        ),
        "/init.mp4" => MockReply::ok(b"INIT".to_vec()),
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let resolver = ScriptedResolver::new(vec![plan_for(&server, "/entry.m3u8", None)]);
    let config = test_config(&dir, "match.ts", &server.url("/entry.m3u8"));
    let (callback, events) = event_sink();
    let error = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(config, resolver, Arc::new(RecorderControl::new()), callback),
    )
    .await
    .expect("recorder finishes")
    .expect_err("init map is unsupported");

    assert_eq!(error.code, "unsupported_format");
    assert!(error.detail.contains("EXT-X-MAP"));
    assert!(!dir.file("match.ts").exists());
    assert!(!dir.file("match.ts.part").exists());
    assert!(!server.paths().iter().any(|path| path == "/init.mp4"));
    assert!(events_snapshot(&events).iter().any(
        |event| matches!(event, RecorderEvent::Failed { code, .. } if code == "unsupported_format")
    ));
}

// ---------------------------------------------------------------------------
// Disk free space checks
// ---------------------------------------------------------------------------

#[tokio::test]
async fn disk_check_warns_then_stops_cleanly_and_finalizes() {
    let dir = TestDir::new();
    let server = long_running_server(Arc::new(AtomicUsize::new(0)));
    let resolver = ScriptedResolver::new(vec![plan_for(&server, "/live/entry.m3u8", None)]);
    let mut config = test_config(&dir, "match.ts", &server.url("/live/entry.m3u8"));
    config.disk_warn_bytes = 1_000;
    config.disk_stop_bytes = 100;
    config.disk_check_interval = Duration::ZERO;
    let script = Arc::new(Mutex::new(VecDeque::from([
        Some(10_000u64),
        Some(900),
        Some(50),
        Some(50),
    ])));
    let script_h = Arc::clone(&script);
    config.free_space = Arc::new(move |_| {
        let mut guard = script_h
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() > 1 {
            guard.pop_front().unwrap()
        } else {
            guard.front().copied().flatten()
        }
    });
    let (callback, events) = event_sink();

    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(config, resolver, Arc::new(RecorderControl::new()), callback),
    )
    .await
    .expect("recorder stops at disk threshold")
    .expect("disk-low stop is graceful");

    assert_eq!(outcome.stop_reason, RecorderStopReason::DiskSpaceLow);
    assert_eq!(outcome.path, dir.file("match.ts"));
    assert_eq!(std::fs::read(dir.file("match.ts")).unwrap(), b"AAA");
    assert!(!dir.file("match.ts.part").exists());
    let events = events_snapshot(&events);
    assert!(events.iter().any(|event| matches!(
        event,
        RecorderEvent::DiskLow {
            free_bytes: 900,
            stopping: false,
            ..
        }
    )));
    assert!(events.iter().any(|event| matches!(
        event,
        RecorderEvent::DiskLow {
            free_bytes: 50,
            stopping: true,
            ..
        }
    )));
    assert!(events.iter().any(|event| matches!(
        event,
        RecorderEvent::Stopped {
            reason: RecorderStopReason::DiskSpaceLow,
            ..
        }
    )));
}

#[tokio::test]
async fn disk_full_before_start_fails_without_creating_files() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|_req| MockReply::status(404, "missing")));
    let resolver = ScriptedResolver::new(vec![plan_for(&server, "/live/entry.m3u8", None)]);
    let mut config = test_config(&dir, "match.ts", &server.url("/live/entry.m3u8"));
    config.disk_warn_bytes = 1_000;
    config.disk_stop_bytes = 100;
    config.free_space = Arc::new(|_| Some(50));
    let (callback, events) = event_sink();

    let error = record_live(
        config,
        resolver.clone(),
        Arc::new(RecorderControl::new()),
        callback,
    )
    .await
    .expect_err("disk below stop threshold refuses to start");
    assert_eq!(error.code, "disk_full");
    assert!(!dir.file("match.ts").exists());
    assert!(!dir.file("match.ts.part").exists());
    assert_eq!(resolver.calls(), 0);
    assert!(events_snapshot(&events)
        .iter()
        .any(|event| matches!(event, RecorderEvent::Failed { code, .. } if code == "disk_full")));
}

#[test]
fn disk_full_io_error_is_classified() {
    let raw = if cfg!(windows) { 112 } else { 28 };
    assert!(is_disk_full_error(&std::io::Error::from_raw_os_error(raw)));
    assert!(!is_disk_full_error(&std::io::Error::other("other")));
}

// ---------------------------------------------------------------------------
// Error redaction / bounded retries
// ---------------------------------------------------------------------------

#[tokio::test]
async fn resolver_failure_retries_are_bounded_and_errors_do_not_leak_url_or_headers() {
    let dir = TestDir::new();
    let secret_error = SportsError::new(
        ErrorCode::ProviderFailed,
        "recorder",
        "resolve failed for https://secret.example/live/entry?token=topsecret Referer: https://secret.example/ref",
    );
    let resolver = ScriptedResolver::new(vec![ResolveReply::Fail(secret_error)]);
    let mut config = test_config(&dir, "match.ts", "https://secret.example/live");
    config.max_resolve_retries = 1;
    let (callback, events) = event_sink();

    let error = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(
            config,
            resolver.clone(),
            Arc::new(RecorderControl::new()),
            callback,
        ),
    )
    .await
    .expect("recorder finishes")
    .expect_err("resolve fails");
    assert_eq!(resolver.calls(), 2, "initial + one bounded retry");
    let wire = error.to_wire();
    for secret in [
        "secret.example",
        "topsecret",
        "https://",
        "/live/entry",
        "/ref",
    ] {
        assert!(!wire.contains(secret), "leaked {secret} in error: {wire}");
        assert!(!error.detail.contains(secret));
    }
    assert!(!dir.file("match.ts").exists());
    assert!(!dir.file("match.ts.part").exists());
    let events = events_snapshot(&events);
    let failed = events
        .iter()
        .find_map(|event| match event {
            RecorderEvent::Failed { code, detail, .. } => Some((code.clone(), detail.clone())),
            _ => None,
        })
        .expect("failed event emitted");
    for secret in ["secret.example", "topsecret", "https://"] {
        assert!(!failed.0.contains(secret));
        assert!(
            !failed.1.contains(secret),
            "leaked {secret} in event: {}",
            failed.1
        );
    }
}

#[tokio::test]
async fn upstream_http_failure_does_not_leak_url_token_or_referer() {
    let dir = TestDir::new();
    let server = MockServer::start(Arc::new(|_req| MockReply::status(403, "expired")));
    let resolver = ScriptedResolver::new(vec![plan_for(
        &server,
        "/live/entry.m3u8?token=topsecret",
        Some("https://secret.example/ref?token=refsecret"),
    )]);
    let mut config = test_config(
        &dir,
        "match.ts",
        &server.url("/live/entry.m3u8?token=topsecret"),
    );
    config.max_resolve_retries = 1;
    let (callback, events) = event_sink();

    let error = tokio::time::timeout(
        Duration::from_secs(5),
        record_live(
            config,
            resolver.clone(),
            Arc::new(RecorderControl::new()),
            callback,
        ),
    )
    .await
    .expect("recorder finishes")
    .expect_err("playlist always 403");
    assert_eq!(resolver.calls(), 2, "initial + one bounded retry");
    assert_eq!(error.code, "http_status");
    let wire = error.to_wire();
    for secret in [
        "127.0.0.1",
        "topsecret",
        "refsecret",
        "secret.example",
        "Referer",
        "/live/entry",
    ] {
        assert!(!wire.contains(secret), "leaked {secret} in error: {wire}");
    }
    assert!(!dir.file("match.ts").exists());
    assert!(!dir.file("match.ts.part").exists());
    let events = events_snapshot(&events);
    let failed = events
        .iter()
        .find_map(|event| match event {
            RecorderEvent::Failed { detail, .. } => Some(detail.clone()),
            _ => None,
        })
        .expect("failed event emitted");
    for secret in ["127.0.0.1", "topsecret", "refsecret", "secret.example"] {
        assert!(
            !failed.contains(secret),
            "leaked {secret} in event: {failed}"
        );
    }
}
