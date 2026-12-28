//! Offline tests for the HHPanda stream relay (`hh/` route) plus one ignored
//! live test (hits hhpanda.st + media CDN).

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;

use crate::hhpanda::{HhpandaPart, HhpandaResolveResult};
use crate::stream_proxy::hhpanda::{HhpandaStreamHandle, HhpandaStreamHub};
use crate::stream_proxy::server::{
    spawn_proxy_with_hhpanda_and_retry, spawn_proxy_with_telegram_and_hhpanda, ErrorSink,
    RetryPolicy,
};
use crate::stream_proxy::TokenSource;

const CAPABILITY: &str = "hh-test-capability";
const CLIENT_TIMEOUT: Duration = Duration::from_secs(5);
const MASTER_KEY: &str = "/api/v1/hls/sPAHIrPz/prov/01a2.m3u8";
const VARIANT_KEY: &str = "/api/v1/hls/sPAHIrPz/prov/source/01a2.m3u8";
const TEST_RETRY: RetryPolicy = RetryPolicy {
    backoffs: [Duration::from_millis(10), Duration::from_millis(20)],
    retry_after_cap: Duration::from_millis(50),
};

struct StubTokens;

impl TokenSource for StubTokens {
    fn current(&self) -> Option<String> {
        None
    }

    fn refresh(
        self: Arc<Self>,
        _force: bool,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        Box::pin(async { Err("drive token must not be used for hhpanda".to_string()) })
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
    path: String,
    range: Option<String>,
    referer: Option<String>,
}

struct MockUpstream {
    port: u16,
    hits: Arc<Mutex<Vec<MockHit>>>,
}

impl MockUpstream {
    fn hit_count(&self) -> usize {
        self.hits.lock().unwrap().len()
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
            for header in request.headers() {
                let name = header.field.as_str().as_str();
                if name.eq_ignore_ascii_case("range") {
                    range = Some(header.value.as_str().to_string());
                } else if name.eq_ignore_ascii_case("referer") {
                    referer = Some(header.value.as_str().to_string());
                }
            }
            let hit = MockHit {
                path: request.url().to_string(),
                range,
                referer,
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

fn empty_result(engine: &str) -> HhpandaResolveResult {
    HhpandaResolveResult {
        engine: engine.to_string(),
        qtype: "pro".to_string(),
        sv: 1,
        video_id: "sPAHIrPz".to_string(),
        source: Some("b2".to_string()),
        embed_url: Some("https://streamfree.vip/embed/v/sPAHIrPz".to_string()),
        codec: Some("h264".to_string()),
        title: Some("tn173.muxed".to_string()),
        provider_id: Some("prov".to_string()),
        replicas: json!([]),
        has_hls: true,
        intro_secs: None,
        outro_secs: None,
        square_pixels: None,
        master: None,
        playlists: BTreeMap::new(),
        keys: json!({}),
        parts: Vec::new(),
    }
}

/// Realistic capture shape: master playlist with a relative variant URI and a
/// media playlist whose segment URLs are absolute `.html` (MPEG-TS bytes).
fn mse_result(segment_base: &str) -> HhpandaResolveResult {
    let mut result = empty_result("mse");
    let master = format!(
        "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n\
         #EXT-X-STREAM-INF:BANDWIDTH=3865258,AVERAGE-BANDWIDTH=3865258,RESOLUTION=1920x1080,CODECS=\"avc1.640028,mp4a.40.2\"\n\
         source/01a2.m3u8\n"
    );
    let variant = format!(
        "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n\
         #EXTINF:10.000000,\n{segment_base}/first.html\n\
         #EXTINF:3.160000,\n{segment_base}/second.html\n\
         #EXT-X-ENDLIST\n"
    );
    result.master = Some(MASTER_KEY.to_string());
    result.playlists.insert(MASTER_KEY.to_string(), master);
    result.playlists.insert(VARIANT_KEY.to_string(), variant);
    result
}

fn parts_result(part_base: &str) -> HhpandaResolveResult {
    let mut result = empty_result("parts");
    result.has_hls = false;
    result.master = None;
    result.parts = vec![
        HhpandaPart {
            url: format!("{part_base}/p0.mp4"),
            upload_id: "upload.1".to_string(),
        },
        HhpandaPart {
            url: format!("{part_base}/p1.mp4"),
            upload_id: "upload.2".to_string(),
        },
    ];
    result
}

async fn start_proxy(hub: Arc<HhpandaStreamHub>, retry: RetryPolicy) -> u16 {
    let sink: ErrorSink = Arc::new(|_, _| {});
    spawn_proxy_with_hhpanda_and_retry(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(StubTokens),
        Duration::from_secs(2),
        Duration::from_secs(2),
        CAPABILITY.to_string(),
        None,
        hub,
        retry,
    )
    .expect("relay proxy must start")
}

fn sid_from_url(url: &str) -> String {
    let (_, tail) = url.split_once("/hh/").expect("handle url has /hh/");
    tail.split('/').next().expect("sid segment").to_string()
}

async fn get(port: u16, path: &str, range: Option<&str>) -> reqwest::Response {
    let client = reqwest::Client::new();
    let mut request = client.get(format!("http://127.0.0.1:{port}{path}"));
    if let Some(range) = range {
        request = request.header(reqwest::header::RANGE, range);
    }
    tokio::time::timeout(CLIENT_TIMEOUT, request.send())
        .await
        .expect("client timed out")
        .expect("client request failed")
}

#[tokio::test]
async fn hhpanda_relay_entry_rewrites_master_to_local_media_playlist() {
    let hub = Arc::new(HhpandaStreamHub::new().expect("hub"));
    let port = start_proxy(Arc::clone(&hub), TEST_RETRY).await;
    let mock = spawn_mock(|_| MockReply::ok("video/mp2t", vec![0x47]));
    let resolved = mse_result(&format!("http://127.0.0.1:{}/sPAHIrPz", mock.port));
    let handle: HhpandaStreamHandle = hub.open_stream(&resolved, port, CAPABILITY).expect("open");

    let sid = sid_from_url(&handle.url);
    assert_eq!(
        handle.url,
        format!("http://127.0.0.1:{port}/stream/{CAPABILITY}/hh/{sid}/entry.m3u8")
    );
    assert_eq!(handle.engine, "mse");
    assert_eq!(handle.qtype, "pro");
    assert_eq!(handle.sv, 1);
    assert_eq!(handle.title.as_deref(), Some("tn173.muxed"));

    let value = serde_json::to_value(&handle).expect("serialize handle");
    assert_eq!(value["engine"], "mse");
    assert_eq!(value["qtype"], "pro");
    assert_eq!(value["sv"], 1);
    assert_eq!(value["title"], "tn173.muxed");
    assert!(value.get("url").is_some());
    assert!(value.get("engine").is_some());

    let path = format!("/stream/{CAPABILITY}/hh/{sid}/entry.m3u8");
    let response = get(port, &path, None).await;
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.headers().get("content-type").unwrap(),
        "application/vnd.apple.mpegurl"
    );
    let body = response.text().await.unwrap();
    assert!(body.contains("#EXTM3U"));
    assert!(body.contains("#EXT-X-TARGETDURATION:10"));
    assert!(body.contains("#EXTINF:10.000000"));
    assert!(body.contains("#EXTINF:3.160000"));
    assert!(body.contains("#EXT-X-ENDLIST"));
    assert!(body.contains(&format!("/stream/{CAPABILITY}/hh/{sid}/seg/0")));
    assert!(body.contains(&format!("/stream/{CAPABILITY}/hh/{sid}/seg/1")));
    assert!(!body.contains("127.0.0.1"));
    assert!(!body.contains("http://"));
    assert!(!body.contains("https://"));
    assert!(!body.contains("#EXT-X-STREAM-INF"));
}

#[tokio::test]
async fn hhpanda_relay_segment_forwards_range_and_forces_mp2t() {
    let payload: Vec<u8> = (0..188u32)
        .map(|i| if i == 0 { 0x47 } else { (i % 251) as u8 })
        .collect();
    let full_body = payload.clone();
    let mock = spawn_mock(move |hit| match hit.range.as_deref() {
        Some("bytes=0-3") => MockReply {
            status: 206,
            headers: vec![
                ("Content-Type".to_string(), "text/html".to_string()),
                ("Content-Range".to_string(), "bytes 0-3/188".to_string()),
                ("Accept-Ranges".to_string(), "bytes".to_string()),
            ],
            body: vec![0x47, 0x40, 0x11, 0x10],
        },
        _ => MockReply::ok("text/html", full_body.clone()),
    });
    let hub = Arc::new(HhpandaStreamHub::new().expect("hub"));
    let port = start_proxy(Arc::clone(&hub), TEST_RETRY).await;
    let resolved = mse_result(&format!("http://127.0.0.1:{}/sPAHIrPz", mock.port));
    let handle = hub.open_stream(&resolved, port, CAPABILITY).expect("open");
    let sid = sid_from_url(&handle.url);
    let seg_path = format!("/stream/{CAPABILITY}/hh/{sid}/seg/0");

    let ranged = get(port, &seg_path, Some("bytes=0-3")).await;
    assert_eq!(ranged.status(), 206);
    assert_eq!(ranged.headers().get("content-type").unwrap(), "video/mp2t");
    assert_eq!(
        ranged.headers().get("content-range").unwrap(),
        "bytes 0-3/188"
    );
    assert_eq!(ranged.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(ranged.headers().get("content-length").unwrap(), "4");
    assert_eq!(
        ranged.bytes().await.unwrap().as_ref(),
        &[0x47, 0x40, 0x11, 0x10]
    );
    assert_eq!(
        mock.hits.lock().unwrap()[0].range.as_deref(),
        Some("bytes=0-3")
    );

    let full = get(port, &seg_path, None).await;
    assert_eq!(full.status(), 200);
    assert_eq!(full.headers().get("content-type").unwrap(), "video/mp2t");
    let body = full.bytes().await.unwrap();
    assert_eq!(body.len(), 188);
    assert_eq!(body[0], 0x47);
}

#[tokio::test]
async fn hhpanda_relay_upstream_404_maps_to_502_without_retry() {
    let mock = spawn_mock(|_| MockReply::status(404));
    let hub = Arc::new(HhpandaStreamHub::new().expect("hub"));
    let port = start_proxy(Arc::clone(&hub), TEST_RETRY).await;
    let resolved = mse_result(&format!("http://127.0.0.1:{}/sPAHIrPz", mock.port));
    let handle = hub.open_stream(&resolved, port, CAPABILITY).expect("open");
    let sid = sid_from_url(&handle.url);
    let response = get(port, &format!("/stream/{CAPABILITY}/hh/{sid}/seg/0"), None).await;
    assert_eq!(response.status(), 502);
    assert_eq!(mock.hit_count(), 1, "4xx must not be retried");
}

#[tokio::test]
async fn hhpanda_relay_upstream_5xx_retries_then_succeeds() {
    let attempts = Arc::new(Mutex::new(0usize));
    let counter = Arc::clone(&attempts);
    let mock = spawn_mock(move |_| {
        let mut n = counter.lock().unwrap();
        *n += 1;
        if *n <= 2 {
            MockReply::status(503)
        } else {
            MockReply::ok("text/html", vec![0x47, 0x01, 0x02])
        }
    });
    let hub = Arc::new(HhpandaStreamHub::new().expect("hub"));
    let port = start_proxy(Arc::clone(&hub), TEST_RETRY).await;
    let resolved = mse_result(&format!("http://127.0.0.1:{}/sPAHIrPz", mock.port));
    let handle = hub.open_stream(&resolved, port, CAPABILITY).expect("open");
    let sid = sid_from_url(&handle.url);
    let response = get(port, &format!("/stream/{CAPABILITY}/hh/{sid}/seg/0"), None).await;
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.headers().get("content-type").unwrap(),
        "video/mp2t"
    );
    assert_eq!(
        response.bytes().await.unwrap().as_ref(),
        &[0x47, 0x01, 0x02]
    );
    assert_eq!(*attempts.lock().unwrap(), 3, "initial + 2 retries");
}

#[tokio::test]
async fn hhpanda_relay_unknown_capability_and_unknown_session_are_404() {
    let hub = Arc::new(HhpandaStreamHub::new().expect("hub"));
    let port = start_proxy(Arc::clone(&hub), TEST_RETRY).await;
    let mock = spawn_mock(|_| MockReply::ok("video/mp2t", vec![0x47]));
    let resolved = mse_result(&format!("http://127.0.0.1:{}/sPAHIrPz", mock.port));
    let handle = hub.open_stream(&resolved, port, CAPABILITY).expect("open");
    let sid = sid_from_url(&handle.url);

    let wrong_cap = get(
        port,
        &format!("/stream/wrong-cap/hh/{sid}/entry.m3u8"),
        None,
    )
    .await;
    assert_eq!(wrong_cap.status(), 404);
    let unknown_sid = get(
        port,
        &format!("/stream/{CAPABILITY}/hh/does-not-exist/entry.m3u8"),
        None,
    )
    .await;
    assert_eq!(unknown_sid.status(), 404);
    let wrong_kind = get(port, &format!("/stream/{CAPABILITY}/hh/{sid}/seg/0"), None).await;
    assert_eq!(wrong_kind.status(), 200, "seg 0 exists in this fixture");
    let out_of_range = get(port, &format!("/stream/{CAPABILITY}/hh/{sid}/seg/99"), None).await;
    assert_eq!(out_of_range.status(), 404);
}

#[tokio::test]
async fn hhpanda_relay_expired_session_is_404() {
    let hub = Arc::new(HhpandaStreamHub::with_config(Duration::from_millis(30), 8).expect("hub"));
    let port = start_proxy(Arc::clone(&hub), TEST_RETRY).await;
    let mock = spawn_mock(|_| MockReply::ok("video/mp2t", vec![0x47]));
    let resolved = mse_result(&format!("http://127.0.0.1:{}/sPAHIrPz", mock.port));
    let handle = hub.open_stream(&resolved, port, CAPABILITY).expect("open");
    let sid = sid_from_url(&handle.url);
    let path = format!("/stream/{CAPABILITY}/hh/{sid}/entry.m3u8");
    assert_eq!(get(port, &path, None).await.status(), 200);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(get(port, &path, None).await.status(), 404);
}

#[tokio::test]
async fn hhpanda_relay_session_map_is_bounded() {
    let hub = Arc::new(HhpandaStreamHub::with_config(Duration::from_secs(60), 2).expect("hub"));
    let port = start_proxy(Arc::clone(&hub), TEST_RETRY).await;
    let mock = spawn_mock(|_| MockReply::ok("video/mp2t", vec![0x47]));
    let resolved = mse_result(&format!("http://127.0.0.1:{}/sPAHIrPz", mock.port));
    let first = hub.open_stream(&resolved, port, CAPABILITY).expect("open1");
    let second = hub.open_stream(&resolved, port, CAPABILITY).expect("open2");
    let third = hub.open_stream(&resolved, port, CAPABILITY).expect("open3");
    let path_of = |handle: &HhpandaStreamHandle| {
        format!(
            "/stream/{CAPABILITY}/hh/{}/entry.m3u8",
            sid_from_url(&handle.url)
        )
    };
    assert_eq!(get(port, &path_of(&first), None).await.status(), 404);
    assert_eq!(get(port, &path_of(&second), None).await.status(), 200);
    assert_eq!(get(port, &path_of(&third), None).await.status(), 200);
}

#[tokio::test]
async fn hhpanda_relay_rewrites_key_and_map_uri_attributes() {
    let mock = spawn_mock(|hit| match hit.path.as_str() {
        "/aes.key" => MockReply::ok("application/octet-stream", vec![1, 2, 3, 4]),
        "/api/v1/hls/x/init.mp4" => MockReply::ok("application/octet-stream", vec![0, 0, 0, 24]),
        _ => MockReply::ok("application/octet-stream", vec![0x47, 0xAA]),
    });
    let hub = Arc::new(HhpandaStreamHub::new().expect("hub"));
    let port = start_proxy(Arc::clone(&hub), TEST_RETRY).await;
    let mut result = empty_result("mse");
    let key = "/api/v1/hls/x/media.m3u8";
    let playlist = format!(
        "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:10\n\
         #EXT-X-KEY:METHOD=AES-128,URI=\"{}/aes.key\"\n\
         #EXT-X-MAP:URI=\"init.mp4\"\n\
         #EXTINF:10.0,\n{}/seg.ts\n#EXT-X-ENDLIST\n",
        format!("http://127.0.0.1:{}", mock.port),
        format!("http://127.0.0.1:{}", mock.port),
    );
    result.embed_url = Some(format!("http://127.0.0.1:{}/embed/page", mock.port));
    result.master = Some(key.to_string());
    result.playlists.insert(key.to_string(), playlist);
    let handle = hub.open_stream(&result, port, CAPABILITY).expect("open");
    let sid = sid_from_url(&handle.url);
    let entry = get(
        port,
        &format!("/stream/{CAPABILITY}/hh/{sid}/entry.m3u8"),
        None,
    )
    .await
    .text()
    .await
    .unwrap();
    assert!(entry.contains(&format!(
        "#EXT-X-KEY:METHOD=AES-128,URI=\"/stream/{CAPABILITY}/hh/{sid}/key/0\""
    )));
    assert!(entry.contains(&format!(
        "#EXT-X-MAP:URI=\"/stream/{CAPABILITY}/hh/{sid}/map/1\""
    )));
    assert!(entry.contains(&format!("/stream/{CAPABILITY}/hh/{sid}/seg/2")));
    assert!(!entry.contains("127.0.0.1"));
    assert!(!entry.contains("aes.key"));

    let key_response = get(port, &format!("/stream/{CAPABILITY}/hh/{sid}/key/0"), None).await;
    assert_eq!(key_response.status(), 200);
    assert_eq!(
        key_response.headers().get("content-type").unwrap(),
        "application/octet-stream"
    );
    assert_eq!(key_response.bytes().await.unwrap().as_ref(), &[1, 2, 3, 4]);

    let map_response = get(port, &format!("/stream/{CAPABILITY}/hh/{sid}/map/1"), None).await;
    assert_eq!(map_response.status(), 200);
    assert_eq!(
        map_response.headers().get("content-type").unwrap(),
        "video/mp4"
    );
    assert_eq!(map_response.bytes().await.unwrap().as_ref(), &[0, 0, 0, 24]);

    let seg_response = get(port, &format!("/stream/{CAPABILITY}/hh/{sid}/seg/2"), None).await;
    assert_eq!(seg_response.status(), 200);
    assert_eq!(
        seg_response.headers().get("content-type").unwrap(),
        "video/mp2t"
    );
    let paths: Vec<String> = mock
        .hits
        .lock()
        .unwrap()
        .iter()
        .map(|hit| hit.path.clone())
        .collect();
    assert_eq!(paths, vec!["/aes.key", "/api/v1/hls/x/init.mp4", "/seg.ts"]);
}

#[tokio::test]
async fn hhpanda_relay_parts_m3u_proxies_range_and_content_type() {
    let full: Vec<u8> = (0..20u8).collect();
    let full_for_mock = full.clone();
    let mock = spawn_mock(move |hit| {
        if let Some(range) = hit.range.as_deref() {
            if range == "bytes=2-5" {
                return MockReply {
                    status: 206,
                    headers: vec![
                        (
                            "Content-Type".to_string(),
                            "application/octet-stream".to_string(),
                        ),
                        ("Content-Range".to_string(), "bytes 2-5/20".to_string()),
                        ("Accept-Ranges".to_string(), "bytes".to_string()),
                    ],
                    body: full_for_mock[2..=5].to_vec(),
                };
            }
        }
        MockReply::ok("application/octet-stream", full_for_mock.clone())
    });
    let hub = Arc::new(HhpandaStreamHub::new().expect("hub"));
    let port = start_proxy(Arc::clone(&hub), TEST_RETRY).await;
    let resolved = parts_result(&format!("http://127.0.0.1:{}", mock.port));
    let handle = hub.open_stream(&resolved, port, CAPABILITY).expect("open");
    let sid = sid_from_url(&handle.url);
    assert_eq!(handle.engine, "parts");

    let entry_response = get(
        port,
        &format!("/stream/{CAPABILITY}/hh/{sid}/entry.m3u8"),
        None,
    )
    .await;
    assert_eq!(entry_response.status(), 200);
    assert_eq!(
        entry_response.headers().get("content-type").unwrap(),
        "audio/x-mpegurl"
    );
    let entry = entry_response.text().await.unwrap();
    assert!(entry.starts_with("#EXTM3U"));
    assert!(entry.contains(&format!("/stream/{CAPABILITY}/hh/{sid}/part/0")));
    assert!(entry.contains(&format!("/stream/{CAPABILITY}/hh/{sid}/part/1")));
    assert!(!entry.contains("127.0.0.1"));
    assert!(!entry.contains("http://"));

    let part = get(
        port,
        &format!("/stream/{CAPABILITY}/hh/{sid}/part/1"),
        Some("bytes=2-5"),
    )
    .await;
    assert_eq!(part.status(), 206);
    assert_eq!(part.headers().get("content-type").unwrap(), "video/mp4");
    assert_eq!(part.headers().get("content-range").unwrap(), "bytes 2-5/20");
    assert_eq!(part.bytes().await.unwrap().as_ref(), &[2, 3, 4, 5]);
    let hits = mock.hits.lock().unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path, "/p1.mp4");
    assert_eq!(hits[0].range.as_deref(), Some("bytes=2-5"));
    assert_eq!(hits[0].referer.as_deref(), Some("https://www.tiktok.com/"));
}

#[tokio::test]
async fn hhpanda_relay_rejects_unplayable_or_unsafe_payloads() {
    let hub = Arc::new(HhpandaStreamHub::new().expect("hub"));

    let mut no_segments = empty_result("mse");
    no_segments.master = Some("/m.m3u8".to_string());
    no_segments.playlists.insert(
        "/m.m3u8".to_string(),
        "#EXTM3U\n#EXT-X-ENDLIST\n".to_string(),
    );
    assert!(hub.open_stream(&no_segments, 1234, CAPABILITY).is_err());

    let mut empty_playlists = empty_result("mse");
    empty_playlists.master = None;
    assert!(hub.open_stream(&empty_playlists, 1234, CAPABILITY).is_err());

    let mut empty_parts = empty_result("parts");
    empty_parts.parts.clear();
    assert!(hub.open_stream(&empty_parts, 1234, CAPABILITY).is_err());

    let mut file_scheme = empty_result("parts");
    file_scheme.parts.push(HhpandaPart {
        url: "file:///C:/Windows/win.ini".to_string(),
        upload_id: "u".to_string(),
    });
    assert!(hub.open_stream(&file_scheme, 1234, CAPABILITY).is_err());

    let mut bad_scheme_hls = empty_result("mse");
    bad_scheme_hls.master = Some("/p.m3u8".to_string());
    bad_scheme_hls.playlists.insert(
        "/p.m3u8".to_string(),
        "#EXTM3U\n#EXTINF:1.0,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n".to_string(),
    );
    assert!(hub.open_stream(&bad_scheme_hls, 1234, CAPABILITY).is_err());

    let unknown_engine = empty_result("weird");
    assert!(hub.open_stream(&unknown_engine, 1234, CAPABILITY).is_err());
}

#[tokio::test]
async fn hhpanda_relay_resolver_rejects_invalid_input_before_network() {
    let cases = [
        ("abc", "tap-173", 1u8, "1080"),
        ("123", "", 1, "1080"),
        ("123", "tap-173", 3, "1080"),
        ("123", "tap-173", 1, "999"),
    ];
    for (post_id, ep, sv, quality) in cases {
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            crate::hhpanda::resolve_stream(post_id, ep, sv, quality),
        )
        .await
        .expect("invalid input must not touch the network");
        let error = result.expect_err("invalid input must be rejected");
        assert!(
            error.to_string().contains("invalid_input"),
            "unexpected error: {error}"
        );
    }
}

// Live (network) test: run with
// `cargo test --lib hhpanda_relay_live -- --ignored --nocapture`.
#[tokio::test]
#[ignore = "hits live hhpanda.st and media CDN"]
async fn hhpanda_relay_live_tien_nghich_173_streams_hls_and_parts() {
    let detail = crate::hhpanda::hhpanda_fetch_show("tien-nghich".to_string())
        .await
        .expect("live fetch show");
    let post_id = detail.post_id.clone().expect("post id");

    let resolved = crate::hhpanda::resolve_stream(&post_id, "tap-173", 1, "1080")
        .await
        .expect("live resolve 1080 sv1");
    println!(
        "LIVE relay resolve 1080 sv1: engine={} qtype={} playlists={} parts={} title={:?}",
        resolved.engine,
        resolved.qtype,
        resolved.playlists.len(),
        resolved.parts.len(),
        resolved.title
    );

    let hub = Arc::new(HhpandaStreamHub::new().expect("hub"));
    let sink: ErrorSink = Arc::new(|_, _| {});
    let port = spawn_proxy_with_telegram_and_hhpanda(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(StubTokens),
        Duration::from_secs(10),
        Duration::from_secs(10),
        "live-capability".to_string(),
        None,
        Arc::clone(&hub),
    )
    .expect("live proxy");
    let client = reqwest::Client::new();

    if resolved.engine == "mse" || resolved.engine == "native" {
        let handle = hub
            .open_stream(&resolved, port, "live-capability")
            .expect("open hls session");
        println!("LIVE hls handle url={}", handle.url);
        let entry_response =
            tokio::time::timeout(Duration::from_secs(30), client.get(&handle.url).send())
                .await
                .expect("entry timeout")
                .expect("entry request");
        let status = entry_response.status();
        let content_type = entry_response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let entry = entry_response.text().await.expect("entry body");
        println!(
            "LIVE hls entry: status={status} content-type={content_type} bytes={}",
            entry.len()
        );
        assert_eq!(status, 200);
        assert_eq!(content_type, "application/vnd.apple.mpegurl");
        let first_seg = entry
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with('#'))
            .expect("first segment line");
        assert!(
            first_seg.starts_with(&format!("/stream/live-capability/hh/")),
            "segment line not local: {first_seg}"
        );
        let seg_url = format!("http://127.0.0.1:{port}{first_seg}");
        let seg_response = tokio::time::timeout(
            Duration::from_secs(30),
            client
                .get(&seg_url)
                .header(reqwest::header::RANGE, "bytes=0-187")
                .send(),
        )
        .await
        .expect("seg timeout")
        .expect("seg request");
        let seg_status = seg_response.status();
        let seg_type = seg_response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let seg_body = seg_response.bytes().await.expect("seg body");
        println!(
            "LIVE hls first seg: status={seg_status} content-type={seg_type} bytes={} first={:#04x}",
            seg_body.len(),
            seg_body.first().copied().unwrap_or(0)
        );
        assert!(seg_status == 200 || seg_status == 206);
        assert_eq!(seg_type, "video/mp2t");
        assert_eq!(seg_body.first().copied(), Some(0x47));
    } else {
        println!(
            "LIVE hls skipped: engine={} is not mse/native",
            resolved.engine
        );
    }

