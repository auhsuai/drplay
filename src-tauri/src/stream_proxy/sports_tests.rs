//! Offline tests for the live sports relay (`sports/` route) and its pure
//! playlist/variant helpers.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::server::{spawn_proxy_with_sports_and_retry, ErrorSink, RetryPolicy};
use super::sports::{
    live_latency_ms, parse_program_date_time, rewrite_sports_playlist, select_variant_uri,
    session_id_from_url, SportsResourceKind, SportsStreamHealth, SportsStreamHub,
    MAX_VARIANT_BANDWIDTH_BPS,
};
use super::TokenSource;

const CAPABILITY: &str = "sports-test-capability";
const CLIENT_TIMEOUT: Duration = Duration::from_secs(5);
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
        Box::pin(async { Err("drive token must not be used for sports".to_string()) })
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
    fn hits(&self) -> Vec<MockHit> {
        self.hits.lock().unwrap().clone()
    }

    fn hit_count(&self, path: &str) -> usize {
        self.hits
            .lock()
            .unwrap()
            .iter()
            .filter(|hit| hit.path == path)
            .count()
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

async fn start_proxy(hub: Arc<SportsStreamHub>) -> u16 {
    let sink: ErrorSink = Arc::new(|_, _| {});
    spawn_proxy_with_sports_and_retry(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(StubTokens),
        Duration::from_secs(2),
        Duration::from_secs(2),
        CAPABILITY.to_string(),
        hub,
        TEST_RETRY,
    )
    .expect("sports proxy must start")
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

fn extract_local_prefix(url: &str) -> String {
    let path = url
        .split_once("://")
        .expect("handle url has scheme")
        .1
        .split_once('/')
        .expect("handle url has path")
        .1;
    path.strip_suffix("/entry.m3u8")
        .expect("handle url ends with entry.m3u8")
        .to_string()
}

fn first_segment_path(playlist: &str) -> String {
    playlist
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .expect("playlist has a segment line")
        .to_string()
}

fn master_playlist() -> String {
    "#EXTM3U\n\
     #EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\n\
     live/v_low.m3u8\n\
     #EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\n\
     live/v_high.m3u8\n\
     #EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160\n\
     live/v_too_high.m3u8\n"
        .to_string()
}

#[test]
fn select_variant_chooses_highest_bandwidth_under_cap() {
    let base = url::Url::parse("http://127.0.0.1/a/master.m3u8").unwrap();
    let chosen = select_variant_uri(&master_playlist(), &base).expect("variant");
    assert_eq!(chosen.as_str(), "http://127.0.0.1/a/live/v_high.m3u8");

    let exact = "#EXTM3U\n\
        #EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160\n\
        4k.m3u8\n\
        #EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080\n\
        1080.m3u8\n";
    assert_eq!(MAX_VARIANT_BANDWIDTH_BPS, 8_000_000);
    let chosen = select_variant_uri(exact, &base).expect("exact boundary variant");
    assert_eq!(chosen.as_str(), "http://127.0.0.1/a/1080.m3u8");

    // Every variant is above the ceiling: use the lowest bandwidth available.
    let all_over = "#EXTM3U\n\
        #EXT-X-STREAM-INF:BANDWIDTH=20000000\n\
        20m.m3u8\n\
        #EXT-X-STREAM-INF:BANDWIDTH=12000000\n\
        12m.m3u8\n";
    let chosen = select_variant_uri(all_over, &base).expect("fallback variant");
    assert_eq!(chosen.as_str(), "http://127.0.0.1/a/12m.m3u8");

    assert!(select_variant_uri("#EXTM3U\n#EXT-X-TARGETDURATION:4\ns.ts\n", &base).is_none());
    assert!(select_variant_uri("#EXTM3U\n", &base).is_none());
}

#[test]
fn rewrite_sports_playlist_rewrites_segments_and_uri_tags() {
    let base = url::Url::parse("http://upstream.invalid/live/v_high.m3u8").unwrap();
    let text = "#EXTM3U\n\
      #EXT-X-VERSION:7\n\
      #EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n\
      #EXT-X-MAP:URI=\"init.mp4\"\n\
      #EXTINF:4.0,\n\
      seg-a.ts\n\
      #EXTINF:4.0,\n\
      ../seg-b.ts\n";
    let mut resources: Vec<(SportsResourceKind, String)> = Vec::new();
    let output = rewrite_sports_playlist(&base, text, "/local/prefix", |kind, url| {
        let index = resources.len();
        resources.push((kind, url.to_string()));
        Ok(index)
    })
    .expect("rewrite");
    assert_eq!(
        resources,
        vec![
            (
                SportsResourceKind::Key,
                "http://upstream.invalid/live/key.bin".to_string()
            ),
            (
                SportsResourceKind::Map,
                "http://upstream.invalid/live/init.mp4".to_string()
            ),
            (
                SportsResourceKind::Segment,
                "http://upstream.invalid/live/seg-a.ts".to_string()
            ),
            (
                SportsResourceKind::Segment,
                "http://upstream.invalid/seg-b.ts".to_string()
            ),
        ]
    );
    assert!(output.contains("/local/prefix/key/0"));
    assert!(output.contains("/local/prefix/map/1"));
    assert!(output.contains("/local/prefix/seg/2"));
    assert!(output.contains("/local/prefix/seg/3"));
    assert!(!output.contains("upstream.invalid"));
    assert!(!output.contains("seg-a.ts"));
    assert!(!output.contains("seg-b.ts"));
    assert!(!output.contains("key.bin"));
    assert!(output.contains("#EXT-X-KEY:METHOD=AES-128,URI=\"/local/prefix/key/0\""));
    assert!(output.contains("#EXT-X-MAP:URI=\"/local/prefix/map/1\""));

    let error = rewrite_sports_playlist(&base, "#EXTM3U\n#EXT-X-TARGETDURATION:4\n", "/p", |_, _| Ok(0))
        .expect_err("no segments");
    assert!(error.contains("no segments"));
}

#[tokio::test]
async fn sports_relay_fetches_playlist_per_request_and_proxies_segments_with_referer() {
    let playlist_version = Arc::new(Mutex::new(0u32));
    let version_handler = Arc::clone(&playlist_version);
    let mock = spawn_mock(move |hit| match hit.path.as_str() {
        "/master.m3u8" => MockReply::ok("application/vnd.apple.mpegurl", master_playlist()),
        "/live/v_high.m3u8" => {
            let mut version = version_handler.lock().unwrap();
            *version += 1;
            let body = if *version <= 2 {
                "#EXTM3U\n\
                 #EXT-X-TARGETDURATION:4\n\
                 #EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n\
                 #EXT-X-MAP:URI=\"init.mp4\"\n\
                 #EXTINF:4.0,\n\
                 seg-a.ts\n"
            } else {
                "#EXTM3U\n\
                 #EXT-X-TARGETDURATION:4\n\
                 #EXTINF:4.0,\n\
                 seg-b.ts\n"
            };
            MockReply::ok("application/vnd.apple.mpegurl", body.to_string())
        }
        "/live/seg-a.ts" => MockReply::ok("video/mp2t", b"A".to_vec()),
        "/live/seg-b.ts" => MockReply::ok("video/mp2t", b"B".to_vec()),
        "/live/key.bin" => MockReply::ok("application/octet-stream", b"KEY".to_vec()),
        "/live/init.mp4" => MockReply::ok("video/mp4", b"INIT".to_vec()),
        _ => MockReply::status(404),
    });
    let hub = SportsStreamHub::with_test_options(
        Duration::from_secs(60),
        Duration::from_secs(5),
        8,
    )
    .expect("hub");
    let port = start_proxy(Arc::clone(&hub)).await;
    let upstream = format!("http://127.0.0.1:{}/master.m3u8", mock.port);
    let referer = "https://mirror.example/watch/1";
    let handle = hub
        .open_stream(&upstream, Some(referer), "match-1", "src-1", port, CAPABILITY)
        .await
        .expect("open sports stream");
    assert!(handle.url.starts_with(&format!(
        "http://127.0.0.1:{port}/stream/{CAPABILITY}/sports/"
    )));
    assert!(!handle.url.contains(&format!("127.0.0.1:{}", mock.port)));
    let handle_json = serde_json::to_string(&handle).unwrap();
    assert!(!handle_json.contains("master.m3u8"));
    assert!(!handle_json.contains(&format!("127.0.0.1:{}", mock.port)));

    // Open validates the master -> selected 6 Mbps variant once.
    assert_eq!(mock.hit_count("/master.m3u8"), 1);
    assert_eq!(mock.hit_count("/live/v_high.m3u8"), 1);
    assert_eq!(mock.hit_count("/live/v_low.m3u8"), 0);
    assert_eq!(mock.hit_count("/live/v_too_high.m3u8"), 0);

    let local_prefix = extract_local_prefix(&handle.url);
    let entry_path = handle.url.split_once("://").unwrap().1;
    let entry_path = &entry_path[entry_path.find('/').unwrap()..];

    // Entry playlist is fetched upstream every request and rewritten fresh.
    let first = get(port, entry_path, None).await;
    assert_eq!(first.status().as_u16(), 200);
    let first_body = first.text().await.unwrap();
    assert!(first_body.contains(&format!("{local_prefix}/seg/")));
    assert!(!first_body.contains("upstream"));
    assert!(!first_body.contains("seg-a.ts"));
    assert!(!first_body.contains(&format!("127.0.0.1:{}", mock.port)));
    let seg_a_path = first_segment_path(&first_body);
    let seg_a = get(port, &seg_a_path, None).await;
    assert_eq!(seg_a.status().as_u16(), 200);
    assert_eq!(seg_a.text().await.unwrap(), "A");
    let ranged = get(port, &seg_a_path, Some("bytes=0-0")).await;
    assert_eq!(ranged.status().as_u16(), 200);
    let hits = mock.hits();
    assert_eq!(
        hits.iter()
            .rev()
            .find(|hit| hit.path == "/live/seg-a.ts")
            .and_then(|hit| hit.range.as_deref()),
        Some("bytes=0-0")
    );

    let second = get(port, entry_path, None).await;
    assert_eq!(second.status().as_u16(), 200);
    let second_body = second.text().await.unwrap();
    let seg_b_path = first_segment_path(&second_body);
    assert_ne!(seg_a_path, seg_b_path);
    let seg_b = get(port, &seg_b_path, None).await;
    assert_eq!(seg_b.status().as_u16(), 200);
    assert_eq!(seg_b.text().await.unwrap(), "B");

    // Every playlist request went back upstream (no snapshot).
    assert_eq!(mock.hit_count("/master.m3u8"), 3);
    assert_eq!(mock.hit_count("/live/v_high.m3u8"), 3);

    // Referer is attached to playlist and segment upstream requests.
    let hits = mock.hits();
    for need in [
        "/master.m3u8",
        "/live/v_high.m3u8",
        "/live/seg-a.ts",
        "/live/seg-b.ts",
    ] {
        assert!(
            hits.iter()
                .filter(|hit| hit.path == need)
                .all(|hit| hit.referer.as_deref() == Some(referer)),
            "missing referer on {need}: {hits:?}"
        );
    }
}

#[tokio::test]
async fn sports_relay_grace_closes_switched_source_for_thirty_seconds() {
    let mock = spawn_mock(move |hit| match hit.path.as_str() {
        "/live.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\ns.ts\n".to_string(),
        ),
        "/s.ts" => MockReply::ok("video/mp2t", b"S".to_vec()),
        _ => MockReply::status(404),
    });
    async fn open_one(
        hub: &Arc<SportsStreamHub>,
        mock_port: u16,
        port: u16,
        source: &str,
    ) -> String {
        hub.open_stream(
            &format!("http://127.0.0.1:{mock_port}/live.m3u8"),
            None,
            "match-1",
            source,
            port,
            CAPABILITY,
        )
        .await
        .expect("open")
        .url
    }
    fn local_path(url: &str) -> String {
        let rest = url.split_once("://").unwrap().1;
        rest[rest.find('/').unwrap()..].to_string()
    }

    let hub =
        SportsStreamHub::with_test_options(Duration::from_secs(60), Duration::from_millis(200), 8)
            .expect("hub");
    let port = start_proxy(Arc::clone(&hub)).await;
    let url_a = open_one(&hub, mock.port, port, "src-a").await;
    let url_b = open_one(&hub, mock.port, port, "src-b").await;

    // Old source keeps serving during the grace window to avoid 404 segments.
    let during = get(port, &local_path(&url_a), None).await;
    assert_eq!(during.status().as_u16(), 200);
    let new_source = get(port, &local_path(&url_b), None).await;
    assert_eq!(new_source.status().as_u16(), 200);

    tokio::time::sleep(Duration::from_millis(320)).await;
    let after = get(port, &local_path(&url_a), None).await;
    assert_eq!(after.status().as_u16(), 404);
    let still_new = get(port, &local_path(&url_b), None).await;
    assert_eq!(still_new.status().as_u16(), 200);

    // Explicit close also keeps the session briefly for in-flight segments.
    let url_c = open_one(&hub, mock.port, port, "src-c").await;
    let sid_c = url_c
        .split_once("/sports/")
        .unwrap()
        .1
        .split('/')
        .next()
        .unwrap()
        .to_string();
    assert!(hub.close_session(&sid_c));
    let closing = get(port, &local_path(&url_c), None).await;
    assert_eq!(closing.status().as_u16(), 200);
    tokio::time::sleep(Duration::from_millis(320)).await;
    let closed = get(port, &local_path(&url_c), None).await;
    assert_eq!(closed.status().as_u16(), 404);
}

#[tokio::test]
async fn sports_relay_keepalive_is_refreshed_by_segment_requests() {
    let mock = spawn_mock(move |hit| match hit.path.as_str() {
        "/live.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\ns.ts\n".to_string(),
        ),
        "/s.ts" => MockReply::ok("video/mp2t", vec![0x47; 188]),
        _ => MockReply::status(404),
    });
    let hub =
        SportsStreamHub::with_test_options(Duration::from_millis(600), Duration::from_secs(60), 8)
            .expect("hub");
    let port = start_proxy(Arc::clone(&hub)).await;
    let handle = hub
        .open_stream(
            &format!("http://127.0.0.1:{}/live.m3u8", mock.port),
            None,
            "match-1",
            "src-keepalive",
            port,
            CAPABILITY,
        )
        .await
        .expect("open");
    let rest = handle.url.split_once("://").unwrap().1;
    let entry = rest[rest.find('/').unwrap()..].to_string();

    let first = get(port, &entry, None).await;
    assert_eq!(first.status().as_u16(), 200);
    let first_body = first.text().await.unwrap();
    let seg_path = first_segment_path(&first_body);
    tokio::time::sleep(Duration::from_millis(350)).await;
    // Segment request after a short pause still works and refreshes keepalive.
    let segment = get(port, &seg_path, None).await;
    assert_eq!(segment.status().as_u16(), 200);
    tokio::time::sleep(Duration::from_millis(350)).await;
    // Total age is now > TTL since open, but only > 0 and < TTL since the
    // segment request, so the session must still be alive.
    let second = get(port, &entry, None).await;
    assert_eq!(second.status().as_u16(), 200);
}

