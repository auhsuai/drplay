//! Integration tests for the media downloader: a local tiny_http server
//! stands in for the stream relay; sleeps are recorded instead of awaited so
//! the rate/delay assertions run instantly.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::commands::{resolve_hhpanda_first, resolve_output_base, try_acquire_active};
use super::engine::{
    download_hls, download_hls_with_recovery, download_hx, download_parts, download_subtitle_vtt,
    media_http_client, DownloadCtx, DownloadOutcome, HlsRecovery, MAX_HLS_RECOVERIES,
};
use super::playlist::encrypt_aes128_cbc_pkcs7;
use super::source3::{
    default_source3_file_base, sanitize_windows_file_component, source3_recovery_retryable,
};
use super::throttle::{MediaThrottle, SleepFn};
use super::types::{
    DownloadSpeed, HhpandaDownloadCandidate, HhpandaDownloadRequest, MediaDownloadError,
    MediaDownloadProgress, Source3DownloadRequest, StpDownloadRequest,
};
use crate::file_download::{self, DownloadAction, DownloadControl};
use crate::hhpanda::HhpandaResolveResult;
use crate::source_registry::Source3EpisodeRecord;
use crate::stream_proxy::server::{spawn_proxy_with_source3_and_retry, ErrorSink, RetryPolicy};
use crate::stream_proxy::{Source3StreamHub, TokenSource};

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
    speed: DownloadSpeed,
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
        MediaThrottle::new(speed, sleep),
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
        DownloadSpeed::Fast,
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
        DownloadSpeed::Fast,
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
        DownloadSpeed::Fast,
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
    let (id, control) = fresh_control("hx-cancel");
    let content = vec![7u8; 20];
    let base_handler = hx_handler(content);
    let cancel_control = Arc::clone(&control);
    let server = MockServer::start(Arc::new(move |req| {
        cancel_control.cancelled.store(true, Ordering::SeqCst);
        base_handler(req)
    }));
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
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
        DownloadSpeed::Fast,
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
        DownloadSpeed::Fast,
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
        DownloadSpeed::Fast,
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
        DownloadSpeed::Fast,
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
        DownloadSpeed::Fast,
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
        DownloadSpeed::Fast,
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
        DownloadSpeed::Fast,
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
async fn download_parts_cancel_mid_part_cleans_up_without_more_requests() {
    let dir = TestDir::new();
    let (id, control) = fresh_control("parts-cancel");
    let cancel_control = Arc::clone(&control);
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/base/part/0" => {
            cancel_control.cancelled.store(true, Ordering::SeqCst);
            MockReply::ok(b"P0".to_vec())
        }
        "/base/part/1" => MockReply::ok(b"P1".to_vec()),
        "/base/part/2" => MockReply::ok(b"P2".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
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

#[test]
fn download_requests_default_speed_and_ignore_legacy_cooldown() {
    let hhpanda_without: HhpandaDownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d1",
        "destPath": "C:/tmp/episode",
        "candidates": [{ "episodeId": "ve1_1234567890abcdef12345678", "quality": "4k" }]
    }))
    .expect("hhpanda request without speed parses");
    assert_eq!(hhpanda_without.speed, DownloadSpeed::Medium);

    let hhpanda_legacy: HhpandaDownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d1",
        "destPath": "C:/tmp/episode",
        "candidates": [],
        "cooldown": { "minSecs": 12.5, "maxSecs": 30.5 }
    }))
    .expect("legacy cooldown field is ignored");
    assert_eq!(hhpanda_legacy.speed, DownloadSpeed::Medium);

    let hhpanda_slow: HhpandaDownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d1",
        "destPath": "C:/tmp/episode",
        "candidates": [],
        "speed": "slow"
    }))
    .expect("speed parses");
    assert_eq!(hhpanda_slow.speed, DownloadSpeed::Slow);

    let stp_without: StpDownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d2",
        "destPath": "C:/tmp/episode",
        "showId": "vs2_1234567890abcdef12345678",
        "ep": "tap-5"
    }))
    .expect("stp request without speed parses");
    assert_eq!(stp_without.speed, DownloadSpeed::Medium);

    let stp_fast: StpDownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d2",
        "destPath": "C:/tmp/episode",
        "showId": "vs2_1234567890abcdef12345678",
        "ep": "tap-5",
        "speed": "fast"
    }))
    .expect("stp speed parses");
    assert_eq!(stp_fast.speed, DownloadSpeed::Fast);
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

