use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::{Barrier, Notify};

use super::file_ref::{
    FileRefError, FileRefFetcher, FileRefKey, FileRefResolveError, FileRefResolver, FileReference,
};
use super::transport::{BoxFut, UploadError};

struct FakeFetcherState {
    responses: VecDeque<Result<FileReference, FileRefError>>,
    calls: Vec<FileRefKey>,
    blocked_calls_remaining: usize,
}

#[derive(Clone)]
struct FakeFetcher {
    state: Arc<Mutex<FakeFetcherState>>,
    started: Arc<Notify>,
    release: Arc<Notify>,
}

impl FakeFetcher {
    fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(FakeFetcherState {
                responses: VecDeque::new(),
                calls: Vec::new(),
                blocked_calls_remaining: 0,
            })),
            started: Arc::new(Notify::new()),
            release: Arc::new(Notify::new()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, FakeFetcherState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn push_response(&self, response: Result<FileReference, FileRefError>) {
        self.lock().responses.push_back(response);
    }

    fn block_next_fetch(&self) {
        self.lock().blocked_calls_remaining += 1;
    }

    async fn wait_started(&self) {
        self.started.notified().await;
    }

    fn release_fetch(&self) {
        self.release.notify_one();
    }

    fn calls(&self) -> Vec<FileRefKey> {
        self.lock().calls.clone()
    }
}

impl FileRefFetcher for FakeFetcher {
    fn fetch_document<'a>(
        &'a self,
        key: FileRefKey,
    ) -> BoxFut<'a, Result<FileReference, FileRefError>> {
        let state = Arc::clone(&self.state);
        let started = Arc::clone(&self.started);
        let release = Arc::clone(&self.release);
        Box::pin(async move {
            let (response, should_block) = {
                let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
                st.calls.push(key);
                let response = st
                    .responses
                    .pop_front()
                    .unwrap_or(Err(FileRefError::NotFound));
                let block = st.blocked_calls_remaining > 0;
                if block {
                    st.blocked_calls_remaining -= 1;
                }
                (response, block)
            };
            if should_block {
                started.notify_one();
                release.notified().await;
            }
            response
        })
    }
}

fn file_ref(document_id: i64, bytes: &[u8], dc_id: i32) -> FileReference {
    FileReference {
        document_id,
        access_hash: document_id * 10,
        file_reference: bytes.to_vec(),
        dc_id,
    }
}

#[tokio::test]
async fn file_ref_resolve_caches_and_refresh_is_single_flight() {
    let key = FileRefKey {
        peer_id: 42,
        message_id: 7,
    };
    let v1 = file_ref(1, &[1, 2, 3], 2);
    let v2 = file_ref(2, &[4, 5, 6], 4);

    let fetcher = FakeFetcher::new();
    fetcher.push_response(Ok(v1.clone()));
    fetcher.push_response(Ok(v2.clone()));
    let resolver = Arc::new(FileRefResolver::new(fetcher.clone()));

    assert_eq!(resolver.resolve(key).await.unwrap(), v1);
    assert_eq!(resolver.resolve(key).await.unwrap(), v1);
    assert_eq!(fetcher.calls().len(), 1);

    fetcher.block_next_fetch();
    let r1 = tokio::spawn({
        let resolver = Arc::clone(&resolver);
        async move { resolver.refresh(key).await }
    });
    fetcher.wait_started().await;
    let r2 = tokio::spawn({
        let resolver = Arc::clone(&resolver);
        async move { resolver.refresh(key).await }
    });
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert!(
        !r2.is_finished(),
        "second refresh must join in-flight fetch"
    );
    assert_eq!(fetcher.calls().len(), 2, "prime + single refresh");

    fetcher.release_fetch();
    let (a, b) = tokio::join!(r1, r2);
    assert_eq!(a.unwrap().unwrap(), v2);
    assert_eq!(b.unwrap().unwrap(), v2);
    assert_eq!(fetcher.calls().len(), 2);
    assert_eq!(resolver.resolve(key).await.unwrap(), v2);
    assert_eq!(fetcher.calls().len(), 2);
}