#[tokio::test]
async fn sports_relay_open_and_segment_errors_are_clear_without_upstream_url() {
    let mock = spawn_mock(move |hit| match hit.path.as_str() {
        "/missing.m3u8" => MockReply::status(404),
        "/live.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nbad.ts\n".to_string(),
        ),
        "/bad.ts" => MockReply::status(500),
        _ => MockReply::status(404),
    });
    let hub = SportsStreamHub::with_test_options(
        Duration::from_secs(60),
        Duration::from_secs(5),
        8,
    )
    .expect("hub");
    let port = start_proxy(Arc::clone(&hub)).await;
    let upstream_host = format!("127.0.0.1:{}", mock.port);

    let error = hub
        .open_stream(
            &format!("http://{upstream_host}/missing.m3u8"),
            None,
            "match-1",
            "src-red",
            port,
            CAPABILITY,
        )
        .await
        .expect_err("404 upstream must fail open");
    assert!(error.contains("playlist"), "clear error: {error}");
    assert!(!error.contains(&upstream_host));
    assert!(!error.contains("missing.m3u8"));

    let handle = hub
        .open_stream(
            &format!("http://{upstream_host}/live.m3u8"),
            None,
            "match-1",
            "src-orange",
            port,
            CAPABILITY,
        )
        .await
        .expect("open");
    let rest = handle.url.split_once("://").unwrap().1;
    let entry = rest[rest.find('/').unwrap()..].to_string();
    let playlist = get(port, &entry, None).await;
    assert_eq!(playlist.status().as_u16(), 200);
    let playlist_body = playlist.text().await.unwrap();
    let seg_path = first_segment_path(&playlist_body);
    let failed_segment = get(port, &seg_path, None).await;
    assert_eq!(failed_segment.status().as_u16(), 502);
    let body = failed_segment.text().await.unwrap();
    assert!(!body.contains(&upstream_host));
    assert!(!body.contains("bad.ts"));
}