    match crate::hhpanda::resolve_stream(&post_id, "tap-173", 2, "1080").await {
        Ok(parts) if parts.engine == "parts" => {
            println!(
                "LIVE relay resolve 1080 sv2: engine=parts qtype={} parts={}",
                parts.qtype,
                parts.parts.len()
            );
            let handle = hub
                .open_stream(&parts, port, "live-capability")
                .expect("open parts session");
            let entry_response = client
                .get(&handle.url)
                .send()
                .await
                .expect("parts entry request");
            let status = entry_response.status();
            let content_type = entry_response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let entry = entry_response.text().await.expect("parts entry body");
            println!(
                "LIVE parts entry: status={status} content-type={content_type} lines={}",
                entry.lines().count()
            );
            assert_eq!(status, 200);
            assert_eq!(content_type, "audio/x-mpegurl");
            let first_part = entry
                .lines()
                .map(str::trim)
                .find(|line| line.starts_with("/stream/"))
                .expect("first part line");
            let part_url = format!("http://127.0.0.1:{port}{first_part}");
            let part_response = client
                .get(&part_url)
                .header(reqwest::header::RANGE, "bytes=0-15")
                .send()
                .await
                .expect("part request");
            let part_status = part_response.status();
            let part_type = part_response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let part_body = part_response.bytes().await.expect("part body");
            println!(
                "LIVE parts first: status={part_status} content-type={part_type} bytes={}",
                part_body.len()
            );
            assert!(part_status == 200 || part_status == 206);
            assert_eq!(part_type, "video/mp4");
            assert!(!part_body.is_empty());
        }
        Ok(other) => println!(
            "LIVE parts skipped: sv2 resolved engine={} qtype={}",
            other.engine, other.qtype
        ),
        Err(error) => println!("LIVE parts skipped: sv2 resolve failed: {error}"),
    }
}
