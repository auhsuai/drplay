use std::io::Read;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;

use super::super::*;
use crate::file_download::{FileDownloadError, TokenRefresher};

struct RecordedHttpRequest {
    path: String,
    authorization: Option<String>,
    range: Option<String>,
    resource_key: Option<String>,
}

type FixtureResponse = (u16, Vec<(&'static str, String)>, Vec<u8>);

fn spawn_http_fixture(
    script: Vec<FixtureResponse>,
) -> (
    u16,
    Arc<Mutex<Vec<RecordedHttpRequest>>>,
    std::thread::JoinHandle<()>,
) {
    let server = tiny_http::Server::http("127.0.0.1:0").expect("fixture bind");
    let port = server.server_addr().to_ip().expect("fixture addr").port();
    let server = Arc::new(server);
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let recorded_sink = Arc::clone(&recorded);
    let handle = std::thread::spawn(move || {
        for (status, headers, body) in script {
            let request = server.recv().expect("fixture request");
            let path = request.url().to_string();
            let mut authorization = None;
            let mut range = None;
            let mut resource_key = None;
            for header in request.headers() {
                let name = header.field.as_str().as_str();
                if name.eq_ignore_ascii_case("authorization") {
                    authorization = Some(header.value.as_str().to_string());
                } else if name.eq_ignore_ascii_case("range") {
                    range = Some(header.value.as_str().to_string());
                } else if name.eq_ignore_ascii_case("x-goog-drive-resource-keys") {
                    resource_key = Some(header.value.as_str().to_string());
                }
            }
            recorded_sink.lock().unwrap().push(RecordedHttpRequest {
                path,
                authorization,
                range,
                resource_key,
            });
            let mut outgoing: tiny_http::Response<Box<dyn Read + Send>> =
                tiny_http::Response::from_data(body)
                    .with_status_code(status)
                    .boxed();
            for (name, value) in headers {
                if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes())
                {
                    outgoing.add_header(header);
                }
            }
            let _ = request.respond(outgoing);
        }
    });
    (port, recorded, handle)
}

struct StubRefresher {
    token: String,
    calls: AtomicUsize,
}

impl StubRefresher {
    fn new(token: &str) -> Arc<Self> {
        Arc::new(Self {
            token: token.to_string(),
            calls: AtomicUsize::new(0),
        })
    }
}

impl TokenRefresher for StubRefresher {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, FileDownloadError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { Ok(self.token.clone()) })
    }
}

#[tokio::test]
async fn http_source_sends_resource_key_and_refreshes_token_once_on_401() {
    let metadata = r#"{"id":"file-1","name":"song.mp3","size":"123","mimeType":"audio/mpeg","capabilities":{"canDownload":true}}"#;
    let (port, recorded, handle) = spawn_http_fixture(vec![
        (401, Vec::new(), b"unauthorized".to_vec()),
        (200, Vec::new(), metadata.as_bytes().to_vec()),
    ]);
    let refresher = StubRefresher::new("fresh-token");
    let source = HttpDriveMediaSource::with_refresher(
        "stale-token".to_string(),
        format!("http://127.0.0.1:{port}"),
        refresher.clone() as Arc<dyn TokenRefresher>,
    )
    .expect("source");

    let meta = source
        .fetch_metadata("file-1", Some("rk-1"))
        .await
        .expect("metadata after refresh");
    assert_eq!(meta.size, 123);
    assert_eq!(meta.name, "song.mp3");
    assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);

    let recorded = recorded.lock().unwrap();
    assert_eq!(recorded.len(), 2);
    assert!(recorded[0].path.contains("/drive/v3/files/file-1"));
    assert!(recorded[0].path.contains("supportsAllDrives=true"));
    assert!(recorded[0].path.contains("capabilities(canDownload)"));
    assert_eq!(
        recorded[0].authorization.as_deref(),
        Some("Bearer stale-token")
    );
    assert_eq!(recorded[0].resource_key.as_deref(), Some("file-1/rk-1"));
    assert_eq!(
        recorded[1].authorization.as_deref(),
        Some("Bearer fresh-token")
    );
    assert_eq!(recorded[1].resource_key.as_deref(), Some("file-1/rk-1"));
    drop(recorded);
    handle.join().expect("fixture thread");
}

#[tokio::test]
async fn http_source_range_sends_range_header_and_returns_206_bytes() {
    let payload: Vec<u8> = (0..10u8).collect();
    let (port, recorded, handle) = spawn_http_fixture(vec![(
        206,
        vec![("Content-Range", "bytes 10-19/100".to_string())],
        payload.clone(),
    )]);
    let refresher = StubRefresher::new("unused");
    let source = HttpDriveMediaSource::with_refresher(
        "tok-1".to_string(),
        format!("http://127.0.0.1:{port}"),
        refresher as Arc<dyn TokenRefresher>,
    )
    .expect("source");
    let bytes = source
        .read_range("file-2", None, 10, 10)
        .await
        .expect("range bytes");
    assert_eq!(bytes, payload);
    let recorded = recorded.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    assert!(recorded[0].path.contains("alt=media"));
    assert!(recorded[0].path.contains("supportsAllDrives=true"));
    assert_eq!(recorded[0].range.as_deref(), Some("bytes=10-19"));
    assert_eq!(recorded[0].resource_key, None);
    assert_eq!(recorded[0].authorization.as_deref(), Some("Bearer tok-1"));
    drop(recorded);
    handle.join().expect("fixture thread");
}

#[tokio::test]
async fn http_source_rejects_a_second_401_without_looping_or_leaking_the_token() {
    let (port, recorded, handle) = spawn_http_fixture(vec![
        (401, Vec::new(), b"unauthorized".to_vec()),
        (401, Vec::new(), b"unauthorized".to_vec()),
    ]);
    let refresher = StubRefresher::new("fresh-secret-marker");
    let source = HttpDriveMediaSource::with_refresher(
        "stale-secret-marker".to_string(),
        format!("http://127.0.0.1:{port}"),
        refresher.clone() as Arc<dyn TokenRefresher>,
    )
    .expect("source");
    let error = source
        .fetch_metadata("file-3", None)
        .await
        .expect_err("two 401s must fail");
    assert_eq!(error.code(), "drive_auth");
    assert!(!error.to_string().contains("secret-marker"));
    assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);
    assert_eq!(recorded.lock().unwrap().len(), 2);
    handle.join().expect("fixture thread");
}