#[tokio::test]
async fn rate_limit_429_respects_retry_after_and_retries_bounded() {
    use super::engine::MAX_RATE_LIMIT_RETRIES;

    let dir = TestDir::new();
    let entry_hits = Arc::new(AtomicUsize::new(0));
    let entry_hits_handler = Arc::clone(&entry_hits);
    let playlist = "#EXTM3U\n#EXTINF:2.0,\n/seg/0\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/entry.m3u8" => {
            if entry_hits_handler.fetch_add(1, Ordering::SeqCst) == 0 {
                MockReply::status(429, "slow down").header("Retry-After", "3")
            } else {
                MockReply::ok(playlist.as_bytes().to_vec())
            }
        }
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (id, control) = fresh_control("hls-429-retry");
    let (sleep, recorded) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let outcome = download_hls(&mut ctx, &server.url("/entry.m3u8"))
        .await
        .expect("429 then success");
    assert_eq!(std::fs::read(&outcome.path).unwrap(), b"AAA");
    assert_eq!(entry_hits.load(Ordering::SeqCst), 2);
    let sleeps = sleep_durations(&recorded);
    let total: Duration = sleeps.iter().copied().sum();
    assert!(total >= Duration::from_secs(3), "Retry-After: {sleeps:?}");
    assert!(sleeps.iter().all(|d| *d <= Duration::from_millis(250)));
    file_download::unregister(&id);

    let always_429 = MockServer::start(route_handler(vec![(
        "/entry.m3u8",
        MockReply::status(429, "slow").header("Retry-After", "1"),
    )]));
    let fail_dir = TestDir::new();
    let (id, control) = fresh_control("hls-429-bounded");
    let (sleep, recorded) = recording_sleep();
    let mut ctx = make_ctx(
        &fail_dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let error = download_hls(&mut ctx, &always_429.url("/entry.m3u8"))
        .await
        .expect_err("429 retries exhausted");
    assert_eq!(error.code, "http_status");
    assert_eq!(error.status, Some(429));
    assert_eq!(
        always_429.paths().len(),
        1 + MAX_RATE_LIMIT_RETRIES,
        "bounded retries"
    );
    let sleeps = sleep_durations(&recorded);
    let total: Duration = sleeps.iter().copied().sum();
    assert!(total >= Duration::from_secs(MAX_RATE_LIMIT_RETRIES as u64));
    assert!(sleeps.iter().all(|d| *d <= Duration::from_millis(250)));
    assert!(temp_files_left(&fail_dir).is_empty());
    file_download::unregister(&id);
}

#[tokio::test]
async fn http_403_re_resolves_exactly_once_then_stops() {
    let dir = TestDir::new();
    let playlist =
        "#EXTM3U\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
        ("/seg/1", MockReply::status(403, "forbidden")),
    ]));
    let (id, control) = fresh_control("hls-403");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let mut recovery = FakeRecovery {
        playlist_url: server.url("/entry.m3u8"),
        calls: Arc::clone(&calls),
        fail_with: None,
    };
    let error =
        download_hls_with_recovery(&mut ctx, &server.url("/entry.m3u8"), Some(&mut recovery))
            .await
            .expect_err("403 stops after one re-resolve");
    assert_eq!(error.code, "http_status");
    assert_eq!(error.status, Some(403));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        server
            .paths()
            .iter()
            .filter(|path| *path == "/seg/1")
            .count(),
        2,
        "one original attempt + one attempt after re-resolve"
    );
    assert!(temp_files_left(&dir).is_empty());
    file_download::unregister(&id);
}

fn cancel_on_first_sleep(
    control: Arc<DownloadControl>,
    recorded: Arc<Mutex<Vec<Duration>>>,
) -> SleepFn {
    Arc::new(move |duration| {
        recorded
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(duration);
        control.cancelled.store(true, Ordering::SeqCst);
        Box::pin(async {})
    })
}

#[tokio::test]
async fn rate_limit_429_wait_is_cancelable_in_short_ticks() {
    let dir = TestDir::new();
    let server = MockServer::start(route_handler(vec![(
        "/entry.m3u8",
        MockReply::status(429, "slow down").header("Retry-After", "120"),
    )]));
    let (id, control) = fresh_control("hls-429-cancel");
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let sleep = cancel_on_first_sleep(Arc::clone(&control), Arc::clone(&recorded));
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let error = download_hls(&mut ctx, &server.url("/entry.m3u8"))
        .await
        .expect_err("cancel during Retry-After wait");
    assert_eq!(error.code, "cancelled");
    let sleeps = sleep_durations(&recorded);
    assert_eq!(sleeps.len(), 1, "stops after the first short tick");
    assert!(
        sleeps[0] <= Duration::from_millis(250),
        "wait must tick <=250ms, not sleep 120s at once: {sleeps:?}"
    );
    file_download::unregister(&id);
}

