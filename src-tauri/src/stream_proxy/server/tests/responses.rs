use super::*;

/// R04-4: 405 carries `Allow`; synthesized bodies carry `Content-Type`.
#[tokio::test(flavor = "multi_thread")]
async fn method_not_allowed_carries_allow_and_synthesized_bodies_carry_content_type() {
    // No fixture needed: both paths answer before the upstream is touched.
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, _events) = start_proxy("http://127.0.0.1:1".to_string(), tokens, IDLE_TIMEOUT, IDLE_TIMEOUT).await;
    let client = reqwest::Client::new();

    let post = client
        .post(format!(
            "http://127.0.0.1:{port}/stream/{TEST_CAPABILITY}/whatever"
        ))
        .send()
        .await
        .expect("POST must get a response");
    assert_eq!(post.status(), 405);
    assert_eq!(post.headers().get("allow").expect("405 must carry Allow"), "GET");
    assert_eq!(
        post.headers().get("content-type").expect("405 body must be typed"),
        "text/plain; charset=utf-8"
    );

    let missing = client
        .get(format!("http://127.0.0.1:{port}/not-stream"))
        .send()
        .await
        .expect("unknown path must get a response");
    assert_eq!(missing.status(), 404);
    assert_eq!(
        missing.headers().get("content-type").expect("404 body must be typed"),
        "text/plain; charset=utf-8"
    );
}

/// F4: the random path capability is the ONLY thing that authorizes a stream
/// request. A request that carries the wrong capability must be refused with
/// 404 BEFORE the upstream is touched — knowing the port (which is logged) and
/// the Drive file id is no longer enough for another local process to read the
/// owner's files with the owner's credentials.
#[tokio::test(flavor = "multi_thread")]
async fn wrong_capability_is_refused_without_touching_upstream() {
    let (upstream_port, recorded) =
        spawn_fixture(vec![respond(200, vec![], b"must-not-be-served")]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = reqwest::Client::new()
        .get(format!(
            "http://127.0.0.1:{port}/stream/wrong-capability/valid-file-id"
        ))
        .send()
        .await
        .expect("a wrong capability must still get a response");

    assert_eq!(
        response.status(),
        404,
        "a wrong capability is an unknown path, not a file request"
    );
    assert_eq!(
        recorded.lock().unwrap().len(),
        0,
        "the upstream must never be contacted for an unknown path"
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "a refused path is not a file failure, so it emits no error event"
    );
}
