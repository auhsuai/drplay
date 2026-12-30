//! Integration tests for the media downloader: a local tiny_http server
//! stands in for the stream relay; sleeps are recorded instead of awaited so
//! the rate/delay assertions run instantly.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::commands::{resolve_hhpanda_first, resolve_output_base, try_acquire_active};
use super::engine::{
    download_hls, download_hx, download_parts, media_http_client, wait_cooldown, DownloadCtx,
    DownloadOutcome,
};
use super::playlist::encrypt_aes128_cbc_pkcs7;
use super::throttle::{cooldown_range_ms, CooldownTracker, MediaThrottle, SleepFn, ThrottleConfig};
use super::types::{
    HhpandaDownloadCandidate, HhpandaDownloadRequest, MediaDownloadCooldown, MediaDownloadError,
    MediaDownloadProgress, StpDownloadRequest,
};
use crate::file_download::{self, DownloadAction, DownloadControl};
use crate::hhpanda::HhpandaResolveResult;

// ---------------------------------------------------------------------------
// Mock relay server
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct MockRequest {
    path: String,
    range: Option<String>,
}

#[derive(Debug, Clone)]
struct MockReply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl MockReply {
    fn ok(body: impl Into<Vec<u8>>) -> Self {
        Self {
            status: 200,
            headers: Vec::new(),
            body: body.into(),
        }
    }

    fn status(status: u16, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: body.into(),
        }
    }

    fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_string(), value.into()));
        self
    }
}

type Handler = Arc<dyn Fn(&MockRequest) -> MockReply + Send + Sync>;

struct MockServer {
    port: u16,
    requests: Arc<Mutex<Vec<MockRequest>>>,
    max_in_flight: Arc<AtomicUsize>,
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
        let max_in_flight = Arc::new(AtomicUsize::new(0));
        let in_flight = Arc::new(AtomicUsize::new(0));
        for _ in 0..WORKERS {
            let server = Arc::clone(&server);
            let handler = Arc::clone(&handler);
            let requests = Arc::clone(&requests);
            let max_in_flight = Arc::clone(&max_in_flight);
            let in_flight = Arc::clone(&in_flight);
            std::thread::spawn(move || loop {
                let Ok(request) = server.recv() else { continue };
                let path = request.url().to_string();
                let range = request
                    .headers()
                    .iter()
                    .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("range"))
                    .map(|h| h.value.as_str().to_string());
                let mock = MockRequest { path, range };
                requests
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(mock.clone());
                let active = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                max_in_flight.fetch_max(active, Ordering::SeqCst);
                let reply = handler(&mock);
                // Hold the request briefly so overlapping requests would be
                // observable in max_in_flight.
                std::thread::sleep(Duration::from_millis(2));
                let mut response =
                    tiny_http::Response::from_data(reply.body).with_status_code(reply.status);
                for (name, value) in reply.headers {
                    if let Ok(header) =
                        tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes())
                    {
                        response.add_header(header);
                    }
                }
                let _ = request.respond(response);
                in_flight.fetch_sub(1, Ordering::SeqCst);
            });
        }
        Self {
            port,
            requests,
            max_in_flight,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{}", self.port, path)
    }

    fn paths(&self) -> Vec<String> {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .map(|r| r.path.clone())
            .collect()
    }

    fn ranges(&self) -> Vec<Option<String>> {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .map(|r| r.range.clone())
            .collect()
    }

    fn max_in_flight(&self) -> usize {
        self.max_in_flight.load(Ordering::SeqCst)
    }
}

fn parse_range(raw: &str) -> Option<(usize, usize)> {
    let spec = raw.strip_prefix("bytes=")?;
    let (start, end) = spec.split_once('-')?;
    Some((start.parse().ok()?, end.parse().ok()?))
}

fn hx_handler(content: Vec<u8>) -> Handler {
    Arc::new(move |req| {
        let total = content.len();
        match req.range.as_deref().and_then(parse_range) {
            Some((start, end)) => {
                let end = end.min(total.saturating_sub(1));
                let body = content[start.min(total)..=end.min(total - 1)].to_vec();
                MockReply::status(206, body.clone())
                    .header("Content-Range", format!("bytes {start}-{end}/{total}"))
                    .header("Content-Length", body.len().to_string())
            }
            None => MockReply::ok(content.clone()),
        }
    })
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

static TEST_DIR_COUNTER: AtomicUsize = AtomicUsize::new(0);
static CONTROL_COUNTER: AtomicUsize = AtomicUsize::new(0);

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let n = TEST_DIR_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "drplay-media-download-test-{}-{}",
            std::process::id(),
            n
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test dir");
        Self(dir)
    }

    fn base(&self) -> PathBuf {
        self.0.join("Episode")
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

fn fresh_control(prefix: &str) -> (String, Arc<DownloadControl>) {
    let n = CONTROL_COUNTER.fetch_add(1, Ordering::SeqCst);
    let id = format!("{prefix}-{n}-{}", std::process::id());
    let control = file_download::try_register(&id).expect("register control");
    (id, control)
}

fn recording_sleep() -> (SleepFn, Arc<Mutex<Vec<Duration>>>) {
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&recorded);
    let sleep: SleepFn = Arc::new(move |duration| {
        sink.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(duration);
        Box::pin(async {})
    });
    (sleep, recorded)
}

