//! Offline tests for the sieutamphim stream relay (`stp/` route) plus one
//! ignored live test (hits the real site, the Abyss chunk API and kp CDN).

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::sieutamphim::crypto::chunk_token;
use crate::sieutamphim::StpResolveResult;
use crate::stream_proxy::hhpanda::HhpandaStreamHub;
use crate::stream_proxy::server::{
    spawn_proxy_with_sieutamphim_and_retry, spawn_proxy_with_telegram_and_relays, ErrorSink,
    RetryPolicy,
};
use crate::stream_proxy::Source3StreamHub;
use crate::stream_proxy::TokenSource;

use super::sieutamphim::{
    ChunkUrlBuilder, HxWatchdogConfig, SieutamphimStreamHub, StpStreamHandle, MAX_CHUNK_ATTEMPTS,
};

const CAPABILITY: &str = "stp-test-capability";

#[test]
fn open_stream_lookup_distinguishes_format_unknown_and_missing_ep() {
    let id = crate::source_registry::register_stp_show("open-stream-lookup-test", None, None);
    let format = crate::stream_proxy::lookup_stp_show_for_open_stream("vs2_0123456789abcdef", "1")
        .expect_err("legacy 16-hex fallback id must be rejected");
    assert!(
        format.starts_with("invalid_id_format [show_id]"),
        "format error={format}"
    );
    let unknown =
        crate::stream_proxy::lookup_stp_show_for_open_stream("vs2_ffffffffffffffffffffffff", "1")
            .expect_err("canonical missing id must be unknown");
    assert!(
        unknown.starts_with("unknown_show_id [show_id]"),
        "unknown error={unknown}"
    );
    let missing_ep = crate::stream_proxy::lookup_stp_show_for_open_stream(&id, "  ")
        .expect_err("empty ep must be invalid_input");
    assert!(
        missing_ep.starts_with("invalid_input [ep]"),
        "ep error={missing_ep}"
    );
    assert!(crate::stream_proxy::lookup_stp_show_for_open_stream(&id, "1").is_ok());
}
const CLIENT_TIMEOUT: Duration = Duration::from_secs(5);
const TEST_RETRY: RetryPolicy = RetryPolicy {
    backoffs: [Duration::from_millis(10), Duration::from_millis(20)],
    retry_after_cap: Duration::from_millis(50),
};

const HX_MD5_ID: u64 = 4242;
const HX_RES_ID: u64 = 7;

struct StubTokens;

impl TokenSource for StubTokens {
    fn current(&self) -> Option<String> {
        None
    }

    fn refresh(
        self: Arc<Self>,
        _force: bool,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        Box::pin(async { Err("drive token must not be used for sieutamphim".to_string()) })
    }
}

#[derive(Clone)]
struct MockReply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl MockReply {
    fn ok(content_type: &str, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status: 200,
            headers: vec![("Content-Type".to_string(), content_type.to_string())],
            body: body.into(),
        }
    }

    fn status(status: u16) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".to_string(), "text/plain".to_string())],
            body: b"mock status".to_vec(),
        }
    }
}

#[derive(Clone, Debug)]
struct MockHit {
    method: String,
    path: String,
    range: Option<String>,
    referer: Option<String>,
    accept_encoding: Option<String>,
    user_agent: Option<String>,
}

struct MockUpstream {
    port: u16,
    hits: Arc<Mutex<Vec<MockHit>>>,
}

impl MockUpstream {
    fn hit_count(&self) -> usize {
        self.hits.lock().unwrap().len()
    }

    fn hits(&self) -> Vec<MockHit> {
        self.hits.lock().unwrap().clone()
    }
}

fn spawn_mock<F>(handler: F) -> MockUpstream
where
    F: Fn(&MockHit) -> MockReply + Send + Sync + 'static,
{
    let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").expect("mock bind"));
    let port = server.server_addr().to_ip().expect("mock ip addr").port();
    let hits = Arc::new(Mutex::new(Vec::new()));
    let handler = Arc::new(handler);
    let thread_hits = Arc::clone(&hits);
    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            let mut range = None;
            let mut referer = None;
            let mut accept_encoding = None;
            let mut user_agent = None;
            for header in request.headers() {
                let name = header.field.as_str().as_str();
                let value = header.value.as_str().to_string();
                if name.eq_ignore_ascii_case("range") {
                    range = Some(value);
                } else if name.eq_ignore_ascii_case("referer") {
                    referer = Some(value);
                } else if name.eq_ignore_ascii_case("accept-encoding") {
                    accept_encoding = Some(value);
                } else if name.eq_ignore_ascii_case("user-agent") {
                    user_agent = Some(value);
                }
            }
            let hit = MockHit {
                method: request.method().as_str().to_string(),
                path: request.url().to_string(),
                range,
                referer,
                accept_encoding,
                user_agent,
            };
            thread_hits.lock().unwrap().push(hit.clone());
            let reply = handler(&hit);
            let mut response =
                tiny_http::Response::from_data(reply.body).with_status_code(reply.status);
            for (name, value) in &reply.headers {
                if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes())
                {
                    response.add_header(header);
                }
            }
            let _ = request.respond(response);
        }
    });
    MockUpstream { port, hits }
}

fn hx_bytes(total: usize) -> Vec<u8> {
    (0..total).map(|i| ((i * 37 + 11) % 251) as u8).collect()
}

fn parse_range_bounds(raw: &str) -> Option<(u64, u64)> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    let (start_raw, end_raw) = spec.split_once('-')?;
    let start = start_raw.parse::<u64>().ok()?;
    let end = if end_raw.is_empty() {
        u64::MAX
    } else {
        end_raw.parse::<u64>().ok()?
    };
    Some((start, end))
}

fn chunk_range(range: Option<(u64, u64)>, chunk_len: u64) -> (u64, u64) {
    let (start, end) = range.unwrap_or((0, chunk_len.saturating_sub(1)));
    let start = start.min(chunk_len.saturating_sub(1));
    let end = end.min(chunk_len.saturating_sub(1)).max(start);
    (start, end)
}

fn write_chunk_206(
    stream: &mut TcpStream,
    start: u64,
    end: u64,
    chunk_len: u64,
) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 206 Partial Content\r\n\
         Content-Type: application/octet-stream\r\n\
         Content-Range: bytes {start}-{end}/{chunk_len}\r\n\
         Accept-Ranges: bytes\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n",
        end - start + 1
    );
    stream.write_all(head.as_bytes())
}

fn read_request_range(stream: &mut TcpStream) -> Option<Option<String>> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while head.len() < 16 * 1024 {
        match stream.read(&mut byte) {
            Ok(0) | Err(_) => return None,
            Ok(_) => {
                head.push(byte[0]);
                if head.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
        }
    }
    if !head.ends_with(b"\r\n\r\n") {
        return None;
    }
    let text = String::from_utf8_lossy(&head);
    let range = text.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("range")
            .then(|| value.trim().to_string())
    });
    Some(range)
}

/// Minimal TCP upstream for body-error/trickle scripts that tiny_http's
/// one-shot `MockReply` cannot express. Records every raw Range header.
fn spawn_raw_upstream<F>(handler: F) -> (u16, Arc<Mutex<Vec<Option<String>>>>)
where
    F: Fn(usize, Option<(u64, u64)>, &mut TcpStream) + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").expect("raw mock bind");
    let port = listener.local_addr().expect("raw mock addr").port();
    let hits = Arc::new(Mutex::new(Vec::new()));
    let handler = Arc::new(handler);
    let thread_hits = Arc::clone(&hits);
    std::thread::spawn(move || {
        for incoming in listener.incoming() {
            let Ok(mut stream) = incoming else {
                continue;
            };
            let handler = Arc::clone(&handler);
            let hits = Arc::clone(&thread_hits);
            std::thread::spawn(move || {
                let Some(range_raw) = read_request_range(&mut stream) else {
                    return;
                };
                let parsed = range_raw.as_deref().and_then(parse_range_bounds);
                let index = {
                    let mut guard = hits.lock().unwrap();
                    guard.push(range_raw);
                    guard.len() - 1
                };
                handler(index, parsed, &mut stream);
            });
        }
    });
    (port, hits)
}

