//! Integration tests for Video source 3 stream relay through the real
//! localhost proxy and a tiny_http mock upstream. Also holds the ignored live
//! smoke test.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::source3::{Source3StreamHandle, Source3StreamHub};
use crate::source_registry::Source3EpisodeRecord;
use crate::stream_proxy::server::{spawn_proxy_with_source3_and_retry, ErrorSink, RetryPolicy};
use crate::stream_proxy::TokenSource;
use crate::stream_proxy::{lookup_source3_episode_for_open_stream, source3_session_id_from_url};

const CAPABILITY: &str = "s3-test-capability";
const TEST_RETRY: RetryPolicy = RetryPolicy {
    backoffs: [Duration::from_millis(1), Duration::from_millis(2)],
    retry_after_cap: Duration::from_millis(5),
};
const TS_LEN: usize = 188 * 4;

// Live-test macro: `Source3ShowDetail`/`Source3ChoiceRaw` are internal to the
// `source3` module and intentionally not nameable from `stream_proxy`.
macro_rules! live_record {
    ($detail:expr, $group_key:expr, $server_key:expr) => {{
        let detail = &$detail;
        let group = detail
            .episodes
            .iter()
            .find(|group| group.key == $group_key)
            .expect("live episode group");
        let choice = group
            .choices
            .iter()
            .find(|choice| choice.server_key == $server_key)
            .expect("live server choice");
        Source3EpisodeRecord {
            show_id: "vs3_000000000000000000000000".to_string(),
            show_slug: detail.raw_slug.clone(),
            source_kind: choice.source_kind.clone(),
            server_key: choice.server_key.clone(),
            server_label: choice.server_label.clone(),
            episode_key: group.key.clone(),
            episode_slug: choice.raw_episode_slug.clone(),
            episode_label: choice.raw_episode_label.clone(),
            media_kind: choice.kind.clone(),
            m3u8_url: choice.m3u8_url.clone(),
            embed_url: choice.embed_url.clone(),
            subtitle_url: choice.subtitle_url.clone(),
        }
    }};
}

struct StubTokens;

impl TokenSource for StubTokens {
    fn current(&self) -> Option<String> {
        None
    }

    fn refresh(
        self: Arc<Self>,
        _force: bool,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        Box::pin(async { Err("drive token must not be used for video-source-3".to_string()) })
    }
}

struct MockHit {
    path: String,
    range: Option<String>,
    origin: Option<String>,
}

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
            headers: Vec::new(),
            body: b"mock error".to_vec(),
        }
    }
}

fn range_reply(content_type: &str, data: &[u8], range: Option<&str>) -> MockReply {
    let Some(range) = range else {
        return MockReply {
            status: 200,
            headers: vec![
                ("Content-Type".to_string(), content_type.to_string()),
                ("Accept-Ranges".to_string(), "bytes".to_string()),
                ("Content-Length".to_string(), data.len().to_string()),
            ],
            body: data.to_vec(),
        };
    };
    let Some(spec) = range.trim().strip_prefix("bytes=") else {
        return MockReply {
            status: 416,
            headers: vec![(
                "Content-Range".to_string(),
                format!("bytes */{}", data.len()),
            )],
            body: Vec::new(),
        };
    };
    if spec.contains(',') {
        return MockReply::status(416);
    }
    let mut parts = spec.split('-');
    let start_raw = parts.next().unwrap_or("");
    let end_raw = parts.next().unwrap_or("");
    if start_raw.is_empty() {
        let suffix = end_raw.trim().parse::<usize>().unwrap_or(0);
        if suffix == 0 || data.is_empty() {
            return MockReply::status(416);
        }
        let start = data.len().saturating_sub(suffix);
        let end = data.len() - 1;
        return MockReply {
            status: 206,
            headers: vec![
                ("Content-Type".to_string(), content_type.to_string()),
                (
                    "Content-Range".to_string(),
                    format!("bytes {start}-{end}/{}", data.len()),
                ),
                ("Accept-Ranges".to_string(), "bytes".to_string()),
                ("Content-Length".to_string(), (end - start + 1).to_string()),
            ],
            body: data[start..=end].to_vec(),
        };
    }
    let start = start_raw.trim().parse::<usize>().unwrap_or(usize::MAX);
    let end = if end_raw.trim().is_empty() {
        data.len().saturating_sub(1)
    } else {
        end_raw
            .trim()
            .parse::<usize>()
            .unwrap_or(usize::MAX)
            .min(data.len().saturating_sub(1))
    };
    if data.is_empty() || start >= data.len() || end < start {
        return MockReply {
            status: 416,
            headers: vec![(
                "Content-Range".to_string(),
                format!("bytes */{}", data.len()),
            )],
            body: Vec::new(),
        };
    }
    MockReply {
        status: 206,
        headers: vec![
            ("Content-Type".to_string(), content_type.to_string()),
            (
                "Content-Range".to_string(),
                format!("bytes {start}-{end}/{}", data.len()),
            ),
            ("Accept-Ranges".to_string(), "bytes".to_string()),
            ("Content-Length".to_string(), (end - start + 1).to_string()),
        ],
        body: data[start..=end].to_vec(),
    }
}

fn spawn_mock<F>(handler: F) -> (u16, Arc<Mutex<Vec<MockHit>>>)
where
    F: Fn(u16, &MockHit) -> MockReply + Send + Sync + 'static,
{
    let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").expect("mock bind"));
    let port = server.server_addr().to_ip().expect("mock ip").port();
    let hits = Arc::new(Mutex::new(Vec::new()));
    let handler = Arc::new(handler);
    let thread_hits = Arc::clone(&hits);
    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            let mut range = None;
            let mut origin = None;
            for header in request.headers() {
                let name = header.field.as_str().as_str();
                if name.eq_ignore_ascii_case("range") {
                    range = Some(header.value.as_str().to_string());
                } else if name.eq_ignore_ascii_case("origin") {
                    origin = Some(header.value.as_str().to_string());
                }
            }
            let hit = MockHit {
                path: request.url().to_string(),
                range,
                origin,
            };
            thread_hits.lock().unwrap().push(MockHit {
                path: hit.path.clone(),
                range: hit.range.clone(),
                origin: hit.origin.clone(),
            });
            let reply = handler(port, &hit);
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
    (port, hits)
}

fn hit_count(hits: &Arc<Mutex<Vec<MockHit>>>, path_suffix: &str) -> usize {
    hits.lock()
        .unwrap()
        .iter()
        .filter(|h| h.path.ends_with(path_suffix))
        .count()
}

fn assert_no_origin(hits: &Arc<Mutex<Vec<MockHit>>>) {
    for hit in hits.lock().unwrap().iter() {
        assert!(
            hit.origin.is_none(),
            "upstream request must not send Origin: {}",
            hit.path
        );
    }
}

fn make_ts(len: usize, seed: u8) -> Vec<u8> {
    let mut out = vec![0u8; len];
    for (index, byte) in out.iter_mut().enumerate() {
        *byte = (seed as usize + index * 37 % 251) as u8;
    }
    for packet in out.chunks_mut(188) {
        packet[0] = 0x47;
    }
    out
}

fn encode_test_pes_ts(prefix: u8, ticks: u64) -> [u8; 5] {
    let ticks = ticks & ((1u64 << 33) - 1);
    [
        (prefix << 4) | ((((ticks >> 30) & 0x07) as u8) << 1) | 0x01,
        ((ticks >> 22) & 0xFF) as u8,
        ((((ticks >> 15) & 0x7F) as u8) << 1) | 0x01,
        ((ticks >> 7) & 0xFF) as u8,
        (((ticks & 0x7F) as u8) << 1) | 0x01,
    ]
}

