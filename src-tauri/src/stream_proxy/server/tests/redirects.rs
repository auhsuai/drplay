use super::*;

/// R04-3: a hop to another server (different origin — the signed-URL
/// case) must be followed WITHOUT the Authorization header; Range stays.
#[tokio::test(flavor = "multi_thread")]
async fn redirect_hop_to_second_server_drops_authorization() {
    let (second_port, second_recorded) = spawn_fixture(vec![respond(200, vec![], b"signed-hop-ok")]);
    let location = format!("http://127.0.0.1:{second_port}/drive/v3/files/redirected?alt=media");
    let (first_port, first_recorded) = spawn_fixture(vec![respond(302, vec![("Location", location)], b"")]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, _events) = start_proxy(
        format!("http://127.0.0.1:{first_port}"),
        tokens,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "redirect-me", Some("bytes=0-9")).await;

    assert_eq!(response.status(), 200);
    assert_eq!(response.bytes().await.unwrap(), b"signed-hop-ok".as_slice());
    assert_eq!(
        first_recorded.lock().unwrap()[0].authorization.as_deref(),
        Some("Bearer stale-token-a")
    );
    let second = second_recorded.lock().unwrap();
    assert_eq!(second.len(), 1, "the redirect hop must reach the second fixture");
    assert_eq!(second[0].authorization, None, "a hop to another origin must never carry the Bearer token");
    assert_eq!(second[0].range.as_deref(), Some("bytes=0-9"), "Range stays forwarded on the hop");
}

/// D1 (R05 fix-review F1): reqwest's Display appends " for url (...)" to
/// send/body errors — on a redirect hop that URL is a signed
/// googleusercontent URL whose query is credential-like. The redactor must
/// keep origin+path, replace the query with `?<redacted>`, and leave
/// URL-free text untouched.
#[test]
fn redact_urls_strips_query_keeps_origin_and_path() {
    assert_eq!(
        redact_urls("upstream request failed: error sending request for url (https://x.googleusercontent.com/download/abc?Signature=SECRET&Expires=123)".to_string()),
        "upstream request failed: error sending request for url (https://x.googleusercontent.com/download/abc?<redacted>)"
    );
    // Every URL in the message is redacted, both schemes, whitespace-delimited.
    assert_eq!(
        redact_urls("a https://h1/p?x=1 b http://h2/q?y=2 c".to_string()),
        "a https://h1/p?<redacted> b http://h2/q?<redacted> c"
    );
    // No query → untouched; no URL → identity.
    assert_eq!(
        redact_urls("plain https://host/a/b failure".to_string()),
        "plain https://host/a/b failure"
    );
    assert_eq!(redact_urls("no url here".to_string()), "no url here");
}

/// R04-3 (production semantics, plain unit): with an https base the guard
/// refuses every non-https hop and credentials go only to the base origin.
#[test]
fn hop_plan_production_semantics() {
    let base = url::Url::parse("https://www.googleapis.com/drive/v3/files/x?alt=media").unwrap();
    let same_origin = url::Url::parse("https://www.googleapis.com/drive/v3/files/y").unwrap();
    let signed = url::Url::parse("https://storage.googleapis.com/signed-url").unwrap();
    let downgrade = url::Url::parse("http://www.googleapis.com/drive/v3/files/y").unwrap();

    assert_eq!(plan_redirect_hop(&base, &same_origin), Ok(HopPlan::WithCredentials));
    assert_eq!(plan_redirect_hop(&base, &signed), Ok(HopPlan::WithoutCredentials));
    assert!(plan_redirect_hop(&base, &downgrade).is_err(), "https base must refuse plain-http hops");

    // Fixture/dev base (plain http): a redirect within the same host stays
    // followable, but loses credentials as soon as the origin changes; a
    // cross-host plain-http hop is refused.
    let local = url::Url::parse("http://127.0.0.1:5000/drive/v3/files/x").unwrap();
    let other_port = url::Url::parse("http://127.0.0.1:6000/drive/v3/files/y").unwrap();
    let other_host = url::Url::parse("http://localhost:6000/drive/v3/files/y").unwrap();
    assert_eq!(plan_redirect_hop(&local, &other_port), Ok(HopPlan::WithoutCredentials));
    assert!(plan_redirect_hop(&local, &other_host).is_err());
}

/// R04-3: a redirect hop that downgrades to plain http is refused (502)
/// before any request is sent.
#[tokio::test(flavor = "multi_thread")]
async fn refuses_non_https_redirect_hop_with_502() {
    // 127.0.0.2:1 is not where the fixture (or anything) listens: old code
    // would try to connect there; fixed code refuses the URL itself.
    let location = "http://127.0.0.2:1/drive/v3/files/downgrade?alt=media";
    let (upstream_port, _recorded) =
        spawn_fixture(vec![respond(302, vec![("Location", location.to_string())], b"")]);
    let tokens = StubTokens::new("stale-token-a", &[]);
    let (port, events) = start_proxy(
        format!("http://127.0.0.1:{upstream_port}"),
        tokens,
        IDLE_TIMEOUT,
        IDLE_TIMEOUT,
    )
    .await;

    let response = get(port, "downgrade", None).await;

    assert_eq!(response.status(), 502, "a non-https hop must be refused");
    let body = response.text().await.unwrap();
    assert!(body.contains("non-https"), "refusal must name the reason, got: {body}");
    assert_eq!(*events.lock().unwrap(), vec![("downgrade".to_string(), 502u16)]);
}
