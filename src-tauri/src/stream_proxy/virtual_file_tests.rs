//! HTTP + cache boundary tests for the virtual multi-part Telegram stream
//! route. All sources are deterministic fakes; no Telegram client involved.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::stream_proxy::server::{spawn_proxy_with_telegram, ErrorSink};
use crate::stream_proxy::virtual_file::{
    map_virtual_range, parse_virtual_parts_spec, VirtualFileSpec, VirtualPart,
};
use crate::stream_proxy::{TelegramStreamSource, TokenSource};
use crate::telegram::scheduler::{FarSeekOutcome, FileRefError, TransportError, UploadError};
use crate::telegram::transfer::{TelegramTransferMetadata, TransferError};

const CAPABILITY: &str = "vf-test-capability";
const PEER: i64 = -1001234567890;
const CLIENT_TIMEOUT: Duration = Duration::from_secs(5);

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_cache_root(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut dir = std::env::temp_dir();
    dir.push(format!(
        "drplay-vf-{name}-{}-{}-{}",
        std::process::id(),
        nanos,
        TEMP_COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    std::fs::create_dir_all(&dir).expect("create temp cache root");
    dir
}

fn pattern_bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| ((i as u64 * 37 + u64::from(seed) * 11 + (i as u64 >> 3)) % 251) as u8)
        .collect()
}

fn concat_parts(parts: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::new();
    for part in parts {
        out.extend_from_slice(part);
    }
    out
}

fn make_spec_string(parts: &[(i32, usize)]) -> String {
    parts
        .iter()
        .map(|(message_id, size)| format!("{message_id}-{size}"))
        .collect::<Vec<_>>()
        .join("_")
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
        Box::pin(async { Err("drive token must not be used for telegram".to_string()) })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SliceCall {
    peer_id: i64,
    message_id: i32,
    offset: u64,
    end: u64,
}

struct FakeSource {
    peer_id: i64,
    data: Mutex<HashMap<i32, Vec<u8>>>,
    cache_root: PathBuf,
    calls: Mutex<Vec<SliceCall>>,
    far_seeks: Mutex<Vec<(i64, i32, u64)>>,
    errors: Mutex<HashMap<i32, VecDeque<TransferError>>>,
}

impl FakeSource {
    fn new(peer_id: i64, parts: &[(i32, Vec<u8>)], cache_root: PathBuf) -> Arc<Self> {
        let mut data = HashMap::new();
        for (message_id, bytes) in parts {
            data.insert(*message_id, bytes.clone());
        }
        Arc::new(Self {
            peer_id,
            data: Mutex::new(data),
            cache_root,
            calls: Mutex::new(Vec::new()),
            far_seeks: Mutex::new(Vec::new()),
            errors: Mutex::new(HashMap::new()),
        })
    }

    fn push_error(&self, message_id: i32, error: TransferError) {
        self.errors
            .lock()
            .unwrap()
            .entry(message_id)
            .or_default()
            .push_back(error);
    }

    fn calls(&self) -> Vec<SliceCall> {
        self.calls.lock().unwrap().clone()
    }

    fn clear_calls(&self) {
        self.calls.lock().unwrap().clear();
    }
}

impl TelegramStreamSource for FakeSource {
    fn prepare<'a>(
        &'a self,
        _peer_id: i64,
        message_id: i32,
    ) -> Pin<Box<dyn Future<Output = Result<TelegramTransferMetadata, TransferError>> + Send + 'a>>
    {
        let size = self
            .data
            .lock()
            .unwrap()
            .get(&message_id)
            .map(|data| data.len() as u64)
            .unwrap_or(0);
        Box::pin(async move {
            Ok(TelegramTransferMetadata {
                peer_id: self.peer_id,
                message_id,
                size,
                file_name: format!("part-{message_id}.bin"),
                duration_secs: 0,
                bitrate_bps: 0,
                mime_type: "application/octet-stream".to_string(),
            })
        })
    }

    fn next_slice<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        end: u64,
        _wait_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, TransferError>> + Send + 'a>> {
        self.calls.lock().unwrap().push(SliceCall {
            peer_id,
            message_id,
            offset,
            end,
        });
        let queued_error = self
            .errors
            .lock()
            .unwrap()
            .get_mut(&message_id)
            .and_then(VecDeque::pop_front);
        let result = if let Some(error) = queued_error {
            Err(error)
        } else {
            let data = self.data.lock().unwrap();
            match data.get(&message_id) {
                Some(bytes) => {
                    let start = (offset as usize).min(bytes.len());
                    let stop = (end as usize).min(bytes.len());
                    if start <= stop {
                        Ok(bytes[start..stop].to_vec())
                    } else {
                        Ok(Vec::new())
                    }
                }
                None => Ok(Vec::new()),
            }
        };
        Box::pin(async move { result })
    }

    fn far_seek<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
        new_offset: u64,
    ) -> Pin<Box<dyn Future<Output = Result<FarSeekOutcome, TransferError>> + Send + 'a>> {
        self.far_seeks
            .lock()
            .unwrap()
            .push((peer_id, message_id, new_offset));
        Box::pin(async move {
            Ok(FarSeekOutcome {
                is_far: true,
                cancelled: Vec::new(),
            })
        })
    }

    fn cache_root(&self) -> Option<PathBuf> {
        Some(self.cache_root.clone())
    }
}