fn make_pes_packet(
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
    let has_pcr = pcr.is_some();
    packet[3] = if has_pcr {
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
    p[9..14].copy_from_slice(&encode_test_pes_ts(pts_prefix, pts));
    if let Some(dts) = dts {
        p[14..19].copy_from_slice(&encode_test_pes_ts(0x1, dts));
    }
    packet
}

fn make_continuation_packet(pid: u16, cc: u8, fill: u8) -> [u8; 188] {
    let mut packet = [fill; 188];
    packet[0] = 0x47;
    packet[1] = ((pid >> 8) as u8) & 0x1F;
    packet[2] = pid as u8;
    packet[3] = 0x10 | (cc & 0x0F);
    packet
}

/// Synthetic valid MPEG-TS segment whose smallest PES timestamp equals `base_ticks`.
fn make_timestamped_ts(base_ticks: u64, fill: u8) -> Vec<u8> {
    let video = make_pes_packet(
        0x100,
        0xE0,
        base_ticks + 5_400,
        Some(base_ticks + 1_800),
        Some(base_ticks + 900),
        0,
    );
    let audio = make_pes_packet(0x101, 0xC0, base_ticks, None, None, 0);
    let cont = make_continuation_packet(0x100, 1, fill);
    let audio2 = make_pes_packet(0x101, 0xC0, base_ticks + 1_920, None, None, 1);
    let mut out = Vec::with_capacity(188 * 4);
    for packet in [video, audio, cont, audio2] {
        out.extend_from_slice(&packet);
    }
    out
}

fn decode_test_pes_ts(field: &[u8]) -> u64 {
    (((field[0] & 0x0E) as u64) << 29)
        | ((field[1] as u64) << 22)
        | (((field[2] & 0xFE) as u64) << 14)
        | ((field[3] as u64) << 7)
        | ((field[4] as u64) >> 1)
}

fn decode_test_pcr_base(field: &[u8]) -> u64 {
    ((field[0] as u64) << 25)
        | ((field[1] as u64) << 17)
        | ((field[2] as u64) << 9)
        | ((field[3] as u64) << 1)
        | ((field[4] as u64) >> 7)
}

/// Returns (PES PTS/DTS values in packet order, PCR bases) from a TS buffer.
fn parse_test_ts_timestamps(bytes: &[u8]) -> (Vec<u64>, Vec<u64>) {
    assert_eq!(bytes.len() % 188, 0, "TS length must be packet aligned");
    let mut pes = Vec::new();
    let mut pcr = Vec::new();
    for packet in bytes.chunks_exact(188) {
        assert_eq!(packet[0], 0x47, "TS sync byte");
        let afc = (packet[3] >> 4) & 3;
        let mut payload_start = 4usize;
        if afc == 2 || afc == 3 {
            let af_len = packet[4] as usize;
            if af_len >= 1 && packet[5] & 0x10 != 0 {
                assert!(af_len >= 7);
                pcr.push(decode_test_pcr_base(&packet[6..12]));
            }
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
            pes.push(decode_test_pes_ts(&payload[9..14]));
            if flags == 3 {
                pes.push(decode_test_pes_ts(&payload[14..19]));
            }
        }
    }
    (pes, pcr)
}

fn make_png_wrapper(png_body_len: usize, pad_len: usize) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    out.extend_from_slice(&13u32.to_be_bytes());
    out.extend_from_slice(b"IHDR");
    out.extend_from_slice(&[0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    out.extend_from_slice(&[0, 0, 0, 0]);
    out.extend_from_slice(&(png_body_len as u32).to_be_bytes());
    out.extend_from_slice(b"IDAT");
    out.resize(out.len() + png_body_len, 0xAA);
    out.extend_from_slice(&[0, 0, 0, 0]);
    out.extend_from_slice(&0u32.to_be_bytes());
    out.extend_from_slice(b"IEND");
    out.extend_from_slice(&[0xAE, 0x42, 0x60, 0x82]);
    out.resize(out.len() + pad_len, 0xFF);
    out
}

fn s3_record(
    media_kind: &str,
    m3u8: Option<String>,
    embed: Option<String>,
    subtitle: Option<String>,
) -> Source3EpisodeRecord {
    Source3EpisodeRecord {
        show_id: "vs3_0123456789abcdef01234567".to_string(),
        show_slug: "source3-stream-test".to_string(),
        source_kind: if media_kind == "hls" { "kk" } else { "vm" }.to_string(),
        server_key: if media_kind == "hls" {
            "kk:vietsub"
        } else {
            "vm:vietsub-1"
        }
        .to_string(),
        server_label: if media_kind == "hls" {
            "KK - Vietsub"
        } else {
            "VM - Vietsub"
        }
        .to_string(),
        episode_key: "11".to_string(),
        episode_slug: "tap-11".to_string(),
        episode_label: "Tập 11".to_string(),
        media_kind: media_kind.to_string(),
        m3u8_url: m3u8,
        embed_url: embed,
        subtitle_url: subtitle,
    }
}

async fn start_proxy(hub: Arc<Source3StreamHub>) -> u16 {
    let sink: ErrorSink = Arc::new(|_, _| {});
    spawn_proxy_with_source3_and_retry(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(StubTokens),
        Duration::from_secs(5),
        Duration::from_secs(5),
        CAPABILITY.to_string(),
        hub,
        TEST_RETRY,
    )
    .expect("proxy")
}

fn local_url(port: u16, handle: &Source3StreamHandle) -> String {
    handle
        .url
        .replace("http://127.0.0.1:0", &format!("http://127.0.0.1:{port}"))
}

fn local_subtitle_url(port: u16, handle: &Source3StreamHandle) -> Option<String> {
    handle
        .subtitle_url
        .as_ref()
        .map(|url| url.replace("http://127.0.0.1:0", &format!("http://127.0.0.1:{port}")))
}

#[tokio::test]
async fn kk_open_stream_rewrites_playlist_proxies_resources_and_ranges() {
    let seg0: Vec<u8> = (0..=255u8).collect();
    let seg1: Vec<u8> = (0..128u8).map(|i| i ^ 0x5A).collect();
    let seg2: Vec<u8> = vec![7u8; 64];
    let init = b"init-map-bytes".to_vec();
    let s0 = seg0.clone();
    let s1 = seg1.clone();
    let s2 = seg2.clone();
    let ini = init.clone();
    let (upstream_port, hits) = spawn_mock(move |port, hit| {
        match hit.path.as_str() {
        "/kk/master.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\nvariant/rel.m3u8\n",
        ),
        "/kk/variant/rel.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            format!(
                "#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\n/root/seg1.ts\n#EXTINF:4.0,\nhttp://127.0.0.1:{port}/abs/seg2.ts\n#EXT-X-DISCONTINUITY\n#EXT-X-ENDLIST\n"
            ),
        ),
        "/kk/variant/seg0.ts" => range_reply("video/mp2t", &s0, hit.range.as_deref()),
        "/root/seg1.ts" => range_reply("video/mp2t", &s1, hit.range.as_deref()),
        "/abs/seg2.ts" => range_reply("video/mp2t", &s2, hit.range.as_deref()),
        "/kk/variant/init.mp4" => range_reply("video/mp4", &ini, hit.range.as_deref()),
        _ => MockReply::status(404),
    }
    });

    let hub = Source3StreamHub::new().expect("hub");
    let record = s3_record(
        "hls",
        Some(format!("http://127.0.0.1:{upstream_port}/kk/master.m3u8")),
        None,
        None,
    );
    let handle = hub
        .open_stream(&record, 0, CAPABILITY)
        .await
        .expect("open kk stream");
    assert_eq!(handle.engine, "hls");
    assert_eq!(handle.server_label.as_deref(), Some("KK - Vietsub"));
    assert_eq!(handle.title.as_deref(), Some("Tập 11"));
    assert!(handle.url.contains("/v3/"));
    assert!(handle.url.ends_with("/entry.m3u8"));
    assert!(
        !handle.url.contains(&upstream_port.to_string()),
        "handle leaks upstream port"
    );
    assert!(handle.subtitle_url.is_none());

    let proxy_port = start_proxy(Arc::clone(&hub)).await;
    let entry_url = local_url(proxy_port, &handle);
    let client = reqwest::Client::new();
    let entry = client.get(&entry_url).send().await.expect("entry");
    assert_eq!(entry.status(), 200);
    assert_eq!(
        entry
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("application/vnd.apple.mpegurl")
    );
    let entry_text = entry.text().await.expect("entry body");
    for marker in [
        "/seg/0",
        "/seg/1",
        "/seg/2",
        "/map/0",
        "#EXT-X-KEY:METHOD=NONE",
        "#EXT-X-DISCONTINUITY",
        "#EXT-X-ENDLIST",
    ] {
        assert!(
            entry_text.contains(marker),
            "missing {marker} in playlist: {entry_text}"
        );
    }
    assert!(!entry_text.contains(&format!("127.0.0.1:{upstream_port}")));
    assert!(!entry_text.contains("/kk/"));

    let base = entry_url.trim_end_matches("entry.m3u8").to_string();
    let seg0_resp = client
        .get(format!("{base}seg/0"))
        .send()
        .await
        .expect("seg0");
    assert_eq!(seg0_resp.status(), 200);
    assert_eq!(
        seg0_resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("video/mp2t")
    );
    assert_eq!(seg0_resp.bytes().await.unwrap().to_vec(), seg0);

    let range_resp = client
        .get(format!("{base}seg/0"))
        .header("Range", "bytes=2-5")
        .send()
        .await
        .expect("range");
    assert_eq!(range_resp.status(), 206);
    assert_eq!(
        range_resp
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some("bytes 2-5/256")
    );
    assert_eq!(
        range_resp.bytes().await.unwrap().to_vec(),
        seg0[2..=5].to_vec()
    );

    let bad_range = client
        .get(format!("{base}seg/0"))
        .header("Range", "bytes=9999-")
        .send()
        .await
        .expect("bad range");
    assert_eq!(bad_range.status(), 416);

    let map_line = entry_text
        .lines()
        .find(|l| l.starts_with("#EXT-X-MAP"))
        .unwrap();
    let map_uri = map_line.split('"').nth(1).unwrap();
    let map_path = map_uri.split("/v3/").nth(1).unwrap();
    let map_resp = client
        .get(format!(
            "http://127.0.0.1:{proxy_port}/stream/{CAPABILITY}/v3/{map_path}"
        ))
        .send()
        .await
        .expect("map");
    assert_eq!(map_resp.status(), 200);
    assert_eq!(
        map_resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("video/mp4")
    );
    assert_eq!(map_resp.bytes().await.unwrap().to_vec(), init);

    let head = client.head(&entry_url).send().await.expect("head entry");
    assert_eq!(head.status(), 200);
    assert!(head.bytes().await.unwrap().is_empty());

    assert_eq!(hit_count(&hits, "/kk/master.m3u8"), 1);
}

