use super::super::*;
use std::io::Read;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use super::super::server::{spawn_proxy, ErrorSink};

/// Fixed path capability for tests: every request URL carries it, exactly like
/// the frontend does with the capability `stream_proxy_start` returns.
pub(super) const TEST_CAPABILITY: &str = "test-capability";

pub(super) struct RecordedRequest {
    pub(super) path: String,
    pub(super) authorization: Option<String>,
    pub(super) range: Option<String>,
    pub(super) resource_key: Option<String>,
}

#[derive(Clone)]
pub(super) struct FixtureResponse {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
    delay: Duration,
    /// `Some((total_length, stall))`: send `body` as the start of a
    /// Content-Length `total_length` response, then stall (no more
    /// bytes, no EOF) for `stall` — a network dying mid-body.
    mid_body_stall: Option<(usize, Duration)>,
}

pub(super) fn respond(status: u16, headers: Vec<(&'static str, String)>, body: &[u8]) -> FixtureResponse {
    FixtureResponse {
        status,
        headers,
        body: body.to_vec(),
        delay: Duration::ZERO,
        mid_body_stall: None,
    }
}

pub(super) fn respond_delayed(status: u16, body: &[u8], delay: Duration) -> FixtureResponse {
    FixtureResponse {
        status,
        headers: vec![],
        body: body.to_vec(),
        delay,
        mid_body_stall: None,
    }
}

/// Upstream response that starts a body and then goes silent, leaving the
/// connection half-open (no EOF) for `stall`.
pub(super) fn respond_stalling(
    status: u16,
    first_bytes: &[u8],
    total_length: usize,
    stall: Duration,
) -> FixtureResponse {
    FixtureResponse {
        status,
        headers: vec![],
        body: first_bytes.to_vec(),
        delay: Duration::ZERO,
        mid_body_stall: Some((total_length, stall)),
    }
}

/// `Read` for a stalling fixture response: hands out the `first` bytes,
/// then blocks for `stall` before EOF. `first` must exceed tiny_http's
/// 1024-byte per-connection write buffer (see `STALLED_FIRST_BYTES`):
/// otherwise the response head + prefix sit in that buffer and the proxy
/// would keep waiting for headers (504 at the header deadline) instead of
/// stalling mid-body.
struct StallingBody {
    first: Vec<u8>,
    position: usize,
    stall: Duration,
    stalled: bool,
}

impl Read for StallingBody {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.position < self.first.len() {
            let count = (self.first.len() - self.position).min(out.len());
            out[..count].copy_from_slice(&self.first[self.position..self.position + count]);
            self.position += count;
            return Ok(count);
        }
        if !self.stalled {
            self.stalled = true;
            std::thread::sleep(self.stall);
        }
        Ok(0) // EOF after the stall; a fixed proxy must abort before this
    }
}

/// Tiny upstream standing in for Google Drive: serves the scripted
/// responses in request order (the last one repeats) and records every
/// request's path + auth/range headers.
pub(super) fn spawn_fixture(script: Vec<FixtureResponse>) -> (u16, Arc<Mutex<Vec<RecordedRequest>>>) {
    // tiny_http workers: a stalled fixture response parks one worker for
    // the whole stall (its blocking body write never finishes while the
    // proxy stops reading), so keep spares for the follow-up requests of
    // the abort tests.
    const FIXTURE_WORKERS: usize = 6;
    let http_server = tiny_http::Server::http("127.0.0.1:0").expect("fixture upstream must bind");
    let port = http_server.server_addr().to_ip().expect("fixture upstream address").port();
    let http_server = Arc::new(http_server);
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let script = Arc::new(Mutex::new(script));
    let served = Arc::new(AtomicUsize::new(0));
    for _ in 0..FIXTURE_WORKERS {
        let http_server = Arc::clone(&http_server);
        let recorded = Arc::clone(&recorded);
        let script = Arc::clone(&script);
        let served = Arc::clone(&served);
        std::thread::spawn(move || loop {
            let Ok(request) = http_server.recv() else { continue };
            let path = request.url().to_string();
            let mut authorization = None;
            let mut range = None;
            let mut resource_key = None;
            for header in request.headers() {
                let name = header.field.as_str().as_str();
                if name.eq_ignore_ascii_case("authorization") {
                    authorization = Some(header.value.as_str().to_string());
                }
                if name.eq_ignore_ascii_case("range") {
                    range = Some(header.value.as_str().to_string());
                }
                if name.eq_ignore_ascii_case("x-goog-drive-resource-keys") {
                    resource_key = Some(header.value.as_str().to_string());
                }
            }
            recorded.lock().unwrap().push(RecordedRequest { path, authorization, range, resource_key });
            let index = served.fetch_add(1, Ordering::SeqCst);
            let scripted = {
                let script = script.lock().unwrap();
                script
                    .get(index)
                    .cloned()
                    .or_else(|| script.last().cloned())
                    .expect("fixture script is never empty")
            };
            if scripted.delay > Duration::ZERO {
                std::thread::sleep(scripted.delay);
            }
            let mut outgoing: tiny_http::Response<Box<dyn Read + Send>> =
                match scripted.mid_body_stall {
                    Some((total_length, stall)) => {
                        let reader = StallingBody {
                            first: scripted.body,
                            position: 0,
                            stall,
                            stalled: false,
                        };
                        tiny_http::Response::from_data(Vec::new())
                            .with_status_code(scripted.status)
                            .with_data(reader, Some(total_length))
                            .boxed()
                    }
                    None => tiny_http::Response::from_data(scripted.body)
                        .with_status_code(scripted.status)
                        .boxed(),
                };
            for (name, value) in &scripted.headers {
                if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) {
                    outgoing.add_header(header);
                }
            }
            let _ = request.respond(outgoing);
        });
    }
    (port, recorded)
}