fn chunk_index_for_token(
    token: &str,
    md5_id: u64,
    res_id: u64,
    size: u64,
    chunk_size: u64,
) -> Option<u64> {
    let chunks = size.div_ceil(chunk_size);
    (0..chunks).find(|idx| chunk_token(md5_id, res_id, size, chunk_size, *idx) == token)
}

/// Simulates the real Abyss chunk endpoint: `206` with a chunk-relative
/// `Content-Range`, `200` full chunk when no `Range`, `416` out of range.
fn chunk_reply(
    hit: &MockHit,
    size: u64,
    chunk_size: u64,
    md5_id: u64,
    res_id: u64,
    bytes: &[u8],
) -> MockReply {
    let mut segments = hit.path.split('/');
    let _ = segments.next();
    let kind = segments.next();
    let size_segment = segments.next();
    let token = segments.next();
    if kind != Some("sora") || size_segment != Some(size.to_string().as_str()) {
        return MockReply::status(404);
    }
    let Some(token) = token else {
        return MockReply::status(404);
    };
    let Some(idx) = chunk_index_for_token(token, md5_id, res_id, size, chunk_size) else {
        return MockReply::status(404);
    };
    let chunk_start = idx * chunk_size;
    let chunk_len = chunk_size.min(size - chunk_start) as usize;
    let chunk = &bytes[chunk_start as usize..chunk_start as usize + chunk_len];

    let Some(range) = hit.range.as_deref() else {
        return MockReply {
            status: 200,
            headers: vec![
                (
                    "Content-Type".to_string(),
                    "application/octet-stream".to_string(),
                ),
                ("Content-Length".to_string(), chunk_len.to_string()),
            ],
            body: chunk.to_vec(),
        };
    };
    let Some(spec) = range.strip_prefix("bytes=") else {
        return MockReply::status(400);
    };
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return MockReply::status(400);
    };
    let (Ok(start), Ok(end)) = (start_raw.parse::<usize>(), end_raw.parse::<usize>()) else {
        return MockReply::status(400);
    };
    if start > end || start >= chunk_len {
        return MockReply {
            status: 416,
            headers: vec![
                ("Content-Type".to_string(), "text/plain".to_string()),
                ("Content-Range".to_string(), format!("bytes */{chunk_len}")),
            ],
            body: Vec::new(),
        };
    }
    let end = end.min(chunk_len - 1);
    MockReply {
        status: 206,
        headers: vec![
            (
                "Content-Type".to_string(),
                "application/octet-stream".to_string(),
            ),
            (
                "Content-Range".to_string(),
                format!("bytes {start}-{end}/{chunk_len}"),
            ),
            ("Accept-Ranges".to_string(), "bytes".to_string()),
            ("Content-Length".to_string(), (end - start + 1).to_string()),
        ],
        body: chunk[start..=end].to_vec(),
    }
}

fn host_builder(pairs: &[(&str, u16)]) -> ChunkUrlBuilder {
    let map: HashMap<String, u16> = pairs
        .iter()
        .map(|(host, port)| (host.to_string(), *port))
        .collect();
    Arc::new(move |host: &str, size: u64, token: &str| {
        let port = map.get(host).copied().expect("test host mapped");
        format!("http://127.0.0.1:{port}/sora/{size}/{token}")
    })
}

fn test_hub(
    builder: ChunkUrlBuilder,
    ttl: Duration,
    max_sessions: usize,
) -> Arc<SieutamphimStreamHub> {
    SieutamphimStreamHub::with_test_chunk_url(ttl, max_sessions, builder).expect("hub")
}

fn test_hub_with_watchdog(
    builder: ChunkUrlBuilder,
    watchdog: HxWatchdogConfig,
) -> Arc<SieutamphimStreamHub> {
    SieutamphimStreamHub::with_test_chunk_url_and_watchdog(
        Duration::from_secs(60),
        8,
        builder,
        watchdog,
    )
    .expect("hub")
}

fn hx_result(size: u64, chunk_size: u64, hosts: &[&str]) -> StpResolveResult {
    let mut headers = BTreeMap::new();
    headers.insert("Referer".to_string(), "https://abysscdn.com/".to_string());
    headers.insert("Accept-Encoding".to_string(), "identity".to_string());
    StpResolveResult {
        engine: "hx".to_string(),
        server: "hx".to_string(),
        quality: Some("1080p".to_string()),
        label: Some("1080p".to_string()),
        size: Some(size),
        md5_id: Some(HX_MD5_ID),
        res_id: Some(HX_RES_ID),
        abyss_slug: Some("abyssSlug".to_string()),
        chunk_size: Some(chunk_size),
        services: hosts.iter().map(|host| host.to_string()).collect(),
        title: Some("Test Show".to_string()),
        m3u8_url: None,
        variant_url: None,
        headers,
    }
}

fn kp_result(m3u8_url: &str, variant_url: Option<&str>) -> StpResolveResult {
    StpResolveResult {
        engine: "kp".to_string(),
        server: "kp".to_string(),
        quality: Some("1080p".to_string()),
        label: Some("1080p".to_string()),
        size: None,
        md5_id: None,
        res_id: None,
        abyss_slug: None,
        chunk_size: None,
        services: Vec::new(),
        title: None,
        m3u8_url: Some(m3u8_url.to_string()),
        variant_url: variant_url.map(str::to_string),
        headers: BTreeMap::new(),
    }
}

async fn start_proxy(hub: Arc<SieutamphimStreamHub>, headers_timeout: Duration) -> u16 {
    let sink: ErrorSink = Arc::new(|_, _| {});
    spawn_proxy_with_sieutamphim_and_retry(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(StubTokens),
        headers_timeout,
        Duration::from_secs(2),
        CAPABILITY.to_string(),
        hub,
        TEST_RETRY,
    )
    .expect("relay proxy must start")
}

fn sid_from_url(url: &str) -> String {
    let (_, tail) = url.split_once("/v2/").expect("handle url has /v2/");
    tail.split('/').next().expect("sid segment").to_string()
}

fn client() -> reqwest::Client {
    reqwest::Client::new()
}

async fn get(port: u16, path: &str, range: Option<&str>) -> reqwest::Response {
    let mut request = client().get(format!("http://127.0.0.1:{port}{path}"));
    if let Some(range) = range {
        request = request.header(reqwest::header::RANGE, range);
    }
    tokio::time::timeout(CLIENT_TIMEOUT, request.send())
        .await
        .expect("client timed out")
        .expect("client request failed")
}

async fn head(port: u16, path: &str, range: Option<&str>) -> reqwest::Response {
    let mut request = client().head(format!("http://127.0.0.1:{port}{path}"));
    if let Some(range) = range {
        request = request.header(reqwest::header::RANGE, range);
    }
    tokio::time::timeout(CLIENT_TIMEOUT, request.send())
        .await
        .expect("client timed out")
        .expect("client request failed")
}

