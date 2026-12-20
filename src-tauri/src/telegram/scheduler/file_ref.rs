use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::watch;

use super::transport::{BoxFut, UploadError};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileRefKey {
    pub peer_id: i64,
    pub message_id: i32,
}

#[derive(Clone, PartialEq, Eq)]
pub struct FileReference {
    pub document_id: i64,
    pub access_hash: i64,
    pub file_reference: Vec<u8>,
    pub dc_id: i32,
}

impl fmt::Debug for FileReference {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FileReference")
            .field("document_id", &self.document_id)
            .field("access_hash", &self.access_hash)
            .field("file_reference_len", &self.file_reference.len())
            .field("dc_id", &self.dc_id)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileRefError {
    NotFound,
    Transport,
    Protocol(String),
    RefreshAborted,
}

impl fmt::Display for FileRefError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound => write!(f, "document not found"),
            Self::Transport => write!(f, "file reference fetch transport error"),
            Self::Protocol(msg) => write!(f, "file reference protocol error: {msg}"),
            Self::RefreshAborted => write!(f, "file reference refresh aborted"),
        }
    }
}

impl std::error::Error for FileRefError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileRefResolveError {
    FileRef(FileRefError),
    Upload(UploadError),
}

impl fmt::Display for FileRefResolveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FileRef(err) => write!(f, "{err}"),
            Self::Upload(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for FileRefResolveError {}

impl From<FileRefError> for FileRefResolveError {
    fn from(value: FileRefError) -> Self {
        Self::FileRef(value)
    }
}

impl From<UploadError> for FileRefResolveError {
    fn from(value: UploadError) -> Self {
        Self::Upload(value)
    }
}

/// Fetches the current `document` fields for a message (`peer_id`, `msg_id`).
/// Slice B wires grammers history/message re-fetch; tests use a fake.
pub trait FileRefFetcher: Send + Sync + 'static {
    fn fetch_document<'a>(
        &'a self,
        key: FileRefKey,
    ) -> BoxFut<'a, Result<FileReference, FileRefError>>;
}

type FlightTx = watch::Sender<Option<Result<FileReference, FileRefError>>>;
type FlightRx = watch::Receiver<Option<Result<FileReference, FileRefError>>>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct Flight {
    tx: FlightTx,
    id: u64,
}

struct ResolverState {
    cached: HashMap<FileRefKey, FileReference>,
    in_flight: HashMap<FileRefKey, Flight>,
    next_flight_id: u64,
}

struct FileRefResolverInner<F: FileRefFetcher> {
    fetcher: Arc<F>,
    state: Arc<Mutex<ResolverState>>,
}

pub struct FileRefResolver<F: FileRefFetcher> {
    inner: Arc<FileRefResolverInner<F>>,
}

enum FlightJoin {
    Cached(FileReference),
    Wait(FlightRx),
}

async fn wait_for_flight(rx: &mut FlightRx) -> Result<FileReference, FileRefError> {
    loop {
        let current = {
            let guard = rx.borrow_and_update();
            guard.clone()
        };
        if let Some(result) = current {
            return result;
        }
        if rx.changed().await.is_err() {
            return Err(FileRefError::RefreshAborted);
        }
    }
}

impl<F: FileRefFetcher> FileRefResolver<F> {
    pub fn new(fetcher: F) -> Self {
        Self {
            inner: Arc::new(FileRefResolverInner {
                fetcher: Arc::new(fetcher),
                state: Arc::new(Mutex::new(ResolverState {
                    cached: HashMap::new(),
                    in_flight: HashMap::new(),
                    next_flight_id: 1,
                })),
            }),
        }
    }

    fn resolve_inner(&self, key: FileRefKey, force_refresh: bool) -> FlightJoin {
        let (tx, rx, flight_id, is_new) = {
            let mut state = lock(&self.inner.state);
            if force_refresh {
                state.cached.remove(&key);
            } else if let Some(doc) = state.cached.get(&key) {
                return FlightJoin::Cached(doc.clone());
            }
            let stale = state
                .in_flight
                .get(&key)
                .map(|flight| flight.tx.is_closed())
                .unwrap_or(false);
            if stale {
                state.in_flight.remove(&key);
            }
            match state.in_flight.get(&key) {
                Some(flight) => (flight.tx.clone(), flight.tx.subscribe(), flight.id, false),
                None => {
                    let flight_id = state.next_flight_id;
                    state.next_flight_id += 1;
                    let (tx, rx) = watch::channel(None);
                    state.in_flight.insert(
                        key,
                        Flight {
                            tx: tx.clone(),
                            id: flight_id,
                        },
                    );
                    (tx, rx, flight_id, true)
                }
            }
        };
        if is_new {
            let fetcher = Arc::clone(&self.inner.fetcher);
            let state = Arc::clone(&self.inner.state);
            tokio::spawn(async move {
                let result = fetcher.fetch_document(key).await;
                {
                    let mut st = lock(&state);
                    let is_current = st
                        .in_flight
                        .get(&key)
                        .map(|flight| flight.id == flight_id)
                        .unwrap_or(false);
                    if is_current {
                        if let Ok(doc) = &result {
                            st.cached.insert(key, doc.clone());
                        }
                        st.in_flight.remove(&key);
                    }
                }
                tx.send_replace(Some(result));
            });
        }
        FlightJoin::Wait(rx)
    }

    /// Seeds the cache with a reference already fetched alongside metadata so
    /// the first upload does not re-fetch the message.
    pub fn seed(&self, key: FileRefKey, reference: FileReference) {
        let mut state = lock(&self.inner.state);
        state.cached.insert(key, reference);
    }

    /// Returns the cached reference or starts (or joins) a single fetch.
    pub async fn resolve(&self, key: FileRefKey) -> Result<FileReference, FileRefError> {
        match self.resolve_inner(key, false) {
            FlightJoin::Cached(doc) => Ok(doc),
            FlightJoin::Wait(mut rx) => wait_for_flight(&mut rx).await,
        }
    }

    /// Drops the cached reference and performs (or joins) one shared refresh.
    pub async fn refresh(&self, key: FileRefKey) -> Result<FileReference, FileRefError> {
        match self.resolve_inner(key, true) {
            FlightJoin::Cached(doc) => Ok(doc),
            FlightJoin::Wait(mut rx) => wait_for_flight(&mut rx).await,
        }
    }

    /// Runs `operation` with the cached reference; on
    /// `FILE_REFERENCE_EXPIRED` / `FILE_REFERENCE_INVALID` refreshes once
    /// (single-flight) and retries the operation exactly once.
    pub async fn execute_with_refresh<T, Op, Fut>(
        &self,
        key: FileRefKey,
        mut operation: Op,
    ) -> Result<T, FileRefResolveError>
    where
        Op: FnMut(FileReference) -> Fut,
        Fut: Future<Output = Result<T, UploadError>>,
    {
        let first = self.resolve(key).await?;
        match operation(first).await {
            Ok(value) => Ok(value),
            Err(err) if is_file_reference_error(&err) => {
                log::warn!(
                    "[telegram][file_ref] file reference rejected; refreshing once before retry"
                );
                let fresh = self.refresh(key).await?;
                operation(fresh).await.map_err(FileRefResolveError::Upload)
            }
            Err(err) => Err(FileRefResolveError::Upload(err)),
        }
    }
}

fn is_file_reference_error(err: &UploadError) -> bool {
    matches!(
        err,
        UploadError::FileReferenceExpired | UploadError::FileReferenceInvalid
    )
}
