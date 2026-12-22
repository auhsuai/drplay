use super::*;
use std::future::Future;
use std::io::{Read, Write};
use std::pin::Pin;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Mutex,
};

use super::super::upstream::{is_valid_file_id, plan_redirect_hop, redact_urls, HopPlan};

// Minimal scripted upstream mirroring the `spawn_fixture` harness in
// `stream_proxy::tests`: that harness is private to `mod.rs`, which this
// batch must not touch (scope lock), so this module carries its own.

/// Fixed path capability for these tests (the proxy URL always carries it).
const TEST_CAPABILITY: &str = "test-capability";

#[derive(Clone)]
struct FixtureResponse {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
    /// `Some((total_length, stall))`: send `body` as the start of a
    /// Content-Length `total_length` response, then stall (no EOF) for
    /// `stall` — a network dying mid-body.
    stall: Option<(usize, Duration)>,
}

fn respond(status: u16, headers: Vec<(&'static str, String)>, body: &[u8]) -> FixtureResponse {
    FixtureResponse { status, headers, body: body.to_vec(), stall: None }
}

fn respond_stalling(status: u16, body: &[u8], total_length: usize, stall: Duration) -> FixtureResponse {
    FixtureResponse { status, headers: vec![], body: body.to_vec(), stall: Some((total_length, stall)) }
}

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
        Ok(0) // EOF after the stall; the proxy must abort before this
    }
}

struct RecordedRequest {
    authorization: Option<String>,
    range: Option<String>,
}

/// Serves the scripted responses in request order (the last one repeats)
/// and records every request's Authorization/Range headers.
fn spawn_fixture(script: Vec<FixtureResponse>) -> (u16, Arc<Mutex<Vec<RecordedRequest>>>) {
    let http_server = tiny_http::Server::http("127.0.0.1:0").expect("fixture upstream must bind");
    let port = http_server.server_addr().to_ip().expect("fixture upstream address").port();
    let http_server = Arc::new(http_server);
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let script = Arc::new(Mutex::new(script));
    let served = Arc::new(AtomicUsize::new(0));
    // Spare workers: a stalled fixture response parks one worker for the
    // whole stall (its blocking body write never finishes while the proxy
    // stops reading).
    for _ in 0..6 {
        let http_server = Arc::clone(&http_server);
        let recorded = Arc::clone(&recorded);
        let script = Arc::clone(&script);
        let served = Arc::clone(&served);
        std::thread::spawn(move || loop {
            let Ok(request) = http_server.recv() else { continue };
            let mut authorization = None;
            let mut range = None;
            for header in request.headers() {
                let name = header.field.as_str().as_str();
                if name.eq_ignore_ascii_case("authorization") {
                    authorization = Some(header.value.as_str().to_string());
                }
                if name.eq_ignore_ascii_case("range") {
                    range = Some(header.value.as_str().to_string());
                }
            }
            recorded.lock().unwrap().push(RecordedRequest { authorization, range });
            let index = served.fetch_add(1, Ordering::SeqCst);
            let scripted = {
                let script = script.lock().unwrap();
                script
                    .get(index)
                    .cloned()
                    .or_else(|| script.last().cloned())
                    .expect("fixture script is never empty")
            };
            let mut outgoing: tiny_http::Response<Box<dyn Read + Send>> = match scripted.stall {
                Some((total_length, stall)) => {
                    let reader = StallingBody { first: scripted.body, position: 0, stall, stalled: false };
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

/// A one-shot upstream that sends the response head + a partial body and
/// then drops the socket: the body truncates mid-stream, never reaching
/// the Content-Length it declared (ECONNRESET / early EOF). Unlike
/// `StallingBody`, the connection does not stay open — the proxy's inner
/// stream sees a real body error, not an idle gap.
fn spawn_truncating_fixture(declared_length: usize, first_bytes: &[u8]) -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("truncating fixture must bind");
    let port = listener.local_addr().expect("truncating fixture address").port();
    let first_bytes = first_bytes.to_vec();
    std::thread::spawn(move || {
        let Ok((mut socket, _)) = listener.accept() else { return };
        let mut request = [0u8; 1024];
        let _ = socket.read(&mut request);
        let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {declared_length}\r\n\r\n");
        let _ = socket.write_all(head.as_bytes());
        let _ = socket.write_all(&first_bytes);
        let _ = socket.flush();
        // Dropping the socket here truncates the body mid-stream.
    });
    port
}

struct StubTokens {
    initial: Option<String>,
    queued: Mutex<Vec<String>>,
    calls: AtomicUsize,
}

impl StubTokens {
    fn new(initial: &str, refreshed: &[&str]) -> Arc<Self> {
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

    fn refresh(self: Arc<Self>, _force: bool) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        // Panics on an empty queue on purpose: a test that sees this has a bug.
        let next = self.queued.lock().unwrap().remove(0);
        Box::pin(async move { Ok(next) })
    }
}

async fn start_proxy(
    base_url: String,
    tokens: Arc<StubTokens>,
    headers_timeout: Duration,
    body_idle_timeout: Duration,
) -> (u16, Arc<Mutex<Vec<(String, u16)>>>) {
    start_proxy_with(base_url, tokens, headers_timeout, body_idle_timeout).await
}

/// Same harness, for a token source that is not `StubTokens` (the F6
/// failure doubles below).
async fn start_proxy_with(
    base_url: String,
    tokens: Arc<dyn TokenSource>,
    headers_timeout: Duration,
    body_idle_timeout: Duration,
) -> (u16, Arc<Mutex<Vec<(String, u16)>>>) {
    let events: Arc<Mutex<Vec<(String, u16)>>> = Arc::new(Mutex::new(Vec::new()));
    let sink: ErrorSink = {
        let events = Arc::clone(&events);
        Arc::new(move |file_id, status| events.lock().unwrap().push((file_id, status)))
    };
    let port = spawn_proxy_with_retry(
        sink,
        base_url,
        tokens,
        headers_timeout,
        body_idle_timeout,
        TEST_CAPABILITY.to_string(),
        TEST_RETRY_POLICY,
    )
    .expect("proxy must start");
    (port, events)
}

const CLIENT_TIMEOUT: Duration = Duration::from_secs(8);
const IDLE_TIMEOUT: Duration = Duration::from_secs(2);
/// Shrunk retry timing so retry tests assert waits without sleeping the
/// production 1s/2s backoffs or the 5s Retry-After ceiling.
const TEST_RETRY_POLICY: RetryPolicy = RetryPolicy {
    backoffs: [Duration::from_millis(40), Duration::from_millis(80)],
    retry_after_cap: Duration::from_millis(150),
};

async fn get(port: u16, file_id: &str, range: Option<&str>) -> reqwest::Response {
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

mod body_errors;
mod file_id;
mod redirects;
mod responses;
mod retries;
mod token_refresh;