#[tokio::test]
async fn hls_pacing_rest_is_cancelable_and_pause_aware() {
    let playlist = "#EXTM3U\n#EXTINF:60.0,\n/seg/0\n#EXT-X-ENDLIST\n";

    // Cancel during the pacing rest: stops quickly, cleans the part file.
    let dir = TestDir::new();
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
    ]));
    let (id, control) = fresh_control("hls-pace-cancel");
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let sleep = cancel_on_first_sleep(Arc::clone(&control), Arc::clone(&recorded));
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Medium,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let error = download_hls(&mut ctx, &server.url("/entry.m3u8"))
        .await
        .expect_err("cancel during pacing rest");
    assert_eq!(error.code, "cancelled");
    let sleeps = sleep_durations(&recorded);
    assert_eq!(sleeps.len(), 1, "stops after first tick");
    assert!(sleeps[0] <= Duration::from_millis(250), "{sleeps:?}");
    assert!(temp_files_left(&dir).is_empty());
    file_download::unregister(&id);

    // Pause during the pacing rest: no further ticks while paused; resume
    // finishes the remaining rest and publishes the file.
    let pause_dir = TestDir::new();
    let pause_server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
    ]));
    let (id, control) = fresh_control("hls-pace-pause");
    let pause_control = Arc::clone(&control);
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let recorded_sink = Arc::clone(&recorded);
    let first_tick = Arc::new(AtomicBool::new(true));
    let first_tick_sink = Arc::clone(&first_tick);
    let sleep: SleepFn = Arc::new(move |duration| {
        recorded_sink
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(duration);
        if first_tick_sink.swap(false, Ordering::SeqCst) {
            pause_control.paused.store(true, Ordering::SeqCst);
        }
        Box::pin(async {})
    });
    let mut ctx = make_ctx(
        &pause_dir,
        id.clone(),
        control,
        DownloadSpeed::Medium,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let url = pause_server.url("/entry.m3u8");
    let task = tokio::spawn(async move { download_hls(&mut ctx, &url).await });
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(!task.is_finished(), "must stay paused during pacing rest");
    assert_eq!(
        sleep_durations(&recorded).len(),
        1,
        "no further pacing ticks while paused"
    );
    assert!(file_download::signal_download(&id, DownloadAction::Resume));
    let outcome = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("resume finishes pacing rest")
        .expect("task join")
        .expect("download succeeds");
    assert_eq!(std::fs::read(&outcome.path).unwrap(), b"AAA");
    let sleeps = sleep_durations(&recorded);
    let total: Duration = sleeps.iter().copied().sum();
    assert!(total >= Duration::from_millis(4_250), "{sleeps:?}");
    assert!(total <= Duration::from_millis(5_750), "{sleeps:?}");
    assert!(sleeps.iter().all(|d| *d <= Duration::from_millis(250)));
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hls_paces_slow_and_medium_by_content_window_and_fast_never_sleeps() {
    let playlist = "#EXTM3U\n#EXTINF:60.0,\n/seg/0\n#EXT-X-ENDLIST\n";
    for (speed, min_ms, max_ms) in [
        (DownloadSpeed::Slow, 6_375, 8_625),
        (DownloadSpeed::Medium, 4_250, 5_750),
    ] {
        let dir = TestDir::new();
        let server = MockServer::start(route_handler(vec![
            ("/entry.m3u8", MockReply::ok(playlist)),
            ("/seg/0", MockReply::ok(b"AAA".to_vec())),
        ]));
        let (id, control) = fresh_control("hls-pace");
        let (sleep, recorded) = recording_sleep();
        let mut ctx = make_ctx(
            &dir,
            id.clone(),
            control,
            speed,
            sleep,
            Arc::new(Mutex::new(Vec::new())),
        );
        download_hls(&mut ctx, &server.url("/entry.m3u8"))
            .await
            .expect("download");
        let sleeps = sleep_durations(&recorded);
        assert!(!sleeps.is_empty(), "one 60s content window => rest ticks");
        let total: Duration = sleeps.iter().copied().sum();
        assert!(
            total >= Duration::from_millis(min_ms),
            "{speed:?} {sleeps:?}"
        );
        assert!(
            total <= Duration::from_millis(max_ms),
            "{speed:?} {sleeps:?}"
        );
        assert!(sleeps.iter().all(|d| *d <= Duration::from_millis(250)));
        file_download::unregister(&id);
    }

    let dir = TestDir::new();
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
    ]));
    let (id, control) = fresh_control("hls-fast");
    let (sleep, recorded) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    download_hls(&mut ctx, &server.url("/entry.m3u8"))
        .await
        .expect("fast download");
    assert!(sleep_durations(&recorded).is_empty());
    file_download::unregister(&id);
}

// ---------------------------------------------------------------------------
// Video source 3 (Rophim) download support
// ---------------------------------------------------------------------------

#[test]
fn source3_download_request_deserializes_defaults_and_fields() {
    let minimal: Source3DownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d3",
        "episodeId": "ve3_1234567890abcdef12345678"
    }))
    .expect("source3 request with defaults parses");
    assert_eq!(minimal.download_id, "d3");
    assert_eq!(minimal.episode_id, "ve3_1234567890abcdef12345678");
    assert_eq!(minimal.dest_path, "");
    assert_eq!(minimal.show_title, None);
    assert_eq!(minimal.speed, DownloadSpeed::Medium);

    let full: Source3DownloadRequest = serde_json::from_value(serde_json::json!({
        "downloadId": "d3",
        "destPath": "C:/tmp/tap-11",
        "episodeId": "ve3_1234567890abcdef12345678",
        "showTitle": "Đấu La Đại Lục",
        "cooldown": { "minSecs": 0, "maxSecs": 0 }
    }))
    .expect("source3 request with fields parses (legacy cooldown ignored)");
    assert_eq!(full.dest_path, "C:/tmp/tap-11");
    assert_eq!(full.show_title.as_deref(), Some("Đấu La Đại Lục"));
    assert_eq!(full.speed, DownloadSpeed::Medium);
}

#[test]
fn source3_default_file_name_uses_required_format_and_handles_missing_parts() {
    assert_eq!(
        default_source3_file_base(Some("Đấu La Đại Lục"), "11", "Tập 11"),
        "Tập 11 - Đấu La Đại Lục - Rophim"
    );
    assert_eq!(
        default_source3_file_base(Some("  "), "11", "Tập 11"),
        "Tập 11 - Rophim"
    );
    assert_eq!(
        default_source3_file_base(None, "", "Tập 11"),
        "Tập 11 - Rophim"
    );
    assert_eq!(
        default_source3_file_base(Some("Phim A"), "", ""),
        "Phim A - Rophim"
    );
    assert_eq!(default_source3_file_base(None, "", ""), "Rophim");
}

