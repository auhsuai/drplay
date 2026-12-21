use super::*;

/// Poison the global `IN_FLIGHT` mutex: a thread panics while holding the
/// lock. `join()` returns the panic as `Err` — expected and ignored; the
/// mutex stays poisoned for the rest of the process.
fn poison_in_flight() {
    let _ = std::thread::spawn(|| {
        let _guard = IN_FLIGHT.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        panic!("intentional IN_FLIGHT poison for the poison-recovery tests");
    })
    .join();
}

#[tokio::test]
async fn cover_cache_stores_and_fetches_by_key() {
    let cache: Cache<String, (String, Bytes)> = Cache::builder()
        .max_capacity(1_000)
        .weigher(|_k: &String, v: &(String, Bytes)| v.1.len() as u32)
        .time_to_live(Duration::from_secs(60))
        .build();

    let key = cover_cache_key("abc123", true);
    assert!(cache.get(&key).await.is_none(), "fresh cache must miss");

    let payload = Bytes::from(vec![1u8, 2, 3, 4, 5]);
    cache.insert(key.clone(), ("\"etag\"".to_string(), payload.clone())).await;
    let got = cache.get(&key).await;
    assert!(got.is_some(), "inserted entry must be fetchable");
    assert_eq!(got.unwrap().1, payload);

    // Different thumb/full variant is a separate key.
    assert!(cache.get(&cover_cache_key("abc123", false)).await.is_none());
}

#[tokio::test]
async fn cover_cache_evicts_under_byte_capacity() {
    // Tiny capacity forces eviction once summed weights exceed the cap.
    let cache: Cache<String, (String, Bytes)> = Cache::builder()
        .max_capacity(10) // 10 bytes total
        .weigher(|_k: &String, v: &(String, Bytes)| v.1.len() as u32)
        .build();

    // Insert two 8-byte entries (16 bytes > 10 capacity).
    cache.insert("a".to_string(), ("e".to_string(), Bytes::from(vec![0u8; 8]))).await;
    cache.insert("b".to_string(), ("e".to_string(), Bytes::from(vec![1u8; 8]))).await;

    // Drain maintenance tasks so eviction is applied.
    cache.run_pending_tasks().await;

    // At most one 8-byte entry can remain under a 10-byte cap.
    let a = cache.get(&"a".to_string()).await;
    let b = cache.get(&"b".to_string()).await;
    let present = a.is_some() as u32 + b.is_some() as u32;
    assert!(present <= 1, "byte cap must evict down to <=1 entry, got {}", present);
}

#[tokio::test]
async fn waiters_capped_when_vec_at_cap() {
    const KEY_ID: &str = "cap_test";
    let key = cover_cache_key(KEY_ID, false);
    COVER_CACHE.invalidate(&key).await;
    lock_in_flight().remove(&key);

    // Simulate a leader that is still fetching: a waiter Vec already at
    // the cap, holding live senders so the Vec stays alive.
    lock_in_flight().insert(
        key.clone(),
        (0..MAX_WAITERS_PER_KEY).map(|_| oneshot::channel().0).collect(),
    );

    let task = tokio::spawn(async move {
        handle_cover_get(KEY_ID, false).await
    });

    // Poll: on the old unbounded code the request pushes a (cap+1)-th
    // waiter and blocks forever; on the capped code it self-serves and the
    // Vec is drained without ever exceeding the cap.
    let mut observed = 0usize;
    let mut beyond_cap = false;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let len = lock_in_flight().get(&key).map_or(0, Vec::len);
        observed = observed.max(len);
        if len > MAX_WAITERS_PER_KEY {
            beyond_cap = true;
            break;
        }
        if task.is_finished() {
            break;
        }
    }

    assert!(
        !beyond_cap,
        "waiter Vec for one cache_key grew to {observed}, exceeding cap {MAX_WAITERS_PER_KEY} \
         (unbounded IN_FLIGHT waiters bug)"
    );

    // Cleanup: drop the fake leader's entry so any still-waiting request is
    // woken (its oneshot sender is dropped -> Err -> retry -> self-serve).
    lock_in_flight().remove(&key);
    let finished = tokio::time::timeout(Duration::from_secs(5), task).await;
    assert!(finished.is_ok(), "request must not hang after the leader dies");
}