#[tokio::test]
async fn sports_relay_tracks_consecutive_segment_failures_and_resets_on_success() {
    let segment_status = Arc::new(AtomicU16::new(404));
    let status_handler = Arc::clone(&segment_status);
    let mock = spawn_mock(move |hit| match hit.path.as_str() {
        "/live.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\ns.ts\n".to_string(),
        ),
        "/s.ts" => {
            if status_handler.load(Ordering::SeqCst) == 200 {
                MockReply::ok("video/mp2t", b"S".to_vec())
            } else {
                MockReply::status(404)
            }
        }
        _ => MockReply::status(404),
    });
    let hub =
        SportsStreamHub::with_test_options(Duration::from_secs(60), Duration::from_secs(5), 8)
            .expect("hub");
    let port = start_proxy(Arc::clone(&hub)).await;
    let handle = hub
        .open_stream(
            &format!("http://127.0.0.1:{}/live.m3u8", mock.port),
            None,
            "match-1",
            "src-failures",
            port,
            CAPABILITY,
        )
        .await
        .expect("open");
    let sid = session_id_from_url(&handle.url).expect("handle url carries sid");
    assert!(session_id_from_url("http://127.0.0.1:1/stream/cap/other").is_none());

    let rest = handle.url.split_once("://").unwrap().1;
    let entry = rest[rest.find('/').unwrap()..].to_string();
    let playlist = get(port, &entry, None).await;
    assert_eq!(playlist.status().as_u16(), 200);
    let playlist_body = playlist.text().await.unwrap();
    let seg_path = first_segment_path(&playlist_body);

    assert_eq!(
        hub.stream_health(sid, Instant::now()),
        SportsStreamHealth {
            active: true,
            consecutive_failures: 0,
            live_latency_ms: None,
        }
    );
    for expected in 1..=3u32 {
        let failed = get(port, &seg_path, None).await;
        assert_eq!(failed.status().as_u16(), 502);
        let health = hub.stream_health(sid, Instant::now());
        assert!(health.active);
        assert_eq!(health.consecutive_failures, expected);
    }

    segment_status.store(200, Ordering::SeqCst);
    let recovered = get(port, &seg_path, None).await;
    assert_eq!(recovered.status().as_u16(), 200);
    assert_eq!(recovered.text().await.unwrap(), "S");
    let health = hub.stream_health(sid, Instant::now());
    assert!(health.active);
    assert_eq!(health.consecutive_failures, 0);

    assert!(hub.close_session(sid));
    assert_eq!(
        hub.stream_health(sid, Instant::now()),
        SportsStreamHealth {
            active: false,
            consecutive_failures: 0,
            live_latency_ms: None,
        }
    );
    assert_eq!(
        hub.stream_health("missing-session", Instant::now()),
        SportsStreamHealth {
            active: false,
            consecutive_failures: 0,
            live_latency_ms: None,
        }
    );
}