#[tokio::test]
async fn sieutamphim_relay_hx_range_is_exact_across_chunks_and_seeks() {
    let source = hx_bytes(1000);
    let source_for_mock = source.clone();
    let mock =
        spawn_mock(move |hit| chunk_reply(hit, 1000, 300, HX_MD5_ID, HX_RES_ID, &source_for_mock));
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let resolved = hx_result(1000, 300, &["a.sssrr.org"]);
    let handle: StpStreamHandle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open hx session");
    let sid = sid_from_url(&handle.url);
    let video_path = format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4");

    assert_eq!(handle.url, format!("http://127.0.0.1:{port}{video_path}"));
    assert_eq!(handle.engine, "hx");
    assert_eq!(handle.server.as_deref(), Some("hx"));
    assert_eq!(handle.quality.as_deref(), Some("1080p"));
    assert_eq!(handle.title.as_deref(), Some("Test Show"));
    let value = serde_json::to_value(&handle).expect("serialize handle");
    assert_eq!(value["url"], handle.url);
    assert_eq!(value["engine"], "hx");
    assert_eq!(value["server"], "hx");
    assert_eq!(value["quality"], "1080p");
    assert_eq!(value["title"], "Test Show");

    let cases: [(Option<&str>, usize, usize, u16); 10] = [
        (Some("bytes=0-655"), 0, 655, 206),
        (Some("bytes=250-650"), 250, 650, 206),
        (Some("bytes=450-899"), 450, 899, 206),
        (Some("bytes=950-999"), 950, 999, 206),
        (Some("bytes=950-"), 950, 999, 206),
        (Some("bytes=-120"), 880, 999, 206),
        (Some("bytes=0-"), 0, 999, 206),
        (Some("bytes=900-5000"), 900, 999, 206),
        (Some("bytes=350-399"), 350, 399, 206),
        (None, 0, 999, 200),
    ];
    for (range, expected_start, expected_end, expected_status) in cases {
        let response = get(port, &video_path, range).await;
        assert_eq!(
            response.status().as_u16(),
            expected_status,
            "range={range:?}"
        );
        assert_eq!(
            response.headers().get("content-type").unwrap(),
            "video/mp4",
            "range={range:?}"
        );
        assert_eq!(
            response.headers().get("accept-ranges").unwrap(),
            "bytes",
            "range={range:?}"
        );
        let expected_len = expected_end - expected_start + 1;
        assert_eq!(
            response.headers().get("content-length").unwrap(),
            &expected_len.to_string(),
            "range={range:?}"
        );
        if range.is_some() {
            assert_eq!(
                response.headers().get("content-range").unwrap(),
                &format!("bytes {expected_start}-{expected_end}/1000"),
                "range={range:?}"
            );
        } else {
            assert!(response.headers().get("content-range").is_none());
        }
        let body = response.bytes().await.expect("body");
        assert_eq!(
            body.as_ref(),
            &source[expected_start..=expected_end],
            "range={range:?}"
        );
    }

    let hits = mock.hits();
    assert!(!hits.is_empty());
    assert!(hits.iter().all(|hit| hit.path.starts_with("/sora/1000/")));
    assert!(hits
        .iter()
        .any(|hit| hit.range.as_deref() == Some("bytes=50-99")));
    for hit in &hits {
        assert_eq!(hit.method, "GET");
        assert_eq!(hit.referer.as_deref(), Some("https://abysscdn.com/"));
        assert_eq!(hit.accept_encoding.as_deref(), Some("identity"));
        assert!(hit
            .user_agent
            .as_deref()
            .is_some_and(|ua| ua.contains("Mozilla/5.0")));
        let token = hit.path.split('/').nth(3).expect("token segment");
        assert!(
            chunk_index_for_token(token, HX_MD5_ID, HX_RES_ID, 1000, 300).is_some(),
            "unexpected chunk token in path"
        );
    }
}

#[tokio::test]
async fn sieutamphim_relay_hx_head_and_invalid_ranges() {
    let source = hx_bytes(1000);
    let source_for_mock = source.clone();
    let mock =
        spawn_mock(move |hit| chunk_reply(hit, 1000, 300, HX_MD5_ID, HX_RES_ID, &source_for_mock));
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let resolved = hx_result(1000, 300, &["a.sssrr.org"]);
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let video_path = format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4");

    let head_full = head(port, &video_path, None).await;
    assert_eq!(head_full.status(), 200);
    assert_eq!(
        head_full.headers().get("content-type").unwrap(),
        "video/mp4"
    );
    assert_eq!(head_full.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(head_full.headers().get("content-length").unwrap(), "1000");
    assert!(head_full.headers().get("content-range").is_none());
    assert!(head_full.bytes().await.unwrap().is_empty());

    let head_range = head(port, &video_path, Some("bytes=10-19")).await;
    assert_eq!(head_range.status(), 206);
    assert_eq!(
        head_range.headers().get("content-range").unwrap(),
        "bytes 10-19/1000"
    );
    assert_eq!(head_range.headers().get("content-length").unwrap(), "10");
    assert!(head_range.bytes().await.unwrap().is_empty());

    for bad_range in [
        "bytes=1000-1100",
        "bytes=500-400",
        "bytes=-0",
        "items=0-1",
        "bytes=abc",
        "bytes=-",
        "bytes=",
        "bytes=0-1,5-6",
    ] {
        let response = get(port, &video_path, Some(bad_range)).await;
        assert_eq!(response.status(), 416, "range={bad_range:?}");
        assert_eq!(
            response.headers().get("content-range").unwrap(),
            "bytes */1000",
            "range={bad_range:?}"
        );
    }
    assert_eq!(
        mock.hit_count(),
        0,
        "HEAD/invalid ranges must not fetch chunks"
    );
}

#[tokio::test]
async fn sieutamphim_relay_hx_slices_when_upstream_ignores_range() {
    let source = hx_bytes(1000);
    let source_for_mock = source.clone();
    let mock = spawn_mock(move |hit| {
        // Always answer 200 with the whole chunk, even when Range was sent.
        let mut segments = hit.path.split('/');
        let _ = segments.next();
        let _ = segments.next();
        let _ = segments.next();
        let token = segments.next().expect("token");
        let idx =
            chunk_index_for_token(token, HX_MD5_ID, HX_RES_ID, 1000, 300).expect("known chunk");
        let start = (idx * 300) as usize;
        let len = (1000 - idx * 300).min(300) as usize;
        MockReply::ok(
            "application/octet-stream",
            source_for_mock[start..start + len].to_vec(),
        )
    });
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let resolved = hx_result(1000, 300, &["a.sssrr.org"]);
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=350-650"),
    )
    .await;
    assert_eq!(response.status(), 206);
    assert_eq!(
        response.headers().get("content-range").unwrap(),
        "bytes 350-650/1000"
    );
    assert_eq!(response.headers().get("content-length").unwrap(), "301");
    let body = response.bytes().await.expect("body");
    assert_eq!(body.as_ref(), &source[350..=650]);

    let ranges: Vec<Option<String>> = mock.hits().into_iter().map(|hit| hit.range).collect();
    assert_eq!(
        ranges,
        vec![
            Some("bytes=50-299".to_string()),
            Some("bytes=0-50".to_string())
        ]
    );
}

