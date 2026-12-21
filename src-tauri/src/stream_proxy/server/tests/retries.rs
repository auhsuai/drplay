use super::*;

/// R04-1: a retryable upstream status must be re-requested (same Range and
/// token) instead of being passed through on the first hit; the final
/// success emits no error event.
#[tokio::test(flavor = "multi_thread")]
async fn retries_retryable_status_then_passes_through_success() {
    let (upstream_port, recorded) = spawn_fixture(vec![
        respond(503, vec![], b"busy"),
        respond(200, vec![], b"recovered"),
    ]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "retry-me", Some("bytes=0-99")).await;

    assert_eq!(response.status(), 200, "503 must be retried, not passed through");
    assert_eq!(response.bytes().await.unwrap(), b"recovered".as_slice());
    let recorded = recorded.lock().unwrap();
    assert_eq!(recorded.len(), 2, "expected initial attempt + one retry");
    for request in recorded.iter() {
        assert_eq!(request.authorization.as_deref(), Some("Bearer stale-token-a"));
        assert_eq!(request.range.as_deref(), Some("bytes=0-99"));
    }
    assert!(
        events.lock().unwrap().is_empty(),
        "a retried request that ends 200 must not emit an error event"
    );
}

/// R04-1: repeated 429 stops after exactly two retries (3 requests total)
/// and passes the last response through; the sink sees that status once.
#[tokio::test(flavor = "multi_thread")]
async fn stops_after_two_retries_on_repeated_429() {
    let (upstream_port, recorded) = spawn_fixture(vec![
        respond(429, vec![], b"slow-down"),
        respond(429, vec![], b"slow-down"),
        respond(429, vec![], b"slow-down"),
        respond(200, vec![], b"must-not-be-reached"),
    ]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "rate-limited", None).await;

    assert_eq!(response.status(), 429);
    assert_eq!(response.bytes().await.unwrap(), b"slow-down".as_slice());
    assert_eq!(recorded.lock().unwrap().len(), 3, "initial attempt + exactly two retries");
    assert_eq!(
        *events.lock().unwrap(),
        vec![("rate-limited".to_string(), 429u16)],
        "the sink fires once, with the final status"
    );
}

/// R04-1: 403 is not retryable (needs a body peek / permanent denial).
#[tokio::test(flavor = "multi_thread")]
async fn does_not_retry_403_and_emits_passthrough_event() {
    let (upstream_port, recorded) = spawn_fixture(vec![
        respond(403, vec![], b"forbidden"),
        respond(200, vec![], b"must-not-be-reached"),
    ]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "forbidden-file", None).await;

    assert_eq!(response.status(), 403);
    assert_eq!(response.bytes().await.unwrap(), b"forbidden".as_slice());
    assert_eq!(recorded.lock().unwrap().len(), 1, "4xx other than 429 must not be retried");
    assert_eq!(*events.lock().unwrap(), vec![("forbidden-file".to_string(), 403u16)]);
}

/// R04-2: the passthrough 503 group reaches the sink exactly once.
#[tokio::test(flavor = "multi_thread")]
async fn passes_through_503_after_exhausted_retries_with_single_event() {
    let (upstream_port, recorded) = spawn_fixture(vec![respond(503, vec![], b"still-down")]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "down-file", None).await;

    assert_eq!(response.status(), 503);
    assert_eq!(response.bytes().await.unwrap(), b"still-down".as_slice());
    assert_eq!(recorded.lock().unwrap().len(), 3, "503 is retried twice, then passed through");
    assert_eq!(
        *events.lock().unwrap(),
        vec![("down-file".to_string(), 503u16)],
        "exactly one event for the whole group"
    );
}