#[tokio::test]
async fn kk_nested_master_and_retry_limits_are_enforced() {
    let retry_data = vec![9u8; 188];
    let retry_hits = Arc::new(AtomicUsize::new(0));
    let handler_retry_hits = Arc::clone(&retry_hits);
    let retry_body = retry_data.clone();
    let (port, upstream_hits) = spawn_mock(move |_port, hit| match hit.path.as_str() {
        "/kk/nested/master.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n",
        ),
        "/kk/nested/v.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\ninner.m3u8\n",
        ),
        "/kk/retry/master.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXTINF:4.0,\nretry.ts\n#EXTINF:4.0,\nfail.ts\n",
        ),
        "/kk/retry/retry.ts" => {
            let n = handler_retry_hits.fetch_add(1, Ordering::SeqCst);
            if n < 2 {
                MockReply::status(503)
            } else {
                range_reply("video/mp2t", &retry_body, hit.range.as_deref())
            }
        }
        "/kk/retry/fail.ts" => MockReply::status(503),
        _ => MockReply::status(404),
    });

    let hub = Source3StreamHub::with_test_options(Duration::from_secs(30), 4, 2, 10_000, 4096)
        .expect("hub");
    let nested = s3_record(
        "hls",
        Some(format!("http://127.0.0.1:{port}/kk/nested/master.m3u8")),
        None,
        None,
    );
    let err = hub
        .open_stream(&nested, 0, CAPABILITY)
        .await
        .expect_err("nested master");
    assert!(err.contains("nested master"), "err={err}");
    assert_eq!(hub.session_count(), 0);

    let retry = s3_record(
        "hls",
        Some(format!("http://127.0.0.1:{port}/kk/retry/master.m3u8")),
        None,
        None,
    );
    let handle = hub
        .open_stream(&retry, 0, CAPABILITY)
        .await
        .expect("retry stream");
    let proxy_port = start_proxy(Arc::clone(&hub)).await;
    let entry_url = local_url(proxy_port, &handle);
    let base = entry_url.trim_end_matches("entry.m3u8").to_string();
    let client = reqwest::Client::new();

    let ok = client
        .get(format!("{base}seg/0"))
        .send()
        .await
        .expect("retry seg");
    assert_eq!(ok.status(), 200);
    assert_eq!(ok.bytes().await.unwrap().to_vec(), retry_data);
    assert_eq!(
        hit_count(&upstream_hits, "/kk/retry/retry.ts"),
        3,
        "1 initial + 2 retries"
    );

    let failed = client
        .get(format!("{base}seg/1"))
        .send()
        .await
        .expect("always 503");
    assert_eq!(failed.status(), 502);
    assert_eq!(
        hit_count(&upstream_hits, "/kk/retry/fail.ts"),
        3,
        "retry budget is bounded"
    );
}

#[tokio::test]
async fn kk_discontinuity_playlist_normalizes_timestamps_and_caches_ranges() {
    const SEC: u64 = 90_000;
    // Upstream raw timestamps: main timeline 10s/14s, ad block resets to 1.4s,
    // then continues at 5.4s. Nominal EXTINF timeline is 0/4s/8s/12s.
    let s0 = make_timestamped_ts(10 * SEC, 1);
    let s1 = make_timestamped_ts(14 * SEC, 2);
    let s2 = make_timestamped_ts(126_000, 3);
    let s3 = make_timestamped_ts(486_000, 4);
    let (u0, u1, u2, u3) = (s0.clone(), s1.clone(), s2.clone(), s3.clone());
    let (upstream_port, hits) = spawn_mock(move |_port, hit| {
        match hit.path.as_str() {
        "/kk/disc/master.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:4.0,\nseg2.ts\n#EXTINF:4.0,\nseg3.ts\n#EXT-X-ENDLIST\n",
        ),
        "/kk/disc/seg0.ts" => range_reply("video/mp2t", &u0, hit.range.as_deref()),
        "/kk/disc/seg1.ts" => range_reply("video/mp2t", &u1, hit.range.as_deref()),
        "/kk/disc/seg2.ts" => range_reply("video/mp2t", &u2, hit.range.as_deref()),
        "/kk/disc/seg3.ts" => range_reply("video/mp2t", &u3, hit.range.as_deref()),
        _ => MockReply::status(404),
    }
    });

    let hub = Source3StreamHub::with_test_options(Duration::from_secs(30), 4, 2, 1_000_000, 4096)
        .expect("hub");
    let record = s3_record(
        "hls",
        Some(format!(
            "http://127.0.0.1:{upstream_port}/kk/disc/master.m3u8"
        )),
        None,
        None,
    );
    let handle = hub.open_stream(&record, 0, CAPABILITY).await.expect("open");
    let proxy_port = start_proxy(Arc::clone(&hub)).await;
    let entry_url = local_url(proxy_port, &handle);
    let base = entry_url.trim_end_matches("entry.m3u8").to_string();
    let client = reqwest::Client::new();

    let entry = client.get(&entry_url).send().await.expect("entry");
    assert_eq!(entry.status(), 200);
    let entry_text = entry.text().await.expect("entry text");
    for marker in [
        "/seg/0",
        "/seg/1",
        "/seg/2",
        "/seg/3",
        "#EXT-X-DISCONTINUITY",
    ] {
        assert!(entry_text.contains(marker), "missing {marker}");
    }
    assert!(!entry_text.contains(&format!("127.0.0.1:{upstream_port}")));
    assert!(!entry_text.contains("/kk/disc"));

    let mut patched = Vec::new();
    let mut patched_seg2 = Vec::new();
    for (index, nominal_start) in [(0usize, 0u64), (1, 4 * SEC), (2, 8 * SEC), (3, 12 * SEC)] {
        let resp = client
            .get(format!("{base}seg/{index}"))
            .send()
            .await
            .expect("segment");
        assert_eq!(resp.status(), 200, "seg {index}");
        assert_eq!(
            resp.headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("video/mp2t")
        );
        let body = resp.bytes().await.expect("segment body").to_vec();
        assert_eq!(body.len(), 188 * 4, "segment length unchanged");
        assert_eq!(body.len() % 188, 0);
        let (pes, pcr) = parse_test_ts_timestamps(&body);
        assert_eq!(
            pes,
            vec![
                nominal_start + 5_400,
                nominal_start + 1_800,
                nominal_start,
                nominal_start + 1_920,
            ],
            "seg {index} timestamps must map onto the nominal EXTINF timeline"
        );
        assert_eq!(pcr, vec![nominal_start + 900]);
        patched.push(pes);
        if index == 2 {
            patched_seg2 = body;
        }
    }
    for index in 1..patched.len() {
        let prev_start = patched[index - 1][2];
        let cur_start = patched[index][2];
        assert!(
            cur_start > prev_start,
            "patched timeline must be monotonic: {prev_start} -> {cur_start}"
        );
        assert!(
            cur_start - prev_start < 5 * SEC,
            "patched boundary jump must stay under 5s: {} ticks",
            cur_start - prev_start
        );
    }
    assert_eq!(patched[2][2] - patched[1][2], 4 * SEC);

    // Raw upstream seg1 -> seg2 jumps backwards by 1_134_000 ticks (12.6s).
    let (raw_s1, _) = parse_test_ts_timestamps(&s1);
    let (raw_s2, _) = parse_test_ts_timestamps(&s2);
    let raw_min_s1 = *raw_s1.iter().min().unwrap();
    let raw_min_s2 = *raw_s2.iter().min().unwrap();
    assert!(
        raw_min_s1 > raw_min_s2 + 5 * SEC,
        "fixture must reproduce >5s backwards PTS reset"
    );

    // Cache: 2-entry LRU. After seg0, seg1, seg2 -> [seg1, seg2].
    assert_eq!(hit_count(&hits, "/kk/disc/seg2.ts"), 1);
    let seg2_again = client
        .get(format!("{base}seg/2"))
        .send()
        .await
        .expect("seg2 cached");
    assert_eq!(seg2_again.bytes().await.unwrap().to_vec(), patched_seg2);
    assert_eq!(
        hit_count(&hits, "/kk/disc/seg2.ts"),
        1,
        "cached segment must not refetch upstream"
    );

    let range = client
        .get(format!("{base}seg/2"))
        .header("Range", "bytes=2-5")
        .send()
        .await
        .expect("range cached");
    assert_eq!(range.status(), 206);
    assert_eq!(
        range
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some(format!("bytes 2-5/{}", patched_seg2.len()).as_str())
    );
    assert_eq!(range.bytes().await.unwrap().to_vec(), patched_seg2[2..=5]);
    assert_eq!(hit_count(&hits, "/kk/disc/seg2.ts"), 1);

    let head = client
        .head(format!("{base}seg/2"))
        .send()
        .await
        .expect("head cached");
    assert_eq!(head.status(), 200);
    assert_eq!(
        head.headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok()),
        Some(patched_seg2.len().to_string().as_str())
    );
    assert!(head.bytes().await.unwrap().is_empty());

    let unsat = client
        .get(format!("{base}seg/2"))
        .header("Range", format!("bytes={}-", patched_seg2.len()))
        .send()
        .await
        .expect("unsat");
    assert_eq!(unsat.status(), 416);
    assert_eq!(
        unsat
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some(format!("bytes */{}", patched_seg2.len()).as_str())
    );
    let bad_range = client
        .get(format!("{base}seg/2"))
        .header("Range", "bytes=9-2")
        .send()
        .await
        .expect("bad range");
    assert_eq!(bad_range.status(), 416);

    let seg3 = client
        .get(format!("{base}seg/3"))
        .send()
        .await
        .expect("seg3");
    assert_eq!(seg3.status(), 200);
    let before = hit_count(&hits, "/kk/disc/seg0.ts");
    let seg0_refetch = client
        .get(format!("{base}seg/0"))
        .send()
        .await
        .expect("seg0 refetch");
    assert_eq!(seg0_refetch.status(), 200);
    assert_eq!(
        hit_count(&hits, "/kk/disc/seg0.ts"),
        before + 1,
        "2-entry LRU evicts seg0 after seg1/seg2/seg3"
    );

    let sid = source3_session_id_from_url(&handle.url)
        .expect("sid")
        .to_string();
    assert!(hub.close_session(&sid));
    assert!(!hub.close_session(&sid), "close is idempotent");
    assert_eq!(client.get(&entry_url).send().await.unwrap().status(), 404);
}