#[test]
fn parse_program_date_time_handles_timezones_multiple_tags_and_missing() {
    assert_eq!(parse_program_date_time("#EXTM3U\n#EXTINF:4,\nseg.ts\n"), None);
    assert_eq!(
        parse_program_date_time("#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:not-a-date\nseg.ts\n"),
        None
    );

    let zulu = parse_program_date_time(
        "#EXTM3U\n\
         #EXT-X-PROGRAM-DATE-TIME:2027-01-02T00:00:00.000Z\n\
         #EXTINF:4.0,\n\
         a.ts\n\
         #EXT-X-PROGRAM-DATE-TIME:2027-01-02T00:00:08.500Z\n\
         #EXTINF:4.0,\n\
         b.ts\n",
    )
    .expect("pdt window");
    let offset = parse_program_date_time(
        "#EXTM3U\n\
         #EXT-X-PROGRAM-DATE-TIME:2027-01-02T07:00:00+07:00\n\
         #EXTINF:4.0,\n\
         a.ts\n\
         #EXT-X-PROGRAM-DATE-TIME:2027-01-02T07:00:08.500+07:00\n\
         #EXTINF:4.0,\n\
         b.ts\n",
    )
    .expect("offset pdt window");
    assert_eq!(zulu.first_ms, offset.first_ms);
    assert_eq!(zulu.last_ms, offset.last_ms);
    assert_eq!(zulu.last_ms - zulu.first_ms, 8_500);

    // A malformed later tag is ignored instead of poisoning the valid window.
    let mixed = parse_program_date_time(
        "#EXTM3U\n\
         #EXT-X-PROGRAM-DATE-TIME:2027-01-02T00:00:00Z\n\
         #EXTINF:4.0,\n\
         a.ts\n\
         #EXT-X-PROGRAM-DATE-TIME:oops\n\
         #EXTINF:4.0,\n\
         b.ts\n",
    )
    .expect("valid first tag survives");
    assert_eq!(mixed.first_ms, mixed.last_ms);
}

