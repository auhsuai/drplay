use super::super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// R04-5/R04-6/R04-7: a `DriveTokenSource` wired to stubs instead of the
/// OS keyring and the token endpoint, so the refresh paths run
/// deterministically inside a test. Returns the number of mint calls.
fn stub_source(
    refresh_timeout: Duration,
    mint_delay: Duration,
) -> (Arc<DriveTokenSource>, Arc<AtomicUsize>) {
    let vault_read: VaultRead = Arc::new(|| Ok(Some("stub-refresh-token".to_string())));
    stub_source_with_vault(refresh_timeout, VAULT_CALL_TIMEOUT, mint_delay, vault_read)
}

/// `stub_source` with the vault read and its deadline injected.
fn stub_source_with_vault(
    refresh_timeout: Duration,
    vault_read_timeout: Duration,
    mint_delay: Duration,
    vault_read: VaultRead,
) -> (Arc<DriveTokenSource>, Arc<AtomicUsize>) {
    let calls = Arc::new(AtomicUsize::new(0));
    let minted = Arc::clone(&calls);
    let mint: MintFn = Arc::new(move |_refresh_token: String| {
        let call = minted.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            tokio::time::sleep(mint_delay).await;
            Ok(serde_json::json!({ "access_token": format!("fresh-{call}") }))
        })
    });
    let source = Arc::new(DriveTokenSource {
        cached: Mutex::new(None),
        refresh_lock: AsyncMutex::new(()),
        generation: AtomicU64::new(0),
        refresh_timeout,
        vault_read_timeout,
        vault_read: Some(vault_read),
        mint: Some(mint),
    });
    (source, calls)
}

/// A vault read that stalls far past the (shrunk) deadline: simulates a
/// wedged Windows Credential Manager. The sleep runs on a blocking thread
/// exactly like the real vault read, and stays short so runtime teardown
/// does not wait long for it.
fn stalled_vault_read() -> VaultRead {
    Arc::new(|| {
        std::thread::sleep(Duration::from_millis(250));
        Ok(Some("stub-refresh-token".to_string()))
    })
}

/// R04-8: a vault read that outlives `vault_read_timeout` must fail the
/// refresh within the deadline and free the lock for the next caller.
#[tokio::test(flavor = "multi_thread")]
async fn vault_read_times_out_and_releases_the_lock() {
    /// Wide bound so a regression to an unbounded vault read fails this
    /// test instead of hanging it.
    const GUARD: Duration = Duration::from_secs(2);
    let (source, _calls) = stub_source_with_vault(
        Duration::from_secs(5),
        Duration::from_millis(50),
        Duration::ZERO,
        stalled_vault_read(),
    );
    let started = Instant::now();

    let first = tokio::time::timeout(GUARD, Arc::clone(&source).refresh(true))
        .await
        .expect("refresh must return at the vault-read deadline (unbounded read -> this guard fired)");
    let error = first.expect_err("a stalled vault read must fail the refresh");
    assert!(error.contains("timed out"), "the error must name the timeout, got: {error}");

    // The lock must be free again: the next caller reaches its own
    // deadline promptly instead of queueing behind the stalled read.
    let second = tokio::time::timeout(GUARD, Arc::clone(&source).refresh(true))
        .await
        .expect("the refresh lock must be released after the timeout");
    let error = second.expect_err("the second caller must fail at the deadline too");
    assert!(error.contains("timed out"), "the second caller must reach the vault deadline, got: {error}");
    assert!(
        started.elapsed() < GUARD,
        "both callers must return at the deadline, took {:?}",
        started.elapsed()
    );
}

/// R04-7: a token endpoint that outlives `refresh_timeout` must end the
/// refresh with a timeout error and free the lock for the next caller.
#[tokio::test(flavor = "multi_thread")]
async fn refresh_times_out_and_releases_the_lock() {
    let (source, calls) = stub_source(Duration::from_millis(100), Duration::from_secs(1));
    let started = Instant::now();

    let first = Arc::clone(&source).refresh(true).await;
    assert!(first.is_err(), "a hung mint must time out, got: {first:?}");
    assert!(first.unwrap_err().contains("timed out"), "the error must name the timeout");

    // The lock must be free again: the next caller hits its own timeout
    // promptly instead of queueing behind the first (hung) mint.
    let second = Arc::clone(&source).refresh(true).await;
    assert!(second.is_err(), "the second caller must fail fast too");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "both callers must return at the deadline, took {:?}",
        started.elapsed()
    );
    assert_eq!(calls.load(Ordering::SeqCst), 2, "each timed-out call is a fresh attempt");
    assert!(source.current().is_none(), "a timed-out mint must not populate the cache");
}

/// R04-6: two callers whose 401s both predate the first mint completing
/// share one token-endpoint call; the second reuses the minted token.
#[tokio::test(flavor = "multi_thread")]
async fn concurrent_401_refresh_mints_once_and_shares_the_token() {
    let (source, calls) = stub_source(Duration::from_secs(5), Duration::from_millis(200));

    let (first, second) = tokio::join!(
        Arc::clone(&source).refresh(true),
        Arc::clone(&source).refresh(true),
    );

    assert_eq!(first.expect("first refresh must succeed"), "fresh-0");
    assert_eq!(second.expect("second refresh must reuse the fresh token"), "fresh-0");
    assert_eq!(calls.load(Ordering::SeqCst), 1, "the stampede must collapse to one mint");
}

/// F12: `clear_cached` (used by `stream_proxy_clear_token` on logout) must
/// drop the cached token, so the next `refresh(false)` mints a NEW one instead
/// of serving the pre-logout token for the rest of its lifetime.
#[tokio::test(flavor = "multi_thread")]
async fn clear_cached_drops_the_token_so_the_next_refresh_mints() {
    let (source, calls) = stub_source(Duration::from_secs(5), Duration::ZERO);

    let first = Arc::clone(&source).refresh(false).await.expect("first mint");
    assert_eq!(first, "fresh-0");
    assert_eq!(source.current().as_deref(), Some("fresh-0"));
    assert_eq!(calls.load(Ordering::SeqCst), 1, "the first refresh mints once");

    source.clear_cached();

    assert_eq!(
        source.current(),
        None,
        "clear_cached must drop the cached token (it kept serving it before the fix)"
    );
    let mints_before = calls.load(Ordering::SeqCst);

    let second = Arc::clone(&source).refresh(false).await.expect("second mint");
    assert_eq!(second, "fresh-1");
    assert!(
        calls.load(Ordering::SeqCst) > mints_before,
        "the next refresh after clear_cached must mint a fresh token, not reuse the dropped one"
    );
    assert_eq!(source.current().as_deref(), Some("fresh-1"));
}

/// R04-6 guard: a 401 observed AFTER a completed mint is a real second
/// rejection; the next `force=true` refresh must mint again.
#[tokio::test(flavor = "multi_thread")]
async fn sequential_401_after_a_completed_mint_mints_again() {
    let (source, calls) = stub_source(Duration::from_secs(5), Duration::from_millis(10));

    let first = Arc::clone(&source).refresh(true).await.expect("first mint");
    let second = Arc::clone(&source).refresh(true).await.expect("second mint");

    assert_eq!(first, "fresh-0");
    assert_eq!(second, "fresh-1");
    assert_eq!(calls.load(Ordering::SeqCst), 2, "a later 401 must mint again");
}