#[tokio::test]
async fn kk_playlist_skips_fixed_duration_ad_block_and_compacts_timeline() {
    use std::collections::HashMap;
    const SEC: u64 = 90_000;
    const AD_DURATIONS: [f64; 9] = [5.833, 2.733, 4.167, 4.7, 4.7, 2.0, 5.2, 3.367, 2.0];

    let mut files: HashMap<String, Vec<u8>> = HashMap::new();
    let mut playlist = String::from(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:vod\n#EXT-X-TARGETDURATION:8\n#EXT-X-MEDIA-SEQUENCE:0\n",
    );
    let push_seg = |playlist: &mut String,
                    files: &mut HashMap<String, Vec<u8>>,
                    path: &str,
                    uri: &str,
                    duration: f64,
                    raw_base: u64,
                    discontinuity: bool,
                    seed: u8| {
        if discontinuity {
            playlist.push_str("#EXT-X-DISCONTINUITY\n");
        }
        playlist.push_str(&format!("#EXTINF:{duration},\n{uri}\n"));
        files.insert(path.to_string(), make_timestamped_ts(raw_base, seed));
    };

    // Main pre-ad segments.
    push_seg(
        &mut playlist,
        &mut files,
        "/kk/ads/main0.ts",
        "main0.ts",
        4.0,
        10 * SEC,
        false,
        1,
    );
    push_seg(
        &mut playlist,
        &mut files,
        "/kk/ads/main1.ts",
        "main1.ts",
        4.0,
        14 * SEC,
        false,
        2,
    );
    // Forward-PTS discontinuity (segment-234 style): same 34.7s span duration
    // as an ad break, but its PTS starts far ahead of the nominal timeline so
    // it must never be treated as an ad.
    let mut span_ticks = 100 * SEC;
    for (i, duration) in AD_DURATIONS.iter().enumerate() {
        let path = format!("/kk/ads/fwd{i}.ts");
        let uri = format!("fwd{i}.ts");
        push_seg(
            &mut playlist,
            &mut files,
            &path,
            &uri,
            *duration,
            span_ticks,
            i == 0,
            20 + i as u8,
        );
        span_ticks += (*duration * SEC as f64).round() as u64;
    }
    // Real ad block: PTS resets to ~1.4s, fixed 34.7s EXTINF.
    for (i, duration) in AD_DURATIONS.iter().enumerate() {
        let path = format!("/kk/ads/ad{i}.ts");
        let uri = format!("ad{i}.ts");
        push_seg(
            &mut playlist,
            &mut files,
            &path,
            &uri,
            *duration,
            126_000,
            i == 0,
            40 + i as u8,
        );
    }
    // Main content resumes after the ad block.
    push_seg(
        &mut playlist,
        &mut files,
        "/kk/ads/main20.ts",
        "main20.ts",
        4.0,
        150 * SEC,
        true,
        60,
    );
    push_seg(
        &mut playlist,
        &mut files,
        "/kk/ads/main21.ts",
        "main21.ts",
        4.0,
        154 * SEC,
        false,
        61,
    );
    playlist.push_str("#EXT-X-ENDLIST\n");

    let playlist_body = playlist.clone();
    let files = Arc::new(files);
    let (upstream_port, hits) = spawn_mock(move |_port, hit| match hit.path.as_str() {
        "/kk/ads/master.m3u8" => {
            MockReply::ok("application/vnd.apple.mpegurl", playlist_body.clone())
        }
        other => match files.get(other) {
            Some(data) => range_reply("video/mp2t", data, hit.range.as_deref()),
            None => MockReply::status(404),
        },
    });

    let hub = Source3StreamHub::with_test_options(Duration::from_secs(30), 4, 3, 1_000_000, 4096)
        .expect("hub");
    let record = s3_record(
        "hls",
        Some(format!(
            "http://127.0.0.1:{upstream_port}/kk/ads/master.m3u8"
        )),
        None,
        None,
    );
    let handle = hub.open_stream(&record, 0, CAPABILITY).await.expect("open");
    let proxy_port = start_proxy(Arc::clone(&hub)).await;
    let entry_url = local_url(proxy_port, &handle);
    let base = entry_url.trim_end_matches("entry.m3u8").to_string();
    let client = reqwest::Client::new();

    let entry = client.get(&entry_url).send().await.expect("entry");
    assert_eq!(entry.status(), 200);
    let entry_text = entry.text().await.expect("entry text");
    assert!(!entry_text.contains(&format!("127.0.0.1:{upstream_port}")));
    assert!(!entry_text.contains("/kk/ads"));

    // Kept: 2 main pre-ad + 9 forward-PTS main span + 2 main post-ad = 13.
    let (rewritten_segments, nominal_starts, discontinuity_indexes) =
        parse_live_media_playlist(&entry_text);
    assert_eq!(
        rewritten_segments.len(),
        13,
        "ad block 9 segments removed, forward-PTS span kept: {entry_text}"
    );
    assert_eq!(
        discontinuity_indexes,
        vec![2],
        "only the kept forward-PTS discontinuity remains"
    );
    let kept_duration: f64 = entry_text
        .lines()
        .filter_map(|line| line.trim().strip_prefix("#EXTINF:"))
        .filter_map(|rest| rest.split(',').next())
        .filter_map(|value| value.trim().parse::<f64>().ok())
        .sum();
    assert!(
        (kept_duration - 50.7).abs() < 0.01,
        "kept duration must drop the 34.7s ad block, got {kept_duration}"
    );
    for index in 13..=22 {
        let missing = client
            .get(format!("{base}seg/{index}"))
            .send()
            .await
            .expect("missing route");
        assert_eq!(missing.status(), 404, "seg/{index} must not exist");
    }

    // The ad probe fetches only ad0 (block head) during open; ad8 is never
    // fetched and main20 is fetched once by the probe.
    assert_eq!(hit_count(&hits, "/kk/ads/ad0.ts"), 1);
    assert_eq!(hit_count(&hits, "/kk/ads/ad8.ts"), 0);
    assert_eq!(hit_count(&hits, "/kk/ads/main20.ts"), 1);

    let mut patched_seg11 = Vec::new();
    for (index, nominal_start) in nominal_starts.iter().copied().enumerate() {
        let resp = client
            .get(format!("{base}seg/{index}"))
            .send()
            .await
            .expect("segment");
        assert_eq!(resp.status(), 200, "seg {index}");
        let body = resp.bytes().await.expect("segment body").to_vec();
        let (pes, pcr) = parse_test_ts_timestamps(&body);
        assert_eq!(
            pes,
            vec![
                nominal_start + 5_400,
                nominal_start + 1_800,
                nominal_start,
                nominal_start + 1_920,
            ],
            "seg {index} must map onto the compressed nominal timeline"
        );
        assert_eq!(pcr, vec![nominal_start + 900]);
        if index == 11 {
            patched_seg11 = body;
        }
    }
    for index in 1..nominal_starts.len() {
        let prev = nominal_starts[index - 1];
        let cur = nominal_starts[index];
        assert!(cur > prev, "compressed timeline must be forward");
        assert!(
            cur - prev <= 8 * SEC,
            "compressed boundary delta must stay bounded: {}",
            cur - prev
        );
    }
    assert_eq!(
        nominal_starts[11] - nominal_starts[10],
        2 * SEC,
        "ad boundary must join the last kept main segment at its EXTINF duration"
    );
    assert_eq!(hit_count(&hits, "/kk/ads/main20.ts"), 2);

    let range = client
        .get(format!("{base}seg/11"))
        .header("Range", "bytes=2-5")
        .send()
        .await
        .expect("range cached");
    assert_eq!(range.status(), 206);
    assert_eq!(
        range
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some(format!("bytes 2-5/{}", patched_seg11.len()).as_str())
    );
    assert_eq!(range.bytes().await.unwrap().to_vec(), patched_seg11[2..=5]);
    let head = client
        .head(format!("{base}seg/11"))
        .send()
        .await
        .expect("head cached");
    assert_eq!(head.status(), 200);
    assert!(head.bytes().await.unwrap().is_empty());
    assert_eq!(
        hit_count(&hits, "/kk/ads/main20.ts"),
        2,
        "cached range/head must not refetch upstream"
    );
}