#[tokio::test]
async fn sieutamphim_relay_hx_retries_5xx_and_falls_back_to_next_host() {
    let source = hx_bytes(1000);
    let source_for_mock = source.clone();
    let failing = spawn_mock(|_| MockReply::status(503));
    let healthy =
        spawn_mock(move |hit| chunk_reply(hit, 1000, 300, HX_MD5_ID, HX_RES_ID, &source_for_mock));
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", failing.port), ("b.sssrr.org", healthy.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let resolved = hx_result(1000, 300, &["a.sssrr.org", "b.sssrr.org"]);
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let path = format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4");

    let first = get(port, &path, Some("bytes=0-99")).await;
    assert_eq!(first.status(), 206);
    assert_eq!(
        first.headers().get("content-range").unwrap(),
        "bytes 0-99/1000"
    );
    assert_eq!(first.bytes().await.unwrap().as_ref(), &source[0..=99]);
    assert_eq!(failing.hit_count(), 1, "503 host tried once then rotated");
    assert_eq!(healthy.hit_count(), 1);

    // Chunk 1 hashes to host index 1 first, so the healthy host serves it
    // directly without touching the failing host again.
    let second = get(port, &path, Some("bytes=300-399")).await;
    assert_eq!(second.status(), 206);
    assert_eq!(second.bytes().await.unwrap().as_ref(), &source[300..=399]);
    assert_eq!(failing.hit_count(), 1);
    assert_eq!(healthy.hit_count(), 2);
}

#[tokio::test]
async fn sieutamphim_relay_hx_does_not_retry_4xx() {
    let mock = spawn_mock(|_| MockReply::status(404));
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let resolved = hx_result(1000, 300, &["a.sssrr.org"]);
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=0-9"),
    )
    .await;
    assert_eq!(response.status(), 502);
    assert_eq!(mock.hit_count(), 1, "4xx must not be retried or rotated");
}

#[tokio::test]
async fn sieutamphim_relay_hx_timeout_falls_back_and_all_timeout_is_504() {
    let source = hx_bytes(1000);
    let source_for_mock = source.clone();
    let slow = spawn_mock(|_| {
        std::thread::sleep(Duration::from_millis(250));
        MockReply::status(503)
    });
    let healthy =
        spawn_mock(move |hit| chunk_reply(hit, 1000, 300, HX_MD5_ID, HX_RES_ID, &source_for_mock));
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", slow.port), ("b.sssrr.org", healthy.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_millis(80)).await;
    let resolved = hx_result(1000, 300, &["a.sssrr.org", "b.sssrr.org"]);
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=0-99"),
    )
    .await;
    assert_eq!(response.status(), 206);
    assert_eq!(response.bytes().await.unwrap().as_ref(), &source[0..=99]);
    assert_eq!(healthy.hit_count(), 1);

    let always_slow = spawn_mock(|_| {
        std::thread::sleep(Duration::from_millis(250));
        MockReply::status(503)
    });
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", always_slow.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_millis(60)).await;
    let single_host = hx_result(1000, 300, &["a.sssrr.org"]);
    let handle = hub
        .open_stream(&single_host, port, CAPABILITY)
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let started = Instant::now();
    let response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=0-99"),
    )
    .await;
    assert_eq!(response.status(), 504);
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "timeout retries must be bounded, took {:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn sieutamphim_relay_hx_mid_stream_failure_truncates_response() {
    let source = hx_bytes(1000);
    let source_for_mock = source.clone();
    let mock = spawn_mock(move |hit| {
        let mut segments = hit.path.split('/');
        let _ = segments.next();
        let _ = segments.next();
        let _ = segments.next();
        let token = segments.next().expect("token");
        let idx =
            chunk_index_for_token(token, HX_MD5_ID, HX_RES_ID, 1000, 300).expect("known chunk");
        if idx >= 1 {
            return MockReply::status(500);
        }
        chunk_reply(hit, 1000, 300, HX_MD5_ID, HX_RES_ID, &source_for_mock)
    });
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let resolved = hx_result(1000, 300, &["a.sssrr.org"]);
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=0-499"),
    )
    .await;
    assert_eq!(response.status(), 206);
    assert_eq!(response.headers().get("content-length").unwrap(), "500");
    match response.bytes().await {
        Err(_) => {}
        Ok(body) => {
            assert!(
                body.len() < 500,
                "truncated body must not claim the full 500 bytes"
            );
            assert_eq!(body.as_ref(), &source[..body.len()]);
        }
    }
    let chunk1_hits = mock
        .hits()
        .iter()
        .filter(|hit| {
            hit.path
                .split('/')
                .nth(3)
                .and_then(|token| chunk_index_for_token(token, HX_MD5_ID, HX_RES_ID, 1000, 300))
                == Some(1)
        })
        .count();
    assert!(
        chunk1_hits >= 2,
        "retryable 500 on the second chunk must be attempted again, got {chunk1_hits}"
    );
}