#[test]
fn source3_file_name_sanitizer_is_windows_safe_and_keeps_vietnamese_utf8() {
    assert_eq!(
        sanitize_windows_file_component(r#"A<B>:C"D/E\F|G?H*I"#),
        "A B C D E F G H I"
    );
    assert_eq!(sanitize_windows_file_component("  Tập 11...  "), "Tập 11");
    assert_eq!(sanitize_windows_file_component("CON"), "_CON");
    assert_eq!(sanitize_windows_file_component("nul.ts"), "_nul.ts");
    assert_eq!(
        sanitize_windows_file_component("\u{0007}Tên\tphim\n"),
        "Tên phim"
    );
    assert_eq!(sanitize_windows_file_component(""), "video");
    let long = "á".repeat(300);
    let capped = sanitize_windows_file_component(&long);
    assert!(capped.chars().count() <= 120);
    assert!(capped.chars().all(|ch| ch == 'á'));
}

#[test]
fn source3_recovery_only_retries_session_token_or_transient_errors() {
    for status in [401, 403, 404, 410, 502, 503] {
        let error = MediaDownloadError::with_http_status("http_status", "relay", status);
        assert!(
            source3_recovery_retryable(&error),
            "HTTP {status} must be recoverable"
        );
    }
    assert!(source3_recovery_retryable(&MediaDownloadError::new(
        "network",
        "transient"
    )));
    assert!(source3_recovery_retryable(&MediaDownloadError::new(
        "idle_timeout",
        "stalled"
    )));

    for error in [
        MediaDownloadError::with_http_status("http_status", "bad request", 400),
        MediaDownloadError::new("io", "disk full"),
        MediaDownloadError::cancelled(),
        MediaDownloadError::already_exists(),
        MediaDownloadError::unsupported("bad playlist"),
        MediaDownloadError::new("size_mismatch", "short"),
        MediaDownloadError::new("media_unavailable", "no bytes"),
    ] {
        assert!(
            !source3_recovery_retryable(&error),
            "non-session error must not trigger re-resolve: {error}"
        );
    }
}

struct FakeRecovery {
    playlist_url: String,
    calls: Arc<AtomicUsize>,
    fail_with: Option<&'static str>,
}

impl HlsRecovery for FakeRecovery {
    fn should_retry(&self, error: &MediaDownloadError) -> bool {
        source3_recovery_retryable(error)
    }

    fn recover<'a>(
        &'a mut self,
    ) -> Pin<Box<dyn Future<Output = Result<String, MediaDownloadError>> + Send + 'a>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if let Some(detail) = self.fail_with {
                return Err(MediaDownloadError::media_unavailable(detail));
            }
            Ok(self.playlist_url.clone())
        })
    }
}

#[tokio::test]
async fn download_hls_with_recovery_resumes_the_failed_segment_without_restarting() {
    let dir = TestDir::new();
    let playlist = "#EXTM3U\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXTINF:2.0,\n/seg/2\n#EXT-X-ENDLIST\n";
    let seg1_hits = Arc::new(AtomicUsize::new(0));
    let seg1_hits_handler = Arc::clone(&seg1_hits);
    let server = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/entry.m3u8" => MockReply::ok(playlist.as_bytes().to_vec()),
        "/seg/0" => MockReply::ok(b"AAA".to_vec()),
        "/seg/1" => {
            if seg1_hits_handler.fetch_add(1, Ordering::SeqCst) == 0 {
                MockReply::status(404, "session expired")
            } else {
                MockReply::ok(b"BBB".to_vec())
            }
        }
        "/seg/2" => MockReply::ok(b"CCC".to_vec()),
        _ => MockReply::status(404, "missing"),
    }));
    let (id, control) = fresh_control("hls-recover");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let mut recovery = FakeRecovery {
        playlist_url: server.url("/entry.m3u8"),
        calls: Arc::clone(&calls),
        fail_with: None,
    };

    let outcome =
        download_hls_with_recovery(&mut ctx, &server.url("/entry.m3u8"), Some(&mut recovery))
            .await
            .expect("recovers and finishes");

    assert_eq!(outcome.path, dir.file("Episode.ts"));
    assert_eq!(std::fs::read(&outcome.path).unwrap(), b"AAABBBCCC");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(seg1_hits.load(Ordering::SeqCst), 2);
    let paths = server.paths();
    assert_eq!(
        paths.iter().filter(|path| *path == "/seg/0").count(),
        1,
        "must continue from the failed segment, not restart"
    );
    assert_eq!(paths.iter().filter(|path| *path == "/seg/1").count(), 2);
    assert_eq!(paths.iter().filter(|path| *path == "/seg/2").count(), 1);
    assert_eq!(paths.iter().filter(|path| *path == "/entry.m3u8").count(), 2);
    assert_eq!(temp_files_left(&dir), vec!["Episode.ts".to_string()]);
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hls_with_recovery_stops_after_the_budget_and_cleans_up() {
    let dir = TestDir::new();
    let playlist =
        "#EXTM3U\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
        ("/seg/1", MockReply::status(502, "upstream token expired")),
    ]));
    let (id, control) = fresh_control("hls-budget");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let mut recovery = FakeRecovery {
        playlist_url: server.url("/entry.m3u8"),
        calls: Arc::clone(&calls),
        fail_with: None,
    };

    let error =
        download_hls_with_recovery(&mut ctx, &server.url("/entry.m3u8"), Some(&mut recovery))
            .await
            .expect_err("budget exhausted must fail");

    assert_eq!(error.code, "http_status");
    assert_eq!(error.status, Some(502));
    assert_eq!(calls.load(Ordering::SeqCst), MAX_HLS_RECOVERIES);
    assert_eq!(
        server
            .paths()
            .iter()
            .filter(|path| *path == "/seg/1")
            .count(),
        1 + MAX_HLS_RECOVERIES
    );
    assert!(
        temp_files_left(&dir).is_empty(),
        "failed download must remove the part file"
    );
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hls_with_recovery_does_not_retry_non_session_errors() {
    let dir = TestDir::new();
    let playlist =
        "#EXTM3U\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
        ("/seg/1", MockReply::status(400, "bad request")),
    ]));
    let (id, control) = fresh_control("hls-no-retry");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let mut recovery = FakeRecovery {
        playlist_url: server.url("/entry.m3u8"),
        calls: Arc::clone(&calls),
        fail_with: None,
    };

    let error =
        download_hls_with_recovery(&mut ctx, &server.url("/entry.m3u8"), Some(&mut recovery))
            .await
            .expect_err("400 must fail immediately");

    assert_eq!(error.code, "http_status");
    assert_eq!(error.status, Some(400));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(temp_files_left(&dir).is_empty());
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hls_with_recovery_returns_recovery_failure_controlled() {
    let dir = TestDir::new();
    let playlist =
        "#EXTM3U\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
        ("/seg/1", MockReply::status(502, "upstream token expired")),
    ]));
    let (id, control) = fresh_control("hls-recover-fail");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let mut recovery = FakeRecovery {
        playlist_url: server.url("/entry.m3u8"),
        calls: Arc::clone(&calls),
        fail_with: Some("session refresh failed"),
    };

    let error =
        download_hls_with_recovery(&mut ctx, &server.url("/entry.m3u8"), Some(&mut recovery))
            .await
            .expect_err("recovery failure must fail the download");

    assert_eq!(error.code, "media_unavailable");
    assert_eq!(error.detail, "session refresh failed");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(temp_files_left(&dir).is_empty());
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_hls_with_recovery_rejects_a_changed_playlist() {
    let dir = TestDir::new();
    let playlist =
        "#EXTM3U\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXTINF:2.0,\n/seg/2\n#EXT-X-ENDLIST\n";
    let changed = "#EXTM3U\n#EXTINF:2.0,\n/seg/0\n#EXTINF:2.0,\n/seg/1\n#EXT-X-ENDLIST\n";
    let server = MockServer::start(route_handler(vec![
        ("/entry.m3u8", MockReply::ok(playlist)),
        ("/changed.m3u8", MockReply::ok(changed)),
        ("/seg/0", MockReply::ok(b"AAA".to_vec())),
        ("/seg/1", MockReply::status(502, "upstream token expired")),
    ]));
    let (id, control) = fresh_control("hls-recover-changed");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let mut recovery = FakeRecovery {
        playlist_url: server.url("/changed.m3u8"),
        calls: Arc::clone(&calls),
        fail_with: None,
    };

    let error =
        download_hls_with_recovery(&mut ctx, &server.url("/entry.m3u8"), Some(&mut recovery))
            .await
            .expect_err("changed playlist must fail controlled");

    assert_eq!(error.code, "media_unavailable");
    assert!(error.detail.contains("segment count changed"), "{error}");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(temp_files_left(&dir).is_empty());
    file_download::unregister(&id);
}