/// Token stub: serves `initial` from `current()` and hands out the queued
/// tokens from `refresh()` while counting how often refresh was called.
pub(super) struct StubTokens {
    initial: Option<String>,
    queued: Mutex<Vec<String>>,
    pub(super) calls: AtomicUsize,
}

impl StubTokens {
    pub(super) fn new(initial: &str, refreshed: &[&str]) -> Arc<Self> {
        Arc::new(Self {
            initial: Some(initial.to_string()),
            queued: Mutex::new(refreshed.iter().map(|t| t.to_string()).collect()),
            calls: AtomicUsize::new(0),
        })
    }
}

impl TokenSource for StubTokens {
    fn current(&self) -> Option<String> {
        self.initial.clone()
    }

    fn refresh(self: Arc<Self>, _force: bool)
        -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>>
    {
        self.calls.fetch_add(1, Ordering::SeqCst);
        // Panics on an empty queue on purpose: a test that sees this has a bug.
        let next = self.queued.lock().unwrap().remove(0);
        Box::pin(async move { Ok(next) })
    }
}

pub(super) async fn start_proxy(
    base_url: String,
    tokens: Arc<StubTokens>,
    headers_timeout: Duration,
    body_idle_timeout: Duration,
) -> (u16, Arc<Mutex<Vec<(String, u16)>>>) {
    let events: Arc<Mutex<Vec<(String, u16)>>> = Arc::new(Mutex::new(Vec::new()));
    let sink: ErrorSink = {
        let events = Arc::clone(&events);
        Arc::new(move |file_id, status| events.lock().unwrap().push((file_id, status)))
    };
    let port = spawn_proxy(
        sink,
        base_url,
        tokens,
        headers_timeout,
        body_idle_timeout,
        TEST_CAPABILITY.to_string(),
    )
    .expect("proxy must start");
    (port, events)
}

const CLIENT_TIMEOUT: Duration = Duration::from_secs(5);
/// Idle upstream-body deadline for the pre-existing tests: their fixtures
/// never pause between chunks for longer than 150ms.
pub(super) const TEST_IDLE_TIMEOUT: Duration = Duration::from_secs(2);
/// Idle deadline for the stalled-body tests, short so the abort is quick.
pub(super) const SHORT_IDLE_TIMEOUT: Duration = Duration::from_millis(200);
/// How long a client read may take after the idle deadline before the test
/// declares the response hung.
pub(super) const ABORT_MARGIN: Duration = Duration::from_secs(2);
/// The stall prefix must exceed tiny_http's 1024-byte per-connection write
/// buffer, otherwise the fixture response head + prefix stay buffered and
/// the proxy waits for headers (504 at the header deadline) rather than
/// stalling mid-body.
pub(super) const STALLED_FIRST_BYTES: usize = 2048;
pub(super) const STALLED_TOTAL_LENGTH: usize = 4096;

pub(super) async fn get(port: u16, file_id: &str, range: Option<&str>) -> reqwest::Response {
    let client = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{port}/stream/{TEST_CAPABILITY}/{file_id}");
    let mut request = client.get(&url);
    if let Some(range) = range {
        request = request.header(reqwest::header::RANGE, range);
    }
    tokio::time::timeout(CLIENT_TIMEOUT, request.send())
        .await
        .expect("client request timed out")
        .expect("client request failed")
}

pub(super) async fn get_url(url: String) -> reqwest::Response {
    tokio::time::timeout(CLIENT_TIMEOUT, reqwest::Client::new().get(url).send())
        .await
        .expect("client request timed out")
        .expect("client request failed")
}