fn sleep_durations(recorded: &Arc<Mutex<Vec<Duration>>>) -> Vec<Duration> {
    recorded
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

fn make_ctx(
    dir: &TestDir,
    download_id: String,
    control: Arc<DownloadControl>,
    config: ThrottleConfig,
    sleep: SleepFn,
    events: Arc<Mutex<Vec<MediaDownloadProgress>>>,
) -> DownloadCtx {
    let client = media_http_client().expect("http client");
    let on_progress = Box::new(move |event: MediaDownloadProgress| {
        events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(event);
    });
    DownloadCtx::new(
        download_id,
        dir.base(),
        control,
        MediaThrottle::new(config, sleep),
        client,
        on_progress,
    )
}

fn temp_files_left(dir: &TestDir) -> Vec<String> {
    std::fs::read_dir(&dir.0)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// hx (STP Abyss virtual MP4)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn download_hx_is_linear_exact_and_reports_progress() {
    let dir = TestDir::new();
    let content: Vec<u8> = (0u8..10).collect();
    let server = MockServer::start(hx_handler(content.clone()));
    let (id, control) = fresh_control("hx-ok");
    let (sleep, recorded) = recording_sleep();
    let events = Arc::new(Mutex::new(Vec::new()));
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        ThrottleConfig::unlimited(),
        sleep,
        Arc::clone(&events),
    );

    let outcome = download_hx(&mut ctx, &server.url("/video.mp4"), 10, Some(4))
        .await
        .expect("download succeeds");

    assert_eq!(outcome.path, dir.file("Episode.mp4"));
    assert_eq!(outcome.size, 10);
    assert_eq!(std::fs::read(dir.file("Episode.mp4")).unwrap(), content);
    assert_eq!(temp_files_left(&dir), vec!["Episode.mp4".to_string()]);
    assert_eq!(
        server.ranges(),
        vec![
            Some("bytes=0-3".to_string()),
            Some("bytes=4-7".to_string()),
            Some("bytes=8-9".to_string()),
        ]
    );
    assert_eq!(server.max_in_flight(), 1, "requests must never overlap");
    assert!(sleep_durations(&recorded).is_empty());

    let events = events.lock().unwrap().clone();
    assert!(events.iter().any(|e| matches!(
        e,
        MediaDownloadProgress::Downloading {
            total: Some(10),
            percent: Some(100),
            paused: false,
            ..
        }
    )));
    assert!(events.iter().any(|e| matches!(
        e,
        MediaDownloadProgress::Verifying {
            downloaded: 10,
            total: Some(10),
            ..
        }
    )));
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hx_rejects_short_body_and_cleans_up_part_file() {
    let dir = TestDir::new();
    let content: Vec<u8> = (0u8..10).collect();
    let handler_content = content.clone();
    let server = MockServer::start(Arc::new(move |req| {
        let total = handler_content.len();
        let Some((start, end)) = req.range.as_deref().and_then(parse_range) else {
            return MockReply::ok(handler_content.clone());
        };
        let end = end.min(total - 1);
        let mut body = handler_content[start..=end].to_vec();
        if start == 4 {
            body.truncate(2); // lie about the range length
        }
        MockReply::status(206, body).header("Content-Range", format!("bytes {start}-{end}/{total}"))
    }));
    let (id, control) = fresh_control("hx-short");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        ThrottleConfig::unlimited(),
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    let error = download_hx(&mut ctx, &server.url("/video.mp4"), 10, Some(4))
        .await
        .expect_err("short body must fail");
    assert_eq!(error.code, "size_mismatch");
    assert!(!dir.file("Episode.mp4").exists());
    assert!(!dir.file("Episode.mp4.part").exists());
    assert!(temp_files_left(&dir).is_empty(), "no partial files remain");
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hx_maps_http_failure_to_http_status_and_cleans_up() {
    let dir = TestDir::new();
    let content: Vec<u8> = (0u8..10).collect();
    let seen = Arc::new(AtomicUsize::new(0));
    let handler_content = content.clone();
    let counter = Arc::clone(&seen);
    let server = MockServer::start(Arc::new(move |_req| {
        if counter.fetch_add(1, Ordering::SeqCst) == 0 {
            MockReply::status(206, handler_content[..4].to_vec())
                .header("Content-Range", "bytes 0-3/10")
                .header("Content-Length", "4")
        } else {
            MockReply::status(502, "upstream failed")
        }
    }));
    let (id, control) = fresh_control("hx-502");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        ThrottleConfig::unlimited(),
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    let error = download_hx(&mut ctx, &server.url("/video.mp4"), 10, Some(4))
        .await
        .expect_err("502 must fail");
    assert_eq!(error.code, "http_status");
    assert!(!error.to_wire().contains("127.0.0.1"));
    assert!(temp_files_left(&dir).is_empty());
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hx_cancel_removes_the_part_file() {
    let dir = TestDir::new();
    let content = vec![7u8; 20];
    let server = MockServer::start(hx_handler(content));
    let (id, control) = fresh_control("hx-cancel");
    let cancel_control = Arc::clone(&control);
    let sleep: SleepFn = Arc::new(move |_duration| {
        cancel_control.cancelled.store(true, Ordering::SeqCst);
        Box::pin(async {})
    });
    let config = ThrottleConfig {
        block_bytes: 4,
        max_bytes_per_sec: 40,
        request_delay_min_ms: 0,
        request_delay_max_ms: 0,
        cooldown_min_ms: 0,
        cooldown_max_ms: 0,
    };
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        config,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    let error = download_hx(&mut ctx, &server.url("/video.mp4"), 20, Some(20))
        .await
        .expect_err("cancel must abort");
    assert_eq!(error.code, "cancelled");
    assert_eq!(
        server.paths().len(),
        1,
        "only the in-flight request was made"
    );
    assert!(!dir.file("Episode.mp4").exists());
    assert!(!dir.file("Episode.mp4.part").exists());
    assert!(temp_files_left(&dir).is_empty());
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hx_paces_blocks_and_inserts_request_delays() {
    let dir = TestDir::new();
    let content: Vec<u8> = (0u8..12).collect();
    let server = MockServer::start(hx_handler(content.clone()));
    let (id, control) = fresh_control("hx-pace");
    let (sleep, recorded) = recording_sleep();
    let config = ThrottleConfig {
        block_bytes: 4,
        max_bytes_per_sec: 40, // 4 bytes -> 100ms per block
        request_delay_min_ms: 150,
        request_delay_max_ms: 150,
        cooldown_min_ms: 0,
        cooldown_max_ms: 0,
    };
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        config,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    download_hx(&mut ctx, &server.url("/video.mp4"), 12, Some(4))
        .await
        .expect("download");
    assert_eq!(server.paths().len(), 3);
    assert_eq!(server.max_in_flight(), 1);
    let sleeps = sleep_durations(&recorded);
    // A request may stream in several network chunks, so each chunk is sliced
    // into 4-byte blocks; the total block sleep must equal bytes/rate.
    let total: Duration = sleeps.iter().copied().sum();
    assert_eq!(total, Duration::from_millis(300 + 300));
    let request_delays = sleeps
        .iter()
        .filter(|duration| **duration == Duration::from_millis(150))
        .count();
    assert_eq!(
        request_delays, 2,
        "one delay before each request after the first"
    );
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hx_waits_while_paused_and_resumes_on_the_shared_command() {
    let dir = TestDir::new();
    let content: Vec<u8> = (0u8..8).collect();
    let server = MockServer::start(hx_handler(content.clone()));
    let (id, control) = fresh_control("hx-pause");
    control.paused.store(true, Ordering::SeqCst);
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        Arc::clone(&control),
        ThrottleConfig::unlimited(),
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let url = server.url("/video.mp4");
    let task = tokio::spawn(async move { download_hx(&mut ctx, &url, 8, Some(4)).await });

    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(!task.is_finished(), "paused download must not finish");
    assert!(server.paths().is_empty(), "paused download must not fetch");

    assert!(file_download::signal_download(&id, DownloadAction::Resume));
    let outcome = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("resume wakes the download")
        .expect("task join")
        .expect("download succeeds");
    assert_eq!(std::fs::read(&outcome.path).unwrap(), content);
    file_download::unregister(&id);
}

// ---------------------------------------------------------------------------
// HLS (HHPanda mse/native, STP kp)
// ---------------------------------------------------------------------------

fn route_handler(routes: Vec<(&'static str, MockReply)>) -> Handler {
    let routes: BTreeMap<String, MockReply> = routes
        .into_iter()
        .map(|(path, reply)| (path.to_string(), reply))
        .collect();
    Arc::new(move |req| {
        routes
            .get(&req.path)
            .cloned()
            .unwrap_or_else(|| MockReply::status(404, "missing"))
    })
}

#[tokio::test]
async fn download_hls_concatenates_plain_ts_segments_linearly() {
    let dir = TestDir::new();
    let playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXTINF:2.0,\n/seg/2\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
        ("/seg/1", MockReply::ok(b"BBB".to_vec())),
        ("/seg/2", MockReply::ok(b"CCC".to_vec())),
    ]));
    let (id, control) = fresh_control("hls-ts");
    let (sleep, _) = recording_sleep();
    let events = Arc::new(Mutex::new(Vec::new()));
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        ThrottleConfig::unlimited(),
        sleep,
        Arc::clone(&events),
    );

    let outcome = download_hls(&mut ctx, &server.url("/entry.m3u8"))
        .await
        .expect("hls download");
    assert_eq!(outcome.path, dir.file("Episode.ts"));
    assert_eq!(outcome.size, 9);
    assert_eq!(std::fs::read(dir.file("Episode.ts")).unwrap(), b"AAABBBCCC");
    assert_eq!(temp_files_left(&dir), vec!["Episode.ts".to_string()]);
    assert_eq!(
        server.paths(),
        vec!["/entry.m3u8", "/seg/0", "/seg/1", "/seg/2"]
    );
    assert_eq!(server.max_in_flight(), 1);
    let events = events.lock().unwrap().clone();
    assert!(events
        .iter()
        .any(|e| matches!(e, MediaDownloadProgress::Verifying { downloaded: 9, .. })));
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hls_decrypts_aes128_segments_with_explicit_iv() {
    let dir = TestDir::new();
    let key = [0x11u8; 16];
    let iv = [0x0fu8; 16];
    let plain0 = b"first-segment-plain".to_vec();
    let plain1 = b"second-segment".to_vec();
    let cipher0 = encrypt_aes128_cbc_pkcs7(&key, &iv, &plain0);
    let cipher1 = encrypt_aes128_cbc_pkcs7(&key, &iv, &plain1);
    let playlist = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"/key/0\",IV=0x0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/key/0", MockReply::ok(key.to_vec())),
        ("/seg/0", MockReply::ok(cipher0)),
        ("/seg/1", MockReply::ok(cipher1)),
    ]));
    let (id, control) = fresh_control("hls-aes");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        ThrottleConfig::unlimited(),
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    let outcome = download_hls(&mut ctx, &server.url("/entry.m3u8"))
        .await
        .expect("encrypted hls download");
    assert_eq!(outcome.path, dir.file("Episode.ts"));
    let mut expected = plain0.clone();
    expected.extend_from_slice(&plain1);
    assert_eq!(std::fs::read(dir.file("Episode.ts")).unwrap(), expected);
    assert_eq!(
        server.paths(),
        vec!["/entry.m3u8", "/key/0", "/seg/0", "/seg/1"]
    );
    assert_eq!(server.max_in_flight(), 1);
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hls_with_ext_x_map_writes_an_mp4_fmp4_file() {
    let dir = TestDir::new();
    let playlist = "#EXTM3U\n#EXT-X-MAP:URI=\"/map/0\"\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/map/0", MockReply::ok(b"INIT".to_vec())),
        ("/seg/0", MockReply::ok(b"S0".to_vec())),
        ("/seg/1", MockReply::ok(b"S1".to_vec())),
    ]));
    let (id, control) = fresh_control("hls-map");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        ThrottleConfig::unlimited(),
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    let outcome = download_hls(&mut ctx, &server.url("/entry.m3u8"))
        .await
        .expect("fmp4 download");
    assert_eq!(outcome.path, dir.file("Episode.mp4"));
    assert_eq!(std::fs::read(dir.file("Episode.mp4")).unwrap(), b"INITS0S1");
    assert_eq!(
        server.paths(),
        vec!["/entry.m3u8", "/map/0", "/seg/0", "/seg/1"]
    );
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hls_cleans_up_when_a_segment_fails() {
    let dir = TestDir::new();
    let playlist = "#EXTM3U\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
        ("/seg/1", MockReply::status(502, "upstream")),
    ]));
    let (id, control) = fresh_control("hls-fail");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        ThrottleConfig::unlimited(),
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    let error = download_hls(&mut ctx, &server.url("/entry.m3u8"))
        .await
        .expect_err("segment failure");
    assert_eq!(error.code, "http_status");
    assert!(temp_files_left(&dir).is_empty());
    file_download::unregister(&id);
}

