use std::time::Instant;

use super::super::super::upstream::{parse_retry_after, retry_delay};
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

/// F4: production backoff is 1s then 2s with bounded ±20% jitter.
#[test]
fn retry_backoff_is_one_then_two_seconds_with_bounded_jitter() {
    let policy = RetryPolicy::default();
    assert_eq!(policy.backoffs, [Duration::from_secs(1), Duration::from_secs(2)]);
    assert_eq!(retry_delay(policy, 0, 503, None, 0), Duration::from_millis(800));
    assert_eq!(retry_delay(policy, 0, 503, None, 500), Duration::from_millis(1000));
    assert_eq!(retry_delay(policy, 0, 503, None, 1000), Duration::from_millis(1200));
    assert_eq!(retry_delay(policy, 1, 503, None, 0), Duration::from_millis(1600));
    assert_eq!(retry_delay(policy, 1, 503, None, 500), Duration::from_millis(2000));
    assert_eq!(retry_delay(policy, 1, 503, None, 1000), Duration::from_millis(2400));
}

/// F4: a numeric Retry-After is honored for 429/503 and capped at 5s.
#[test]
fn retry_after_is_honored_for_429_and_503_and_capped_at_five_seconds() {
    let policy = RetryPolicy::default();
    assert_eq!(
        retry_delay(policy, 0, 429, Some(Duration::from_secs(3)), 0),
        Duration::from_secs(3)
    );
    assert_eq!(
        retry_delay(policy, 0, 503, Some(Duration::from_secs(2)), 1000),
        Duration::from_secs(2)
    );
    assert_eq!(
        retry_delay(policy, 0, 429, Some(Duration::from_secs(60)), 0),
        Duration::from_secs(5),
        "Retry-After must be capped at 5s"
    );
    assert_eq!(
        retry_delay(policy, 1, 503, Some(Duration::from_secs(30)), 0),
        Duration::from_secs(5)
    );
    assert_eq!(
        retry_delay(policy, 1, 429, Some(Duration::from_secs(1)), 500),
        Duration::from_secs(1),
        "a present Retry-After wins over the base backoff"
    );
}

/// F4: Retry-After is ignored for other statuses and non-numeric headers.
#[test]
fn retry_after_ignored_for_other_statuses_and_non_numeric_headers() {
    let policy = RetryPolicy::default();
    assert_eq!(
        retry_delay(policy, 0, 500, Some(Duration::from_secs(3)), 500),
        Duration::from_secs(1),
        "only 429/503 may steer the delay from Retry-After"
    );
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::RETRY_AFTER,
        reqwest::header::HeaderValue::from_static("7"),
    );
    assert_eq!(parse_retry_after(&headers), Some(Duration::from_secs(7)));
    headers.insert(
        reqwest::header::RETRY_AFTER,
        reqwest::header::HeaderValue::from_static("Wed, 21 Oct 2026 07:28:00 GMT"),
    );
    assert_eq!(parse_retry_after(&headers), None);
    headers.insert(
        reqwest::header::RETRY_AFTER,
        reqwest::header::HeaderValue::from_static("-1"),
    );
    assert_eq!(parse_retry_after(&headers), None);
    headers.remove(reqwest::header::RETRY_AFTER);
    assert_eq!(parse_retry_after(&headers), None);
}

/// F4: 429 then 200 waits for the (test-capped) Retry-After, not the shorter
/// base backoff, and the cap keeps the wait bounded.
#[tokio::test(flavor = "multi_thread")]
async fn retries_429_then_200_honors_capped_retry_after_header() {
    let (upstream_port, recorded) = spawn_fixture(vec![
        respond(429, vec![("Retry-After", "1".to_string())], b"slow-down"),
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

    let started = Instant::now();
    let response = get(port, "quota-limited", None).await;
    let elapsed = started.elapsed();

    assert_eq!(response.status(), 200);
    assert_eq!(response.bytes().await.unwrap(), b"recovered".as_slice());
    assert_eq!(recorded.lock().unwrap().len(), 2, "initial 429 + one retry");
    assert!(
        elapsed >= Duration::from_millis(120),
        "Retry-After: 1 must wait the test-capped 150ms (backoff would be ~40ms), got {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_millis(800),
        "Retry-After must be capped at the policy ceiling (150ms), got {elapsed:?}"
    );
    assert!(events.lock().unwrap().is_empty(), "a retried 429 that ends 200 emits no error");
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
