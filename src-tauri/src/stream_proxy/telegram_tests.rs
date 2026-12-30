//! HTTP-level tests for the Telegram stream route without the Telegram
//! transfer fake: routing/validation, content type and classified error
//! mapping. The end-to-end fake-transport tests live in
//! `telegram::transfer_tests` next to `FakeTransferTransport`.

use std::pin::Pin;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::stream_proxy::server::{spawn_proxy_with_telegram, ErrorSink};
use crate::stream_proxy::{TelegramStreamSource, TokenSource};
use crate::telegram::scheduler::{FarSeekOutcome, FileRefError, TransportError, UploadError};
use crate::telegram::transfer::{TelegramTransferMetadata, TransferError};

const CAPABILITY: &str = "tg-stub-capability";
const PEER: i64 = -1001234567890;
const MESSAGE: i32 = 7;
const CLIENT_TIMEOUT: Duration = Duration::from_secs(5);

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

struct StubSource {
    metadata: Result<TelegramTransferMetadata, TransferError>,
    data: Vec<u8>,
    far_seek_calls: Mutex<Vec<(i64, i32, u64)>>,
}

impl StubSource {
    fn ok(size: u64, mime_type: &str, file_name: &str, data: Vec<u8>) -> Arc<Self> {
        Arc::new(Self {
            metadata: Ok(TelegramTransferMetadata {
                peer_id: PEER,
                message_id: MESSAGE,
                size,
                file_name: file_name.to_string(),
                duration_secs: 10,
                bitrate_bps: size.saturating_mul(8) / 10,
                mime_type: mime_type.to_string(),
            }),
            data,
            far_seek_calls: Mutex::new(Vec::new()),
        })
    }

    fn err(error: TransferError) -> Arc<Self> {
        Arc::new(Self {
            metadata: Err(error),
            data: Vec::new(),
            far_seek_calls: Mutex::new(Vec::new()),
        })
    }
}

impl TelegramStreamSource for StubSource {
    fn prepare<'a>(
        &'a self,
        _peer_id: i64,
        _message_id: i32,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<TelegramTransferMetadata, TransferError>> + Send + 'a,
        >,
    > {
        let metadata = self.metadata.clone();
        Box::pin(async move { metadata })
    }

    fn next_slice<'a>(
        &'a self,
        _peer_id: i64,
        _message_id: i32,
        offset: u64,
        end: u64,
        _wait_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, TransferError>> + Send + 'a>> {
        let start = offset as usize;
        let stop = (end as usize).min(self.data.len());
        let slice = if start <= stop {
            self.data[start..stop].to_vec()
        } else {
            Vec::new()
        };
        Box::pin(async move { Ok(slice) })
    }

    fn far_seek<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
        new_offset: u64,
    ) -> Pin<Box<dyn Future<Output = Result<FarSeekOutcome, TransferError>> + Send + 'a>> {
        self.far_seek_calls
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
}

type RecordedEvents = Arc<Mutex<Vec<(String, u16)>>>;

fn start_stub_proxy(
    source: Option<Arc<StubSource>>,
) -> (u16, RecordedEvents) {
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
    .expect("stub proxy must start");
    (port, events)
}

async fn get_suffix(port: u16, suffix: &str, range: Option<&str>) -> reqwest::Response {
    let url = format!("http://127.0.0.1:{port}/stream/{suffix}");
    let client = reqwest::Client::new();
    let mut request = client.get(url);
    if let Some(range) = range {
        request = request.header(reqwest::header::RANGE, range);
    }
    tokio::time::timeout(CLIENT_TIMEOUT, request.send())
        .await
        .expect("client timed out")
        .expect("client failed")
}

fn stub_source() -> Arc<StubSource> {
    StubSource::ok(100, "audio/mpeg", "song.mp3", (0..100u8).collect())
}