#[tokio::test]
async fn download_subtitle_vtt_writes_sibling_vtt_and_skips_missing_or_empty() {
    let dir = TestDir::new();
    let vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nXin chào\n".as_bytes().to_vec();
    let server = MockServer::start(route_handler(vec![
        ("/subtitle.vtt", MockReply::ok(vtt.clone())),
        ("/empty.vtt", MockReply::ok(Vec::new())),
        ("/header-only.vtt", MockReply::ok(b"WEBVTT\n".to_vec())),
    ]));
    let (id, control) = fresh_control("subtitle");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let video = dir.file("Tập 11 - Phim - Rophim.ts");
    std::fs::write(&video, b"video").expect("write video");

    let saved = download_subtitle_vtt(&mut ctx, &server.url("/subtitle.vtt"), &video)
        .await
        .expect("subtitle download")
        .expect("subtitle saved");
    assert_eq!(saved, dir.file("Tập 11 - Phim - Rophim.vtt"));
    assert_eq!(std::fs::read(&saved).unwrap(), vtt);

    let missing = download_subtitle_vtt(&mut ctx, &server.url("/missing.vtt"), &video)
        .await
        .expect("404 subtitle is optional");
    assert!(missing.is_none());

    let empty = download_subtitle_vtt(&mut ctx, &server.url("/empty.vtt"), &video)
        .await
        .expect("empty subtitle is optional");
    assert!(empty.is_none());

    let header_only = download_subtitle_vtt(&mut ctx, &server.url("/header-only.vtt"), &video)
        .await
        .expect("header-only subtitle is optional");
    assert!(header_only.is_none());

    assert!(!dir.file("Tập 11 - Phim - Rophim.vtt.part").exists());
    file_download::unregister(&id);
}

struct TestProxyTokens;

impl TokenSource for TestProxyTokens {
    fn current(&self) -> Option<String> {
        None
    }

    fn refresh(
        self: Arc<Self>,
        _force: bool,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        Box::pin(async { Err("drive token must not be used for source3".to_string()) })
    }
}

fn dl_encode_test_pes_ts(prefix: u8, ticks: u64) -> [u8; 5] {
    let ticks = ticks & ((1u64 << 33) - 1);
    [
        (prefix << 4) | ((((ticks >> 30) & 0x07) as u8) << 1) | 0x01,
        ((ticks >> 22) & 0xFF) as u8,
        ((((ticks >> 15) & 0x7F) as u8) << 1) | 0x01,
        ((ticks >> 7) & 0xFF) as u8,
        (((ticks & 0x7F) as u8) << 1) | 0x01,
    ]
}