// ---------------------------------------------------------------------------
// HHPanda parts
// ---------------------------------------------------------------------------

#[tokio::test]
async fn download_parts_saves_each_part_as_a_complete_mp4_file() {
    let dir = TestDir::new();
    let server = MockServer::start(route_handler(vec![
        ("/stream/cap/v2/sid/part/0", MockReply::ok(b"P0".to_vec())),
        (
            "/stream/cap/v2/sid/part/1",
            MockReply::ok(b"P1-bytes".to_vec()),
        ),
        ("/stream/cap/v2/sid/part/2", MockReply::ok(b"P2".to_vec())),
    ]));
    let (id, control) = fresh_control("parts-ok");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        ThrottleConfig::unlimited(),
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    let outcome = download_parts(&mut ctx, &server.url("/stream/cap/v2/sid/entry.m3u8"), 3)
        .await
        .expect("parts download");
    assert_eq!(outcome.path, dir.file("Episode.part01.mp4"));
    assert_eq!(outcome.size, 2 + 8 + 2);
    assert_eq!(
        std::fs::read(dir.file("Episode.part01.mp4")).unwrap(),
        b"P0"
    );
    assert_eq!(
        std::fs::read(dir.file("Episode.part02.mp4")).unwrap(),
        b"P1-bytes"
    );
    assert_eq!(
        std::fs::read(dir.file("Episode.part03.mp4")).unwrap(),
        b"P2"
    );
    assert_eq!(
        temp_files_left(&dir),
        vec![
            "Episode.part01.mp4".to_string(),
            "Episode.part02.mp4".to_string(),
            "Episode.part03.mp4".to_string(),
        ]
    );
    assert_eq!(
        server.paths(),
        vec![
            "/stream/cap/v2/sid/part/0",
            "/stream/cap/v2/sid/part/1",
            "/stream/cap/v2/sid/part/2",
        ]
    );
    assert_eq!(server.max_in_flight(), 1);
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_parts_removes_created_files_when_a_later_part_fails() {
    let dir = TestDir::new();
    let server = MockServer::start(route_handler(vec![
        ("/base/part/0", MockReply::ok(b"P0".to_vec())),
        ("/base/part/1", MockReply::status(502, "upstream")),
        ("/base/part/2", MockReply::ok(b"P2".to_vec())),
    ]));
    let (id, control) = fresh_control("parts-fail");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        ThrottleConfig::unlimited(),
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    let error = download_parts(&mut ctx, &server.url("/base/entry.m3u8"), 3)
        .await
        .expect_err("part 2 failure");
    assert_eq!(error.code, "http_status");
    assert!(
        temp_files_left(&dir).is_empty(),
        "created parts and temp files must be removed"
    );
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_parts_cancel_during_request_delay_cleans_up_without_more_requests() {
    let dir = TestDir::new();
    let server = MockServer::start(route_handler(vec![
        ("/base/part/0", MockReply::ok(b"P0".to_vec())),
        ("/base/part/1", MockReply::ok(b"P1".to_vec())),
        ("/base/part/2", MockReply::ok(b"P2".to_vec())),
    ]));
    let (id, control) = fresh_control("parts-cancel");
    let cancel_control = Arc::clone(&control);
    let sleep: SleepFn = Arc::new(move |_duration| {
        cancel_control.cancelled.store(true, Ordering::SeqCst);
        Box::pin(async {})
    });
    let config = ThrottleConfig {
        block_bytes: 64 * 1024,
        max_bytes_per_sec: 0,
        request_delay_min_ms: 150,
        request_delay_max_ms: 150,
        cooldown_min_ms: 0,
        cooldown_max_ms: 0,
    };
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        config,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );

    let error = download_parts(&mut ctx, &server.url("/base/entry.m3u8"), 3)
        .await
        .expect_err("cancel");
    assert_eq!(error.code, "cancelled");
    assert_eq!(server.paths(), vec!["/base/part/0"]);
    assert!(temp_files_left(&dir).is_empty());
    file_download::unregister(&id);
}

// ---------------------------------------------------------------------------
// Cooldown between episodes
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cooldown_waits_between_two_episodes_and_reports_remaining_seconds() {
    let (sleep, recorded) = recording_sleep();
    let config = ThrottleConfig {
        block_bytes: 64 * 1024,
        max_bytes_per_sec: 0,
        request_delay_min_ms: 0,
        request_delay_max_ms: 0,
        cooldown_min_ms: 5_000,
        cooldown_max_ms: 5_000,
    };
    let throttle = MediaThrottle::new(config, sleep);
    let tracker = CooldownTracker::new();
    let (id, control) = fresh_control("cooldown");
    let mut events = Vec::new();

    // First episode: no cooldown, no sleeps.
    wait_cooldown(&id, &control, &throttle, &tracker, &mut |e| events.push(e))
        .await
        .expect("first download waits nothing");
    assert!(sleep_durations(&recorded).is_empty());
    assert!(events.is_empty());

    // Second episode immediately after the first: rests 5 seconds.
    tracker.mark_finished();
    let mut events2 = Vec::new();
    wait_cooldown(&id, &control, &throttle, &tracker, &mut |e| events2.push(e))
        .await
        .expect("cooldown completes");
    let sleeps = sleep_durations(&recorded);
    let total: Duration = sleeps.iter().copied().sum();
    // mark_finished() then remaining() loses a few microseconds of elapsed time.
    assert!(total >= Duration::from_millis(4_990));
    assert!(total <= Duration::from_millis(5_000));
    assert!(total >= Duration::from_millis(config.cooldown_min_ms) - Duration::from_millis(10));
    assert!(sleeps.iter().all(|d| *d <= Duration::from_millis(250)));
    let first = events2.first().expect("cooldown progress emitted");
    match first {
        MediaDownloadProgress::Cooldown {
            download_id,
            remaining_secs,
        } => {
            assert_eq!(download_id, &id);
            assert_eq!(*remaining_secs, 5);
        }
        other => panic!("expected Cooldown event, got {other:?}"),
    }

    // A third episode 10s after the last finish: cooldown already elapsed.
    tracker.mark_finished_at(Instant::now() - Duration::from_secs(10));
    let mut events3 = Vec::new();
    wait_cooldown(&id, &control, &throttle, &tracker, &mut |e| events3.push(e))
        .await
        .expect("elapsed cooldown waits nothing");
    assert!(events3.is_empty());
    assert_eq!(sleep_durations(&recorded).len(), sleeps.len());
    file_download::unregister(&id);
}

#[tokio::test]
async fn cooldown_can_be_cancelled_while_waiting() {
    let (id, control) = fresh_control("cooldown-cancel");
    let cancel_control = Arc::clone(&control);
    let sleep: SleepFn = Arc::new(move |_duration| {
        cancel_control.cancelled.store(true, Ordering::SeqCst);
        Box::pin(async {})
    });
    let config = ThrottleConfig {
        block_bytes: 64 * 1024,
        max_bytes_per_sec: 0,
        request_delay_min_ms: 0,
        request_delay_max_ms: 0,
        cooldown_min_ms: 5_000,
        cooldown_max_ms: 5_000,
    };
    let throttle = MediaThrottle::new(config, sleep);
    let tracker = CooldownTracker::new();
    tracker.mark_finished();
    let mut events = Vec::new();

    let error = wait_cooldown(&id, &control, &throttle, &tracker, &mut |e| events.push(e))
        .await
        .expect_err("cancel during cooldown");
    assert_eq!(error.code, "cancelled");
    assert!(events.iter().any(|e| matches!(
        e,
        MediaDownloadProgress::Cooldown {
            remaining_secs: 5,
            ..
        }
    )));
    file_download::unregister(&id);
}

// ---------------------------------------------------------------------------
// Configurable cooldown (random default, custom fixed/range, off)
// ---------------------------------------------------------------------------

#[test]
fn cooldown_range_validates_clamps_and_falls_back_to_default() {
    let custom = |min_secs: f64, max_secs: f64| Some(MediaDownloadCooldown { min_secs, max_secs });
    assert_eq!(cooldown_range_ms(None), (20_000, 40_000));
    assert_eq!(cooldown_range_ms(custom(12.5, 12.5)), (12_500, 12_500));
    assert_eq!(cooldown_range_ms(custom(12.5, 30.5)), (12_500, 30_500));
    assert_eq!(cooldown_range_ms(custom(10.0, 25.0)), (10_000, 25_000));
    assert_eq!(cooldown_range_ms(custom(0.0, 0.0)), (0, 0));
    assert_eq!(cooldown_range_ms(custom(0.0, 3600.0)), (0, 3_600_000));

    // Clamp the upper bound to one hour, including when min itself is larger.
    assert_eq!(cooldown_range_ms(custom(0.0, 9_999.0)), (0, 3_600_000));
    assert_eq!(
        cooldown_range_ms(custom(4_000.0, 5_000.0)),
        (3_600_000, 3_600_000)
    );

    // Negative, inverted and non-finite input fall back to the safe 20–40s default.
    for invalid in [
        custom(-1.0, 10.0),
        custom(0.0, -1.0),
        custom(30.0, 10.0),
        custom(f64::NAN, 10.0),
        custom(10.0, f64::NAN),
        custom(f64::INFINITY, 10.0),
        custom(10.0, f64::NEG_INFINITY),
    ] {
        assert_eq!(cooldown_range_ms(invalid), (20_000, 40_000));
    }
}

#[tokio::test]
async fn cooldown_custom_fixed_decimal_waits_exact_delay_and_reports_progress() {
    let (min_ms, max_ms) = cooldown_range_ms(Some(MediaDownloadCooldown {
        min_secs: 12.5,
        max_secs: 12.5,
    }));
    let config = ThrottleConfig {
        cooldown_min_ms: min_ms,
        cooldown_max_ms: max_ms,
        ..ThrottleConfig::unlimited()
    };
    let (sleep, recorded) = recording_sleep();
    let throttle = MediaThrottle::new(config, sleep);
    let tracker = CooldownTracker::new();
    let (id, control) = fresh_control("cooldown-fixed-decimal");
    let mut events = Vec::new();
    tracker.mark_finished();

    wait_cooldown(&id, &control, &throttle, &tracker, &mut |e| events.push(e))
        .await
        .expect("fixed decimal cooldown completes");

    let sleeps = sleep_durations(&recorded);
    let total: Duration = sleeps.iter().copied().sum();
    assert!(total >= Duration::from_millis(12_490), "total {total:?}");
    assert!(total <= Duration::from_millis(12_500), "total {total:?}");
    assert!(sleeps.iter().all(|d| *d <= Duration::from_millis(250)));
    match events.first().expect("cooldown progress emitted") {
        MediaDownloadProgress::Cooldown {
            download_id,
            remaining_secs,
        } => {
            assert_eq!(download_id, &id);
            assert_eq!(*remaining_secs, 13);
        }
        other => panic!("expected Cooldown event, got {other:?}"),
    }
    file_download::unregister(&id);
}

#[tokio::test]
async fn cooldown_custom_range_picks_inside_decimal_bounds() {
    let (min_ms, max_ms) = cooldown_range_ms(Some(MediaDownloadCooldown {
        min_secs: 12.5,
        max_secs: 30.5,
    }));
    let config = ThrottleConfig {
        cooldown_min_ms: min_ms,
        cooldown_max_ms: max_ms,
        ..ThrottleConfig::unlimited()
    };
    for _ in 0..100 {
        assert!((12_500..=30_500).contains(&config.cooldown_ms()));
    }

    let (sleep, recorded) = recording_sleep();
    let throttle = MediaThrottle::new(config, sleep);
    let tracker = CooldownTracker::new();
    let (id, control) = fresh_control("cooldown-custom-range");
    let mut events = Vec::new();
    tracker.mark_finished();

    wait_cooldown(&id, &control, &throttle, &tracker, &mut |e| events.push(e))
        .await
        .expect("range cooldown completes");

    let total: Duration = sleep_durations(&recorded).iter().copied().sum();
    assert!(total >= Duration::from_millis(12_490), "total {total:?}");
    assert!(total <= Duration::from_millis(30_500), "total {total:?}");
    match events.first().expect("cooldown progress emitted") {
        MediaDownloadProgress::Cooldown { remaining_secs, .. } => {
            assert!((13..=31).contains(remaining_secs));
        }
        other => panic!("expected Cooldown event, got {other:?}"),
    }
    file_download::unregister(&id);
}

#[tokio::test]
async fn cooldown_off_waits_nothing_even_right_after_a_finished_download() {
    let (min_ms, max_ms) = cooldown_range_ms(Some(MediaDownloadCooldown {
        min_secs: 0.0,
        max_secs: 0.0,
    }));
    let config = ThrottleConfig {
        cooldown_min_ms: min_ms,
        cooldown_max_ms: max_ms,
        ..ThrottleConfig::unlimited()
    };
    let (sleep, recorded) = recording_sleep();
    let throttle = MediaThrottle::new(config, sleep);
    let tracker = CooldownTracker::new();
    let (id, control) = fresh_control("cooldown-off");
    let mut events = Vec::new();
    tracker.mark_finished();

    wait_cooldown(&id, &control, &throttle, &tracker, &mut |e| events.push(e))
        .await
        .expect("off cooldown returns immediately");

    assert!(sleep_durations(&recorded).is_empty());
    assert!(events.is_empty());
    file_download::unregister(&id);
}

#[tokio::test]
async fn cooldown_custom_fixed_decimal_can_be_cancelled_while_waiting() {
    let (id, control) = fresh_control("cooldown-fixed-cancel");
    let cancel_control = Arc::clone(&control);
    let sleep: SleepFn = Arc::new(move |_duration| {
        cancel_control.cancelled.store(true, Ordering::SeqCst);
        Box::pin(async {})
    });
    let config = ThrottleConfig {
        cooldown_min_ms: 12_500,
        cooldown_max_ms: 12_500,
        ..ThrottleConfig::unlimited()
    };
    let throttle = MediaThrottle::new(config, sleep);
    let tracker = CooldownTracker::new();
    tracker.mark_finished();
    let mut events = Vec::new();

    let error = wait_cooldown(&id, &control, &throttle, &tracker, &mut |e| events.push(e))
        .await
        .expect_err("cancel during custom cooldown");
    assert_eq!(error.code, "cancelled");
    assert!(events.iter().any(|e| matches!(
        e,
        MediaDownloadProgress::Cooldown {
            remaining_secs: 13,
            ..
        }
    )));
    file_download::unregister(&id);
}

#[test]
fn download_requests_deserialize_optional_cooldown() {
    let hhpanda_without: HhpandaDownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d1",
        "destPath": "C:/tmp/episode",
        "candidates": [{ "episodeId": "ve1_1234567890abcdef12345678", "quality": "4k" }]
    }))
    .expect("hhpanda request without cooldown parses");
    assert_eq!(hhpanda_without.cooldown, None);

    let hhpanda_with: HhpandaDownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d1",
        "destPath": "C:/tmp/episode",
        "candidates": [],
        "cooldown": { "minSecs": 12.5, "maxSecs": 30.5 }
    }))
    .expect("hhpanda request with cooldown parses");
    assert_eq!(
        hhpanda_with.cooldown,
        Some(MediaDownloadCooldown {
            min_secs: 12.5,
            max_secs: 30.5
        })
    );

    let stp_without: StpDownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d2",
        "destPath": "C:/tmp/episode",
        "showId": "vs2_1234567890abcdef12345678",
        "ep": "tap-5"
    }))
    .expect("stp request without cooldown parses");
    assert_eq!(stp_without.cooldown, None);

    let stp_with: StpDownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d2",
        "destPath": "C:/tmp/episode",
        "showId": "vs2_1234567890abcdef12345678",
        "ep": "tap-5",
        "cooldown": { "minSecs": 0, "maxSecs": 0 }
    }))
    .expect("stp request with cooldown parses");
    assert_eq!(
        stp_with.cooldown,
        Some(MediaDownloadCooldown {
            min_secs: 0.0,
            max_secs: 0.0
        })
    );
}

