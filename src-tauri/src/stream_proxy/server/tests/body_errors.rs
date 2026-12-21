use super::*;

/// R04-2: an idle-aborted body (headers already sent) reports the
/// synthesized 499 status exactly once.
#[tokio::test(flavor = "multi_thread")]
async fn idle_abort_emits_single_499_event() {
    const STALLED_FIRST_BYTES: usize = 2048;
    const STALLED_TOTAL_LENGTH: usize = 4096;
    let short_idle = Duration::from_millis(200);
    let (upstream_port, _recorded) = spawn_fixture(vec![respond_stalling(
        206,
        &[0u8; STALLED_FIRST_BYTES],
        STALLED_TOTAL_LENGTH,
        Duration::from_secs(10),
    )]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        IDLE_TIMEOUT,
        short_idle,
    )
    .await;

    let response = reqwest::Client::new()
        .get(format!(
            "http://127.0.0.1:{port}/stream/{TEST_CAPABILITY}/idle-file"
        ))
        .header(reqwest::header::RANGE, "bytes=0-4095")
        .send()
        .await
        .expect("stalled request must get a response");
    assert_eq!(response.status(), 206);
    let body = tokio::time::timeout(short_idle + Duration::from_secs(2), response.bytes())
        .await
        .expect("client read must terminate after the body idle deadline");
    assert!(body.is_err(), "aborted body must surface as a read error");
    assert_eq!(
        *events.lock().unwrap(),
        vec![("idle-file".to_string(), 499u16)],
        "exactly one idle-abort event, status 499 (IDLE_ABORT_STATUS)"
    );
}

/// R04a F1: a body error mid-stream (not an idle stall) must reach the
/// sink exactly once with 502 — the documented contract covers every
/// failed file request, and the client must still see the body abort.
#[tokio::test(flavor = "multi_thread")]
async fn body_error_mid_stream_emits_single_502_event() {
    const FIRST_BYTES: usize = 512;
    const DECLARED_LENGTH: usize = 4096;
    let upstream_port = spawn_truncating_fixture(DECLARED_LENGTH, &[0u8; FIRST_BYTES]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "truncated-file", None).await;
    assert_eq!(response.status(), 200, "the upstream head was already mirrored");
    let body = tokio::time::timeout(CLIENT_TIMEOUT, response.bytes())
        .await
        .expect("client read must terminate after the upstream truncation");
    assert!(body.is_err(), "a truncated body must surface as a read error");
    assert_eq!(
        *events.lock().unwrap(),
        vec![("truncated-file".to_string(), 502u16)],
        "exactly one 502 event for the mid-stream body error"
    );
}