type RecordedEvents = Arc<Mutex<Vec<(String, u16)>>>;

fn start_proxy(source: Option<Arc<FakeSource>>) -> (u16, RecordedEvents) {
    let events: RecordedEvents = Arc::new(Mutex::new(Vec::new()));
    let sink: ErrorSink = {
        let events = Arc::clone(&events);
        Arc::new(move |file_id, status| events.lock().unwrap().push((file_id, status)))
    };
    let telegram: Option<Arc<dyn TelegramStreamSource>> =
        source.map(|source| source as Arc<dyn TelegramStreamSource>);
    let port = spawn_proxy_with_telegram(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(StubTokens),
        Duration::from_secs(2),
        Duration::from_secs(2),
        CAPABILITY.to_string(),
        telegram,
    )
    .expect("virtual test proxy must start");
    (port, events)
}

async fn get_path(
    client: &reqwest::Client,
    port: u16,
    suffix: &str,
    range: Option<&str>,
) -> reqwest::Response {
    let url = format!("http://127.0.0.1:{port}/stream/{suffix}");
    let mut request = client.get(url);
    if let Some(range) = range {
        request = request.header(reqwest::header::RANGE, range);
    }
    tokio::time::timeout(CLIENT_TIMEOUT, request.send())
        .await
        .expect("client timed out")
        .expect("client failed")
}

async fn get_vf(
    client: &reqwest::Client,
    port: u16,
    peer: i64,
    spec: &str,
    query: &str,
    range: Option<&str>,
) -> reqwest::Response {
    let suffix = if query.is_empty() {
        format!("{CAPABILITY}/vf/{peer}/{spec}")
    } else {
        format!("{CAPABILITY}/vf/{peer}/{spec}?{query}")
    };
    get_path(client, port, &suffix, range).await
}

async fn read_body(response: reqwest::Response) -> Vec<u8> {
    tokio::time::timeout(CLIENT_TIMEOUT, response.bytes())
        .await
        .expect("client body timed out")
        .expect("client body failed")
        .to_vec()
}

#[test]
fn virtual_parts_spec_parser_accepts_valid_and_rejects_malformed_inputs() {
    let (parts, total) = parse_virtual_parts_spec("50-10_51-20").expect("valid spec");
    assert_eq!(
        parts,
        vec![
            VirtualPart {
                message_id: 50,
                size: 10
            },
            VirtualPart {
                message_id: 51,
                size: 20
            }
        ]
    );
    assert_eq!(total, 30);

    for bad in [
        "",
        "50",
        "50-",
        "-10",
        "0-10",
        "50-0",
        "050-10",
        "50-01",
        "50-10_",
        "_50-10",
        "50-10__51-20",
        "50-10-5",
        "50-10/../x",
        "50-10_51-abc",
        "abc-10",
        "2147483648-10",
        "50-18446744073709551616",
        "1-18446744073709551615_2-1",
    ] {
        assert!(
            parse_virtual_parts_spec(bad).is_none(),
            "spec must be rejected: {bad:?}"
        );
    }
}