fn dl_make_pes_packet(
    pid: u16,
    stream_id: u8,
    pts: u64,
    dts: Option<u64>,
    pcr: Option<u64>,
    cc: u8,
) -> [u8; 188] {
    let mut packet = [0u8; 188];
    packet[0] = 0x47;
    packet[1] = 0x40 | (((pid >> 8) as u8) & 0x1F);
    packet[2] = pid as u8;
    packet[3] = if pcr.is_some() {
        0x30 | (cc & 0x0F)
    } else {
        0x10 | (cc & 0x0F)
    };
    let payload_start = if let Some(pcr) = pcr {
        packet[4] = 7;
        packet[5] = 0x10;
        let base = pcr & ((1u64 << 33) - 1);
        packet[6] = (base >> 25) as u8;
        packet[7] = (base >> 17) as u8;
        packet[8] = (base >> 9) as u8;
        packet[9] = (base >> 1) as u8;
        packet[10] = (((base & 1) as u8) << 7) | 0x7E;
        packet[11] = 0;
        12
    } else {
        4
    };
    let p = &mut packet[payload_start..];
    p[0..3].copy_from_slice(&[0, 0, 1]);
    p[3] = stream_id;
    p[4] = 0;
    p[5] = 0;
    p[6] = 0x80;
    p[7] = if dts.is_some() { 0xC0 } else { 0x80 };
    p[8] = if dts.is_some() { 10 } else { 5 };
    let pts_prefix = if dts.is_some() { 0x3 } else { 0x2 };
    p[9..14].copy_from_slice(&dl_encode_test_pes_ts(pts_prefix, pts));
    if let Some(dts) = dts {
        p[14..19].copy_from_slice(&dl_encode_test_pes_ts(0x1, dts));
    }
    packet
}

fn dl_make_continuation_packet(pid: u16, cc: u8, fill: u8) -> [u8; 188] {
    let mut packet = [fill; 188];
    packet[0] = 0x47;
    packet[1] = ((pid >> 8) as u8) & 0x1F;
    packet[2] = pid as u8;
    packet[3] = 0x10 | (cc & 0x0F);
    packet
}

fn dl_make_timestamped_ts(base_ticks: u64, fill: u8) -> Vec<u8> {
    let video = dl_make_pes_packet(
        0x100,
        0xE0,
        base_ticks + 5_400,
        Some(base_ticks + 1_800),
        Some(base_ticks + 900),
        0,
    );
    let audio = dl_make_pes_packet(0x101, 0xC0, base_ticks, None, None, 0);
    let cont = dl_make_continuation_packet(0x100, 1, fill);
    let audio2 = dl_make_pes_packet(0x101, 0xC0, base_ticks + 1_920, None, None, 1);
    let mut out = Vec::with_capacity(188 * 4);
    for packet in [video, audio, cont, audio2] {
        out.extend_from_slice(&packet);
    }
    out
}

fn dl_decode_test_pes_ts(field: &[u8]) -> u64 {
    (((field[0] & 0x0E) as u64) << 29)
        | ((field[1] as u64) << 22)
        | (((field[2] & 0xFE) as u64) << 14)
        | ((field[3] as u64) << 7)
        | ((field[4] as u64) >> 1)
}

fn dl_parse_ts_pes_dts(bytes: &[u8]) -> Vec<u64> {
    assert_eq!(bytes.len() % 188, 0, "TS length must be packet aligned");
    let mut pes = Vec::new();
    for packet in bytes.chunks_exact(188) {
        assert_eq!(packet[0], 0x47, "TS sync byte");
        let afc = (packet[3] >> 4) & 3;
        let mut payload_start = 4usize;
        if afc == 2 || afc == 3 {
            let af_len = packet[4] as usize;
            payload_start = 5 + af_len;
        }
        if !(afc == 1 || afc == 3) || packet[1] & 0x40 == 0 {
            continue;
        }
        let payload = &packet[payload_start..];
        if payload.len() < 9 || payload[0..3] != [0, 0, 1] || payload[6] & 0xC0 != 0x80 {
            continue;
        }
        let flags = (payload[7] >> 6) & 3;
        if flags == 2 || flags == 3 {
            pes.push(dl_decode_test_pes_ts(&payload[9..14]));
            if flags == 3 {
                pes.push(dl_decode_test_pes_ts(&payload[14..19]));
            }
        }
    }
    pes
}