// ---------------------------------------------------------------------------
// Command-layer helpers
// ---------------------------------------------------------------------------

fn dummy_resolved(sv: u8, title: &str) -> HhpandaResolveResult {
    HhpandaResolveResult {
        engine: "parts".to_string(),
        qtype: String::new(),
        sv,
        video_id: "vid".to_string(),
        source: None,
        embed_url: None,
        codec: None,
        title: Some(title.to_string()),
        provider_id: None,
        replicas: serde_json::json!([]),
        has_hls: false,
        intro_secs: None,
        outro_secs: None,
        square_pixels: None,
        master: None,
        playlists: BTreeMap::new(),
        keys: serde_json::json!({}),
        parts: Vec::new(),
    }
}

#[tokio::test]
async fn resolve_hhpanda_first_falls_back_in_candidate_order() {
    let show_id = crate::source_registry::register_hhpanda_show(
        "test-show",
        "https://example.invalid/test-show",
        None,
    );
    let ep1 = crate::source_registry::register_hhpanda_episode(
        &show_id,
        "test-show",
        "1",
        "tap-1",
        1,
        "https://example.invalid/1",
    );
    let ep2 = crate::source_registry::register_hhpanda_episode(
        &show_id,
        "test-show",
        "2",
        "tap-1",
        1,
        "https://example.invalid/2",
    );
    let ep3 = crate::source_registry::register_hhpanda_episode(
        &show_id,
        "test-show",
        "3",
        "tap-1",
        2,
        "https://example.invalid/3",
    );
    let candidates = vec![
        HhpandaDownloadCandidate {
            episode_id: ep1,
            quality: "4k".to_string(),
        },
        HhpandaDownloadCandidate {
            episode_id: ep2,
            quality: "1080".to_string(),
        },
        HhpandaDownloadCandidate {
            episode_id: ep3,
            quality: "4k".to_string(),
        },
    ];
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seen_ref = Arc::clone(&seen);
    let resolved = resolve_hhpanda_first(&candidates, move |post_id, ep, sv, quality| {
        let seen_ref = Arc::clone(&seen_ref);
        async move {
            seen_ref
                .lock()
                .unwrap()
                .push((post_id.clone(), ep, sv, quality));
            if post_id == "2" {
                Ok(dummy_resolved(sv, "second"))
            } else {
                Err("quality_unavailable [resolve]: missing".to_string())
            }
        }
    })
    .await
    .expect("second candidate resolves");
    assert_eq!(resolved.title.as_deref(), Some("second"));
    assert_eq!(resolved.sv, 1);
    let calls = seen.lock().unwrap().clone();
    assert_eq!(
        calls,
        vec![
            ("1".to_string(), "tap-1".to_string(), 1, "4k".to_string()),
            ("2".to_string(), "tap-1".to_string(), 1, "1080".to_string()),
        ]
    );

    let error = resolve_hhpanda_first(&candidates, |_post_id, _ep, _sv, _quality| async {
        Err("quality_unavailable [resolve]: missing".to_string())
    })
    .await
    .expect_err("all candidates fail");
    assert_eq!(error.code, "media_unavailable");

    let error = resolve_hhpanda_first(&[], |_post_id, _ep, _sv, _quality| async {
        panic!("must not be called without candidates")
    })
    .await
    .expect_err("empty candidates");
    assert_eq!(error.code, "media_unavailable");
}