#[tokio::test]
async fn file_ref_refresh_failure_propagates_and_later_call_retries() {
    let key = FileRefKey {
        peer_id: 42,
        message_id: 8,
    };
    let v1 = file_ref(1, &[1], 2);
    let v3 = file_ref(1, &[7, 7], 2);

    let fetcher = FakeFetcher::new();
    fetcher.push_response(Ok(v1.clone()));
    fetcher.push_response(Err(FileRefError::Transport));
    fetcher.push_response(Ok(v3.clone()));
    let resolver = Arc::new(FileRefResolver::new(fetcher.clone()));

    assert_eq!(resolver.resolve(key).await.unwrap(), v1);
    fetcher.block_next_fetch();
    let r1 = tokio::spawn({
        let resolver = Arc::clone(&resolver);
        async move { resolver.refresh(key).await }
    });
    fetcher.wait_started().await;
    let r2 = tokio::spawn({
        let resolver = Arc::clone(&resolver);
        async move { resolver.refresh(key).await }
    });
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(fetcher.calls().len(), 2);
    fetcher.release_fetch();
    let (a, b) = tokio::join!(r1, r2);
    assert_eq!(a.unwrap(), Err(FileRefError::Transport));
    assert_eq!(b.unwrap(), Err(FileRefError::Transport));
    assert_eq!(fetcher.calls().len(), 2);

    // Failure is not cached/poisoned: a later refresh starts a fresh fetch.
    assert_eq!(resolver.refresh(key).await.unwrap(), v3);
    assert_eq!(fetcher.calls().len(), 3);
    assert_eq!(resolver.resolve(key).await.unwrap(), v3);
    assert_eq!(fetcher.calls().len(), 3);
}

#[tokio::test]
async fn file_ref_operation_retries_once_with_fresh_reference() {
    let key = FileRefKey {
        peer_id: 99,
        message_id: 1,
    };
    let stale = file_ref(5, &[1], 2);
    let fresh = file_ref(5, &[9, 9], 4);

    let fetcher = FakeFetcher::new();
    fetcher.push_response(Ok(stale.clone()));
    fetcher.push_response(Ok(fresh.clone()));
    let resolver = FileRefResolver::new(fetcher.clone());
    assert_eq!(resolver.resolve(key).await.unwrap(), stale.clone());

    let seen = Arc::new(Mutex::new(Vec::new()));
    let seen_in_op = Arc::clone(&seen);
    let result = resolver
        .execute_with_refresh(key, move |doc| {
            let seen = Arc::clone(&seen_in_op);
            async move {
                seen.lock().unwrap().push(doc.file_reference.clone());
                if doc.file_reference == vec![1u8] {
                    Err(UploadError::FileReferenceExpired)
                } else {
                    Ok(42u32)
                }
            }
        })
        .await;

    assert_eq!(result, Ok(42));
    assert_eq!(*seen.lock().unwrap(), vec![vec![1u8], vec![9u8, 9u8]]);
    assert_eq!(fetcher.calls().len(), 2, "prime + one refresh");
    assert_eq!(resolver.resolve(key).await.unwrap(), fresh);
    assert_eq!(fetcher.calls().len(), 2);
}