#[tokio::test]
async fn sieutamphim_relay_hx_body_error_fails_over_remaining_range() {
    let source = Arc::new(hx_bytes(300));
    let bad_source = Arc::clone(&source);
    let (bad_port, bad_hits) = spawn_raw_upstream(move |_idx, range, stream| {
        let (start, end) = chunk_range(range, 300);
        let slice = &bad_source[start as usize..=end as usize];
        let _ = write_chunk_206(stream, start, end, 300);
        let _ = stream.write_all(&slice[..slice.len().min(100)]);
        let _ = stream.flush();
        std::thread::sleep(Duration::from_millis(20));
    });
    let good_source = Arc::clone(&source);
    let good =
        spawn_mock(move |hit| chunk_reply(hit, 300, 300, HX_MD5_ID, HX_RES_ID, &good_source));
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", bad_port), ("b.sssrr.org", good.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let handle = hub
        .open_stream(
            &hx_result(300, 300, &["a.sssrr.org", "b.sssrr.org"]),
            port,
            CAPABILITY,
        )
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=0-299"),
    )
    .await;
    assert_eq!(response.status(), 206);
    assert_eq!(response.headers().get("content-length").unwrap(), "300");
    assert_eq!(
        response.headers().get("content-range").unwrap(),
        "bytes 0-299/300"
    );
    let body = response.bytes().await.expect("failover body");
    assert_eq!(body.as_ref(), source.as_slice());
    let good_hits = good.hits();
    assert_eq!(good_hits.len(), 1, "remaining range must be fetched once");
    assert_eq!(good_hits[0].range.as_deref(), Some("bytes=100-299"));
    assert_eq!(bad_hits.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn sieutamphim_relay_hx_trickle_fails_over_to_fast_host() {
    let source = Arc::new(hx_bytes(300));
    let slow_source = Arc::clone(&source);
    let (slow_port, slow_hits) = spawn_raw_upstream(move |_idx, range, stream| {
        let (start, end) = chunk_range(range, 300);
        let slice = slow_source[start as usize..=end as usize].to_vec();
        let _ = write_chunk_206(stream, start, end, 300);
        let prefix = slice.len().min(100);
        let _ = stream.write_all(&slice[..prefix]);
        let _ = stream.flush();
        for byte in &slice[prefix..] {
            std::thread::sleep(Duration::from_millis(40));
            if stream.write_all(std::slice::from_ref(byte)).is_err() {
                break;
            }
            let _ = stream.flush();
        }
    });
    let good_source = Arc::clone(&source);
    let good =
        spawn_mock(move |hit| chunk_reply(hit, 300, 300, HX_MD5_ID, HX_RES_ID, &good_source));
    let hub = test_hub_with_watchdog(
        host_builder(&[("a.sssrr.org", slow_port), ("b.sssrr.org", good.port)]),
        HxWatchdogConfig {
            window: Duration::from_millis(120),
            min_bytes_per_sec: 20 * 1024,
            min_remaining_bytes: 64,
        },
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let handle = hub
        .open_stream(
            &hx_result(300, 300, &["a.sssrr.org", "b.sssrr.org"]),
            port,
            CAPABILITY,
        )
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let started = Instant::now();
    let response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=0-299"),
    )
    .await;
    assert_eq!(response.status(), 206);
    assert_eq!(response.headers().get("content-length").unwrap(), "300");
    let body = tokio::time::timeout(Duration::from_secs(2), response.bytes())
        .await
        .expect("trickle failover must finish quickly")
        .expect("trickle failover body");
    assert_eq!(body.as_ref(), source.as_slice());
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "watchdog failover took {:?}",
        started.elapsed()
    );
    let good_hits = good.hits();
    assert_eq!(good_hits.len(), 1);
    let (resume_start, resume_end) =
        parse_range_bounds(good_hits[0].range.as_deref().expect("resume range")).expect("range");
    assert!(resume_start > 0 && resume_start < 300);
    assert_eq!(resume_end, 299);
    assert_eq!(slow_hits.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn sieutamphim_relay_hx_failover_skips_prefix_when_upstream_returns_200() {
    let source = Arc::new(hx_bytes(300));
    let bad_source = Arc::clone(&source);
    let (bad_port, _bad_hits) = spawn_raw_upstream(move |_idx, range, stream| {
        let (start, end) = chunk_range(range, 300);
        let slice = &bad_source[start as usize..=end as usize];
        let _ = write_chunk_206(stream, start, end, 300);
        let _ = stream.write_all(&slice[..slice.len().min(100)]);
        let _ = stream.flush();
        std::thread::sleep(Duration::from_millis(20));
    });
    let full_source = Arc::clone(&source);
    let good = spawn_mock(move |_hit| MockReply {
        status: 200,
        headers: vec![(
            "Content-Type".to_string(),
            "application/octet-stream".to_string(),
        )],
        body: full_source.as_ref().clone(),
    });
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", bad_port), ("b.sssrr.org", good.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let handle = hub
        .open_stream(
            &hx_result(300, 300, &["a.sssrr.org", "b.sssrr.org"]),
            port,
            CAPABILITY,
        )
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=0-299"),
    )
    .await;
    assert_eq!(response.status(), 206);
    assert_eq!(response.headers().get("content-length").unwrap(), "300");
    let body = response.bytes().await.expect("200-skip failover body");
    assert_eq!(body.as_ref(), source.as_slice());
    let good_hits = good.hits();
    assert_eq!(good_hits.len(), 1);
    assert_eq!(good_hits[0].range.as_deref(), Some("bytes=100-299"));
}

#[tokio::test]
async fn sieutamphim_relay_hx_body_failures_are_bounded_to_max_attempts() {
    let source = Arc::new(hx_bytes(300));
    let bad_source = Arc::clone(&source);
    let (bad_port, bad_hits) = spawn_raw_upstream(move |_idx, range, stream| {
        let (start, end) = chunk_range(range, 300);
        let slice = &bad_source[start as usize..=end as usize];
        let _ = write_chunk_206(stream, start, end, 300);
        let _ = stream.write_all(&slice[..slice.len().min(10)]);
        let _ = stream.flush();
        std::thread::sleep(Duration::from_millis(10));
    });
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", bad_port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let handle = hub
        .open_stream(&hx_result(300, 300, &["a.sssrr.org"]), port, CAPABILITY)
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    let response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=0-299"),
    )
    .await;
    assert_eq!(response.status(), 206);
    let body = response.bytes().await;
    match body {
        Err(_) => {}
        Ok(body) => {
            assert!(
                body.len() < source.len(),
                "must truncate after attempts exhausted"
            );
            assert_eq!(body.as_ref(), &source[..body.len()]);
        }
    }
    let hits = bad_hits.lock().unwrap().len();
    assert_eq!(
        hits, MAX_CHUNK_ATTEMPTS,
        "body failover must stop at the bounded attempt cap"
    );
}

#[tokio::test]
async fn sieutamphim_relay_session_errors_ttl_cap_and_route_isolation() {
    let source = hx_bytes(1000);
    let source_for_mock = source.clone();
    let mock =
        spawn_mock(move |hit| chunk_reply(hit, 1000, 300, HX_MD5_ID, HX_RES_ID, &source_for_mock));
    let builder = host_builder(&[("a.sssrr.org", mock.port)]);

    // Unknown capability/session/action + close semantics + route isolation.
    let hub = test_hub(Arc::clone(&builder), Duration::from_secs(60), 8);
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let resolved = hx_result(1000, 300, &["a.sssrr.org"]);
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open");
    let sid = sid_from_url(&handle.url);
    assert_eq!(
        super::sieutamphim_session_id_from_url(&handle.url),
        Some(sid.as_str())
    );
    assert_eq!(
        super::sieutamphim_session_id_from_url("http://127.0.0.1:1/stream/c/v1/x/entry.m3u8"),
        None
    );

    let wrong_cap = get(port, &format!("/stream/wrong-cap/v2/{sid}/video.mp4"), None).await;
    assert_eq!(wrong_cap.status(), 404);
    let unknown_sid = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/does-not-exist/video.mp4"),
        None,
    )
    .await;
    assert_eq!(unknown_sid.status(), 404);
    let wrong_action = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/entry.m3u8"),
        None,
    )
    .await;
    assert_eq!(wrong_action.status(), 404);
    let bad_path = get(port, &format!("/stream/{CAPABILITY}/v2/{sid}"), None).await;
    assert_eq!(bad_path.status(), 400);
    assert_eq!(mock.hit_count(), 0);

    // Existing routes keep their contract: hh/ is GET-only and unknown
    // hhpanda sessions still answer with the hhpanda error text.
    let hh_head = head(
        port,
        &format!("/stream/{CAPABILITY}/v1/{sid}/entry.m3u8"),
        None,
    )
    .await;
    assert_eq!(hh_head.status(), 405);
    let hh_unknown = get(
        port,
        &format!("/stream/{CAPABILITY}/v1/does-not-exist/entry.m3u8"),
        None,
    )
    .await;
    assert_eq!(hh_unknown.status(), 404);
    assert!(hh_unknown.text().await.unwrap().contains("hhpanda"));
    let post = client()
        .post(format!(
            "http://127.0.0.1:{port}/stream/{CAPABILITY}/v2/{sid}/video.mp4"
        ))
        .send()
        .await
        .expect("post");
    assert_eq!(post.status(), 405);

    assert!(hub.close_session(&sid));
    assert!(!hub.close_session(&sid), "close must be idempotent");
    let after_close = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/video.mp4"),
        Some("bytes=0-9"),
    )
    .await;
    assert_eq!(after_close.status(), 404);

    // TTL expiry (sliding, refreshed on access).
    let short_hub = test_hub(Arc::clone(&builder), Duration::from_millis(30), 8);
    let short_port = start_proxy(Arc::clone(&short_hub), Duration::from_secs(2)).await;
    let short_handle = short_hub
        .open_stream(&resolved, short_port, CAPABILITY)
        .await
        .expect("open short");
    let short_path = format!(
        "/stream/{CAPABILITY}/v2/{}/video.mp4",
        sid_from_url(&short_handle.url)
    );
    assert_eq!(
        get(short_port, &short_path, Some("bytes=0-9"))
            .await
            .status(),
        206
    );
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        get(short_port, &short_path, Some("bytes=0-9"))
            .await
            .status(),
        404
    );

    // LRU cap: opening a third session evicts the least-recently-opened.
    let capped_hub = test_hub(Arc::clone(&builder), Duration::from_secs(60), 2);
    let capped_port = start_proxy(Arc::clone(&capped_hub), Duration::from_secs(2)).await;
    let first = capped_hub
        .open_stream(&resolved, capped_port, CAPABILITY)
        .await
        .expect("open1");
    let second = capped_hub
        .open_stream(&resolved, capped_port, CAPABILITY)
        .await
        .expect("open2");
    let third = capped_hub
        .open_stream(&resolved, capped_port, CAPABILITY)
        .await
        .expect("open3");
    let path_of = |handle: &StpStreamHandle| {
        format!(
            "/stream/{CAPABILITY}/v2/{}/video.mp4",
            sid_from_url(&handle.url)
        )
    };
    assert_eq!(
        get(capped_port, &path_of(&first), Some("bytes=0-9"))
            .await
            .status(),
        404
    );
    assert_eq!(
        get(capped_port, &path_of(&second), Some("bytes=0-9"))
            .await
            .status(),
        206
    );
    assert_eq!(
        get(capped_port, &path_of(&third), Some("bytes=0-9"))
            .await
            .status(),
        206
    );
}

