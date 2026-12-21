use super::*;

// --- F6: a token-refresh failure must never reach the response body ---------
//
// `auth::refresh_google_token` formats `oauth2` 5.0.0's `RequestTokenError`
// with `{:?}`; its `Parse` variant Debug-prints the raw token-endpoint body as
// a decimal byte array (audit V1, CONFIRMED). That error string therefore can
// carry `access_token`/`refresh_token`. `handle_request` logs the message and
// `message_response` writes it as the 502 body, so the error itself must never
// be interpolated into either.

/// Fake credential marker used to prove the body is clean. Not a real
/// credential, and never shaped like one.
const REFRESH_LEAK_MARKER: &str = "fake-secret-marker-not-a-real-credential";
/// The marker as `RequestTokenError::Parse`'s byte array would print it
/// (`{"access_token":"fake-secret-marker"}`), i.e. the decimal form a
/// whole-string echo would leak.
const REFRESH_LEAK_BYTES: &str =
    "[123, 34, 97, 99, 99, 101, 115, 115, 95, 116, 111, 107, 101, 110, 34, 58, 34, 102, 97, 107, \
     101, 45, 115, 101, 99, 114, 101, 116, 45, 109, 97, 114, 107, 101, 114, 34, 125]";
/// Shaped like the confirmed leak: the path error names the field and the
/// `Parse` variant carries the token-endpoint body as decimal bytes.
const REFRESH_LEAK_ERROR: &str = "Failed to refresh token: Parse(Error(\
     \"fake-secret-marker-not-a-real-credential\"), \
     [123, 34, 97, 99, 99, 101, 115, 115, 95, 116, 111, 107, 101, 110, 34, 58, 34, 102, 97, 107, \
     101, 45, 115, 101, 99, 114, 101, 116, 45, 109, 97, 114, 107, 101, 114, 34, 125])";

/// Token source whose mint always fails with `REFRESH_LEAK_ERROR`; `current`
/// controls whether the request starts cold (`None`) or hits the once-only
/// 401 refresh (`Some(stale-token-a)`).
struct FailingTokens {
    current: Option<String>,
    refresh_calls: AtomicUsize,
}

impl FailingTokens {
    fn cold() -> Arc<Self> {
        Arc::new(Self {
            current: None,
            refresh_calls: AtomicUsize::new(0),
        })
    }

    fn with_stale_token(token: &str) -> Arc<Self> {
        Arc::new(Self {
            current: Some(token.to_string()),
            refresh_calls: AtomicUsize::new(0),
        })
    }
}

impl TokenSource for FailingTokens {
    fn current(&self) -> Option<String> {
        self.current.clone()
    }

    fn refresh(
        self: Arc<Self>,
        _force: bool,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        self.refresh_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { Err(REFRESH_LEAK_ERROR.to_string()) })
    }
}

/// F6: a cold-start refresh failure answers 502 with a fixed message — never
/// the `oauth2` error (which may carry the token-endpoint body) and never the
/// marker.
#[tokio::test(flavor = "multi_thread")]
async fn cold_start_refresh_failure_never_echoes_the_refresh_error() {
    // No upstream fixture: the request fails before any fetch is attempted.
    let tokens = FailingTokens::cold();
    let (port, events) = start_proxy_with(
        "http://127.0.0.1:1".to_string(),
        Arc::clone(&tokens) as Arc<dyn TokenSource>,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "cold-file", None).await;

    assert_eq!(response.status(), 502);
    let body = response.text().await.unwrap();
    assert!(
        !body.contains(REFRESH_LEAK_MARKER),
        "502 body must not echo the refresh error, got: {body}"
    );
    assert!(
        !body.contains(REFRESH_LEAK_BYTES),
        "502 body must not echo the raw token-endpoint bytes, got: {body}"
    );
    assert!(
        body.contains("token refresh failed"),
        "the fixed message must survive, got: {body}"
    );
    assert_eq!(
        tokens.refresh_calls.load(Ordering::SeqCst),
        1,
        "one cold mint attempt"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec![("cold-file".to_string(), 502u16)]
    );
}

/// F6: the classifier only ever returns one of its fixed labels — a leak-shaped
/// error yields the generic label, so no part of the original string (marker,
/// digits, URL) can be surfaced.
#[test]
fn refresh_failure_reason_never_echoes_the_error() {
    let labels = [
        refresh_failure_reason(REFRESH_LEAK_ERROR),
        refresh_failure_reason("not signed in: no refresh token stored"),
        refresh_failure_reason("token refresh timed out after 12s"),
        refresh_failure_reason("token vault read timed out after 5s"),
        refresh_failure_reason("reading the refresh token from the OS vault failed: boom"),
        refresh_failure_reason("something unexpected"),
    ];
    assert_eq!(labels[0], "token endpoint rejected the refresh");
    assert_eq!(labels[1], "not signed in");
    assert_eq!(labels[2], "token endpoint timed out");
    assert_eq!(labels[3], "credential vault unavailable");
    assert_eq!(labels[4], "credential vault unavailable");
    assert_eq!(labels[5], "token endpoint rejected the refresh");
    for label in labels {
        assert!(!label.contains(REFRESH_LEAK_MARKER));
        assert!(
            !label.chars().any(|c| c.is_ascii_digit()),
            "a classification label must not carry a digit run, got: {label}"
        );
    }
}

/// F6: the once-only refresh after an upstream 401 fails the same way: 502
/// with a fixed message, no marker, no byte array. The 401 itself is not
/// retried (no second upstream request without a refreshed token).
#[tokio::test(flavor = "multi_thread")]
async fn refresh_failure_after_upstream_401_never_echoes_the_refresh_error() {
    let (upstream_port, recorded) = spawn_fixture(vec![respond(401, vec![], b"unauthorized")]);
    let tokens = FailingTokens::with_stale_token("stale-token-a");
    let (port, events) = start_proxy_with(
        format!("http://127.0.0.1:{upstream_port}"),
        Arc::clone(&tokens) as Arc<dyn TokenSource>,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "stale-file", None).await;

    assert_eq!(response.status(), 502);
    let body = response.text().await.unwrap();
    assert!(
        !body.contains(REFRESH_LEAK_MARKER),
        "502 body must not echo the refresh error, got: {body}"
    );
    assert!(
        !body.contains(REFRESH_LEAK_BYTES),
        "502 body must not echo the raw token-endpoint bytes, got: {body}"
    );
    assert!(
        body.contains("token refresh failed after upstream 401"),
        "the fixed 401-retry message must survive, got: {body}"
    );
    assert_eq!(
        recorded.lock().unwrap().len(),
        1,
        "a 401 is not retried: the refresh fails before a second upstream request"
    );
    assert_eq!(
        tokens.refresh_calls.load(Ordering::SeqCst),
        1,
        "exactly one forced refresh"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec![("stale-file".to_string(), 502u16)]
    );
}