#[tokio::test]
async fn kk_playlist_without_discontinuity_keeps_pass_through_and_upstream_range() {
    let raw = make_timestamped_ts(10 * 90_000, 7);
    let upstream_body = raw.clone();
    let (upstream_port, hits) = spawn_mock(move |_port, hit| match hit.path.as_str() {
        "/kk/plain/master.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n",
        ),
        "/kk/plain/seg0.ts" => range_reply("video/mp2t", &upstream_body, hit.range.as_deref()),
        _ => MockReply::status(404),
    });
    let hub = Source3StreamHub::new().expect("hub");
    let record = s3_record(
        "hls",
        Some(format!(
            "http://127.0.0.1:{upstream_port}/kk/plain/master.m3u8"
        )),
        None,
        None,
    );
    let handle = hub.open_stream(&record, 0, CAPABILITY).await.expect("open");
    let proxy_port = start_proxy(Arc::clone(&hub)).await;
    let entry_url = local_url(proxy_port, &handle);
    let base = entry_url.trim_end_matches("entry.m3u8").to_string();
    let client = reqwest::Client::new();

    let range = client
        .get(format!("{base}seg/0"))
        .header("Range", "bytes=2-5")
        .send()
        .await
        .expect("range");
    assert_eq!(range.status(), 206);
    assert_eq!(range.bytes().await.unwrap().to_vec(), raw[2..=5]);
    {
        let hits = hits.lock().unwrap();
        let hit = hits
            .iter()
            .find(|h| h.path.ends_with("/kk/plain/seg0.ts"))
            .expect("upstream seg hit");
        assert_eq!(hit.range.as_deref(), Some("bytes=2-5"));
    }

    let full = client
        .get(format!("{base}seg/0"))
        .send()
        .await
        .expect("full");
    assert_eq!(full.status(), 200);
    assert_eq!(
        full.bytes().await.unwrap().to_vec(),
        raw,
        "playlist without discontinuity stays byte-identical pass-through"
    );
}

#[tokio::test]
async fn vm_open_stream_unwraps_segments_ranges_cache_subtitle_and_rejects_bad_segments() {
    let ts0 = make_ts(TS_LEN, 11);
    let ts1 = make_ts(TS_LEN, 22);
    let ts2 = make_ts(TS_LEN, 33);
    let wrap0 = {
        let mut w = make_png_wrapper(300, 135);
        w.extend_from_slice(&ts0);
        w
    };
    let wrap1 = {
        let mut w = make_png_wrapper(120, 135);
        w.extend_from_slice(&ts1);
        w
    };
    let wrap2 = {
        let mut w = make_png_wrapper(500, 135);
        w.extend_from_slice(&ts2);
        w
    };
    let png_only = make_png_wrapper(200, 135);
    let big_body = vec![0xAAu8; 5000];
    let t0 = ts0.clone();
    let t1 = ts1.clone();
    let t2 = ts2.clone();
    let w0 = wrap0.clone();
    let w1 = wrap1.clone();
    let w2 = wrap2.clone();
    let bad = png_only.clone();
    let big = big_body.clone();
    let (upstream_port, hits) = spawn_mock(move |port, hit| {
        match hit.path.as_str() {
        "/video/vm-ep-1" => MockReply::ok(
            "text/html",
            format!(
                r#"<script>const playerOptions = {{ enableSignedUrl: false, signedMasterUrl: "" }}; const baseUrl = "http://127.0.0.1:{port}"; const videoHash = "vm-hash-12345678"; window.videoSrc = baseUrl + '/stream/' + videoHash + '/master.m3u8';</script>"#
            ),
        ),
        "/stream/vm-hash-12345678/master.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            format!(
                "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nhttp://127.0.0.1:{port}/vm/seg0.png\n#EXTINF:6.0,\nseg1.png\n#EXTINF:6.0,\nhttp://127.0.0.1:{port}/vm/seg2.png\n#EXTINF:6.0,\nhttp://127.0.0.1:{port}/vm/bad.png\n#EXTINF:6.0,\nhttp://127.0.0.1:{port}/vm/big.png\n#EXT-X-ENDLIST\n"
            ),
        ),
        "/vm/seg0.png" => MockReply::ok("image/png", w0.clone()),
        "/stream/vm-hash-12345678/seg1.png" => MockReply::ok("image/png", w1.clone()),
        "/vm/seg2.png" => MockReply::ok("image/png", w2.clone()),
        "/vm/bad.png" => MockReply::ok("image/png", bad.clone()),
        "/vm/big.png" => MockReply::ok("image/png", big.clone()),
        "/vm/vtt" => MockReply::ok(
            "text/vtt; charset=utf-8",
            "WEBVTT\n\n00:00.000 --> 00:01.000\nXin chào\n",
        ),
        "/vm/vtt-empty" => MockReply::ok("text/vtt; charset=utf-8", "WEBVTT\n"),
        _ => MockReply::status(404),
    }
    });

    let hub = Source3StreamHub::with_test_options(Duration::from_secs(30), 4, 2, 10_000, 4096)
        .expect("hub");
    let record = s3_record(
        "wrapped_hls",
        None,
        Some(format!("http://127.0.0.1:{upstream_port}/video/vm-ep-1")),
        Some(format!("http://127.0.0.1:{upstream_port}/vm/vtt")),
    );
    let handle = hub
        .open_stream(&record, 0, CAPABILITY)
        .await
        .expect("open vm stream");
    assert_eq!(handle.engine, "hls");
    assert!(handle.url.contains("/v3/"));
    assert!(!handle.url.contains(&upstream_port.to_string()));
    let subtitle_local = handle.subtitle_url.clone().expect("subtitle url");
    assert!(subtitle_local.ends_with("/subtitle.vtt"));
    assert!(!subtitle_local.contains(&upstream_port.to_string()));

    let proxy_port = start_proxy(Arc::clone(&hub)).await;
    let entry_url = local_url(proxy_port, &handle);
    let subtitle_proxy = local_subtitle_url(proxy_port, &handle);
    let base = entry_url.trim_end_matches("entry.m3u8").to_string();
    let client = reqwest::Client::new();

    let entry = client.get(&entry_url).send().await.expect("entry");
    assert_eq!(entry.status(), 200);
    let entry_text = entry.text().await.expect("entry text");
    for marker in [
        "/seg/0",
        "/seg/1",
        "/seg/2",
        "/seg/3",
        "/seg/4",
        "#EXT-X-ENDLIST",
    ] {
        assert!(entry_text.contains(marker), "missing {marker}");
    }
    assert!(!entry_text.contains(&format!("127.0.0.1:{upstream_port}")));
    assert!(!entry_text.contains("/vm/seg"));

    let seg0 = client
        .get(format!("{base}seg/0"))
        .send()
        .await
        .expect("seg0");
    assert_eq!(seg0.status(), 200);
    assert_eq!(
        seg0.headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("video/mp2t")
    );
    assert_eq!(seg0.bytes().await.unwrap().to_vec(), t0);
    let hits_after_first = hit_count(&hits, "/vm/seg0.png");
    let seg0_again = client
        .get(format!("{base}seg/0"))
        .send()
        .await
        .expect("seg0 again");
    assert_eq!(seg0_again.bytes().await.unwrap().to_vec(), t0);
    assert_eq!(
        hit_count(&hits, "/vm/seg0.png"),
        hits_after_first,
        "cache avoids refetch"
    );

    let range = client
        .get(format!("{base}seg/0"))
        .header("Range", "bytes=2-5")
        .send()
        .await
        .expect("range");
    assert_eq!(range.status(), 206);
    assert_eq!(
        range
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some(format!("bytes 2-5/{}", t0.len()).as_str())
    );
    assert_eq!(range.bytes().await.unwrap().to_vec(), t0[2..=5].to_vec());
    let unsat = client
        .get(format!("{base}seg/0"))
        .header("Range", format!("bytes={}-", t0.len() + 10))
        .send()
        .await
        .expect("unsat");
    assert_eq!(unsat.status(), 416);
    let bad_range = client
        .get(format!("{base}seg/0"))
        .header("Range", "bytes=9-2")
        .send()
        .await
        .expect("bad range");
    assert_eq!(bad_range.status(), 416);

    let seg1 = client
        .get(format!("{base}seg/1"))
        .send()
        .await
        .expect("seg1");
    assert_eq!(seg1.bytes().await.unwrap().to_vec(), t1);
    let seg2 = client
        .get(format!("{base}seg/2"))
        .send()
        .await
        .expect("seg2");
    assert_eq!(seg2.bytes().await.unwrap().to_vec(), t2);
    // cache max=2 entries: seg0 was evicted by seg1 + seg2; fetch again.
    let before = hit_count(&hits, "/vm/seg0.png");
    let seg0_evicted = client
        .get(format!("{base}seg/0"))
        .send()
        .await
        .expect("seg0 evicted");
    assert_eq!(seg0_evicted.bytes().await.unwrap().to_vec(), t0);
    assert_eq!(
        hit_count(&hits, "/vm/seg0.png"),
        before + 1,
        "LRU cache bound"
    );

    let bad_seg = client
        .get(format!("{base}seg/3"))
        .send()
        .await
        .expect("bad seg");
    assert_eq!(bad_seg.status(), 502, "PNG-only must be rejected");
    let big_seg = client
        .get(format!("{base}seg/4"))
        .send()
        .await
        .expect("big seg");
    assert_eq!(big_seg.status(), 502, "oversize segment must be rejected");
    let bad_seg_body = bad_seg.text().await.unwrap();
    assert!(!bad_seg_body.contains(&upstream_port.to_string()));
    assert!(!bad_seg_body.contains("127.0.0.1"));

    let subtitle_url = subtitle_proxy.expect("subtitle proxy");
    let subtitle = client.get(&subtitle_url).send().await.expect("subtitle");
    assert_eq!(subtitle.status(), 200);
    assert_eq!(
        subtitle
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("text/vtt; charset=utf-8")
    );
    assert!(subtitle.text().await.unwrap().contains("WEBVTT"));
    let head_sub = client
        .head(&subtitle_url)
        .send()
        .await
        .expect("head subtitle");
    assert_eq!(head_sub.status(), 200);
    assert!(head_sub.bytes().await.unwrap().is_empty());
    assert_no_origin(&hits);

    // A record without subtitle_url exposes no subtitle route.
    let no_sub = s3_record(
        "wrapped_hls",
        None,
        Some(format!("http://127.0.0.1:{upstream_port}/video/vm-ep-1")),
        None,
    );
    let handle2 = hub
        .open_stream(&no_sub, 0, CAPABILITY)
        .await
        .expect("no-sub stream");
    assert!(handle2.subtitle_url.is_none());
    let entry2 = local_url(proxy_port, &handle2);
    let no_sub_url = format!("{}subtitle.vtt", entry2.trim_end_matches("entry.m3u8"));
    assert_eq!(client.get(no_sub_url).send().await.unwrap().status(), 404);

    // An empty upstream VTT answers 404 without breaking the video playlist.
    let empty_sub = s3_record(
        "wrapped_hls",
        None,
        Some(format!("http://127.0.0.1:{upstream_port}/video/vm-ep-1")),
        Some(format!("http://127.0.0.1:{upstream_port}/vm/vtt-empty")),
    );
    let handle3 = hub
        .open_stream(&empty_sub, 0, CAPABILITY)
        .await
        .expect("empty-sub stream");
    let entry3 = local_url(proxy_port, &handle3);
    let empty_sub_url = local_subtitle_url(proxy_port, &handle3).expect("empty-sub url");
    assert_eq!(client.get(&entry3).send().await.unwrap().status(), 200);
    assert_eq!(
        client.get(empty_sub_url).send().await.unwrap().status(),
        404
    );
}