fn kp_variant_body(segment_line_one: &str, segment_line_two: &str) -> String {
    format!(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n\
         #EXT-X-TARGETDURATION:8\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=NONE\n\
         #EXTINF:4.000000,\n{segment_line_one}\n\
         #EXTINF:4.000000,\n{segment_line_two}\n#EXT-X-ENDLIST\n"
    )
}

#[tokio::test]
async fn sieutamphim_relay_kp_entry_rewrites_playlist_and_proxies_segments() {
    let abs_segment = Arc::new(Mutex::new(String::new()));
    let abs_segment_for_mock = Arc::clone(&abs_segment);
    let mock = spawn_mock(move |hit| match hit.path.as_str() {
        "/20260129/abc/3500kb/hls/index.m3u8" => {
            let base = abs_segment_for_mock.lock().unwrap().clone();
            MockReply::ok(
                "application/vnd.apple.mpegurl",
                kp_variant_body("seg0.ts", &base),
            )
        }
        "/20260129/abc/3500kb/hls/seg0.ts" => {
            MockReply::ok("text/html", vec![0x47, 0x40, 0x11, 0x10])
        }
        path if path.starts_with("/abs/seg1.ts") => {
            if let Some(range) = hit.range.as_deref() {
                if range == "bytes=0-3" {
                    return MockReply {
                        status: 206,
                        headers: vec![
                            (
                                "Content-Type".to_string(),
                                "application/octet-stream".to_string(),
                            ),
                            ("Content-Range".to_string(), "bytes 0-3/8".to_string()),
                            ("Accept-Ranges".to_string(), "bytes".to_string()),
                        ],
                        body: vec![0x47, 0x41, 0x12, 0x11],
                    };
                }
            }
            MockReply::ok(
                "video/mp2t",
                vec![0x47, 0x41, 0x12, 0x11, 0x22, 0x33, 0x44, 0x55],
            )
        }
        _ => MockReply::status(404),
    });
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    *abs_segment.lock().unwrap() =
        format!("http://127.0.0.1:{}/abs/seg1.ts?token=secret", mock.port);
    let variant = format!(
        "http://127.0.0.1:{}/20260129/abc/3500kb/hls/index.m3u8",
        mock.port
    );
    let master = format!("http://127.0.0.1:{}/20260129/abc/index.m3u8", mock.port);
    let resolved = kp_result(&master, Some(&variant));
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open kp");
    let sid = sid_from_url(&handle.url);
    assert_eq!(
        handle.url,
        format!("http://127.0.0.1:{port}/stream/{CAPABILITY}/v2/{sid}/entry.m3u8")
    );
    assert_eq!(handle.engine, "kp");
    assert_eq!(handle.server.as_deref(), Some("kp"));
    assert_eq!(handle.quality.as_deref(), Some("1080p"));
    let value = serde_json::to_value(&handle).expect("serialize handle");
    assert_eq!(value["engine"], "kp");
    assert_eq!(value["server"], "kp");
    assert_eq!(value["quality"], "1080p");

    let entry_response = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/entry.m3u8"),
        None,
    )
    .await;
    assert_eq!(entry_response.status(), 200);
    assert_eq!(
        entry_response.headers().get("content-type").unwrap(),
        "application/vnd.apple.mpegurl"
    );
    let entry = entry_response.text().await.expect("entry");
    assert!(entry.contains("#EXTM3U"));
    assert!(entry.contains("#EXT-X-TARGETDURATION:8"));
    assert!(entry.contains("#EXT-X-KEY:METHOD=NONE"));
    assert!(entry.contains("#EXT-X-ENDLIST"));
    assert!(entry.contains(&format!("/stream/{CAPABILITY}/v2/{sid}/seg/0")));
    assert!(entry.contains(&format!("/stream/{CAPABILITY}/v2/{sid}/seg/1")));
    assert!(!entry.contains("127.0.0.1"));
    assert!(!entry.contains("http://"));
    assert!(!entry.contains("https://"));
    assert!(!entry.contains("seg0.ts"));
    assert!(!entry.contains("secret"));

    let seg0 = get(port, &format!("/stream/{CAPABILITY}/v2/{sid}/seg/0"), None).await;
    assert_eq!(seg0.status(), 200);
    assert_eq!(
        seg0.headers().get("content-type").unwrap(),
        "video/mp2t",
        "content type must be forced to video/mp2t"
    );
    assert_eq!(
        seg0.bytes().await.unwrap().as_ref(),
        &[0x47, 0x40, 0x11, 0x10]
    );

    let seg1 = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/seg/1"),
        Some("bytes=0-3"),
    )
    .await;
    assert_eq!(seg1.status(), 206);
    assert_eq!(seg1.headers().get("content-type").unwrap(), "video/mp2t");
    assert_eq!(seg1.headers().get("content-range").unwrap(), "bytes 0-3/8");
    assert_eq!(seg1.headers().get("content-length").unwrap(), "4");
    assert_eq!(
        seg1.bytes().await.unwrap().as_ref(),
        &[0x47, 0x41, 0x12, 0x11]
    );

    let seg_hits: Vec<MockHit> = mock
        .hits()
        .into_iter()
        .filter(|hit| !hit.path.ends_with("index.m3u8"))
        .collect();
    assert_eq!(seg_hits.len(), 2);
    assert_eq!(seg_hits[0].path, "/20260129/abc/3500kb/hls/seg0.ts");
    assert_eq!(seg_hits[1].path, "/abs/seg1.ts?token=secret");
    assert_eq!(seg_hits[1].range.as_deref(), Some("bytes=0-3"));
    assert!(seg_hits.iter().all(|hit| hit.referer.is_none()));

    // TTL expiry works for kp sessions too.
    let short_hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_millis(30),
        8,
    );
    let short_port = start_proxy(Arc::clone(&short_hub), Duration::from_secs(2)).await;
    let short_handle = short_hub
        .open_stream(&resolved, short_port, CAPABILITY)
        .await
        .expect("open short kp");
    let short_entry = format!(
        "/stream/{CAPABILITY}/v2/{}/entry.m3u8",
        sid_from_url(&short_handle.url)
    );
    assert_eq!(get(short_port, &short_entry, None).await.status(), 200);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(get(short_port, &short_entry, None).await.status(), 404);
}