#[test]
fn live_latency_clamps_negative_clock_skew_and_zero() {
    assert_eq!(live_latency_ms(1_000_000, 1_004_500), 4_500);
    assert_eq!(live_latency_ms(1_000_000, 1_000_000), 0);
    // Server clock ahead of the local clock: never display a negative delay.
    assert_eq!(live_latency_ms(1_000_000, 995_000), 0);
}

#[tokio::test]
async fn sports_relay_reports_pdt_based_latency_and_null_without_pdt() {
    let edge_epoch = crate::sports::time::now_epoch() - 6;
    let pdt = crate::sports::time::format_iso_utc(edge_epoch);
    let mock = spawn_mock(move |hit| match hit.path.as_str() {
        "/pdt.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            format!(
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n\
                 #EXT-X-PROGRAM-DATE-TIME:{}\n\
                 #EXTINF:4.0,\ns.ts\n",
                pdt
            ),
        ),
        "/nopdt.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\ns.ts\n",
        ),
        "/s.ts" => MockReply::ok("video/mp2t", b"S".to_vec()),
        _ => MockReply::status(404),
    });
    let hub =
        SportsStreamHub::with_test_options(Duration::from_secs(60), Duration::from_secs(5), 8)
            .expect("hub");
    let port = start_proxy(Arc::clone(&hub)).await;

    let with_pdt = hub
        .open_stream(
            &format!("http://127.0.0.1:{}/pdt.m3u8", mock.port),
            None,
            "match-pdt",
            "src-pdt",
            port,
            CAPABILITY,
        )
        .await
        .expect("open pdt");
    let sid_pdt = session_id_from_url(&with_pdt.url).expect("sid");
    let rest = with_pdt.url.split_once("://").unwrap().1;
    let entry = rest[rest.find('/').unwrap()..].to_string();
    assert_eq!(get(port, &entry, None).await.status().as_u16(), 200);
    let latency = hub
        .stream_health(sid_pdt, Instant::now())
        .live_latency_ms
        .expect("pdt latency");
    assert!(
        (5_000..20_000).contains(&latency),
        "expected ~6s latency, got {latency}ms"
    );

    let without_pdt = hub
        .open_stream(
            &format!("http://127.0.0.1:{}/nopdt.m3u8", mock.port),
            None,
            "match-nopdt",
            "src-nopdt",
            port,
            CAPABILITY,
        )
        .await
        .expect("open nopdt");
    let sid_nopdt = session_id_from_url(&without_pdt.url).expect("sid");
    let rest = without_pdt.url.split_once("://").unwrap().1;
    let entry = rest[rest.find('/').unwrap()..].to_string();
    assert_eq!(get(port, &entry, None).await.status().as_u16(), 200);
    assert_eq!(
        hub.stream_health(sid_nopdt, Instant::now()).live_latency_ms,
        None
    );
}