#[tokio::test]
async fn session_close_expiry_and_ttl_lru_are_enforced() {
    let data = make_ts(TS_LEN, 5);
    let body = data.clone();
    let (upstream_port, _) = spawn_mock(move |_port, hit| match hit.path.as_str() {
        "/kk/ttl.m3u8" => MockReply::ok(
            "application/vnd.apple.mpegurl",
            "#EXTM3U\n#EXTINF:4,\na.ts\n",
        ),
        "/kk/a.ts" => MockReply::ok("video/mp2t", body.clone()),
        _ => MockReply::status(404),
    });
    let hub = Source3StreamHub::with_test_options(Duration::from_millis(60), 2, 1, 4096, 4096)
        .expect("hub");
    let record = s3_record(
        "hls",
        Some(format!("http://127.0.0.1:{upstream_port}/kk/ttl.m3u8")),
        None,
        None,
    );
    let handle = hub.open_stream(&record, 0, CAPABILITY).await.expect("open");
    let sid = source3_session_id_from_url(&handle.url)
        .expect("sid")
        .to_string();
    let proxy_port = start_proxy(Arc::clone(&hub)).await;
    let entry = local_url(proxy_port, &handle);
    let client = reqwest::Client::new();
    assert_eq!(client.get(&entry).send().await.unwrap().status(), 200);
    assert!(hub.close_session(&sid));
    assert!(!hub.close_session(&sid), "close is idempotent");
    assert_eq!(client.get(&entry).send().await.unwrap().status(), 404);

    let h1 = hub.open_stream(&record, 0, CAPABILITY).await.expect("h1");
    let h2 = hub.open_stream(&record, 0, CAPABILITY).await.expect("h2");
    assert_eq!(hub.session_count(), 2, "max sessions enforced");
    let h3 = hub.open_stream(&record, 0, CAPABILITY).await.expect("h3");
    assert_eq!(hub.session_count(), 2, "LRU evicts oldest at cap");
    let _ = (h1, h2, h3);
    let expired = hub
        .open_stream(&record, 0, CAPABILITY)
        .await
        .expect("expired test");
    let expired_url = local_url(proxy_port, &expired);
    tokio::time::sleep(Duration::from_millis(90)).await;
    assert_eq!(client.get(expired_url).send().await.unwrap().status(), 404);
}

#[tokio::test]
async fn open_stream_lookup_distinguishes_format_unknown_and_canonical() {
    let show_id =
        crate::source_registry::register_source3_show("source3-open-lookup-test", None, None);
    let invalid = lookup_source3_episode_for_open_stream("ve3_0123456789abcdef").unwrap_err();
    assert!(
        invalid.starts_with("invalid_id_format [episode_id]"),
        "err={invalid}"
    );
    let malformed = lookup_source3_episode_for_open_stream("not-an-id").unwrap_err();
    assert!(
        malformed.starts_with("invalid_id_format [episode_id]"),
        "err={malformed}"
    );
    let unknown =
        lookup_source3_episode_for_open_stream("ve3_ffffffffffffffffffffffff").unwrap_err();
    assert!(
        unknown.starts_with("unknown_episode_id [episode_id]"),
        "err={unknown}"
    );

    let ep_id = crate::source_registry::register_source3_episode(Source3EpisodeRecord {
        show_id,
        show_slug: "source3-open-lookup-test".to_string(),
        source_kind: "kk".to_string(),
        server_key: "kk:vietsub".to_string(),
        server_label: "KK - Vietsub".to_string(),
        episode_key: "11".to_string(),
        episode_slug: "tap-11".to_string(),
        episode_label: "Tập 11".to_string(),
        media_kind: "hls".to_string(),
        m3u8_url: Some("http://127.0.0.1:9/playlist.m3u8".to_string()),
        embed_url: None,
        subtitle_url: None,
    });
    assert_eq!(
        lookup_source3_episode_for_open_stream(&ep_id)
            .unwrap()
            .server_key,
        "kk:vietsub"
    );
    assert_eq!(
        source3_session_id_from_url("http://127.0.0.1:1/stream/cap/v3/abc123/entry.m3u8"),
        Some("abc123")
    );
    assert_eq!(
        source3_session_id_from_url("http://127.0.0.1:1/stream/cap/v2/abc/entry.m3u8"),
        None
    );
}

#[tokio::test]
#[ignore = "hits live video-source-3 playback endpoints (Worker-M + KK + VM)"]
async fn live_source3_relay_smoke() {
    let transport = crate::source3::client::ReqwestTransport::new().expect("transport");
    let retry = crate::source3::client::RetryPolicy::PRODUCTION;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .expect("live client");

    let kk_results =
        crate::source3::resolve::search_shows_with(&transport, "dragon ball z kai", retry)
            .await
            .expect("live kk search");
    let kk_target = kk_results
        .iter()
        .find(|show| show.title.trim() == "Bảy Viên Ngọc Rồng Z Kai")
        .expect("live kk show");
    let kk_detail =
        crate::source3::resolve::fetch_show_with(&transport, &kk_target.raw_slug, retry)
            .await
            .expect("live kk detail");

    for (server_key, label) in [
        ("kk:vietsub", "KK Vietsub"),
        ("kk:long-tieng", "KK Long Tieng"),
    ] {
        let record = live_record!(kk_detail, "11", server_key);
        assert_eq!(record.media_kind, "hls");
        let hub = Source3StreamHub::new().expect("hub");
        let started = std::time::Instant::now();
        let handle = hub
            .open_stream(&record, 0, CAPABILITY)
            .await
            .expect("live kk open");
        let proxy_port = start_proxy(Arc::clone(&hub)).await;
        let entry_url = local_url(proxy_port, &handle);
        let manifest = client
            .get(&entry_url)
            .send()
            .await
            .expect("live kk manifest");
        assert_eq!(manifest.status(), 200);
        let text = manifest.text().await.expect("live kk manifest body");
        let first_seg = text
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with('#'))
            .expect("live kk first segment");
        assert!(
            first_seg.starts_with(&format!("/stream/{CAPABILITY}/v3/")),
            "live kk segment was not rewritten"
        );
        let seg = client
            .get(format!("http://127.0.0.1:{proxy_port}{first_seg}"))
            .send()
            .await
            .expect("live kk segment");
        assert_eq!(seg.status(), 200);
        let bytes = seg.bytes().await.expect("live kk segment body");
        assert!(!bytes.is_empty(), "live kk segment is empty");
        println!(
            "LIVE v3 {label}: manifest=200 segment=200 bytes={} elapsed_ms={}",
            bytes.len(),
            started.elapsed().as_millis()
        );
        let sid = source3_session_id_from_url(&handle.url).expect("live kk sid");
        assert!(hub.close_session(sid));
    }

    let vm_results =
        crate::source3::resolve::search_shows_with(&transport, "thám tử đã chết phần 2", retry)
            .await
            .expect("live vm search");
    let vm_target = vm_results
        .iter()
        .find(|show| show.title.contains("Thám Tử Đã Chết"))
        .expect("live vm show");
    let vm_detail =
        crate::source3::resolve::fetch_show_with(&transport, &vm_target.raw_slug, retry)
            .await
            .expect("live vm detail");
    let vm_record = live_record!(vm_detail, "1", "vm:vietsub-1");
    assert_eq!(vm_record.media_kind, "wrapped_hls");
    assert!(
        vm_record.subtitle_url.is_some(),
        "live vm subtitle metadata"
    );
    let vm_hub = Source3StreamHub::new().expect("vm hub");
    let started = std::time::Instant::now();
    let vm_handle = vm_hub
        .open_stream(&vm_record, 0, CAPABILITY)
        .await
        .expect("live vm open");
    let proxy_port = start_proxy(Arc::clone(&vm_hub)).await;
    let entry_url = local_url(proxy_port, &vm_handle);
    let manifest = client
        .get(&entry_url)
        .send()
        .await
        .expect("live vm manifest");
    assert_eq!(manifest.status(), 200);
    let text = manifest.text().await.expect("live vm manifest body");
    let first_seg = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .expect("live vm first segment");
    let seg = client
        .get(format!("http://127.0.0.1:{proxy_port}{first_seg}"))
        .send()
        .await
        .expect("live vm segment");
    assert_eq!(seg.status(), 200);
    let bytes = seg.bytes().await.expect("live vm segment body");
    assert!(!bytes.is_empty(), "live vm segment is empty");
    assert_eq!(bytes[0], 0x47, "live vm unwrapped segment must start 0x47");
    let subtitle_status = if let Some(subtitle_url) = local_subtitle_url(proxy_port, &vm_handle) {
        let response = client
            .get(&subtitle_url)
            .send()
            .await
            .expect("live vm subtitle");
        assert_eq!(response.status(), 200, "live vm subtitle should be 200");
        Some(response.status().as_u16())
    } else {
        None
    };
    println!(
        "LIVE v3 VM: manifest=200 segment=200 bytes={} starts_0x47=true subtitle={:?} elapsed_ms={}",
        bytes.len(),
        subtitle_status,
        started.elapsed().as_millis()
    );
    let sid = source3_session_id_from_url(&vm_handle.url).expect("live vm sid");
    assert!(vm_hub.close_session(sid));
}