#[tokio::test]
async fn sieutamphim_relay_kp_master_fallback_and_uri_tags() {
    let mock = spawn_mock(|hit| {
        match hit.path.as_str() {
        "/20260129/master.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080\n3500kb/hls/index.m3u8\n",
        ),
        "/20260129/3500kb/hls/index.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:8\n\
             #EXT-X-KEY:METHOD=AES-128,URI=\"aes.key\"\n\
             #EXT-X-MAP:URI=\"init.mp4\"\n\
             #EXTINF:4.0,\nseg.ts\n#EXT-X-ENDLIST\n",
        ),
        "/20260129/3500kb/hls/aes.key" => {
            MockReply::ok("application/octet-stream", vec![1, 2, 3, 4])
        }
        "/20260129/3500kb/hls/init.mp4" => {
            MockReply::ok("application/octet-stream", vec![0, 0, 0, 24])
        }
        "/20260129/3500kb/hls/seg.ts" => MockReply::ok("video/mp2t", vec![0x47, 0xAA]),
        _ => MockReply::status(404),
    }
    });
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let master = format!("http://127.0.0.1:{}/20260129/master.m3u8", mock.port);
    let resolved = kp_result(&master, None);
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open kp from master");
    let sid = sid_from_url(&handle.url);
    let entry = get(
        port,
        &format!("/stream/{CAPABILITY}/v2/{sid}/entry.m3u8"),
        None,
    )
    .await
    .text()
    .await
    .unwrap();
    assert!(entry.contains(&format!(
        "#EXT-X-KEY:METHOD=AES-128,URI=\"/stream/{CAPABILITY}/v2/{sid}/key/0\""
    )));
    assert!(entry.contains(&format!(
        "#EXT-X-MAP:URI=\"/stream/{CAPABILITY}/v2/{sid}/map/1\""
    )));
    assert!(entry.contains(&format!("/stream/{CAPABILITY}/v2/{sid}/seg/2")));
    assert!(!entry.contains("127.0.0.1"));
    assert!(!entry.contains("aes.key"));
    assert!(!entry.contains("init.mp4"));

    let key_response = get(port, &format!("/stream/{CAPABILITY}/v2/{sid}/key/0"), None).await;
    assert_eq!(key_response.status(), 200);
    assert_eq!(
        key_response.headers().get("content-type").unwrap(),
        "application/octet-stream"
    );
    assert_eq!(key_response.bytes().await.unwrap().as_ref(), &[1, 2, 3, 4]);
    let map_response = get(port, &format!("/stream/{CAPABILITY}/v2/{sid}/map/1"), None).await;
    assert_eq!(map_response.status(), 200);
    assert_eq!(
        map_response.headers().get("content-type").unwrap(),
        "video/mp4"
    );
    assert_eq!(map_response.bytes().await.unwrap().as_ref(), &[0, 0, 0, 24]);
    let seg_response = get(port, &format!("/stream/{CAPABILITY}/v2/{sid}/seg/2"), None).await;
    assert_eq!(seg_response.status(), 200);
    assert_eq!(
        seg_response.headers().get("content-type").unwrap(),
        "video/mp2t"
    );
    assert_eq!(seg_response.bytes().await.unwrap().as_ref(), &[0x47, 0xAA]);
}

#[tokio::test]
async fn sieutamphim_relay_kp_upstream_errors_and_retries() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_for_mock = Arc::clone(&attempts);
    let mock = spawn_mock(move |hit| {
        match hit.path.as_str() {
        "/variant.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:4.0,\nretry.ts\n#EXTINF:4.0,\nfail.ts\n#EXT-X-ENDLIST\n",
        ),
        "/retry.ts" => {
            let n = attempts_for_mock.fetch_add(1, Ordering::SeqCst) + 1;
            if n <= 2 {
                MockReply::status(503)
            } else {
                MockReply::ok("video/mp2t", vec![0x47, 0x01, 0x02])
            }
        }
        "/fail.ts" => MockReply::status(404),
        _ => MockReply::status(404),
    }
    });
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_secs(60),
        8,
    );
    let port = start_proxy(Arc::clone(&hub), Duration::from_secs(2)).await;
    let variant = format!("http://127.0.0.1:{}/variant.m3u8", mock.port);
    let resolved = kp_result(&variant, Some(&variant));
    let handle = hub
        .open_stream(&resolved, port, CAPABILITY)
        .await
        .expect("open kp");
    let sid = sid_from_url(&handle.url);

    let retry_response = get(port, &format!("/stream/{CAPABILITY}/v2/{sid}/seg/0"), None).await;
    assert_eq!(retry_response.status(), 200);
    assert_eq!(
        retry_response.headers().get("content-type").unwrap(),
        "video/mp2t"
    );
    assert_eq!(
        retry_response.bytes().await.unwrap().as_ref(),
        &[0x47, 0x01, 0x02]
    );
    assert_eq!(
        attempts.load(Ordering::SeqCst),
        3,
        "initial + 2 retries on 503"
    );

    let fail_response = get(port, &format!("/stream/{CAPABILITY}/v2/{sid}/seg/1"), None).await;
    assert_eq!(fail_response.status(), 502);
    let fail_hits = mock
        .hits()
        .iter()
        .filter(|hit| hit.path == "/fail.ts")
        .count();
    assert_eq!(fail_hits, 1, "4xx segment must not be retried");
}

#[tokio::test]
async fn sieutamphim_relay_open_stream_rejects_unplayable_payloads() {
    let builder = host_builder(&[("a.sssrr.org", 9)]);
    let hub = test_hub(builder, Duration::from_secs(60), 8);
    let base = hx_result(1000, 300, &["a.sssrr.org"]);

    let mut wrong_engine = base.clone();
    wrong_engine.engine = "weird".to_string();
    assert!(hub
        .open_stream(&wrong_engine, 1234, CAPABILITY)
        .await
        .is_err());

    let mut missing_size = base.clone();
    missing_size.size = None;
    assert!(hub
        .open_stream(&missing_size, 1234, CAPABILITY)
        .await
        .is_err());

    let mut zero_size = base.clone();
    zero_size.size = Some(0);
    assert!(hub.open_stream(&zero_size, 1234, CAPABILITY).await.is_err());

    let mut missing_md5 = base.clone();
    missing_md5.md5_id = None;
    assert!(hub
        .open_stream(&missing_md5, 1234, CAPABILITY)
        .await
        .is_err());

    let mut missing_res = base.clone();
    missing_res.res_id = None;
    assert!(hub
        .open_stream(&missing_res, 1234, CAPABILITY)
        .await
        .is_err());

    let mut zero_chunk = base.clone();
    zero_chunk.chunk_size = Some(0);
    assert!(hub
        .open_stream(&zero_chunk, 1234, CAPABILITY)
        .await
        .is_err());

    let mut no_hosts = base.clone();
    no_hosts.services.clear();
    assert!(hub.open_stream(&no_hosts, 1234, CAPABILITY).await.is_err());

    let mut bad_host = base.clone();
    bad_host.services = vec!["evil.example/path".to_string()];
    assert!(hub.open_stream(&bad_host, 1234, CAPABILITY).await.is_err());

    let no_url = kp_result("", None);
    let mut no_url = no_url;
    no_url.m3u8_url = None;
    assert!(hub.open_stream(&no_url, 1234, CAPABILITY).await.is_err());

    let bad_scheme = kp_result("file:///C:/Windows/win.ini", None);
    assert!(hub
        .open_stream(&bad_scheme, 1234, CAPABILITY)
        .await
        .is_err());
}

#[tokio::test]
async fn sieutamphim_relay_kp_rejects_bad_playlists() {
    let mock = spawn_mock(|hit| match hit.path.as_str() {
        "/empty.m3u8" => {
            MockReply::ok("application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-ENDLIST\n")
        }
        "/file-scheme.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXTINF:4.0,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n",
        ),
        "/broken-master.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n",
        ),
        _ => MockReply::status(500),
    });
    let hub = test_hub(
        host_builder(&[("a.sssrr.org", mock.port)]),
        Duration::from_secs(60),
        8,
    );
    for name in ["empty.m3u8", "file-scheme.m3u8", "broken-master.m3u8"] {
        let url = format!("http://127.0.0.1:{}/{name}", mock.port);
        let resolved = kp_result(&url, Some(&url));
        let result = hub.open_stream(&resolved, 1234, CAPABILITY).await;
        assert!(result.is_err(), "playlist {name} must be rejected");
    }
    let failing = format!("http://127.0.0.1:{}/down.m3u8", mock.port);
    let resolved = kp_result(&failing, Some(&failing));
    assert!(hub.open_stream(&resolved, 1234, CAPABILITY).await.is_err());
}

