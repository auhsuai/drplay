use super::*;

/// F10: the file-id guard enforces the documented `{1,128}` bound, not just
/// the charset, so a local caller cannot make the proxy build (and send) an
/// arbitrarily long upstream path.
#[test]
fn file_id_length_is_bounded_to_the_documented_maximum() {
    assert!(is_valid_file_id("a"));
    assert!(is_valid_file_id(&"a".repeat(128)));
    assert!(!is_valid_file_id(&"a".repeat(129)));
    assert!(!is_valid_file_id(""));
    assert!(!is_valid_file_id("bad/id"));
}

/// F10 (HTTP level): an over-long file id is refused with the unchanged
/// 400 `invalid file id` response before the upstream is contacted.
#[tokio::test(flavor = "multi_thread")]
async fn over_long_file_id_is_refused_without_touching_upstream() {
    let (upstream_port, recorded) = spawn_fixture(vec![respond(200, vec![], b"must-not-be-served")]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, _events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, &"a".repeat(129), None).await;

    assert_eq!(response.status(), 400);
    assert_eq!(
        response.text().await.unwrap(),
        "invalid file id",
        "the 400 path and its body must stay unchanged"
    );
    assert_eq!(
        recorded.lock().unwrap().len(),
        0,
        "an invalid file id must never reach the upstream"
    );
}