#[test]
fn resolve_output_base_strips_only_known_media_extensions() {
    let base = resolve_output_base("C:\\Downloads\\Tập 1.mp4");
    assert_eq!(base, PathBuf::from("C:\\Downloads\\Tập 1"));
    let base = resolve_output_base("C:\\Downloads\\Tập 1.TS");
    assert_eq!(base, PathBuf::from("C:\\Downloads\\Tập 1"));
    let base = resolve_output_base("C:\\Downloads\\Tập 1");
    assert_eq!(base, PathBuf::from("C:\\Downloads\\Tập 1"));
    let base = resolve_output_base("C:\\Downloads\\notes.txt");
    assert_eq!(base, PathBuf::from("C:\\Downloads\\notes.txt"));
}

#[test]
fn single_media_download_slot_rejects_concurrent_downloads_until_released() {
    static TEST_FLAG: AtomicBool = AtomicBool::new(false);
    let guard = try_acquire_active(&TEST_FLAG).expect("first slot");
    let error = try_acquire_active(&TEST_FLAG).expect_err("second must be rejected");
    assert_eq!(error.code, "already_in_progress");
    drop(guard);
    let guard = try_acquire_active(&TEST_FLAG).expect("slot released");
    drop(guard);
}

#[test]
fn error_wire_format_is_code_colon_detail() {
    let error = MediaDownloadError::new("media_unavailable", "no source");
    assert_eq!(error.to_wire(), "media_unavailable: no source");
    assert_eq!(
        MediaDownloadError::cancelled().to_wire(),
        "cancelled: the download was cancelled"
    );
}

#[allow(dead_code)]
fn outcome_type_check(outcome: &DownloadOutcome) -> &PathBuf {
    &outcome.path
}