#[tokio::test]
async fn concurrent_requests_do_not_pile_up_waiters() {
    const KEY_ID: &str = "burst_test";
    let key = cover_cache_key(KEY_ID, false);
    COVER_CACHE.invalidate(&key).await;
    lock_in_flight().remove(&key);

    // Fake in-flight leader: an empty waiter Vec that no real fetch ever
    // resolves, so every request either waits (up to the cap) or self-serves.
    lock_in_flight().insert(key.clone(), Vec::new());

    let handles: Vec<_> = (0..256usize)
        .map(|_| {
            tokio::spawn(async move {
                handle_cover_get(KEY_ID, false).await
            })
        })
        .collect();

    // Wait for the burst to settle (all tasks reach the subscribe step;
    // waiters then either resolve or self-serve) and track the peak count.
    let mut max_len = 0usize;
    let mut last = usize::MAX;
    let mut stable = 0;
    for _ in 0..250 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let len = lock_in_flight().get(&key).map_or(0, Vec::len);
        max_len = max_len.max(len);
        if len == last {
            stable += 1;
        } else {
            stable = 0;
        }
        last = len;
        if stable >= 3 {
            break;
        }
    }

    assert!(
        max_len <= MAX_WAITERS_PER_KEY,
        "concurrent burst piled up {max_len} waiters for one key (cap {MAX_WAITERS_PER_KEY}) \
         — unbounded IN_FLIGHT waiters bug"
    );

    // Drop the fake leader so any still-waiting tasks wake up and finish.
    lock_in_flight().remove(&key);
    for h in handles {
        let _ = tokio::time::timeout(Duration::from_secs(5), h).await;
    }
}

// --- A16: a poisoned IN_FLIGHT must not break cover requests forever ----

/// A panic while `IN_FLIGHT` is locked poisons the mutex; every later
/// request used to panic at the same `unwrap()` until an app restart. With
/// the recovery policy the request must complete normally instead.
#[tokio::test]
async fn poisoned_in_flight_recovers_instead_of_panicking() {
    const KEY_ID: &str = "poison_recovery_test";
    let key = cover_cache_key(KEY_ID, false);
    COVER_CACHE.invalidate(&key).await;
    lock_in_flight().remove(&key);

    poison_in_flight();
    assert!(IN_FLIGHT.lock().is_err(), "fixture: IN_FLIGHT must be poisoned");

    // Pre-fix this panicked with PoisonError at the first IN_FLIGHT lock.
    let first = handle_cover_get(KEY_ID, false).await;
    assert!(first.is_err(), "an uncached id must resolve to an error, not panic: {first:?}");
    assert!(
        !lock_in_flight().contains_key(&key),
        "a completed request must leave no in-flight entry behind"
    );

    // And a second request after the poison must still be served.
    let second = handle_cover_get(KEY_ID, false).await;
    assert!(second.is_err(), "the request after poisoning must still be served: {second:?}");
}

/// The stale-waiter retry branch (rx Err -> re-assert leadership) also
/// locks IN_FLIGHT; it must recover from poisoning the same way.
#[tokio::test]
async fn poisoned_in_flight_stale_waiter_retry_recovers() {
    const KEY_ID: &str = "poison_retry_test";
    let key = cover_cache_key(KEY_ID, false);
    COVER_CACHE.invalidate(&key).await;

    poison_in_flight();
    assert!(IN_FLIGHT.lock().is_err(), "fixture: IN_FLIGHT must be poisoned");

    // Fake leader owns the key with an empty waiter Vec; the request under
    // test subscribes to it and parks.
    lock_in_flight().insert(key.clone(), Vec::new());
    let task = tokio::spawn(async move { handle_cover_get(KEY_ID, false).await });

    let mut queued = false;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if lock_in_flight().get(&key).is_some_and(|waiters| waiters.len() == 1) {
            queued = true;
            break;
        }
        if task.is_finished() {
            break;
        }
    }
    assert!(queued, "fixture: the request must queue as a waiter of the fake leader");

    // Drop the fake leader: the parked request wakes with a channel error
    // and takes the IN_FLIGHT_RETRY branch (the third poison-sensitive lock
    // site) before self-serving.
    lock_in_flight().remove(&key);
    let result = task.await.expect("the retry branch must not panic on a poisoned mutex");
    assert!(result.is_err(), "the self-served request must resolve to an error: {result:?}");
    assert!(
        !lock_in_flight().contains_key(&key),
        "the retry branch must clean its entry up"
    );
}

/// `InFlightGuard::drop` is the last line of defense for IN_FLIGHT cleanup
/// (panic/cancellation); it must remove its entry even when the mutex is
/// poisoned, or the stale entry + its waiters would block the key forever.
#[test]
fn in_flight_guard_drop_cleans_up_under_poisoned_mutex() {
    let key = cover_cache_key("poison_guard_test", false);
    poison_in_flight();
    assert!(IN_FLIGHT.lock().is_err(), "fixture: IN_FLIGHT must be poisoned");

    lock_in_flight().insert(key.clone(), Vec::new());
    drop(InFlightGuard { cache_key: key.clone() });
    assert!(
        !lock_in_flight().contains_key(&key),
        "Drop must remove its entry even when the mutex is poisoned"
    );
}