#[tokio::test]
async fn download_hls_over_source3_relay_produces_monotonic_ts_across_discontinuity() {
    const SEC: u64 = 90_000;
    let s0 = dl_make_timestamped_ts(10 * SEC, 1);
    let s1 = dl_make_timestamped_ts(14 * SEC, 2);
    let s2 = dl_make_timestamped_ts(126_000, 3);
    let s3 = dl_make_timestamped_ts(486_000, 4);
    let (u0, u1, u2, u3) = (s0, s1, s2, s3);
    let playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:4.0,\nseg2.ts\n#EXTINF:4.0,\nseg3.ts\n#EXT-X-ENDLIST\n";
    let upstream = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/kk/disc/master.m3u8" => MockReply::ok(playlist.as_bytes().to_vec())
            .header("Content-Type", "application/vnd.apple.mpegurl"),
        "/kk/disc/seg0.ts" => MockReply::ok(u0.clone()),
        "/kk/disc/seg1.ts" => MockReply::ok(u1.clone()),
        "/kk/disc/seg2.ts" => MockReply::ok(u2.clone()),
        "/kk/disc/seg3.ts" => MockReply::ok(u3.clone()),
        _ => MockReply::status(404, "missing"),
    }));

    let hub = Source3StreamHub::with_test_options(
        Duration::from_secs(30),
        4,
        2,
        1_000_000,
        4096,
    )
    .expect("hub");
    let record = Source3EpisodeRecord {
        show_id: "vs3_0123456789abcdef01234567".to_string(),
        show_slug: "source3-disc-test".to_string(),
        source_kind: "kk".to_string(),
        server_key: "kk:vietsub".to_string(),
        server_label: "KK - Vietsub".to_string(),
        episode_key: "11".to_string(),
        episode_slug: "tap-11".to_string(),
        episode_label: "Tập 11".to_string(),
        media_kind: "hls".to_string(),
        m3u8_url: Some(upstream.url("/kk/disc/master.m3u8")),
        embed_url: None,
        subtitle_url: None,
    };
    let handle = hub
        .open_stream(&record, 0, "dl-disc-capability")
        .await
        .expect("open relay session");
    let sink: ErrorSink = Arc::new(|_, _| {});
    let proxy_port = spawn_proxy_with_source3_and_retry(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(TestProxyTokens),
        Duration::from_secs(5),
        Duration::from_secs(5),
        "dl-disc-capability".to_string(),
        Arc::clone(&hub),
        RetryPolicy::default(),
    )
    .expect("proxy");
    let entry_url = handle
        .url
        .replace("http://127.0.0.1:0", &format!("http://127.0.0.1:{proxy_port}"));

    let dir = TestDir::new();
    let (id, control) = fresh_control("hls-disc");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &dir,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let outcome = download_hls(&mut ctx, &entry_url)
        .await
        .expect("download relay playlist");

    assert_eq!(outcome.path, dir.file("Episode.ts"));
    let bytes = std::fs::read(&outcome.path).unwrap();
    assert_eq!(bytes.len(), 4 * 188 * 4);
    let pes = dl_parse_ts_pes_dts(&bytes);
    assert_eq!(pes.len(), 16);
    let segment_min: Vec<u64> = pes
        .chunks(4)
        .map(|chunk| *chunk.iter().min().expect("min timestamp"))
        .collect();
    assert_eq!(segment_min, vec![0, 4 * SEC, 8 * SEC, 12 * SEC]);
    for pair in segment_min.windows(2) {
        assert_eq!(pair[1] - pair[0], 4 * SEC, "4s EXTINF boundary");
    }
    file_download::unregister(&id);
}