#[tokio::test(flavor = "multi_thread")]
async fn telegram_route_rejects_malformed_peer_message_and_capability() {
    let source = stub_source();
    let (port, _events) = start_stub_proxy(Some(Arc::clone(&source)));
    let bad_suffixes = [
        format!("{CAPABILITY}/tg/abc/7"),
        format!("{CAPABILITY}/tg/123/0"),
        format!("{CAPABILITY}/tg/123/07"),
        format!("{CAPABILITY}/tg/123/-5"),
        format!("{CAPABILITY}/tg/123/+7"),
        format!("{CAPABILITY}/tg/123/7/extra"),
        format!("{CAPABILITY}/tg/-0/7"),
        format!("{CAPABILITY}/tg//7"),
        format!("{CAPABILITY}/tg/123/"),
        format!("{CAPABILITY}/tg/123"),
        "wrong-capability/tg/123/7".to_string(),
    ];
    for suffix in bad_suffixes {
        let response = get_suffix(port, &suffix, Some("bytes=0-0")).await;
        let expected = if suffix.starts_with("wrong-capability") {
            404
        } else {
            400
        };
        assert_eq!(response.status(), expected, "path suffix {suffix}");
    }
    assert!(source.far_seek_calls.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn telegram_route_range_validation_returns_416_with_content_range() {
    let source = StubSource::ok(100, "audio/mpeg", "song.mp3", (0..100u8).collect());
    let (port, _events) = start_stub_proxy(Some(source));
    let path = format!("{CAPABILITY}/tg/{PEER}/{MESSAGE}");

    for range in [
        "bytes=-10",
        "bytes=0-10,20-30",
        "bytes=100-",
        "bytes=50-10",
        "bytes=abc-def",
        "bytes=0-0-0",
    ] {
        let response = get_suffix(port, &path, Some(range)).await;
        assert_eq!(response.status(), 416, "range {range}");
        assert_eq!(
            response.headers().get("content-range").unwrap(),
            "bytes */100",
            "range {range}"
        );
    }

    let clamped = get_suffix(port, &path, Some("bytes=90-9999")).await;
    assert_eq!(clamped.status(), 206);
    assert_eq!(
        clamped.headers().get("content-range").unwrap(),
        "bytes 90-99/100"
    );
    assert_eq!(
        tokio::time::timeout(CLIENT_TIMEOUT, clamped.bytes())
            .await
            .unwrap()
            .unwrap()
            .as_ref(),
        &(90..100u8).collect::<Vec<u8>>()
    );

    let open_end = get_suffix(port, &path, Some("bytes=95-")).await;
    assert_eq!(open_end.status(), 206);
    assert_eq!(
        open_end.headers().get("content-range").unwrap(),
        "bytes 95-99/100"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn telegram_route_classified_errors_map_to_http_statuses() {
    let cases: Vec<(TransferError, u16, Option<&str>)> = vec![
        (TransferError::FileRef(FileRefError::NotFound), 404, None),
        (
            TransferError::Upload(UploadError::FloodWait { seconds: 17 }),
            503,
            Some("17"),
        ),
        (
            TransferError::Upload(UploadError::PremiumFloodWait { seconds: 9 }),
            503,
            Some("9"),
        ),
        (
            TransferError::Waiting {
                retry_after_secs: Some(5),
            },
            503,
            Some("5"),
        ),
        (TransferError::NotConfigured, 503, None),
        (TransferError::Transport(TransportError::Timeout), 504, None),
        (TransferError::Transport(TransportError::Network), 502, None),
        (TransferError::InvalidPeer, 400, None),
        (TransferError::InvalidRequest("malformed"), 400, None),
        (TransferError::Protocol("unexpected".to_string()), 502, None),
    ];
    for (error, expected_status, retry_after) in cases {
        let source = StubSource::err(error.clone());
        let (port, _events) = start_stub_proxy(Some(source));
        let path = format!("{CAPABILITY}/tg/{PEER}/{MESSAGE}");
        let response = get_suffix(port, &path, Some("bytes=0-0")).await;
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
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn telegram_error_sink_key_matches_frontend_track_id() {
    let source = StubSource::err(TransferError::Transport(TransportError::Network));
    let (port, events) = start_stub_proxy(Some(source));
    let path = format!("{CAPABILITY}/tg/{PEER}/{MESSAGE}");
    let response = get_suffix(port, &path, Some("bytes=0-0")).await;
    assert_eq!(response.status(), 502);
    assert_eq!(
        events.lock().unwrap().clone(),
        vec![(format!("{PEER}:{MESSAGE}"), 502)],
        "stream-proxy-error.fileId must equal the frontend track id"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn telegram_body_error_sink_key_matches_frontend_track_id() {
    // Metadata advertises bytes that next_slice cannot deliver: the body
    // reports its error mid-stream through the same key contract.
    let source = StubSource::ok(10, "audio/mpeg", "song.mp3", Vec::new());
    let (port, events) = start_stub_proxy(Some(source));
    let path = format!("{CAPABILITY}/tg/{PEER}/{MESSAGE}");
    let url = format!("http://127.0.0.1:{port}/stream/{path}");
    let result = tokio::time::timeout(
        CLIENT_TIMEOUT,
        reqwest::Client::new()
            .get(url)
            .header(reqwest::header::RANGE, "bytes=0-4")
            .send(),
    )
    .await
    .expect("client timed out");
    // The body aborts mid-stream, so the client may surface the broken body
    // on send or on read; either way the sink must have seen the track id.
    if let Ok(response) = result {
        assert_eq!(response.status(), 206);
        let _ = response.bytes().await;
    }
    assert_eq!(
        events.lock().unwrap().clone(),
        vec![(format!("{PEER}:{MESSAGE}"), 502)],
        "mid-stream error fileId must equal the frontend track id"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn telegram_route_without_source_returns_503() {
    let (port, _events) = start_stub_proxy(None);
    let response = get_suffix(
        port,
        &format!("{CAPABILITY}/tg/{PEER}/{MESSAGE}"),
        Some("bytes=0-0"),
    )
    .await;
    assert_eq!(response.status(), 503);
}

#[tokio::test(flavor = "multi_thread")]
async fn telegram_route_content_type_uses_safe_extension_and_metadata_whitelist() {
    let source = StubSource::ok(4, "audio/flac", "song.flac", b"flac".to_vec());
    let (port, _events) = start_stub_proxy(Some(source));
    let path = format!("{CAPABILITY}/tg/{PEER}/{MESSAGE}");

    let flac = get_suffix(port, &path, None).await;
    assert_eq!(flac.status(), 200);
    assert_eq!(flac.headers().get("content-type").unwrap(), "audio/flac");

    let ext = get_suffix(port, &format!("{path}?ext=wav"), None).await;
    assert_eq!(ext.status(), 200);
    assert_eq!(ext.headers().get("content-type").unwrap(), "audio/wav");

    let mkv = get_suffix(port, &format!("{path}?ext=mkv"), None).await;
    assert_eq!(mkv.status(), 200);
    assert_eq!(
        mkv.headers().get("content-type").unwrap(),
        "video/x-matroska"
    );
    let avi = get_suffix(port, &format!("{path}?ext=avi"), None).await;
    assert_eq!(avi.headers().get("content-type").unwrap(), "video/x-msvideo");

    let invalid_ext = get_suffix(port, &format!("{path}?ext=bad%0d%0aX"), None).await;
    assert_eq!(invalid_ext.status(), 400);

    let unknown_safe_ext = get_suffix(port, &format!("{path}?ext=xyz"), None).await;
    assert_eq!(unknown_safe_ext.status(), 200);
    assert_eq!(
        unknown_safe_ext.headers().get("content-type").unwrap(),
        "application/octet-stream"
    );

    let hostile = StubSource::ok(4, "text/html", "evil.html", b"evil".to_vec());
    let (hostile_port, _hostile_events) = start_stub_proxy(Some(hostile));
    let hostile_response = get_suffix(hostile_port, &path, None).await;
    assert_eq!(
        hostile_response.headers().get("content-type").unwrap(),
        "application/octet-stream"
    );

    let generic = StubSource::ok(4, "application/octet-stream", "song.m4a", b"m4a!".to_vec());
    let (generic_port, _generic_events) = start_stub_proxy(Some(generic));
    let generic_response = get_suffix(generic_port, &path, None).await;
    assert_eq!(
        generic_response.headers().get("content-type").unwrap(),
        "audio/mp4"
    );
}