#[tokio::test]
async fn file_ref_concurrent_expired_retries_share_one_refresh() {
    let key = FileRefKey {
        peer_id: 7,
        message_id: 70,
    };
    let stale = file_ref(3, &[1], 2);
    let fresh = file_ref(3, &[4, 5, 6], 4);

    let fetcher = FakeFetcher::new();
    fetcher.push_response(Ok(stale.clone()));
    fetcher.push_response(Ok(fresh.clone()));
    let resolver = Arc::new(FileRefResolver::new(fetcher.clone()));
    assert_eq!(resolver.resolve(key).await.unwrap(), stale.clone());

    fetcher.block_next_fetch();
    let barrier = Arc::new(Barrier::new(2));
    let attempts = Arc::new(Mutex::new(Vec::new()));

    let make_op = {
        move |stale_ref: Vec<u8>, barrier: Arc<Barrier>, attempts: Arc<Mutex<Vec<Vec<u8>>>>| {
            move |doc: FileReference| {
                let barrier = Arc::clone(&barrier);
                let attempts = Arc::clone(&attempts);
                let stale_ref = stale_ref.clone();
                async move {
                    attempts.lock().unwrap().push(doc.file_reference.clone());
                    if doc.file_reference == stale_ref {
                        barrier.wait().await;
                        Err(UploadError::FileReferenceInvalid)
                    } else {
                        Ok(doc.file_reference)
                    }
                }
            }
        }
    };

    let op1 = make_op(
        stale.file_reference.clone(),
        Arc::clone(&barrier),
        Arc::clone(&attempts),
    );
    let r1 = tokio::spawn({
        let resolver = Arc::clone(&resolver);
        async move { resolver.execute_with_refresh(key, op1).await }
    });
    let op2 = make_op(
        stale.file_reference.clone(),
        Arc::clone(&barrier),
        Arc::clone(&attempts),
    );
    let r2 = tokio::spawn({
        let resolver = Arc::clone(&resolver);
        async move { resolver.execute_with_refresh(key, op2).await }
    });

    fetcher.wait_started().await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(fetcher.calls().len(), 2, "prime + one shared refresh");
    assert!(!r1.is_finished());
    assert!(!r2.is_finished());

    fetcher.release_fetch();
    let (a, b) = tokio::join!(r1, r2);
    let fresh_bytes = fresh.file_reference.clone();
    assert_eq!(a.unwrap(), Ok(fresh_bytes.clone()));
    assert_eq!(b.unwrap(), Ok(fresh_bytes.clone()));
    assert_eq!(fetcher.calls().len(), 2);

    let seen = attempts.lock().unwrap().clone();
    assert_eq!(seen.len(), 4);
    assert_eq!(
        seen.iter()
            .filter(|bytes| **bytes == stale.file_reference)
            .count(),
        2
    );
    assert_eq!(
        seen.iter()
            .filter(|bytes| **bytes == fresh.file_reference)
            .count(),
        2
    );
}

#[tokio::test]
async fn file_ref_retry_is_bounded_and_unrelated_errors_do_not_refresh() {
    let key = FileRefKey {
        peer_id: 11,
        message_id: 5,
    };
    let stale = file_ref(6, &[1], 2);
    let fresh = file_ref(6, &[2], 2);

    let fetcher = FakeFetcher::new();
    fetcher.push_response(Ok(stale.clone()));
    fetcher.push_response(Ok(fresh));
    let resolver = FileRefResolver::new(fetcher.clone());
    assert_eq!(resolver.resolve(key).await.unwrap(), stale);

    let op_calls = Arc::new(AtomicUsize::new(0));
    let op_calls_in = Arc::clone(&op_calls);
    let result: Result<(), FileRefResolveError> = resolver
        .execute_with_refresh(key, move |_doc| {
            let calls = Arc::clone(&op_calls_in);
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(UploadError::FileReferenceExpired)
            }
        })
        .await;
    assert_eq!(
        result,
        Err(FileRefResolveError::Upload(
            UploadError::FileReferenceExpired
        ))
    );
    assert_eq!(op_calls.load(Ordering::SeqCst), 2);
    assert_eq!(fetcher.calls().len(), 2, "no loop beyond one refresh");

    let key2 = FileRefKey {
        peer_id: 12,
        message_id: 6,
    };
    let so_far = file_ref(7, &[3], 2);
    let fetcher2 = FakeFetcher::new();
    fetcher2.push_response(Ok(so_far));
    let resolver2 = FileRefResolver::new(fetcher2.clone());
    let op_calls2 = Arc::new(AtomicUsize::new(0));
    let op_calls2_in = Arc::clone(&op_calls2);
    let result2: Result<(), FileRefResolveError> = resolver2
        .execute_with_refresh(key2, move |_doc| {
            let calls = Arc::clone(&op_calls2_in);
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(UploadError::Fatal)
            }
        })
        .await;
    assert_eq!(
        result2,
        Err(FileRefResolveError::Upload(UploadError::Fatal))
    );
    assert_eq!(op_calls2.load(Ordering::SeqCst), 1);
    assert_eq!(
        fetcher2.calls().len(),
        1,
        "unrelated error does not refresh"
    );
}