#[test]
fn virtual_range_maps_part_boundaries_in_order() {
    let parts = vec![
        VirtualPart {
            message_id: 10,
            size: 10,
        },
        VirtualPart {
            message_id: 11,
            size: 20,
        },
        VirtualPart {
            message_id: 12,
            size: 30,
        },
    ];
    let all = map_virtual_range(&parts, 0, 60);
    assert_eq!(all.len(), 3);
    assert_eq!((all[0].message_id, all[0].offset, all[0].end), (10, 0, 10));
    assert_eq!((all[1].message_id, all[1].offset, all[1].end), (11, 0, 20));
    assert_eq!((all[2].message_id, all[2].offset, all[2].end), (12, 0, 30));

    let crossing = map_virtual_range(&parts, 5, 15);
    assert_eq!(crossing.len(), 2);
    assert_eq!(
        (crossing[0].message_id, crossing[0].offset, crossing[0].end),
        (10, 5, 10)
    );
    assert_eq!(
        (crossing[1].message_id, crossing[1].offset, crossing[1].end),
        (11, 0, 5)
    );

    let last = map_virtual_range(&parts, 9, 10);
    assert_eq!(
        (last[0].message_id, last[0].offset, last[0].end),
        (10, 9, 10)
    );
    let first_next = map_virtual_range(&parts, 10, 11);
    assert_eq!(
        (
            first_next[0].message_id,
            first_next[0].offset,
            first_next[0].end
        ),
        (11, 0, 1)
    );
    assert!(map_virtual_range(&parts, 10, 10).is_empty());
}