fn parse_live_media_playlist(text: &str) -> (Vec<String>, Vec<u64>, Vec<usize>) {
    let mut segments = Vec::new();
    let mut nominal_starts = Vec::new();
    let mut discontinuity_indexes = Vec::new();
    let mut cumulative_secs = 0.0f64;
    let mut pending_duration: Option<f64> = None;
    let mut pending_discontinuity = false;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line == "#EXT-X-DISCONTINUITY" {
            pending_discontinuity = true;
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let secs = rest
                .split(',')
                .next()
                .and_then(|v| v.trim().parse::<f64>().ok())
                .filter(|v| v.is_finite() && *v > 0.0)
                .unwrap_or(0.0);
            pending_duration = Some(secs);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let index = segments.len();
        if pending_discontinuity {
            discontinuity_indexes.push(index);
            pending_discontinuity = false;
        }
        segments.push(line.to_string());
        nominal_starts.push((cumulative_secs * 90_000.0).round() as u64);
        cumulative_secs += pending_duration.take().unwrap_or(0.0);
    }
    (segments, nominal_starts, discontinuity_indexes)
}

#[tokio::test]
#[ignore = "hits live video-source-3 KK discontinuity endpoints"]
async fn live_source3_kk_discontinuity_is_normalized() {
    const SEC: u64 = 90_000;
    let transport = crate::source3::client::ReqwestTransport::new().expect("transport");
    let retry = crate::source3::client::RetryPolicy::PRODUCTION;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .user_agent(crate::source3::client::USER_AGENT)
        .build()
        .expect("live client");

    async fn fetch_live(
        client: &reqwest::Client,
        url: &str,
    ) -> Result<(String, Vec<u8>), &'static str> {
        let response = client
            .get(url)
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|_| "live fetch failed")?;
        if !response.status().is_success() {
            return Err("live fetch status");
        }
        let final_url = response.url().to_string();
        let body = response
            .bytes()
            .await
            .map_err(|_| "live fetch body failed")?
            .to_vec();
        Ok((final_url, body))
    }

    let kk_results =
        crate::source3::resolve::search_shows_with(&transport, "dragon ball z kai", retry)
            .await
            .expect("live kk search");
    let kk_target = kk_results
        .iter()
        .find(|show| show.title.trim() == "Bảy Viên Ngọc Rồng Z Kai")
        .expect("live kk show");
    let kk_detail =
        crate::source3::resolve::fetch_show_with(&transport, &kk_target.raw_slug, retry)
            .await
            .expect("live kk detail");

    struct Chosen {
        record: Source3EpisodeRecord,
        prev_index: usize,
        cur_index: usize,
        segment_count: usize,
        nominal_prev: u64,
        nominal_cur: u64,
        raw_prev_min: u64,
        raw_cur_min: u64,
    }
    let mut chosen: Option<Chosen> = None;
    'episodes: for group in kk_detail
        .episodes
        .iter()
        .filter(|group| {
            group
                .choices
                .iter()
                .any(|choice| choice.server_key == "kk:long-tieng" && choice.m3u8_url.is_some())
        })
        .take(8)
    {
        let Some(choice) = group
            .choices
            .iter()
            .find(|choice| choice.server_key == "kk:long-tieng")
        else {
            continue;
        };
        let Some(raw_url) = choice.m3u8_url.as_deref() else {
            continue;
        };
        let Ok((mut base_url, mut body)) = fetch_live(&client, raw_url).await else {
            continue;
        };
        let mut text = String::from_utf8_lossy(&body).to_string();
        if text.contains("#EXT-X-STREAM-INF") {
            let Some(variant) = text
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty() && !line.starts_with('#'))
            else {
                continue;
            };
            let Ok(joined) = url::Url::parse(&base_url).and_then(|base| base.join(variant)) else {
                continue;
            };
            let Ok((variant_url, variant_body)) = fetch_live(&client, joined.as_str()).await else {
                continue;
            };
            base_url = variant_url;
            body = variant_body;
            text = String::from_utf8_lossy(&body).to_string();
        }
        let (segments, nominal_starts, discontinuity_indexes) = parse_live_media_playlist(&text);
        if discontinuity_indexes.is_empty() || segments.len() < 2 {
            continue;
        }
        let Ok(base) = url::Url::parse(&base_url) else {
            continue;
        };
        for &cur_index in discontinuity_indexes.iter().take(10) {
            if cur_index == 0 || cur_index >= segments.len() {
                continue;
            }
            let prev_index = cur_index - 1;
            let Ok(prev_url) = base.join(&segments[prev_index]) else {
                continue;
            };
            let Ok(cur_url) = base.join(&segments[cur_index]) else {
                continue;
            };
            let Ok((_, prev_bytes)) = fetch_live(&client, prev_url.as_str()).await else {
                continue;
            };
            let Ok((_, cur_bytes)) = fetch_live(&client, cur_url.as_str()).await else {
                continue;
            };
            if prev_bytes.len() % 188 != 0
                || cur_bytes.len() % 188 != 0
                || prev_bytes.first() != Some(&0x47)
                || cur_bytes.first() != Some(&0x47)
            {
                continue;
            }
            let (prev_pes, _) = parse_test_ts_timestamps(&prev_bytes);
            let (cur_pes, _) = parse_test_ts_timestamps(&cur_bytes);
            let (Some(&raw_prev_min), Some(&raw_cur_min)) =
                (prev_pes.iter().min(), cur_pes.iter().min())
            else {
                continue;
            };
            if raw_prev_min <= raw_cur_min + 5 * SEC {
                continue;
            }
            let record = Source3EpisodeRecord {
                show_id: "vs3_000000000000000000000000".to_string(),
                show_slug: kk_detail.raw_slug.clone(),
                source_kind: choice.source_kind.clone(),
                server_key: choice.server_key.clone(),
                server_label: choice.server_label.clone(),
                episode_key: group.key.clone(),
                episode_slug: choice.raw_episode_slug.clone(),
                episode_label: choice.raw_episode_label.clone(),
                media_kind: choice.kind.clone(),
                m3u8_url: choice.m3u8_url.clone(),
                embed_url: choice.embed_url.clone(),
                subtitle_url: choice.subtitle_url.clone(),
            };
            chosen = Some(Chosen {
                record,
                prev_index,
                cur_index,
                segment_count: segments.len(),
                nominal_prev: nominal_starts[prev_index],
                nominal_cur: nominal_starts[cur_index],
                raw_prev_min,
                raw_cur_min,
            });
            break 'episodes;
        }
    }
    let chosen = chosen.expect("no live KK episode with >5s backward discontinuity reset found");

    let hub = Source3StreamHub::new().expect("hub");
    let started = std::time::Instant::now();
    let handle = hub
        .open_stream(&chosen.record, 0, CAPABILITY)
        .await
        .expect("live kk open");
    let proxy_port = start_proxy(Arc::clone(&hub)).await;
    let entry_url = local_url(proxy_port, &handle);
    let proxy_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .expect("proxy client");
    let entry = proxy_client
        .get(&entry_url)
        .send()
        .await
        .expect("live proxy entry");
    assert_eq!(entry.status(), 200);
    let entry_text = entry.text().await.expect("live proxy entry text");
    assert!(!entry_text.contains("://"), "entry leaks an upstream URL");
    assert!(entry_text.contains("/seg/"));

    let base = entry_url.trim_end_matches("entry.m3u8").to_string();
    let mut proxy_mins = Vec::new();
    for (index, nominal) in [
        (chosen.prev_index, chosen.nominal_prev),
        (chosen.cur_index, chosen.nominal_cur),
    ] {
        let response = proxy_client
            .get(format!("{base}seg/{index}"))
            .send()
            .await
            .expect("live proxy segment");
        assert_eq!(response.status(), 200);
        assert_eq!(
            response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("video/mp2t")
        );
        let bytes = response.bytes().await.expect("live proxy segment body");
        assert!(!bytes.is_empty());
        assert_eq!(bytes.len() % 188, 0);
        assert_eq!(bytes[0], 0x47);
        let (pes, _) = parse_test_ts_timestamps(&bytes);
        let min = *pes.iter().min().expect("proxy segment timestamps");
        assert_eq!(
            min, nominal,
            "proxy segment must map onto the EXTINF nominal timeline"
        );
        proxy_mins.push(min);
    }
    let proxy_delta = proxy_mins[1] - proxy_mins[0];
    assert!(
        proxy_mins[1] > proxy_mins[0],
        "proxy timeline must move forward across the discontinuity"
    );
    assert!(
        proxy_delta < 5 * SEC,
        "proxy boundary delta must stay below 5s, got {proxy_delta} ticks"
    );
    println!(
        "LIVE v3 KK discontinuity normalized: pair={}->{} of {} segments raw_backward_ticks={} proxy_delta_ticks={} elapsed_ms={}",
        chosen.prev_index,
        chosen.cur_index,
        chosen.segment_count,
        chosen.raw_prev_min - chosen.raw_cur_min,
        proxy_delta,
        started.elapsed().as_millis()
    );
    let sid = source3_session_id_from_url(&handle.url).expect("live kk sid");
    assert!(hub.close_session(sid));
}