fn tool_runs(program: &str, version_arg: &str) -> bool {
    std::process::Command::new(program)
        .arg(version_arg)
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn run_checked_tool(label: &str, command: &mut std::process::Command) -> String {
    let output = command
        .output()
        .unwrap_or_else(|error| panic!("{label}: spawn failed: {error}"));
    assert!(
        output.status.success(),
        "{label} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// Real-media verification for `.ts` files concatenated across an
/// `#EXT-X-DISCONTINUITY` boundary (ffmpeg -> relay normalization ->
/// download_hls -> ffprobe/mpv play + seek). Ignored by default because it
/// needs ffmpeg/ffprobe and mpv on the machine; run with:
/// `cargo test --manifest-path src-tauri/Cargo.toml --lib discontinuity_ts_real_ffmpeg_mpv_playback_and_seek -- --ignored --nocapture`
#[tokio::test]
#[ignore = "requires ffmpeg/ffprobe/mpv; run with --ignored --nocapture"]
async fn discontinuity_ts_real_ffmpeg_mpv_playback_and_seek() {
    let ffmpeg = std::env::var("DRPLAY_FFMPEG_BIN").unwrap_or_else(|_| "ffmpeg".to_string());
    let ffprobe =
        std::env::var("DRPLAY_FFPROBE_BIN").unwrap_or_else(|_| "ffprobe".to_string());
    let bundled_mpv = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("bin")
        .join("mpv-x86_64-pc-windows-msvc.exe");
    let mpv_candidates = [
        std::env::var("DRPLAY_MPV_BIN").unwrap_or_default(),
        bundled_mpv.to_string_lossy().into_owned(),
        "mpv".to_string(),
    ];
    let mpv = mpv_candidates
        .into_iter()
        .find(|candidate| !candidate.trim().is_empty() && tool_runs(candidate, "--version"));
    let (true, true, Some(mpv)) = (
        tool_runs(&ffmpeg, "-version"),
        tool_runs(&ffprobe, "-version"),
        mpv,
    ) else {
        eprintln!(
            "SKIP discontinuity_ts_real_ffmpeg_mpv_playback_and_seek: missing ffmpeg/ffprobe/mpv (ffmpeg={ffmpeg}, ffprobe={ffprobe}, bundled_mpv_exists={})",
            bundled_mpv.exists()
        );
        return;
    };

    let work = TestDir::new();
    let seg0_path = work.file("seg0.ts");
    let seg1_path = work.file("seg1.ts");
    run_checked_tool(
        "ffmpeg seg0",
        std::process::Command::new(&ffmpeg).args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=320x240:rate=25:duration=4",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=4",
            "-output_ts_offset",
            "10",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-f",
            "mpegts",
        ])
        .arg(&seg0_path),
    );
    run_checked_tool(
        "ffmpeg seg1",
        std::process::Command::new(&ffmpeg).args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x240:rate=25:duration=4",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=660:duration=4",
            "-output_ts_offset",
            "0",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-f",
            "mpegts",
        ])
        .arg(&seg1_path),
    );
    let seg0 = std::fs::read(&seg0_path).expect("read seg0");
    let seg1 = std::fs::read(&seg1_path).expect("read seg1");
    let expected_len = seg0.len() + seg1.len();
    assert!(expected_len > 100_000, "ffmpeg segments unexpectedly small");
    let playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:4.0,\nseg1.ts\n#EXT-X-ENDLIST\n";
    let upstream = MockServer::start(Arc::new(move |req| match req.path.as_str() {
        "/kk/disc/master.m3u8" => MockReply::ok(playlist.as_bytes().to_vec())
            .header("Content-Type", "application/vnd.apple.mpegurl"),
        "/kk/disc/seg0.ts" => MockReply::ok(seg0.clone()),
        "/kk/disc/seg1.ts" => MockReply::ok(seg1.clone()),
        _ => MockReply::status(404, "missing"),
    }));
    let hub = Source3StreamHub::with_test_options(
        Duration::from_secs(30),
        4,
        2,
        10_000_000,
        16_000_000,
    )
    .expect("hub");
    let record = Source3EpisodeRecord {
        show_id: "vs3_0123456789abcdef01234567".to_string(),
        show_slug: "disc-real-probe".to_string(),
        source_kind: "kk".to_string(),
        server_key: "kk:vietsub".to_string(),
        server_label: "KK - Vietsub".to_string(),
        episode_key: "1".to_string(),
        episode_slug: "tap-1".to_string(),
        episode_label: "Tập 1".to_string(),
        media_kind: "hls".to_string(),
        m3u8_url: Some(upstream.url("/kk/disc/master.m3u8")),
        embed_url: None,
        subtitle_url: None,
    };
    let handle = hub
        .open_stream(&record, 0, "disc-real-probe")
        .await
        .expect("open relay session");
    let sink: ErrorSink = Arc::new(|_, _| {});
    let proxy_port = spawn_proxy_with_source3_and_retry(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(TestProxyTokens),
        Duration::from_secs(5),
        Duration::from_secs(5),
        "disc-real-probe".to_string(),
        Arc::clone(&hub),
        RetryPolicy::default(),
    )
    .expect("proxy");
    let entry_url = handle
        .url
        .replace("http://127.0.0.1:0", &format!("http://127.0.0.1:{proxy_port}"));
    let (id, control) = fresh_control("hls-disc-real");
    let (sleep, _) = recording_sleep();
    let mut ctx = make_ctx(
        &work,
        id.clone(),
        control,
        DownloadSpeed::Fast,
        sleep,
        Arc::new(Mutex::new(Vec::new())),
    );
    let outcome = download_hls(&mut ctx, &entry_url)
        .await
        .expect("download real discontinuity playlist");
    file_download::unregister(&id);
    assert_eq!(std::fs::read(&outcome.path).unwrap().len(), expected_len);

    // ffprobe: container, streams, duration, monotonic continuous PTS.
    let duration_text = run_checked_tool(
        "ffprobe duration",
        std::process::Command::new(&ffprobe)
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=nw=1:nk=1",
            ])
            .arg(&outcome.path),
    );
    let duration: f64 = duration_text.trim().parse().expect("parse duration");
    assert!(
        (7.5..=8.6).contains(&duration),
        "unexpected duration {duration}"
    );
    let format_text = run_checked_tool(
        "ffprobe format",
        std::process::Command::new(&ffprobe)
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=format_name,start_time",
                "-of",
                "default=nw=1",
            ])
            .arg(&outcome.path),
    );
    assert!(format_text.contains("format_name=mpegts"), "{format_text}");
    assert!(format_text.contains("start_time=0.000000"), "{format_text}");
    let streams_text = run_checked_tool(
        "ffprobe streams",
        std::process::Command::new(&ffprobe)
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name,codec_type",
                "-of",
                "csv=p=0",
            ])
            .arg(&outcome.path),
    );
    assert!(streams_text.contains("h264,video"), "{streams_text}");
    assert!(streams_text.contains("aac,audio"), "{streams_text}");
    let frames_text = run_checked_tool(
        "ffprobe frames",
        std::process::Command::new(&ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "frame=pts_time",
                "-of",
                "csv=p=0",
            ])
            .arg(&outcome.path),
    );
    let pts: Vec<f64> = frames_text
        .lines()
        .filter_map(|line| {
            let raw = line.trim().trim_end_matches(',').trim();
            (!raw.is_empty()).then(|| raw.parse::<f64>().ok()).flatten()
        })
        .collect();
    assert!(pts.len() >= 150, "expected real decoded frames, got {}", pts.len());
    for pair in pts.windows(2) {
        assert!(
            pair[1] > pair[0] && pair[1] - pair[0] < 0.2,
            "PTS must stay continuous across 4s discontinuity: {} -> {}",
            pair[0],
            pair[1]
        );
    }
    assert!(pts.first().copied().unwrap_or(1.0) < 0.2);
    assert!(pts.last().copied().unwrap_or(0.0) > 7.5);
    let across_boundary = pts
        .iter()
        .filter(|pts| **pts >= 3.8 && **pts <= 4.3)
        .count();
    assert!(across_boundary >= 4, "frames around 4s boundary: {across_boundary}");

    // mpv: play and seek across the discontinuity boundary.
    let play = std::process::Command::new(&mpv)
        .args([
            "--no-config",
            "--vo=null",
            "--ao=null",
            "--frames=50",
            "--msg-level=all=warn",
        ])
        .arg(&outcome.path)
        .output()
        .expect("mpv play spawn");
    assert!(
        play.status.success(),
        "mpv play failed: {}",
        String::from_utf8_lossy(&play.stderr)
    );
    let seek = std::process::Command::new(&mpv)
        .args([
            "--no-config",
            "--vo=null",
            "--ao=null",
            "--start=5.5",
            "--frames=10",
            "--msg-level=all=warn",
        ])
        .arg(&outcome.path)
        .output()
        .expect("mpv seek spawn");
    assert!(
        seek.status.success(),
        "mpv seek failed: {}",
        String::from_utf8_lossy(&seek.stderr)
    );
    println!(
        "REAL_TS_OK path={} bytes={} duration={duration:.3} frames={} boundary_frames={across_boundary} mpv_play=0 mpv_seek=0",
        outcome.path.display(),
        std::fs::metadata(&outcome.path).unwrap().len(),
        pts.len()
    );
}