#[test]
fn virtual_cache_key_is_stable_and_distinct_by_peer_and_spec() {
    let raw = "50-10_51-20";
    let (parts, total) = parse_virtual_parts_spec(raw).unwrap();
    let first = VirtualFileSpec::from_parts(PEER, parts.clone(), total, raw);
    let second = VirtualFileSpec::from_parts(PEER, parts.clone(), total, raw);
    let other_peer = VirtualFileSpec::from_parts(PEER + 1, parts, total, raw);
    let (other_parts, other_total) = parse_virtual_parts_spec("50-10").unwrap();
    let other_spec = VirtualFileSpec::from_parts(PEER, other_parts, other_total, "50-10");

    assert_eq!(first.cache_key, second.cache_key);
    assert_ne!(first.cache_key, other_peer.cache_key);
    assert_ne!(first.cache_key, other_spec.cache_key);
    assert_eq!(first.cache_key, format!("vf:{PEER}:{raw}"));
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_route_read_spanning_multiple_parts_maps_and_concatenates_exactly() {
    let p50 = pattern_bytes(10, 1);
    let p51 = pattern_bytes(20, 2);
    let p52 = pattern_bytes(30, 3);
    let original = concat_parts(&[p50.clone(), p51.clone(), p52.clone()]);
    let spec = make_spec_string(&[(50, 10), (51, 20), (52, 30)]);
    let source = FakeSource::new(
        PEER,
        &[(50, p50), (51, p51), (52, p52)],
        temp_cache_root("cross"),
    );
    let (port, _events) = start_proxy(Some(Arc::clone(&source)));
    let client = reqwest::Client::new();

    let response = get_vf(&client, port, PEER, &spec, "ext=mkv", Some("bytes=5-39")).await;
    assert_eq!(response.status(), 206);
    assert_eq!(
        response.headers().get("content-range").unwrap(),
        "bytes 5-39/60"
    );
    assert_eq!(response.headers().get("content-length").unwrap(), "35");
    assert_eq!(response.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(
        response.headers().get("content-type").unwrap(),
        "video/x-matroska"
    );
    assert_eq!(read_body(response).await, original[5..40]);
    assert_eq!(
        source.calls(),
        vec![
            SliceCall {
                peer_id: PEER,
                message_id: 50,
                offset: 5,
                end: 10
            },
            SliceCall {
                peer_id: PEER,
                message_id: 51,
                offset: 0,
                end: 20
            },
            SliceCall {
                peer_id: PEER,
                message_id: 52,
                offset: 0,
                end: 10
            },
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_route_exact_boundary_bytes_and_ranges_fetch_only_that_part_slice() {
    let p50 = pattern_bytes(10, 4);
    let p51 = pattern_bytes(20, 5);
    let p52 = pattern_bytes(30, 6);
    let original = concat_parts(&[p50.clone(), p51.clone(), p52.clone()]);
    let spec = make_spec_string(&[(50, 10), (51, 20), (52, 30)]);
    let client = reqwest::Client::new();

    let cases: Vec<(&str, SliceCall, usize, usize)> = vec![
        (
            "bytes=9-9",
            SliceCall {
                peer_id: PEER,
                message_id: 50,
                offset: 9,
                end: 10,
            },
            9,
            10,
        ),
        (
            "bytes=10-10",
            SliceCall {
                peer_id: PEER,
                message_id: 51,
                offset: 0,
                end: 1,
            },
            10,
            11,
        ),
        (
            "bytes=0-9",
            SliceCall {
                peer_id: PEER,
                message_id: 50,
                offset: 0,
                end: 10,
            },
            0,
            10,
        ),
        (
            "bytes=10-14",
            SliceCall {
                peer_id: PEER,
                message_id: 51,
                offset: 0,
                end: 5,
            },
            10,
            15,
        ),
        (
            "bytes=29-29",
            SliceCall {
                peer_id: PEER,
                message_id: 51,
                offset: 19,
                end: 20,
            },
            29,
            30,
        ),
        (
            "bytes=30-30",
            SliceCall {
                peer_id: PEER,
                message_id: 52,
                offset: 0,
                end: 1,
            },
            30,
            31,
        ),
    ];

    for (range, expected_call, start, end) in cases {
        let source = FakeSource::new(
            PEER,
            &[(50, p50.clone()), (51, p51.clone()), (52, p52.clone())],
            temp_cache_root("boundary"),
        );
        let (port, _events) = start_proxy(Some(Arc::clone(&source)));
        let response = get_vf(&client, port, PEER, &spec, "", Some(range)).await;
        assert_eq!(response.status(), 206, "range {range}");
        assert_eq!(
            read_body(response).await,
            original[start..end],
            "range {range}"
        );
        assert_eq!(source.calls(), vec![expected_call], "range {range}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_partial_cache_fetches_only_missing_spans_and_persists_full_chunk() {
    let parts = &[(50, 1000usize), (51, 2000usize), (52, 3000usize)];
    let p50 = pattern_bytes(1000, 7);
    let p51 = pattern_bytes(2000, 8);
    let p52 = pattern_bytes(3000, 9);
    let original = concat_parts(&[p50.clone(), p51.clone(), p52.clone()]);
    let spec = make_spec_string(parts);
    let cache_root = temp_cache_root("partial");
    let source = FakeSource::new(
        PEER,
        &[(50, p50.clone()), (51, p51.clone()), (52, p52.clone())],
        cache_root.clone(),
    );
    let (port, _events) = start_proxy(Some(Arc::clone(&source)));
    let client = reqwest::Client::new();

    let first = get_vf(&client, port, PEER, &spec, "", Some("bytes=0-2999")).await;
    assert_eq!(first.status(), 206);
    assert_eq!(read_body(first).await, original[..3000]);
    assert_eq!(
        source.calls(),
        vec![
            SliceCall {
                peer_id: PEER,
                message_id: 50,
                offset: 0,
                end: 1000
            },
            SliceCall {
                peer_id: PEER,
                message_id: 51,
                offset: 0,
                end: 2000
            },
        ]
    );
    let virtual_cache_dirs = std::fs::read_dir(cache_root.join("virtual"))
        .map(|entries| entries.count())
        .unwrap_or(0);
    assert_eq!(
        virtual_cache_dirs, 0,
        "half-filled chunk must not be marked complete on disk"
    );

    source.clear_calls();
    let second = get_vf(&client, port, PEER, &spec, "", Some("bytes=3000-5999")).await;
    assert_eq!(second.status(), 206);
    assert_eq!(read_body(second).await, original[3000..]);
    assert_eq!(
        source.calls(),
        vec![SliceCall {
            peer_id: PEER,
            message_id: 52,
            offset: 0,
            end: 3000
        }]
    );
    assert_eq!(
        std::fs::read_dir(cache_root.join("virtual"))
            .unwrap()
            .count(),
        1,
        "completed chunk must be written to the disk cache"
    );

    source.clear_calls();
    let cached = get_vf(&client, port, PEER, &spec, "", Some("bytes=0-5999")).await;
    assert_eq!(cached.status(), 206);
    assert_eq!(read_body(cached).await, original);
    assert!(
        source.calls().is_empty(),
        "complete cached chunk must be served without source calls"
    );

    // Reopen from disk: a brand-new proxy/store over the same temp cache root
    // must read the persisted bitmap without touching the source.
    let reopened_source = FakeSource::new(PEER, &[(50, p50), (51, p51), (52, p52)], cache_root);
    let (reopened_port, _reopened_events) = start_proxy(Some(Arc::clone(&reopened_source)));
    let reopened = get_vf(
        &client,
        reopened_port,
        PEER,
        &spec,
        "",
        Some("bytes=0-5999"),
    )
    .await;
    assert_eq!(reopened.status(), 206);
    assert_eq!(read_body(reopened).await, original);
    assert!(
        reopened_source.calls().is_empty(),
        "reopened disk cache must serve without refetch"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_route_eof_edges_and_unsatisfiable_ranges() {
    let p50 = pattern_bytes(10, 10);
    let p51 = pattern_bytes(20, 11);
    let p52 = pattern_bytes(30, 12);
    let original = concat_parts(&[p50.clone(), p51.clone(), p52.clone()]);
    let spec = make_spec_string(&[(50, 10), (51, 20), (52, 30)]);
    let source = FakeSource::new(
        PEER,
        &[(50, p50), (51, p51), (52, p52)],
        temp_cache_root("eof"),
    );
    let (port, _events) = start_proxy(Some(source));
    let client = reqwest::Client::new();

    let last = get_vf(&client, port, PEER, &spec, "", Some("bytes=59-59")).await;
    assert_eq!(last.status(), 206);
    assert_eq!(
        last.headers().get("content-range").unwrap(),
        "bytes 59-59/60"
    );
    assert_eq!(read_body(last).await, original[59..60]);

    let to_eof = get_vf(&client, port, PEER, &spec, "", Some("bytes=50-")).await;
    assert_eq!(to_eof.status(), 206);
    assert_eq!(
        to_eof.headers().get("content-range").unwrap(),
        "bytes 50-59/60"
    );
    assert_eq!(to_eof.headers().get("content-length").unwrap(), "10");
    assert_eq!(read_body(to_eof).await, original[50..]);

    let clamped = get_vf(&client, port, PEER, &spec, "", Some("bytes=0-999")).await;
    assert_eq!(clamped.status(), 206);
    assert_eq!(
        clamped.headers().get("content-range").unwrap(),
        "bytes 0-59/60"
    );
    assert_eq!(read_body(clamped).await, original);

    let full = get_vf(&client, port, PEER, &spec, "", None).await;
    assert_eq!(full.status(), 200);
    assert_eq!(full.headers().get("content-length").unwrap(), "60");
    assert_eq!(full.headers().get("accept-ranges").unwrap(), "bytes");
    assert!(full.headers().get("content-range").is_none());
    assert_eq!(read_body(full).await, original);

    for range in [
        "bytes=60-",
        "bytes=60-70",
        "bytes=-10",
        "bytes=0-10,20-30",
        "bytes=50-10",
        "bytes=abc-def",
    ] {
        let response = get_vf(&client, port, PEER, &spec, "", Some(range)).await;
        assert_eq!(response.status(), 416, "range {range}");
        assert_eq!(
            response.headers().get("content-range").unwrap(),
            "bytes */60",
            "range {range}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_random_seeks_match_original_bytes_across_chunk_and_part_boundaries() {
    let parts = &[
        (60, 40_000usize),
        (61, 50_000usize),
        (62, 20_000usize),
        (63, 25_000usize),
    ];
    let data: Vec<(i32, Vec<u8>)> = parts
        .iter()
        .enumerate()
        .map(|(index, (message_id, size))| (*message_id, pattern_bytes(*size, 20 + index as u8)))
        .collect();
    let original = concat_parts(
        &data
            .iter()
            .map(|(_, bytes)| bytes.clone())
            .collect::<Vec<_>>(),
    );
    let total = original.len();
    assert_eq!(total, 135_000);
    let spec = make_spec_string(parts);
    let source = FakeSource::new(PEER, &data, temp_cache_root("random"));
    let (port, _events) = start_proxy(Some(source));
    let client = reqwest::Client::new();

    // Explicit ranges around the 128 KiB virtual chunk boundary and part edges.
    let explicit = [
        (131_022usize, 131_122usize),
        (39_995, 40_005),
        (89_995, 90_005),
        (109_995, 110_005),
        (total - 1, total - 1),
        (0, 0),
    ];
    for &(start, end) in &explicit {
        let range = format!("bytes={start}-{end}");
        let response = get_vf(&client, port, PEER, &spec, "", Some(&range)).await;
        assert_eq!(response.status(), 206, "range {range}");
        assert_eq!(
            read_body(response).await,
            original[start..=end],
            "range {range}"
        );
    }

    // Deterministic pseudo-random unordered ranges.
    let mut state: u64 = 0x1234_5678_9abc_def0;
    let mut next = || {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (state >> 16) as usize
    };
    let max_len = 4000usize;
    for _ in 0..30 {
        let len = next() % max_len + 1;
        let start = next() % (total - len + 1);
        let end = start + len - 1;
        let range = format!("bytes={start}-{end}");
        let response = get_vf(&client, port, PEER, &spec, "", Some(&range)).await;
        assert_eq!(response.status(), 206, "range {range}");
        assert_eq!(
            response.headers().get("content-range").unwrap(),
            format!("bytes {start}-{end}/{total}").as_str()
        );
        assert_eq!(
            read_body(response).await,
            original[start..=end],
            "range {range}"
        );
    }

    let full = get_vf(&client, port, PEER, &spec, "", None).await;
    assert_eq!(full.status(), 200);
    assert_eq!(read_body(full).await, original);
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_route_rejects_bad_paths_specs_and_extensions() {
    let source = FakeSource::new(
        PEER,
        &[(50, pattern_bytes(10, 1))],
        temp_cache_root("bad-path"),
    );
    let (port, _events) = start_proxy(Some(source));
    let client = reqwest::Client::new();

    let bad_paths = [
        format!("{CAPABILITY}/vf/{PEER}/"),
        format!("{CAPABILITY}/vf/{PEER}"),
        format!("{CAPABILITY}/vf/bad/50-10"),
        format!("{CAPABILITY}/vf/-0/50-10"),
        format!("{CAPABILITY}/vf/{PEER}/50-0"),
        format!("{CAPABILITY}/vf/{PEER}/0-10"),
        format!("{CAPABILITY}/vf/{PEER}/050-10"),
        format!("{CAPABILITY}/vf/{PEER}/50-01"),
        format!("{CAPABILITY}/vf/{PEER}/50-10/extra"),
        format!("{CAPABILITY}/vf/{PEER}/50-10_"),
        format!("{CAPABILITY}/vf/{PEER}/50-abc"),
        format!("{CAPABILITY}/vf/{PEER}/50-18446744073709551616"),
    ];
    for suffix in bad_paths {
        let response = get_path(&client, port, &suffix, Some("bytes=0-0")).await;
        assert_eq!(response.status(), 400, "suffix {suffix}");
    }
    let wrong_cap = get_path(&client, port, "wrong/vf/-1001/50-10", Some("bytes=0-0")).await;
    assert_eq!(wrong_cap.status(), 404);

    let spec = "50-10";
    let bad_ext = get_vf(&client, port, PEER, spec, "ext=bad%0d%0aX", None).await;
    assert_eq!(bad_ext.status(), 400);

    let no_ext = get_vf(&client, port, PEER, spec, "", None).await;
    assert_eq!(no_ext.status(), 200);
    assert_eq!(
        no_ext.headers().get("content-type").unwrap(),
        "application/octet-stream"
    );

    let safe_unknown_ext = get_vf(&client, port, PEER, spec, "ext=xyz", None).await;
    assert_eq!(safe_unknown_ext.status(), 200);
    assert_eq!(
        safe_unknown_ext.headers().get("content-type").unwrap(),
        "application/octet-stream"
    );

    let mp4 = get_vf(&client, port, PEER, spec, "ext=mp4", None).await;
    assert_eq!(mp4.status(), 200);
    assert_eq!(mp4.headers().get("content-type").unwrap(), "video/mp4");
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_route_maps_source_errors_and_short_reads_to_http_statuses() {
    let client = reqwest::Client::new();
    let spec = "50-10";
    let cases: Vec<(TransferError, u16, Option<&str>)> = vec![
        (
            TransferError::Upload(UploadError::FloodWait { seconds: 7 }),
            503,
            Some("7"),
        ),
        (
            TransferError::Upload(UploadError::PremiumFloodWait { seconds: 4 }),
            503,
            Some("4"),
        ),
        (
            TransferError::Waiting {
                retry_after_secs: Some(3),
            },
            503,
            Some("3"),
        ),
        (TransferError::FileRef(FileRefError::NotFound), 404, None),
        (TransferError::Transport(TransportError::Timeout), 504, None),
        (TransferError::Transport(TransportError::Network), 502, None),
    ];
    for (error, expected_status, retry_after) in cases {
        let source = FakeSource::new(
            PEER,
            &[(50, pattern_bytes(10, 1))],
            temp_cache_root("errors"),
        );
        source.push_error(50, error.clone());
        let (port, events) = start_proxy(Some(source));
        let response = get_vf(&client, port, PEER, spec, "", Some("bytes=0-4")).await;
        assert_eq!(
            response.status().as_u16(),
            expected_status,
            "error {error:?}"
        );
        assert_eq!(
            response
                .headers()
                .get("retry-after")
                .and_then(|value| value.to_str().ok()),
            retry_after,
            "retry-after for {error:?}"
        );
        if expected_status == 502 || expected_status == 504 {
            let events = events.lock().unwrap();
            assert!(
                events.iter().any(|(_, status)| *status == expected_status),
                "error sink must observe status {expected_status} for {error:?}"
            );
        }
    }

    // Source returns fewer bytes than the part advertises: never answer 200
    // with silently truncated data.
    let short_source = FakeSource::new(
        PEER,
        &[(50, pattern_bytes(5, 1))],
        temp_cache_root("short-read"),
    );
    let (short_port, _short_events) = start_proxy(Some(short_source));
    let short = get_vf(&client, short_port, PEER, spec, "", Some("bytes=0-9")).await;
    assert_eq!(short.status(), 502);

    // Source returns empty immediately.
    let empty_source = FakeSource::new(PEER, &[(50, Vec::new())], temp_cache_root("empty-read"));
    let (empty_port, _empty_events) = start_proxy(Some(empty_source));
    let empty = get_vf(&client, empty_port, PEER, spec, "", Some("bytes=0-4")).await;
    assert_eq!(empty.status(), 502);

    // Mid-stream error after headers were already sent aborts the body and
    // reports 502 through the sink.
    let chunk = 128 * 1024usize;
    let mid_spec = make_spec_string(&[(50, chunk), (51, 1000)]);
    let mid_source = FakeSource::new(
        PEER,
        &[(50, pattern_bytes(chunk, 2)), (51, pattern_bytes(1000, 3))],
        temp_cache_root("mid-stream"),
    );
    mid_source.push_error(51, TransferError::Transport(TransportError::Network));
    let (mid_port, mid_events) = start_proxy(Some(mid_source));
    let mid_range = format!("bytes=0-{}", chunk + 999);
    let mid_url = format!("http://127.0.0.1:{mid_port}/stream/{CAPABILITY}/vf/{PEER}/{mid_spec}");
    // A body abort right after headers can surface either on send or on read;
    // either way the client must not receive the full advertised body.
    if let Ok(mid) = client
        .get(&mid_url)
        .header(reqwest::header::RANGE, &mid_range)
        .send()
        .await
    {
        if mid.status() == 206 {
            let body_result = tokio::time::timeout(CLIENT_TIMEOUT, mid.bytes())
                .await
                .expect("mid-stream body timed out");
            if let Ok(bytes) = body_result {
                assert!(bytes.len() < chunk + 1000, "must not deliver full body");
            }
        }
    }
    let mut saw_502 = false;
    for _ in 0..100 {
        if mid_events
            .lock()
            .unwrap()
            .iter()
            .any(|(_, status)| *status == 502)
        {
            saw_502 = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        saw_502,
        "mid-stream error must report 502, got {:?}",
        mid_events.lock().unwrap()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_route_without_source_returns_503() {
    let (port, _events) = start_proxy(None);
    let client = reqwest::Client::new();
    let response = get_vf(&client, port, PEER, "50-10", "", Some("bytes=0-0")).await;
    assert_eq!(response.status(), 503);
}