struct LivePlaylistSegment {
    duration_secs: f64,
    discontinuity_before: bool,
}

fn parse_live_playlist_segments(text: &str) -> Vec<LivePlaylistSegment> {
    let mut segments = Vec::new();
    let mut pending_duration = 0.0f64;
    let mut pending_discontinuity = false;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line == "#EXT-X-DISCONTINUITY" {
            pending_discontinuity = true;
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            pending_duration = rest
                .split(',')
                .next()
                .and_then(|value| value.trim().parse::<f64>().ok())
                .unwrap_or(0.0);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        segments.push(LivePlaylistSegment {
            duration_secs: pending_duration,
            discontinuity_before: pending_discontinuity,
        });
        pending_duration = 0.0;
        pending_discontinuity = false;
    }
    segments
}

#[tokio::test]
#[ignore = "hits live video-source-3 KK endpoints (ad skip)"]
async fn live_source3_kk_ad_block_is_skipped() {
    const SEC: u64 = 90_000;
    const AD_DURATION_SECS: f64 = 34.7;
    const AD_TOLERANCE_SECS: f64 = 0.5;
    let transport = crate::source3::client::ReqwestTransport::new().expect("transport");
    let retry = crate::source3::client::RetryPolicy::PRODUCTION;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .user_agent(crate::source3::client::USER_AGENT)
        .build()
        .expect("live client");

    async fn fetch_live_text(
        client: &reqwest::Client,
        url: &str,
    ) -> Result<(String, String), &'static str> {
        let response = client
            .get(url)
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|_| "live fetch failed")?;
        if !response.status().is_success() {
            return Err("live fetch status");
        }
        let final_url = response.url().to_string();
        let text = response.text().await.map_err(|_| "live body failed")?;
        Ok((final_url, text))
    }

    let kk_results =
        crate::source3::resolve::search_shows_with(&transport, "dragon ball z kai", retry)
            .await
            .expect("live kk search");
    let kk_target = kk_results
        .iter()
        .find(|show| show.title.trim() == "Bảy Viên Ngọc Rồng Z Kai")
        .expect("live kk show");
    let kk_detail =
        crate::source3::resolve::fetch_show_with(&transport, &kk_target.raw_slug, retry)
            .await
            .expect("live kk detail");

    for (server_key, label) in [
        ("kk:vietsub", "KK Vietsub"),
        ("kk:long-tieng", "KK Long Tieng"),
    ] {
        let record = live_record!(kk_detail, "11", server_key);
        let raw_url = record.m3u8_url.clone().expect("live kk m3u8");
        let (raw_base, mut raw_text) = fetch_live_text(&client, &raw_url)
            .await
            .expect("raw kk playlist");
        if raw_text.contains("#EXT-X-STREAM-INF") {
            let variant = raw_text
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty() && !line.starts_with('#'))
                .expect("raw kk variant");
            let joined = url::Url::parse(&raw_base)
                .and_then(|base| base.join(variant))
                .expect("variant url");
            let (_, variant_text) = fetch_live_text(&client, joined.as_str())
                .await
                .expect("raw kk media playlist");
            raw_text = variant_text;
        }
        let raw_segments = parse_live_playlist_segments(&raw_text);
        let markers: Vec<usize> = raw_segments
            .iter()
            .enumerate()
            .filter(|(_, segment)| segment.discontinuity_before)
            .map(|(index, _)| index)
            .collect();
        let mut ad_span: Option<(usize, usize, f64)> = None;
        for pair in markers.windows(2) {
            let (start, end) = (pair[0], pair[1]);
            if start == 0 || end <= start || end >= raw_segments.len() || end - start < 2 {
                continue;
            }
            let duration: f64 = raw_segments[start..end]
                .iter()
                .map(|segment| segment.duration_secs)
                .sum();
            if (duration - AD_DURATION_SECS).abs() <= AD_TOLERANCE_SECS {
                ad_span = Some((start, end, duration));
                break;
            }
        }
        let (ad_start, ad_end, ad_duration) =
            ad_span.expect("live kk playlist must contain a fixed-duration ad span");
        let ad_segment_count = ad_end - ad_start;
        let raw_total: f64 = raw_segments
            .iter()
            .map(|segment| segment.duration_secs)
            .sum();
        let raw_count = raw_segments.len();

        let hub = Source3StreamHub::new().expect("hub");
        let started = std::time::Instant::now();
        let handle = hub
            .open_stream(&record, 0, CAPABILITY)
            .await
            .expect("live kk open");
        let proxy_port = start_proxy(Arc::clone(&hub)).await;
        let entry_url = local_url(proxy_port, &handle);
        let entry = client
            .get(&entry_url)
            .send()
            .await
            .expect("live proxy entry");
        assert_eq!(entry.status(), 200);
        let entry_text = entry.text().await.expect("live proxy entry text");
        assert!(
            !entry_text.contains("://") && !entry_text.contains("/v9/"),
            "entry leaks an upstream URL or path"
        );
        assert!(
            entry_text.contains(&format!("/stream/{CAPABILITY}/v3/")),
            "entry must use local relay paths"
        );
        let kept_segments = parse_live_playlist_segments(&entry_text);
        assert_eq!(
            kept_segments.len(),
            raw_count - ad_segment_count,
            "{label}: ad block must be removed from rewritten playlist"
        );
        let kept_total: f64 = kept_segments
            .iter()
            .map(|segment| segment.duration_secs)
            .sum();
        assert!(
            ((raw_total - kept_total) - ad_duration).abs() < 0.05,
            "{label}: kept EXTINF total must drop the ad duration"
        );
        let mut nominal_starts = Vec::with_capacity(kept_segments.len());
        let mut cumulative_secs = 0.0f64;
        for segment in &kept_segments {
            nominal_starts.push((cumulative_secs * SEC as f64).round() as u64);
            cumulative_secs += segment.duration_secs;
        }
        // Original ad block [ad_start, ad_end) maps to new boundary pair
        // (ad_start - 1, ad_start) after compaction.
        let before_index = ad_start - 1;
        let after_index = ad_start;
        assert!(after_index < nominal_starts.len());
        let base = entry_url.trim_end_matches("entry.m3u8").to_string();
        let mut measured = Vec::new();
        for (index, nominal) in [
            (before_index, nominal_starts[before_index]),
            (after_index, nominal_starts[after_index]),
        ] {
            let response = client
                .get(format!("{base}seg/{index}"))
                .send()
                .await
                .expect("live proxy segment");
            assert_eq!(response.status(), 200);
            let bytes = response.bytes().await.expect("live proxy segment body");
            assert_eq!(bytes.len() % 188, 0);
            assert_eq!(bytes[0], 0x47);
            let (pes, _) = parse_test_ts_timestamps(&bytes);
            let min = *pes.iter().min().expect("segment timestamps");
            assert_eq!(
                min, nominal,
                "{label}: seg/{index} must map onto the compressed nominal timeline"
            );
            measured.push((min, bytes.len()));
        }
        let delta = measured[1].0 - measured[0].0;
        assert!(
            delta > 0 && delta < 5 * SEC,
            "{label}: compacted boundary delta must stay forward and under 5s, got {delta}"
        );
        println!(
            "LIVE v3 KK ads skipped: server={label} raw_segments={raw_count} ad_segments={ad_segment_count} kept_segments={} ad_extinf_secs={ad_duration:.2} raw_total_secs={raw_total:.2} kept_total_secs={kept_total:.2} entry_bytes={} boundary_seg={}->{} bytes={}->{} delta_ticks={delta} elapsed_ms={}",
            kept_segments.len(),
            entry_text.len(),
            before_index,
            after_index,
            measured[0].1,
            measured[1].1,
            started.elapsed().as_millis()
        );
        let sid = source3_session_id_from_url(&handle.url).expect("live kk sid");
        assert!(hub.close_session(sid));
    }
}