// Live (network) test: run with
// `cargo test --lib sieutamphim_relay_live -- --ignored --nocapture`.
#[tokio::test]
#[ignore = "hits live sieutamphim + abysscdn chunk API + kkphimplayer CDN"]
async fn sieutamphim_relay_live_hx_and_kp() {
    const DRAGON_SLUG: &str = "7-vien-ngoc-rong-htv3-long-tieng";
    const BRIDGERTON_SLUG: &str = "dong-toc-bridgerton-netflix-long-tieng";

    let hub = SieutamphimStreamHub::new().expect("hub");
    let hhpanda = HhpandaStreamHub::new().expect("hhpanda hub");
    let sink: ErrorSink = Arc::new(|_, _| {});
    let port = spawn_proxy_with_telegram_and_relays(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(StubTokens),
        Duration::from_secs(20),
        Duration::from_secs(20),
        "live-capability".to_string(),
        None,
        hhpanda,
        Arc::clone(&hub),
        Source3StreamHub::new().expect("source3 hub"),
        crate::stream_proxy::SportsStreamHub::new().expect("sports hub"),
    )
    .expect("live proxy");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .expect("live client");

    let hx = crate::sieutamphim::resolve_stream(DRAGON_SLUG, "20", Some("hx"), Some("360"), None)
        .await
        .expect("live resolve hx");
    let hx_size = hx.size.expect("hx size");
    println!(
        "LIVE stp hx resolve: engine={} quality={:?} size={} chunk_size={:?} services={} title={:?}",
        hx.engine,
        hx.quality,
        hx_size,
        hx.chunk_size,
        hx.services.len(),
        hx.title
    );
    assert_eq!(hx.engine, "hx");
    let hx_handle = hub
        .open_stream(&hx, port, "live-capability")
        .await
        .expect("open hx");
    println!(
        "LIVE stp hx handle: url={} engine={} server={:?} quality={:?}",
        hx_handle.url, hx_handle.engine, hx_handle.server, hx_handle.quality
    );
    let first = client
        .get(&hx_handle.url)
        .header(reqwest::header::RANGE, "bytes=0-65535")
        .send()
        .await
        .expect("hx first range");
    let first_status = first.status();
    let first_headers = first.headers().clone();
    let first_body = first.bytes().await.expect("hx first body");
    let ftyp_offset = first_body.windows(4).position(|window| window == b"ftyp");
    println!(
        "LIVE stp hx first range: status={} content-range={:?} content-length={:?} content-type={:?} bytes={} ftyp_at={:?} head={:02x?}",
        first_status.as_u16(),
        first_headers
            .get("content-range")
            .and_then(|value| value.to_str().ok()),
        first_headers
            .get("content-length")
            .and_then(|value| value.to_str().ok()),
        first_headers
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        first_body.len(),
        ftyp_offset,
        &first_body[..first_body.len().min(16)]
    );
    assert_eq!(first_status, 206);
    assert_eq!(first_headers.get("content-type").unwrap(), "video/mp4");
    assert_eq!(first_body.len(), 65536);
    assert!(ftyp_offset.is_some(), "first bytes must contain ftyp");

    let mid_offset = 50u64 * 1024 * 1024;
    let offset = if hx_size > mid_offset + 65536 {
        mid_offset
    } else {
        hx_size / 2
    };
    let end = offset + 65535;
    let middle = client
        .get(&hx_handle.url)
        .header(reqwest::header::RANGE, format!("bytes={offset}-{end}"))
        .send()
        .await
        .expect("hx middle range");
    let middle_status = middle.status();
    let middle_content_range = middle
        .headers()
        .get("content-range")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let middle_len = middle
        .headers()
        .get("content-length")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let middle_body = middle.bytes().await.expect("hx middle body");
    println!(
        "LIVE stp hx middle range: requested=bytes={offset}-{end} status={} content-range={:?} content-length={:?} bytes={}",
        middle_status.as_u16(),
        middle_content_range,
        middle_len,
        middle_body.len()
    );
    assert_eq!(middle_status, 206);
    assert_eq!(
        middle_content_range.as_deref(),
        Some(format!("bytes {offset}-{end}/{hx_size}").as_str())
    );
    assert_eq!(middle_body.len(), 65536);

    let head_response = client.head(&hx_handle.url).send().await.expect("hx head");
    let head_status = head_response.status();
    let head_length = head_response
        .headers()
        .get("content-length")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let head_type = head_response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let head_body_len = head_response.bytes().await.expect("head body").len();
    println!(
        "LIVE stp hx head: status={} content-length={:?} content-type={:?} body={}",
        head_status.as_u16(),
        head_length,
        head_type,
        head_body_len
    );
    assert_eq!(head_status, 200);

    let kp = crate::sieutamphim::resolve_stream(BRIDGERTON_SLUG, "1", Some("kp"), None, None)
        .await
        .expect("live resolve kp");
    println!(
        "LIVE stp kp resolve: engine={} quality={:?} m3u8={:?} variant={:?}",
        kp.engine, kp.quality, kp.m3u8_url, kp.variant_url
    );
    assert_eq!(kp.engine, "kp");
    let kp_handle = hub
        .open_stream(&kp, port, "live-capability")
        .await
        .expect("open kp");
    println!(
        "LIVE stp kp handle: url={} engine={} quality={:?}",
        kp_handle.url, kp_handle.engine, kp_handle.quality
    );
    let entry_response = client.get(&kp_handle.url).send().await.expect("kp entry");
    let entry_status = entry_response.status();
    let entry_type = entry_response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let entry = entry_response.text().await.expect("kp entry body");
    println!(
        "LIVE stp kp entry: status={} content-type={} bytes={} lines={} has_key_none={} leaked_remote={}",
        entry_status.as_u16(),
        entry_type,
        entry.len(),
        entry.lines().count(),
        entry.contains("#EXT-X-KEY:METHOD=NONE"),
        entry.contains("kkphimplayer")
    );
    assert_eq!(entry_status, 200);
    assert_eq!(entry_type, "application/vnd.apple.mpegurl");
    assert!(!entry.contains("kkphimplayer"));
    let first_seg = entry
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .expect("first kp segment line");
    println!("LIVE stp kp first segment line: {first_seg}");
    assert!(
        first_seg.starts_with("/stream/live-capability/v2/"),
        "segment line not local: {first_seg}"
    );
    let seg_url = format!("http://127.0.0.1:{port}{first_seg}");
    let seg_response = client
        .get(&seg_url)
        .header(reqwest::header::RANGE, "bytes=0-65535")
        .send()
        .await
        .expect("kp seg");
    let seg_status = seg_response.status();
    let seg_type = seg_response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let seg_range = seg_response
        .headers()
        .get("content-range")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let seg_body = seg_response.bytes().await.expect("kp seg body");
    println!(
        "LIVE stp kp seg: status={} content-type={} content-range={:?} bytes={} first={:#04x}",
        seg_status.as_u16(),
        seg_type,
        seg_range,
        seg_body.len(),
        seg_body.first().copied().unwrap_or(0)
    );
    assert!(seg_status == 200 || seg_status == 206);
    assert_eq!(seg_type, "video/mp2t");
    assert_eq!(seg_body.first().copied(), Some(0x47));
}
