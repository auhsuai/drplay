use super::*;
use crate::file_download::types::HEADER_TIMEOUT;

/// One tiny_http fixture standing in for a Drive host: answers every
/// request with a fixed status/body (plus an optional `Location`), records
/// the `Authorization` header it saw, and stops with the test scope.
struct FixtureServer {
    port: u16,
    authorization: Arc<Mutex<Option<String>>>,
    resource_key: Arc<Mutex<Option<String>>>,
    server: Arc<tiny_http::Server>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl FixtureServer {
    fn spawn(status: u16, body: &'static [u8], location: Option<String>) -> Self {
        let server = Arc::new(
            tiny_http::Server::http("127.0.0.1:0").expect("fixture transport must bind"),
        );
        let port = server
            .server_addr()
            .to_ip()
            .expect("fixture transport address")
            .port();
        let authorization = Arc::new(Mutex::new(None));
        let resource_key = Arc::new(Mutex::new(None));
        let worker = {
            let server = Arc::clone(&server);
            let authorization = Arc::clone(&authorization);
            let resource_key = Arc::clone(&resource_key);
            std::thread::spawn(move || loop {
                let request = match server.recv() {
                    Ok(request) => request,
                    // `unblock` (the fixture's shutdown) is the only
                    // reason `recv` fails here.
                    Err(_) => break,
                };
                let seen = request
                    .headers()
                    .iter()
                    .find(|header| {
                        header
                            .field
                            .as_str()
                            .as_str()
                            .eq_ignore_ascii_case("authorization")
                    })
                    .map(|header| header.value.as_str().to_string());
                *authorization.lock().expect("fixture auth lock") = seen;
                let seen_key = request
                    .headers()
                    .iter()
                    .find(|header| {
                        header
                            .field
                            .as_str()
                            .as_str()
                            .eq_ignore_ascii_case("x-goog-drive-resource-keys")
                    })
                    .map(|header| header.value.as_str().to_string());
                *resource_key.lock().expect("fixture resource key lock") = seen_key;
                let mut response =
                    tiny_http::Response::from_data(body.to_vec()).with_status_code(status);
                if let Some(location) = &location {
                    response.add_header(
                        tiny_http::Header::from_bytes(&b"Location"[..], location.as_bytes())
                            .expect("fixture Location header must be valid"),
                    );
                }
                let _ = request.respond(response);
            })
        };
        Self {
            port,
            authorization,
            resource_key,
            server,
            worker: Some(worker),
        }
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    fn authorization(&self) -> Option<String> {
        self.authorization
            .lock()
            .expect("fixture auth lock")
            .clone()
    }

    fn resource_key(&self) -> Option<String> {
        self.resource_key
            .lock()
            .expect("fixture resource key lock")
            .clone()
    }
}

impl Drop for FixtureServer {
    fn drop(&mut self) {
        // The worker parks in `recv`; `unblock` makes it return an error
        // so it can break out, and the join keeps the fixture from leaking
        // a thread (also on the panic path of a failed assertion).
        self.server.unblock();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

/// Link-shared files need the resource-key header on same-origin hops and
/// must never leak it to a foreign redirect origin (same rule as Bearer).
#[tokio::test]
async fn resource_key_header_follows_the_credential_origin_policy() {
    const RESOURCE_KEY: &str = "file-9/rk-9";
    let final_host = FixtureServer::spawn(200, b"small body", None);
    let redirecting_host =
        FixtureServer::spawn(302, b"", Some(final_host.url("/final")));
    let transport = HttpFileTransport::new().expect("transport must build");
    let fetched = transport
        .fetch(&FetchRequest {
            url: redirecting_host.url("/start"),
            token: "tok".to_string(),
            range_start: None,
            if_range: None,
            resource_key_header: Some(RESOURCE_KEY.to_string()),
        })
        .await
        .expect("the redirect chain must be followed");
    assert_eq!(fetched.status, 200);
    assert_eq!(
        redirecting_host.resource_key().as_deref(),
        Some(RESOURCE_KEY),
        "the start origin gets the resource-key header"
    );
    assert_eq!(
        final_host.resource_key(),
        None,
        "a foreign redirect origin must never receive the resource-key header"
    );

    let same_origin = FixtureServer::spawn(200, b"ok", None);
    let fetched = transport
        .fetch(&FetchRequest {
            url: same_origin.url("/start"),
            token: "tok".to_string(),
            range_start: None,
            if_range: None,
            resource_key_header: Some(RESOURCE_KEY.to_string()),
        })
        .await
        .expect("same-origin fetch must succeed");
    assert_eq!(fetched.status, 200);
    assert_eq!(
        same_origin.resource_key().as_deref(),
        Some(RESOURCE_KEY),
        "a same-origin request sends the resource-key header"
    );
}

/// A same-origin redirect chain re-applies the resource-key header on the
/// next hop, while a foreign hop still drops it.
#[tokio::test]
async fn same_origin_redirect_keeps_the_resource_key_header() {
    const RESOURCE_KEY: &str = "file-9/rk-9";
    let server = Arc::new(
        tiny_http::Server::http("127.0.0.1:0").expect("fixture server must bind"),
    );
    let port = server
        .server_addr()
        .to_ip()
        .expect("fixture address")
        .port();
    let seen = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
    let worker = {
        let server = Arc::clone(&server);
        let seen = Arc::clone(&seen);
        std::thread::spawn(move || loop {
            let request = match server.recv() {
                Ok(request) => request,
                Err(_) => break,
            };
            let header = request
                .headers()
                .iter()
                .find(|h| {
                    h.field
                        .as_str()
                        .as_str()
                        .eq_ignore_ascii_case("x-goog-drive-resource-keys")
                })
                .map(|h| h.value.as_str().to_string());
            let first = {
                let mut seen = seen.lock().expect("seen lock");
                seen.push(header);
                seen.len() == 1
            };
            let response = if first {
                let mut r = tiny_http::Response::from_data(Vec::new()).with_status_code(302);
                r.add_header(
                    tiny_http::Header::from_bytes(&b"Location"[..], b"/final")
                        .expect("location header"),
                );
                r
            } else {
                tiny_http::Response::from_data(b"final".to_vec()).with_status_code(200)
            };
            let _ = request.respond(response);
        })
    };
    let transport = HttpFileTransport::new().expect("transport must build");
    let fetched = transport
        .fetch(&FetchRequest {
            url: format!("http://127.0.0.1:{port}/start"),
            token: "tok".to_string(),
            range_start: None,
            if_range: None,
            resource_key_header: Some(RESOURCE_KEY.to_string()),
        })
        .await
        .expect("same-origin redirect must be followed");
    assert_eq!(fetched.status, 200);
    let seen = seen.lock().expect("seen lock").clone();
    assert_eq!(
        seen,
        vec![Some(RESOURCE_KEY.to_string()), Some(RESOURCE_KEY.to_string())],
        "both same-origin hops send the resource-key header"
    );
    server.unblock();
    let _ = worker.join();
}

/// F1: a redirect to another origin must be followed WITHOUT the Bearer
/// token. The token belongs to the URL the download started from; handing
/// it to whatever host a 3xx names (here a second port on 127.0.0.1) is
/// exactly the leak this test pins.
#[tokio::test]
async fn a_cross_origin_redirect_is_followed_without_the_bearer_token() {
    const TOKEN: &str = "fake-token-not-a-real-credential";
    let final_host = FixtureServer::spawn(200, b"small body", None);
    let redirecting_host = FixtureServer::spawn(302, b"", Some(final_host.url("/final")));
    let transport = HttpFileTransport::new().expect("transport must build");
    let fetched = transport
        .fetch(&FetchRequest {
            url: redirecting_host.url("/start"),
            token: TOKEN.to_string(),
            range_start: None,
            if_range: None,
            resource_key_header: None,
        })
        .await
        .expect("the redirect chain must be followed");
    assert_eq!(fetched.status, 200, "the last hop's status is the result");
    assert_eq!(
        final_host.authorization(),
        None,
        "the start origin's bearer token must never reach a redirect target"
    );
    assert_eq!(
        redirecting_host.authorization(),
        Some(format!("Bearer {TOKEN}")),
        "the origin the URL was given for still gets its token"
    );
}

/// The credential policy must not cost the normal path its auth: a
/// same-origin request (no redirect) still sends the Bearer token.
#[tokio::test]
async fn a_same_origin_request_keeps_the_bearer_token() {
    const TOKEN: &str = "fake-token-not-a-real-credential";
    let host = FixtureServer::spawn(200, b"small body", None);
    let transport = HttpFileTransport::new().expect("transport must build");
    let fetched = transport
        .fetch(&FetchRequest {
            url: host.url("/file"),
            token: TOKEN.to_string(),
            range_start: None,
            if_range: None,
            resource_key_header: None,
        })
        .await
        .expect("a 200 must succeed");
    assert_eq!(fetched.status, 200);
    assert_eq!(
        host.authorization(),
        Some(format!("Bearer {TOKEN}")),
        "a same-origin request must keep the bearer token"
    );
}

/// F8: a peer that accepts the TCP connection but never writes the status
/// line or headers must not wedge the fetch. Without a header deadline the
/// future never resolves (`cancel_file_download` only sets a flag the loop
/// re-reads *after* the response arrives), so the outer budget below is
/// what fails: "the fetch future must be bounded".
#[tokio::test]
async fn a_silent_header_phase_returns_idle_timeout() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")
        .expect("the silent fixture must bind a local port");
    let port = listener
        .local_addr()
        .expect("the silent fixture needs a local address")
        .port();
    // Accepts, then says nothing for long enough that only the transport's
    // own deadline can end the wait. Detached on purpose: joining it would
    // make this test slower than the deadline it pins.
    let _silent = std::thread::spawn(move || {
        if let Ok((socket, _)) = listener.accept() {
            std::thread::sleep(Duration::from_secs(3));
            // Held until the sleep ends: the socket stays open, so the
            // client keeps waiting on a peer that is alive but mute.
            drop(socket);
        }
    });

    let transport = HttpFileTransport::with_header_timeout(Duration::from_millis(100))
        .expect("transport must build");
    let fetched = tokio::time::timeout(
        Duration::from_secs(2),
        transport.fetch(&FetchRequest {
            url: format!("http://127.0.0.1:{port}/silent"),
            token: "fake-token-not-a-real-credential".to_string(),
            range_start: None,
            if_range: None,
            resource_key_header: None,
        }),
    )
    .await
    .expect("the fetch future must be bounded: a silent header phase wedged it");

    match fetched {
        Err(FileDownloadError::IdleTimeout) => {}
        Ok(fetched) => panic!(
            "a silent header phase must fail, got status {}",
            fetched.status
        ),
        Err(other) => {
            panic!("a silent header phase must be the retryable idle timeout, got {other:?}")
        }
    }
}

/// The new header deadline must not disturb the normal path: an immediate
/// 200 still completes under the default budget.
#[tokio::test]
async fn a_fast_response_still_succeeds_under_the_default_header_timeout() {
    let host = FixtureServer::spawn(200, b"small body", None);
    let transport = HttpFileTransport::new().expect("transport must build");
    assert_eq!(
        transport.header_timeout, HEADER_TIMEOUT,
        "the production transport must use the module default"
    );
    let fetched = tokio::time::timeout(
        Duration::from_secs(2),
        transport.fetch(&FetchRequest {
            url: host.url("/file"),
            token: "fake-token-not-a-real-credential".to_string(),
            range_start: None,
            if_range: None,
            resource_key_header: None,
        }),
    )
    .await
    .expect("an immediate header phase must not hit the deadline")
    .expect("a 200 must succeed");
    assert_eq!(fetched.status, 200);
}
