//! Telegram transfer service (Slice B1): scheduler-driven streaming + download
//! engine shared by the future HTTP stream proxy (B2) and download commands.

use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use crate::file_download::{
    part_path_for, validate_download_destination, download_root, FileDownloadError,
    FileDownloadProgress, FileDownloadResult,
};

use super::config::TelegramConfig;
use super::error::{TelegramError, TelegramErrorPayload};
use super::scheduler::{
    select_dc_routes_with, CachedFile, CdnDownloader, CdnError, CdnRedirect, CdnTransportError,
    ErrorAction, FarSeekOutcome, FileRefError, FileRefKey, FileRefResolver, FileReference, Grant,
    PremiumLimitNotice, Priority, RequestId, RequestKind, RuntimeLimits, Scheduler,
    SchedulerConfig, SchedulerError, SparseCacheError, SparseChunkCache, TransferRequest,
    TransportError, UploadError, UploadFileRequest, BULK_PART_SIZE_BYTES, SPARSE_CHUNK_SIZE_BYTES,
    STREAM_PART_SIZE_BYTES,
};
use super::storage::FileSession;
use super::transport::TransferTransport;

pub type ClockFn = Arc<dyn Fn() -> u64 + Send + Sync>;
pub type PremiumNoticeSink = Arc<dyn Fn(PremiumLimitNotice) + Send + Sync>;

const MS_PER_SECOND: u64 = 1_000;
const IDLE_WAIT_HINT_MS: u64 = 100;
const PERCENT_MAX: u64 = 100;
/// A 512 KiB bulk request covers this many 128 KiB sparse cache chunks.
const CHUNKS_PER_BULK_REQUEST: u64 = BULK_PART_SIZE_BYTES / SPARSE_CHUNK_SIZE_BYTES;

pub fn system_clock_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn transfer_file_key(peer_id: i64, message_id: i32) -> String {
    format!("tg:{peer_id}:{message_id}")
}

pub fn parse_transfer_peer_id(raw: &str) -> Option<i64> {
    super::client::parse_peer_id(raw).and_then(|peer| peer.bot_api_dialog_id())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramTransferMetadata {
    pub peer_id: i64,
    pub message_id: i32,
    pub size: u64,
    pub file_name: String,
    pub duration_secs: u32,
    pub bitrate_bps: u64,
    pub mime_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelegramDownloadRequest {
    pub download_id: String,
    pub peer_id: String,
    pub message_id: i32,
    pub dest_path: String,
    pub expected_size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferError {
    NotConfigured,
    InvalidPeer,
    InvalidRequest(&'static str),
    Transport(TransportError),
    FileRef(FileRefError),
    Upload(UploadError),
    Cdn(CdnError),
    Cache(SparseCacheError),
    Scheduler(SchedulerError),
    Download(FileDownloadError),
    Cancelled,
    AlreadyInProgress,
    UnknownDownload,
    Waiting { retry_after_secs: Option<u64> },
    Io { op: &'static str, message: String },
    #[cfg_attr(not(test), allow(dead_code))] // constructed by stream_proxy tests to cover the 502 mapping
    Protocol(String),
}

impl TransferError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured => "not_configured",
            Self::InvalidPeer => "invalid_peer",
            Self::InvalidRequest(_) => "invalid_request",
            Self::Transport(_) => "network",
            Self::FileRef(FileRefError::NotFound) => "file_not_found",
            Self::FileRef(_) => "file_reference_error",
            Self::Upload(UploadError::FloodWait { .. }) => "flood_wait",
            Self::Upload(UploadError::PremiumFloodWait { .. }) => "premium_flood_wait",
            Self::Upload(UploadError::FileMigrate { .. }) => "file_migrate",
            Self::Upload(UploadError::FileReferenceExpired) => "file_reference_expired",
            Self::Upload(UploadError::FileReferenceInvalid) => "file_reference_invalid",
            Self::Upload(UploadError::CdnRedirect { .. })
            | Self::Upload(UploadError::CdnRedirectWithMetadata(_)) => "cdn_redirect",
            Self::Upload(UploadError::Retryable) | Self::Upload(UploadError::Fatal) => {
                "transfer_failed"
            }
            Self::Cdn(CdnError::HashMismatch { .. })
            | Self::Cdn(CdnError::InvalidHashLength { .. })
            | Self::Cdn(CdnError::HashNotFound { .. }) => "cdn_verify_failed",
            Self::Cdn(_) => "cdn_error",
            Self::Cache(_) => "cache_error",
            Self::Scheduler(_) => "scheduler_error",
            Self::Download(err) => err.code(),
            Self::Cancelled => "cancelled",
            Self::AlreadyInProgress => "already_in_progress",
            Self::UnknownDownload => "unknown_download",
            Self::Waiting { .. } => "waiting",
            Self::Io { .. } => "io_error",
            Self::Protocol(_) => "server_error",
        }
    }

    pub fn to_payload(&self) -> TelegramErrorPayload {
        let retry_after_secs = match self {
            Self::Upload(UploadError::FloodWait { seconds })
            | Self::Upload(UploadError::PremiumFloodWait { seconds }) => Some(*seconds),
            Self::Waiting { retry_after_secs } => *retry_after_secs,
            Self::Download(FileDownloadError::RateLimited { retry_after_secs }) => {
                *retry_after_secs
            }
            _ => None,
        };
        TelegramErrorPayload {
            code: self.code().to_string(),
            retry_after_secs,
            hint: None,
        }
    }
}

impl std::fmt::Display for TransferError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {self:?}", self.code())
    }
}

impl std::error::Error for TransferError {}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone)]
struct FileEntry {
    metadata: TelegramTransferMetadata,
    key: FileRefKey,
    cached: CachedFile,
    dc_id: i32,
    current_reference: FileReference,
    reference_generation: u64,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct ChunkKey {
    file_key: String,
    index: u64,
}

#[derive(Clone)]
struct PendingRequest {
    request_id: RequestId,
    file_key: String,
    start_index: u64,
    chunk_count: u64,
    priority: Priority,
    kind: RequestKind,
    download_id: Option<String>,
}

#[derive(Clone)]
struct CdnContext {
    redirect: CdnRedirect,
    master_dc_id: i32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DownloadState {
    Running,
    Paused,
    Cancelled,
}

struct DownloadControl {
    state: Mutex<DownloadState>,
    notify: Notify,
}

struct ServiceState {
    scheduler: Scheduler,
    files: HashMap<String, FileEntry>,
    /// Maps each covered cache chunk to the active scheduler request owning it.
    chunk_requests: HashMap<ChunkKey, RequestId>,
    pending_requests: HashMap<RequestId, PendingRequest>,
    failed_chunks: HashMap<ChunkKey, TransferError>,
    cdn_redirects: HashMap<String, CdnContext>,
    downloads: HashMap<String, Arc<DownloadControl>>,
    worker_handle: Option<JoinHandle<()>>,
    shutdown: bool,
}

struct Inner<T: TransferTransport> {
    transport: Arc<T>,
    resolver: FileRefResolver<Arc<T>>,
    cache: SparseChunkCache,
    clock: ClockFn,
    notice_sink: PremiumNoticeSink,
    state: Mutex<ServiceState>,
    pump_lock: tokio::sync::Mutex<()>,
    work_notify: Notify,
    progress_notify: Notify,
    dc_ids: Vec<i32>,
}

pub struct TransferService<T: TransferTransport> {
    inner: Arc<Inner<T>>,
}

struct WorkItem {
    grant_id: RequestId,
    file_key: String,
    file_ref_key: FileRefKey,
    start_index: u64,
    chunk_count: u64,
    cached: CachedFile,
    reference_generation: u64,
    cdn: Option<CdnContext>,
    request: UploadFileRequest,
}

enum WorkOutcome {
    Bytes(Vec<u8>),
    CdnCached(u64),
    Redirect(CdnRedirect),
    UploadError(UploadError),
    CdnError(CdnError),
}

fn remove_pending_request(st: &mut ServiceState, request_id: RequestId) -> Option<PendingRequest> {
    let pending = st.pending_requests.remove(&request_id)?;
    for index in pending.start_index..pending.start_index.saturating_add(pending.chunk_count) {
        let key = ChunkKey {
            file_key: pending.file_key.clone(),
            index,
        };
        if st.chunk_requests.get(&key) == Some(&request_id) {
            st.chunk_requests.remove(&key);
        }
    }
    Some(pending)
}

fn cancel_pending_request(st: &mut ServiceState, request_id: RequestId, now: u64) {
    match st.scheduler.cancel(request_id, now) {
        Ok(()) | Err(SchedulerError::UnknownRequest(_)) => {}
        Err(err) => log::warn!(
            "[telegram][transfer] scheduler cancel rejected request {request_id}: {err}"
        ),
    }
    remove_pending_request(st, request_id);
}

impl<T: TransferTransport> TransferService<T> {
    #[cfg(test)]
    pub async fn start(
        transport: Arc<T>,
        cache_root: PathBuf,
        clock: ClockFn,
    ) -> Result<Self, TransferError> {
        Self::start_with_notice_sink(transport, cache_root, clock, Arc::new(|_| {})).await
    }

    pub async fn start_with_notice_sink(
        transport: Arc<T>,
        cache_root: PathBuf,
        clock: ClockFn,
        notice_sink: PremiumNoticeSink,
    ) -> Result<Self, TransferError> {
        let limits = match transport.fetch_runtime_limits().await {
            Ok(limits) => limits,
            Err(err) => {
                log::warn!(
                    "[telegram][transfer] runtime limits fetch failed; using defaults: {err}"
                );
                RuntimeLimits::default()
            }
        };
        let dc_options = transport
            .fetch_dc_options()
            .await
            .map_err(TransferError::Transport)?;
        let premium = match transport.fetch_premium().await {
            Ok(premium) => premium,
            Err(err) => {
                log::warn!(
                    "[telegram][transfer] premium detection failed; assuming free: {err}"
                );
                false
            }
        };
        if dc_options.is_empty() {
            log::warn!("[telegram][transfer] no usable DC options from help.getConfig");
        }
        let media_only_supported = transport.supports_media_only();
        let config = SchedulerConfig {
            runtime_limits: limits,
            dc_routes: select_dc_routes_with(&dc_options, media_only_supported),
        };
        let dc_ids: Vec<i32> = config.dc_routes.iter().map(|r| r.dc_id).collect();
        let scheduler = Scheduler::new(config, premium, (clock)())
            .with_media_only_supported(media_only_supported);
        let resolver = FileRefResolver::new(Arc::clone(&transport));
        Ok(Self {
            inner: Arc::new(Inner {
                transport,
                resolver,
                cache: SparseChunkCache::new(cache_root),
                clock,
                notice_sink,
                state: Mutex::new(ServiceState {
                    scheduler,
                    files: HashMap::new(),
                    chunk_requests: HashMap::new(),
                    pending_requests: HashMap::new(),
                    failed_chunks: HashMap::new(),
                    cdn_redirects: HashMap::new(),
                    downloads: HashMap::new(),
                    worker_handle: None,
                    shutdown: false,
                }),
                pump_lock: tokio::sync::Mutex::new(()),
                work_notify: Notify::new(),
                progress_notify: Notify::new(),
                dc_ids,
            }),
        })
    }

    fn now(&self) -> u64 {
        (self.inner.clock)()
    }

    pub fn start_worker(self: &Arc<Self>) {
        let mut st = lock(&self.inner.state);
        if st.worker_handle.is_some() || st.shutdown {
            return;
        }
        let svc = Arc::clone(self);
        st.worker_handle = Some(tokio::spawn(async move { svc.worker_loop().await }));
    }

    pub fn shutdown(&self) {
        let handle = {
            let mut st = lock(&self.inner.state);
            st.shutdown = true;
            st.worker_handle.take()
        };
        self.inner.work_notify.notify_waiters();
        self.inner.progress_notify.notify_waiters();
        if let Some(handle) = handle {
            handle.abort();
        }
    }

    async fn worker_loop(self: Arc<Self>) {
        loop {
            let notified = self.inner.work_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if lock(&self.inner.state).shutdown {
                break;
            }
            if let Err(err) = self.pump().await {
                log::warn!("[telegram][transfer] worker pump failed: {err}");
            }
            if lock(&self.inner.state).shutdown {
                break;
            }
            let now = self.now();
            let deadline = self.next_deadline_ms(now);
            match deadline {
                Some(ms) if ms > now => {
                    let wait = Duration::from_millis(ms - now);
                    tokio::select! {
                        _ = &mut notified => {}
                        _ = tokio::time::sleep(wait) => {}
                    }
                }
                _ => {
                    notified.await;
                }
            }
        }
    }

    fn next_deadline_ms(&self, now: u64) -> Option<u64> {
        let st = lock(&self.inner.state);
        let mut next: Option<u64> = None;
        for dc_id in &self.inner.dc_ids {
            for candidate in [
                st.scheduler.flood_until(*dc_id),
                st.scheduler.premium_wait_until(*dc_id),
            ]
            .into_iter()
            .flatten()
            {
                if candidate > now {
                    next = Some(next.map_or(candidate, |cur| cur.min(candidate)));
                }
            }
        }
        next
    }

    pub fn set_premium(&self, premium: bool) {
        lock(&self.inner.state).scheduler.set_premium(premium);
        self.inner.work_notify.notify_waiters();
        self.inner.progress_notify.notify_waiters();
    }

    #[cfg(test)]
    pub fn is_premium(&self) -> bool {
        lock(&self.inner.state).scheduler.is_premium()
    }

    #[cfg(test)]
    pub fn runtime_limits(&self) -> RuntimeLimits {
        lock(&self.inner.state).scheduler.runtime_limits()
    }

    #[cfg(test)]
    pub fn flood_until_ms(&self, dc_id: i32) -> Option<u64> {
        lock(&self.inner.state).scheduler.flood_until(dc_id)
    }

    #[cfg(test)]
    pub fn premium_wait_until_ms(&self, dc_id: i32) -> Option<u64> {
        lock(&self.inner.state).scheduler.premium_wait_until(dc_id)
    }

    #[cfg(test)]
    pub fn premium_restricted(&self, dc_id: i32) -> bool {
        lock(&self.inner.state).scheduler.premium_restricted(dc_id)
    }

    #[cfg(test)]
    pub fn effective_connection_cap(&self, dc_id: i32) -> usize {
        lock(&self.inner.state)
            .scheduler
            .effective_connection_cap(dc_id)
    }

    #[cfg(test)]
    pub fn effective_byte_cap(&self, dc_id: i32) -> u64 {
        lock(&self.inner.state).scheduler.effective_byte_cap(dc_id)
    }

    #[cfg(test)]
    pub fn file_dc_override(&self, file_key: &str) -> Option<i32> {
        lock(&self.inner.state).scheduler.file_dc(file_key)
    }

    #[cfg(test)]
    pub fn playback_dc(&self) -> Option<i32> {
        lock(&self.inner.state).scheduler.playback_dc()
    }

    #[cfg(test)]
    pub fn chunk_cached(&self, file_key: &str, index: u64) -> bool {
        lock(&self.inner.state)
            .files
            .get(file_key)
            .is_some_and(|entry| entry.cached.is_chunk_cached(index))
    }

    pub async fn prepare_transfer(
        &self,
        peer_id: i64,
        message_id: i32,
    ) -> Result<TelegramTransferMetadata, TransferError> {
        let file_key = transfer_file_key(peer_id, message_id);
        if let Some(metadata) = {
            let st = lock(&self.inner.state);
            st.files.get(&file_key).map(|entry| entry.metadata.clone())
        } {
            return Ok(metadata);
        }
        let key = FileRefKey {
            peer_id,
            message_id,
        };
        let document = self
            .inner
            .transport
            .fetch_document_metadata(key)
            .await
            .map_err(TransferError::FileRef)?;
        let metadata = TelegramTransferMetadata {
            peer_id,
            message_id,
            size: document.size,
            file_name: document.file_name,
            duration_secs: document.duration_secs,
            bitrate_bps: document.bitrate_bps,
            mime_type: document.mime_type,
        };
        let cached = self
            .inner
            .cache_open(&file_key, document.size)
            .map_err(TransferError::Cache)?;
        let entry = FileEntry {
            metadata: metadata.clone(),
            key,
            cached,
            dc_id: document.reference.dc_id,
            current_reference: document.reference.clone(),
            reference_generation: 0,
        };
        self.inner.resolver.seed(key, document.reference);
        let mut st = lock(&self.inner.state);
        if let Some(existing) = st.files.get(&file_key) {
            return Ok(existing.metadata.clone());
        }
        st.files.insert(file_key, entry);
        Ok(metadata)
    }

    fn enqueue_chunk(
        &self,
        st: &mut ServiceState,
        file_key: &str,
        index: u64,
        priority: Priority,
        kind: RequestKind,
        download_id: Option<&str>,
    ) -> Result<usize, TransferError> {
        let chunk_key = ChunkKey {
            file_key: file_key.to_string(),
            index,
        };
        let Some(entry) = st.files.get(file_key).cloned() else {
            return Err(TransferError::InvalidRequest("unknown file"));
        };
        let chunk_count = entry.cached.chunk_count();
        if index >= chunk_count || entry.cached.is_chunk_cached(index) {
            return Ok(0);
        }
        let mut preempted: Option<PendingRequest> = None;
        if let Some(existing_id) = st.chunk_requests.get(&chunk_key).copied() {
            if let Some(existing) = st.pending_requests.get(&existing_id).cloned() {
                // A seek chunk already requested as P1 stream stays P1: replacing
                // it with a fresh P0 stream request would cancel an in-flight
                // fetch that is already ahead of downloads and can upload it twice.
                let keep_seek_stream = existing.kind == RequestKind::Stream
                    && kind == RequestKind::Stream
                    && existing.priority.rank() <= Priority::P1.rank();
                let better_priority =
                    !keep_seek_stream && priority.rank() < existing.priority.rank();
                let stream_upgrade =
                    kind == RequestKind::Stream && existing.kind != RequestKind::Stream;
                if !(better_priority || stream_upgrade) {
                    return Ok(0);
                }
                let now = self.now();
                cancel_pending_request(st, existing.request_id, now);
                preempted = Some(existing);
            } else {
                st.chunk_requests.remove(&chunk_key);
            }
        }
        let (start_index, covered, limit) = if kind == RequestKind::Bulk {
            let group_start = (index / CHUNKS_PER_BULK_REQUEST) * CHUNKS_PER_BULK_REQUEST;
            let group_end = (group_start + CHUNKS_PER_BULK_REQUEST).min(chunk_count);
            let all_available = group_end > group_start
                && (group_start..group_end).all(|candidate| {
                    let key = ChunkKey {
                        file_key: file_key.to_string(),
                        index: candidate,
                    };
                    !entry.cached.is_chunk_cached(candidate)
                        && !st.chunk_requests.contains_key(&key)
                });
            if all_available {
                (
                    group_start,
                    group_end - group_start,
                    BULK_PART_SIZE_BYTES as u32,
                )
            } else {
                // Partially cached/streamed group: keep the 4 KiB-aligned
                // 128 KiB part for the missing chunk so already cached chunks
                // are never refetched.
                (index, 1u64, STREAM_PART_SIZE_BYTES as u32)
            }
        } else {
            (index, 1u64, STREAM_PART_SIZE_BYTES as u32)
        };
        let request = TransferRequest {
            file_key: file_key.to_string(),
            dc_id: entry.dc_id,
            offset: start_index.saturating_mul(SPARSE_CHUNK_SIZE_BYTES),
            limit,
            priority,
            kind,
            file_bitrate_bps: entry.metadata.bitrate_bps,
            file_size: entry.metadata.size,
        };
        let now = self.now();
        let request_id = st
            .scheduler
            .enqueue(request, now)
            .map_err(TransferError::Scheduler)?;
        st.pending_requests.insert(
            request_id,
            PendingRequest {
                request_id,
                file_key: file_key.to_string(),
                start_index,
                chunk_count: covered,
                priority,
                kind,
                download_id: download_id.map(str::to_string),
            },
        );
        for offset in 0..covered {
            let idx = start_index + offset;
            let key = ChunkKey {
                file_key: file_key.to_string(),
                index: idx,
            };
            st.chunk_requests.insert(key.clone(), request_id);
            st.failed_chunks.remove(&key);
        }
        let mut newly_scheduled = covered as usize;
        if let Some(old) = preempted {
            for offset in 0..old.chunk_count {
                let idx = old.start_index + offset;
                if idx == index || entry.cached.is_chunk_cached(idx) {
                    continue;
                }
                newly_scheduled += self.enqueue_chunk(
                    st,
                    file_key,
                    idx,
                    old.priority,
                    old.kind,
                    old.download_id.as_deref(),
                )?;
            }
        }
        Ok(newly_scheduled)
    }

    pub async fn request_stream_range(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        length: u64,
    ) -> Result<(), TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        if length == 0 || offset >= metadata.size {
            return Ok(());
        }
        let file_key = transfer_file_key(peer_id, message_id);
        let end = offset.saturating_add(length).min(metadata.size);
        let first = offset / super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let last = (end - 1) / super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let mut enqueued = 0usize;
        {
            let mut st = lock(&self.inner.state);
            for index in first..=last {
                enqueued += self.enqueue_chunk(
                    &mut st,
                    &file_key,
                    index,
                    Priority::P0,
                    RequestKind::Stream,
                    None,
                )?;
            }
        }
        if enqueued > 0 {
            self.inner.work_notify.notify_waiters();
        }
        Ok(())
    }

    #[cfg(test)]
    pub async fn stream_range(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        if length == 0 || offset >= metadata.size {
            return Ok(Vec::new());
        }
        self.request_stream_range(peer_id, message_id, offset, length)
            .await?;
        self.pump().await?;
        self.read_cached_range(peer_id, message_id, offset, length)
    }

    /// Reads the next cached slice of `[offset, end)`, bounded to one sparse
    /// chunk, requesting it as P0 stream traffic and waiting on
    /// `progress_notify` (no polling) until it lands or `wait_timeout` expires.
    /// Requires the scheduler worker started via `start_worker()`. On timeout
    /// returns `Waiting`; the caller decides how to abort (the HTTP proxy maps
    /// it to a mid-body timeout error).
    pub async fn next_stream_slice_wait(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        end: u64,
        wait_timeout: Duration,
    ) -> Result<Vec<u8>, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let end = end.min(metadata.size);
        if offset >= end {
            return Ok(Vec::new());
        }
        let chunk_size = super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let slice_end = end.min((offset / chunk_size + 1).saturating_mul(chunk_size));
        let length = slice_end - offset;
        let deadline = tokio::time::Instant::now() + wait_timeout;
        loop {
            let notified = self.inner.progress_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            self.request_stream_range(peer_id, message_id, offset, length)
                .await?;
            match self.read_cached_range(peer_id, message_id, offset, length) {
                Ok(bytes) => return Ok(bytes),
                Err(TransferError::Waiting { .. }) => {}
                Err(err) => return Err(err),
            }
            tokio::select! {
                _ = &mut notified => {}
                _ = tokio::time::sleep_until(deadline) => {
                    return Err(TransferError::Waiting { retry_after_secs: None });
                }
            }
        }
    }

    /// Enqueue every missing sparse chunk intersecting `[offset, end)` as P2
    /// bulk traffic owned by `owner_id`, then wait until all of them are cached
    /// and return the exact bytes of the range.
    ///
    /// Chunks already present in the sparse cache are never requested again;
    /// the scheduler keeps its own appConfig queue/file limits, flood waits and
    /// budgets because every request still goes through `enqueue_chunk`.
    pub async fn next_bulk_slice_wait(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        end: u64,
        wait_timeout: Duration,
        owner_id: Option<&str>,
    ) -> Result<Vec<u8>, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let end = end.min(metadata.size);
        if offset >= end {
            return Ok(Vec::new());
        }
        let deadline = tokio::time::Instant::now() + wait_timeout;
        loop {
            let notified = self.inner.progress_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            // Read first so a failed chunk surfaces its error instead of being
            // silently re-enqueued (enqueue_chunk clears failed_chunks).
            match self.read_cached_range(peer_id, message_id, offset, end - offset) {
                Ok(bytes) => return Ok(bytes),
                Err(TransferError::Waiting { .. }) => {}
                Err(err) => return Err(err),
            }
            self.request_bulk_range(peer_id, message_id, offset, end, owner_id)
                .await?;
            tokio::select! {
                _ = &mut notified => {}
                _ = tokio::time::sleep_until(deadline) => {
                    return Err(TransferError::Waiting { retry_after_secs: None });
                }
            }
        }
    }

    async fn request_bulk_range(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        end: u64,
        owner_id: Option<&str>,
    ) -> Result<(), TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let file_key = transfer_file_key(peer_id, message_id);
        let end = end.min(metadata.size);
        if offset >= end {
            return Ok(());
        }
        let chunk_size = super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let first = offset / chunk_size;
        let last = (end - 1) / chunk_size;
        let mut enqueued = 0usize;
        {
            let mut st = lock(&self.inner.state);
            for index in first..=last {
                enqueued += self.enqueue_chunk(
                    &mut st,
                    &file_key,
                    index,
                    Priority::P2,
                    RequestKind::Bulk,
                    owner_id,
                )?;
            }
        }
        if enqueued > 0 {
            self.inner.work_notify.notify_waiters();
        }
        Ok(())
    }

    fn read_cached_range(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, TransferError> {
        let file_key = transfer_file_key(peer_id, message_id);
        let entry = {
            let st = lock(&self.inner.state);
            st.files
                .get(&file_key)
                .cloned()
                .ok_or(TransferError::InvalidRequest("unknown file"))?
        };
        let end = offset.saturating_add(length).min(entry.metadata.size);
        if end <= offset {
            return Ok(Vec::new());
        }
        let chunk_size = super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let first = offset / chunk_size;
        let last = (end - 1) / chunk_size;
        let mut out = Vec::with_capacity((end - offset) as usize);
        for index in first..=last {
            let chunk_start = index * chunk_size;
            let take_from = offset.saturating_sub(chunk_start);
            let take_to = (end - chunk_start).min(chunk_size);
            match entry.cached.read_chunk(index).map_err(TransferError::Cache)? {
                Some(chunk) => {
                    let from = take_from as usize;
                    let to = (take_to as usize).min(chunk.len());
                    if from < to {
                        out.extend_from_slice(&chunk[from..to]);
                    }
                }
                None => {
                    let chunk_key = ChunkKey {
                        file_key: file_key.clone(),
                        index,
                    };
                    let st = lock(&self.inner.state);
                    if let Some(err) = st.failed_chunks.get(&chunk_key) {
                        return Err(err.clone());
                    }
                    let now = self.now();
                    let dc_id = st.scheduler.file_dc(&file_key).unwrap_or(entry.dc_id);
                    drop(st);
                    let mut until = 0u64;
                    let st = lock(&self.inner.state);
                    if let Some(flood) = st.scheduler.flood_until(dc_id) {
                        until = until.max(flood);
                    }
                    if let Some(prem) = st.scheduler.premium_wait_until(dc_id) {
                        until = until.max(prem);
                    }
                    drop(st);
                    let retry_after_secs = if until > now {
                        Some((until - now).div_ceil(MS_PER_SECOND))
                    } else {
                        None
                    };
                    return Err(TransferError::Waiting { retry_after_secs });
                }
            }
        }
        Ok(out)
    }

    pub async fn set_playback(
        &self,
        peer_id: i64,
        message_id: i32,
    ) -> Result<(), TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let file_key = transfer_file_key(peer_id, message_id);
        {
            let mut st = lock(&self.inner.state);
            let dc_id = st
                .scheduler
                .file_dc(&file_key)
                .or_else(|| st.files.get(&file_key).map(|entry| entry.dc_id))
                .unwrap_or(2);
            st.scheduler
                .set_playback(&file_key, dc_id, metadata.bitrate_bps);
        }
        self.inner.work_notify.notify_waiters();
        Ok(())
    }

    pub fn clear_playback(&self) {
        lock(&self.inner.state).scheduler.clear_playback();
        self.inner.work_notify.notify_waiters();
        self.inner.progress_notify.notify_waiters();
    }

    pub fn report_buffer_ahead_secs(&self, secs: f64) {
        lock(&self.inner.state)
            .scheduler
            .note_buffer_ahead_secs(secs);
        self.inner.work_notify.notify_waiters();
        self.inner.progress_notify.notify_waiters();
    }

    pub async fn prefetch_track(
        &self,
        peer_id: i64,
        message_id: i32,
    ) -> Result<usize, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let file_key = transfer_file_key(peer_id, message_id);
        let chunk_count = metadata.size.div_ceil(super::scheduler::SPARSE_CHUNK_SIZE_BYTES);
        let mut enqueued = 0usize;
        {
            let mut st = lock(&self.inner.state);
            for index in 0..chunk_count {
                enqueued += self.enqueue_chunk(
                    &mut st,
                    &file_key,
                    index,
                    Priority::P2,
                    RequestKind::Bulk,
                    None,
                )?;
            }
        }
        if enqueued > 0 {
            self.inner.work_notify.notify_waiters();
        }
        Ok(enqueued)
    }

    pub async fn far_seek(
        &self,
        peer_id: i64,
        message_id: i32,
        new_offset: u64,
    ) -> Result<FarSeekOutcome, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let file_key = transfer_file_key(peer_id, message_id);
        let now = self.now();
        let mut outcome = {
            let mut st = lock(&self.inner.state);
            let outcome = st.scheduler.far_seek(&file_key, new_offset, now);
            for id in &outcome.cancelled {
                remove_pending_request(&mut st, *id);
            }
            outcome
        };
        if outcome.is_far && new_offset < metadata.size {
            let index = new_offset / SPARSE_CHUNK_SIZE_BYTES;
            let mut st = lock(&self.inner.state);
            self.enqueue_chunk(
                &mut st,
                &file_key,
                index,
                Priority::P1,
                RequestKind::Stream,
                None,
            )?;
            outcome = FarSeekOutcome {
                is_far: outcome.is_far,
                cancelled: outcome.cancelled,
            };
        }
        self.inner.work_notify.notify_waiters();
        Ok(outcome)
    }

    pub async fn pump(&self) -> Result<usize, TransferError> {
        let mut total = 0usize;
        loop {
            let processed = self.pump_once().await?;
            total += processed;
            if processed == 0 {
                break;
            }
        }
        Ok(total)
    }

    async fn pump_once(&self) -> Result<usize, TransferError> {
        let _pump_guard = self.inner.pump_lock.lock().await;
        let now = self.now();
        let work_items: Vec<WorkItem> = {
            let mut st = lock(&self.inner.state);
            let grants: Vec<Grant> = st.scheduler.poll(now);
            if grants.is_empty() {
                return Ok(0);
            }
            let mut items = Vec::with_capacity(grants.len());
            for grant in grants {
                let file_key = grant.request.file_key.clone();
                let pending = st.pending_requests.get(&grant.id).cloned();
                let start_index = pending
                    .as_ref()
                    .map(|pending| pending.start_index)
                    .unwrap_or(grant.request.offset / SPARSE_CHUNK_SIZE_BYTES);
                let chunk_count = pending
                    .as_ref()
                    .map(|pending| pending.chunk_count)
                    .unwrap_or(((grant.request.limit as u64) / SPARSE_CHUNK_SIZE_BYTES).max(1));
                let Some(entry) = st.files.get(&file_key).cloned() else {
                    let _ = st.scheduler.on_error(grant.id, now, UploadError::Fatal);
                    remove_pending_request(&mut st, grant.id);
                    continue;
                };
                let mut request = st.scheduler.to_upload_request(&grant);
                request.file_reference = Some(entry.current_reference.clone());
                let cdn = st.cdn_redirects.get(&file_key).cloned();
                items.push(WorkItem {
                    grant_id: grant.id,
                    file_key,
                    file_ref_key: entry.key,
                    start_index,
                    chunk_count,
                    cached: entry.cached,
                    reference_generation: entry.reference_generation,
                    cdn,
                    request,
                });
            }
            items
        };
        if work_items.is_empty() {
            return Ok(0);
        }
        let processed = work_items.len();
        let futures = work_items.into_iter().map(|work| {
            let transport = Arc::clone(&self.inner.transport);
            async move {
                let outcome = if let Some(cdn) = work.cdn.clone() {
                    match download_cdn_range(
                        Arc::clone(&transport),
                        &cdn,
                        &work.cached,
                        work.start_index,
                        work.chunk_count,
                    )
                    .await
                    {
                        Ok(bytes) => WorkOutcome::CdnCached(bytes),
                        Err(err) => WorkOutcome::CdnError(err),
                    }
                } else {
                    match transport.upload_get_file(work.request.clone()).await {
                        Ok(bytes) => WorkOutcome::Bytes(bytes),
                        Err(UploadError::CdnRedirectWithMetadata(redirect)) => {
                            WorkOutcome::Redirect(*redirect)
                        }
                        Err(err) => WorkOutcome::UploadError(err),
                    }
                };
                (work, outcome)
            }
        });
        let results = join_all(futures).await;
        for (work, outcome) in results {
            self.handle_outcome(work, outcome).await;
        }
        Ok(processed)
    }

    async fn handle_outcome(&self, work: WorkItem, outcome: WorkOutcome) {
        let still_active = {
            let st = lock(&self.inner.state);
            st.pending_requests.contains_key(&work.grant_id)
        };
        if !still_active {
            log::debug!(
                "[telegram][transfer] ignored late result for cancelled request {}",
                work.grant_id
            );
            return;
        }
        match outcome {
            WorkOutcome::Bytes(mut bytes) => {
                let mut expected_total = 0u64;
                for offset in 0..work.chunk_count {
                    let index = work.start_index + offset;
                    let Some(expected) = work.cached.chunk_len(index) else {
                        self.fail_request(
                            &work,
                            TransferError::Cache(SparseCacheError::InvalidChunkIndex {
                                index,
                                chunk_count: work.cached.chunk_count(),
                            }),
                        );
                        return;
                    };
                    expected_total = expected_total.saturating_add(expected as u64);
                }
                if (bytes.len() as u64) < expected_total {
                    log::warn!(
                        "[telegram][transfer] short upload.getFile response offset={} chunks={} got={} expected={expected_total}",
                        work.request.offset,
                        work.chunk_count,
                        bytes.len()
                    );
                    self.apply_upload_error(&work, UploadError::Retryable).await;
                    return;
                }
                if (bytes.len() as u64) > expected_total {
                    bytes.truncate(expected_total as usize);
                }
                let mut cursor = 0usize;
                for offset in 0..work.chunk_count {
                    let index = work.start_index + offset;
                    let Some(expected) = work.cached.chunk_len(index) else {
                        break;
                    };
                    let end = cursor + expected;
                    if end > bytes.len() {
                        self.apply_upload_error(&work, UploadError::Retryable).await;
                        return;
                    }
                    if !work.cached.is_chunk_cached(index) {
                        if let Err(err) = work.cached.write_chunk(index, &bytes[cursor..end]) {
                            let _ = lock(&self.inner.state).scheduler.on_error(
                                work.grant_id,
                                self.now(),
                                UploadError::Fatal,
                            );
                            self.fail_request(&work, TransferError::Cache(err));
                            return;
                        }
                    }
                    cursor = end;
                }
                self.finish_request(&work, expected_total);
            }
            WorkOutcome::CdnCached(bytes) => {
                self.finish_request(&work, bytes);
            }
            WorkOutcome::Redirect(redirect) => {
                let context = CdnContext {
                    redirect,
                    master_dc_id: work.request.dc_id,
                };
                lock(&self.inner.state)
                    .cdn_redirects
                    .insert(work.file_key.clone(), context.clone());
                match download_cdn_range(
                    Arc::clone(&self.inner.transport),
                    &context,
                    &work.cached,
                    work.start_index,
                    work.chunk_count,
                )
                .await
                {
                    Ok(bytes) => self.finish_request(&work, bytes),
                    Err(err) => self.apply_cdn_error(&work, err),
                }
            }
            WorkOutcome::UploadError(err) => self.apply_upload_error(&work, err).await,
            WorkOutcome::CdnError(err) => self.apply_cdn_error(&work, err),
        }
    }

    fn finish_request(&self, work: &WorkItem, bytes: u64) {
        let now = self.now();
        let mut st = lock(&self.inner.state);
        let _ = st.scheduler.on_complete(work.grant_id, now, bytes);
        remove_pending_request(&mut st, work.grant_id);
        for offset in 0..work.chunk_count {
            let key = ChunkKey {
                file_key: work.file_key.clone(),
                index: work.start_index + offset,
            };
            st.failed_chunks.remove(&key);
        }
        drop(st);
        self.inner.progress_notify.notify_waiters();
    }

    fn fail_request(&self, work: &WorkItem, err: TransferError) {
        let now = self.now();
        let mut st = lock(&self.inner.state);
        let _ = st.scheduler.cancel(work.grant_id, now);
        remove_pending_request(&mut st, work.grant_id);
        for offset in 0..work.chunk_count {
            let index = work.start_index + offset;
            if work.cached.is_chunk_cached(index) {
                continue;
            }
            st.failed_chunks.insert(
                ChunkKey {
                    file_key: work.file_key.clone(),
                    index,
                },
                err.clone(),
            );
        }
        drop(st);
        self.inner.progress_notify.notify_waiters();
    }

    async fn apply_upload_error(&self, work: &WorkItem, err: UploadError) {
        if matches!(
            err,
            UploadError::FileReferenceExpired | UploadError::FileReferenceInvalid
        ) {
            self.maybe_refresh_reference(work).await;
        }
        let now = self.now();
        let (action, notice) = {
            let mut st = lock(&self.inner.state);
            let action = st.scheduler.on_error(work.grant_id, now, err.clone());
            let notice = st.scheduler.take_premium_notice();
            (action, notice)
        };
        if let Some(notice) = notice {
            (self.inner.notice_sink)(notice);
        }
        match action {
            Ok(ErrorAction::Requeued) => {}
            Ok(ErrorAction::Dropped) => self.fail_request(work, TransferError::Upload(err)),
            Err(SchedulerError::UnknownRequest(_)) => {
                log::debug!("[telegram][transfer] ignored result for cancelled request");
            }
            Err(err) => {
                log::warn!("[telegram][transfer] scheduler rejected error handling: {err}");
                self.fail_request(work, TransferError::Scheduler(err));
            }
        }
        self.inner.work_notify.notify_waiters();
    }

    async fn maybe_refresh_reference(&self, work: &WorkItem) {
        let still_current = {
            let st = lock(&self.inner.state);
            st.files
                .get(&work.file_key)
                .is_some_and(|entry| entry.reference_generation == work.reference_generation)
        };
        if !still_current {
            return;
        }
        match self.inner.resolver.refresh(work.file_ref_key).await {
            Ok(fresh) => {
                let mut st = lock(&self.inner.state);
                if let Some(entry) = st.files.get_mut(&work.file_key) {
                    entry.reference_generation = entry.reference_generation.wrapping_add(1);
                    entry.current_reference = fresh;
                }
            }
            Err(err) => {
                log::warn!("[telegram][transfer] file reference refresh failed: {err}");
            }
        }
    }

    fn apply_cdn_error(&self, work: &WorkItem, err: CdnError) {
        let retry = matches!(
            &err,
            CdnError::Transport(
                CdnTransportError::FileTokenInvalid
                    | CdnTransportError::RequestTokenInvalid
                    | CdnTransportError::Retryable,
            )
        );
        if matches!(
            err,
            CdnError::Transport(
                CdnTransportError::FileTokenInvalid | CdnTransportError::RequestTokenInvalid
            )
        ) {
            lock(&self.inner.state)
                .cdn_redirects
                .remove(&work.file_key);
        }
        if retry {
            let now = self.now();
            let action = {
                let mut st = lock(&self.inner.state);
                st.scheduler
                    .on_error(work.grant_id, now, UploadError::Retryable)
            };
            match action {
                Ok(ErrorAction::Requeued) => {}
                Ok(ErrorAction::Dropped) => self.fail_request(work, TransferError::Cdn(err)),
                Err(SchedulerError::UnknownRequest(_)) => {}
                Err(err) => self.fail_request(work, TransferError::Scheduler(err)),
            }
            self.inner.work_notify.notify_waiters();
        } else {
            let now = self.now();
            let _ = lock(&self.inner.state).scheduler.on_error(
                work.grant_id,
                now,
                UploadError::Fatal,
            );
            self.fail_request(work, TransferError::Cdn(err));
        }
    }
    pub async fn run_download<F>(
        &self,
        request: TelegramDownloadRequest,
        on_progress: F,
    ) -> Result<FileDownloadResult, TransferError>
    where
        F: FnMut(FileDownloadProgress) + Send,
    {
        if request.download_id.trim().is_empty() {
            return Err(TransferError::InvalidRequest("empty download id"));
        }
        let peer_id = parse_transfer_peer_id(&request.peer_id).ok_or(TransferError::InvalidPeer)?;
        let control = {
            let mut st = lock(&self.inner.state);
            if st.downloads.contains_key(&request.download_id) {
                return Err(TransferError::AlreadyInProgress);
            }
            let control = Arc::new(DownloadControl {
                state: Mutex::new(DownloadState::Running),
                notify: Notify::new(),
            });
            st.downloads
                .insert(request.download_id.clone(), Arc::clone(&control));
            control
        };
        let result = self
            .run_download_inner(&request, peer_id, &control, on_progress)
            .await;
        self.cancel_owned_bulk_requests(&request.download_id);
        lock(&self.inner.state).downloads.remove(&request.download_id);
        result
    }

    async fn run_download_inner<F>(
        &self,
        request: &TelegramDownloadRequest,
        peer_id: i64,
        control: &Arc<DownloadControl>,
        mut on_progress: F,
    ) -> Result<FileDownloadResult, TransferError>
    where
        F: FnMut(FileDownloadProgress) + Send,
    {
        let dest = validate_download_destination(&request.dest_path, download_root().as_deref())
            .map_err(TransferError::Download)?;
        if dest.exists() {
            return Err(TransferError::Download(FileDownloadError::AlreadyExists {
                detail: dest.display().to_string(),
            }));
        }
        let metadata = self
            .prepare_transfer(peer_id, request.message_id)
            .await?;
        if let Some(expected) = request.expected_size {
            if expected != metadata.size {
                return Err(TransferError::Download(FileDownloadError::SizeMismatch {
                    expected,
                    actual: metadata.size,
                }));
            }
        }
        let file_key = transfer_file_key(peer_id, request.message_id);
        let entry = {
            let st = lock(&self.inner.state);
            st.files
                .get(&file_key)
                .cloned()
                .ok_or(TransferError::InvalidRequest("unknown file"))?
        };
        let chunk_count = entry.cached.chunk_count();
        let started_at_ms = self.now();
        let initial_cached = count_cached(&entry.cached);
        let resumed = initial_cached > 0;
        let start_downloaded = cached_bytes(&entry.cached);

        let part_path = part_path_for(&dest);
        let mut part_file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
            .map_err(|err| TransferError::Io {
                op: "open_part",
                message: err.to_string(),
            })?;
        let mut written_chunks: HashSet<u64> = HashSet::new();

        let enqueued;
        {
            let mut st = lock(&self.inner.state);
            enqueued = self.enqueue_download_chunks(
                &mut st,
                &file_key,
                control,
                &request.download_id,
                chunk_count,
            )?;
        }
        if enqueued > 0 {
            self.inner.work_notify.notify_waiters();
        }

        loop {
            match self.download_state(control) {
                DownloadState::Cancelled => return Err(TransferError::Cancelled),
                DownloadState::Paused => {
                    let downloaded = cached_bytes(&entry.cached);
                    on_progress(FileDownloadProgress::Downloading {
                        download_id: request.download_id.clone(),
                        downloaded,
                        total: Some(metadata.size),
                        percent: Some(percent_of(downloaded, metadata.size)),
                        speed_bytes_per_sec: None,
                        paused: true,
                    });
                    loop {
                        let notified = control.notify.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        match self.download_state(control) {
                            DownloadState::Paused => notified.await,
                            DownloadState::Running => break,
                            DownloadState::Cancelled => return Err(TransferError::Cancelled),
                        }
                    }
                }
                DownloadState::Running => {}
            }

            if let Some(err) = self.failed_download_chunk(&entry, chunk_count) {
                return Err(err);
            }
            write_cached_chunks(
                &entry.cached,
                0..chunk_count,
                &mut part_file,
                &mut written_chunks,
            )?;
            let downloaded = cached_bytes(&entry.cached);
            let elapsed = self.now().saturating_sub(started_at_ms);
            let new_bytes = downloaded.saturating_sub(start_downloaded);
            let speed = new_bytes
                .saturating_mul(MS_PER_SECOND)
                .checked_div(elapsed);
            on_progress(FileDownloadProgress::Downloading {
                download_id: request.download_id.clone(),
                downloaded,
                total: Some(metadata.size),
                percent: Some(percent_of(downloaded, metadata.size)),
                speed_bytes_per_sec: speed,
                paused: false,
            });
            if downloaded == metadata.size {
                break;
            }

            {
                let mut st = lock(&self.inner.state);
                let has_owned_requests = st.pending_requests.values().any(|pending| {
                    pending.download_id.as_deref() == Some(request.download_id.as_str())
                        && pending.kind == RequestKind::Bulk
                });
                let added = if has_owned_requests {
                    0
                } else {
                    self.enqueue_download_chunks(
                        &mut st,
                        &file_key,
                        control,
                        &request.download_id,
                        chunk_count,
                    )?
                };
                drop(st);
                if added > 0 {
                    self.inner.work_notify.notify_waiters();
                }
            }

            let processed = self.pump_once().await?;
            if processed == 0 {
                let now = self.now();
                let (deadline, frozen) = {
                    let st = lock(&self.inner.state);
                    let dc_id = st.scheduler.file_dc(&file_key).unwrap_or(entry.dc_id);
                    let flood = st
                        .scheduler
                        .flood_until(dc_id)
                        .filter(|ms| *ms > now);
                    let premium = st
                        .scheduler
                        .premium_wait_until(dc_id)
                        .filter(|ms| *ms > now);
                    let deadline = match (flood, premium) {
                        (Some(a), Some(b)) => Some(a.max(b)),
                        (Some(a), None) => Some(a),
                        (None, Some(b)) => Some(b),
                        (None, None) => None,
                    };
                    (deadline, st.scheduler.downloads_frozen())
                };
                if let Some(ms) = deadline {
                    let control_wait = control.notify.notified();
                    let progress_wait = self.inner.progress_notify.notified();
                    tokio::pin!(control_wait);
                    tokio::pin!(progress_wait);
                    control_wait.as_mut().enable();
                    progress_wait.as_mut().enable();
                    tokio::select! {
                        _ = &mut control_wait => {}
                        _ = &mut progress_wait => {}
                        _ = tokio::time::sleep(Duration::from_millis(ms - now)) => {}
                    }
                } else if frozen {
                    let control_wait = control.notify.notified();
                    let progress_wait = self.inner.progress_notify.notified();
                    tokio::pin!(control_wait);
                    tokio::pin!(progress_wait);
                    control_wait.as_mut().enable();
                    progress_wait.as_mut().enable();
                    tokio::select! {
                        _ = &mut control_wait => {}
                        _ = &mut progress_wait => {}
                    }
                } else {
                    tokio::task::yield_now().await;
                    if self.now() == now {
                        // Keep idle downloads off a tight spin if a policy blocks grants.
                        let notified = self.inner.progress_notify.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        if self.download_state(control) == DownloadState::Running
                            && self.failed_download_chunk(&entry, chunk_count).is_none()
                        {
                            let _ = tokio::time::timeout(
                                Duration::from_millis(IDLE_WAIT_HINT_MS),
                                notified,
                            )
                            .await;
                        }
                    }
                }
            }
        }

        let size = metadata.size;
        on_progress(FileDownloadProgress::Verifying {
            download_id: request.download_id.clone(),
            downloaded: size,
            total: Some(size),
        });
        part_file
            .flush()
            .map_err(|err| TransferError::Io {
                op: "flush_part",
                message: err.to_string(),
            })?;
        part_file
            .sync_all()
            .map_err(|err| TransferError::Io {
                op: "sync_part",
                message: err.to_string(),
            })?;
        let actual_len = part_file
            .metadata()
            .map_err(|err| TransferError::Io {
                op: "stat_part",
                message: err.to_string(),
            })?
            .len();
        drop(part_file);
        if actual_len != size {
            return Err(TransferError::Download(FileDownloadError::SizeMismatch {
                expected: size,
                actual: actual_len,
            }));
        }
        if dest.exists() {
            return Err(TransferError::Download(FileDownloadError::AlreadyExists {
                detail: dest.display().to_string(),
            }));
        }
        std::fs::rename(&part_path, &dest).map_err(|err| {
            TransferError::Download(FileDownloadError::PublishFailed {
                detail: err.to_string(),
            })
        })?;
        Ok(FileDownloadResult {
            path: dest.to_string_lossy().into_owned(),
            size,
            resumed,
        })
    }

    fn download_state(&self, control: &DownloadControl) -> DownloadState {
        *lock(&control.state)
    }

    fn enqueue_download_chunks(
        &self,
        st: &mut ServiceState,
        file_key: &str,
        control: &DownloadControl,
        download_id: &str,
        chunk_count: u64,
    ) -> Result<usize, TransferError> {
        let mut enqueued = 0usize;
        for index in 0..chunk_count {
            if self.download_state(control) != DownloadState::Running {
                break;
            }
            enqueued += self.enqueue_chunk(
                st,
                file_key,
                index,
                Priority::P2,
                RequestKind::Bulk,
                Some(download_id),
            )?;
        }
        Ok(enqueued)
    }

    fn cancel_owned_bulk_requests(&self, owner_id: &str) {
        let now = self.now();
        let mut st = lock(&self.inner.state);
        let ids: Vec<RequestId> = st
            .pending_requests
            .values()
            .filter(|pending| {
                pending.download_id.as_deref() == Some(owner_id)
                    && pending.kind == RequestKind::Bulk
            })
            .map(|pending| pending.request_id)
            .collect();
        for id in ids {
            cancel_pending_request(&mut st, id, now);
        }
    }

    /// Cancel queued/in-flight P2 bulk requests owned by a Telegram copy id.
    /// Cached chunks stay in the sparse cache; a later resume re-enqueues only
    /// what is still missing.
    pub fn cancel_copy_requests(&self, owner_id: &str) {
        self.cancel_owned_bulk_requests(owner_id);
    }

    fn failed_download_chunk(
        &self,
        entry: &FileEntry,
        chunk_count: u64,
    ) -> Option<TransferError> {
        let st = lock(&self.inner.state);
        for index in 0..chunk_count {
            if entry.cached.is_chunk_cached(index) {
                continue;
            }
            let key = ChunkKey {
                file_key: transfer_file_key(entry.metadata.peer_id, entry.metadata.message_id),
                index,
            };
            if let Some(err) = st.failed_chunks.get(&key) {
                return Some(err.clone());
            }
        }
        None
    }

    fn set_download_state(
        &self,
        download_id: &str,
        next: DownloadState,
    ) -> Result<(), TransferError> {
        let control = {
            let st = lock(&self.inner.state);
            st.downloads
                .get(download_id)
                .cloned()
                .ok_or(TransferError::UnknownDownload)?
        };
        *lock(&control.state) = next;
        control.notify.notify_waiters();
        if matches!(next, DownloadState::Paused | DownloadState::Cancelled) {
            self.cancel_owned_bulk_requests(download_id);
        }
        Ok(())
    }

    pub fn pause_download(&self, download_id: &str) -> Result<(), TransferError> {
        self.set_download_state(download_id, DownloadState::Paused)
    }

    pub fn resume_download(&self, download_id: &str) -> Result<(), TransferError> {
        self.set_download_state(download_id, DownloadState::Running)
    }

    pub fn cancel_download(&self, download_id: &str) -> Result<(), TransferError> {
        self.set_download_state(download_id, DownloadState::Cancelled)
    }
}

impl<T: TransferTransport> Inner<T> {
    fn cache_open(
        &self,
        file_key: &str,
        size: u64,
    ) -> Result<CachedFile, SparseCacheError> {
        self.cache.open_file(file_key, size)
    }
}

fn count_cached(file: &CachedFile) -> u64 {
    (0..file.chunk_count())
        .filter(|index| file.is_chunk_cached(*index))
        .count() as u64
}

fn cached_bytes(file: &CachedFile) -> u64 {
    (0..file.chunk_count())
        .filter(|index| file.is_chunk_cached(*index))
        .filter_map(|index| file.chunk_len(index))
        .map(|len| len as u64)
        .sum()
}

fn percent_of(downloaded: u64, total: u64) -> u8 {
    if total == 0 {
        return PERCENT_MAX as u8;
    }
    ((downloaded.saturating_mul(PERCENT_MAX)) / total).min(PERCENT_MAX) as u8
}

fn write_cached_chunks(
    cached: &CachedFile,
    range: std::ops::Range<u64>,
    part_file: &mut std::fs::File,
    written: &mut HashSet<u64>,
) -> Result<(), TransferError> {
    let chunk_size = super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
    for index in range {
        if written.contains(&index) || !cached.is_chunk_cached(index) {
            continue;
        }
        let Some(chunk) = cached.read_chunk(index).map_err(TransferError::Cache)? else {
            continue;
        };
        part_file
            .seek(SeekFrom::Start(index.saturating_mul(chunk_size)))
            .map_err(|err| TransferError::Io {
                op: "seek_part",
                message: err.to_string(),
            })?;
        part_file.write_all(&chunk).map_err(|err| TransferError::Io {
            op: "write_part",
            message: err.to_string(),
        })?;
        written.insert(index);
    }
    Ok(())
}

async fn download_cdn_range<T: TransferTransport>(
    transport: Arc<T>,
    context: &CdnContext,
    cached: &CachedFile,
    start_index: u64,
    chunk_count: u64,
) -> Result<u64, CdnError> {
    let downloader = CdnDownloader::with_master_dc(transport, context.master_dc_id);
    let mut total = 0u64;
    for index in start_index..start_index.saturating_add(chunk_count) {
        let bytes = downloader
            .download_chunk(&context.redirect, cached, index)
            .await?;
        total = total.saturating_add(bytes.len() as u64);
    }
    Ok(total)
}

type TransferFactory<T> =
    Box<dyn Fn(&TelegramConfig, Arc<FileSession>) -> Result<T, TelegramError> + Send + Sync>;

pub struct TelegramTransferService<T: TransferTransport> {
    cache_root: PathBuf,
    clock: ClockFn,
    notice_sink: PremiumNoticeSink,
    factory: TransferFactory<T>,
    inner: tokio::sync::Mutex<Option<Arc<TransferService<T>>>>,
}

impl<T: TransferTransport> TelegramTransferService<T> {
    #[cfg(test)]
    pub fn new<F>(cache_root: PathBuf, factory: F, clock: ClockFn) -> Self
    where
        F: Fn(&TelegramConfig, Arc<FileSession>) -> Result<T, TelegramError> + Send + Sync + 'static,
    {
        Self::new_with_notice_sink(cache_root, factory, clock, Arc::new(|_| {}))
    }

    pub fn new_with_notice_sink<F>(
        cache_root: PathBuf,
        factory: F,
        clock: ClockFn,
        notice_sink: PremiumNoticeSink,
    ) -> Self
    where
        F: Fn(&TelegramConfig, Arc<FileSession>) -> Result<T, TelegramError> + Send + Sync + 'static,
    {
        Self {
            cache_root,
            clock,
            notice_sink,
            factory: Box::new(factory),
            inner: tokio::sync::Mutex::new(None),
        }
    }

    pub async fn ensure(
        &self,
        config: &TelegramConfig,
        session: Arc<FileSession>,
    ) -> Result<Arc<TransferService<T>>, TransferError> {
        let mut slot = self.inner.lock().await;
        if let Some(existing) = slot.as_ref() {
            return Ok(Arc::clone(existing));
        }
        let transport = (self.factory)(config, session).map_err(|err| match err {
            TelegramError::NotConfigured => TransferError::NotConfigured,
            TelegramError::Network => TransferError::Transport(TransportError::Network),
            _ => TransferError::Transport(TransportError::Unavailable),
        })?;
        let service = Arc::new(
            TransferService::start_with_notice_sink(
                Arc::new(transport),
                self.cache_root.clone(),
                Arc::clone(&self.clock),
                Arc::clone(&self.notice_sink),
            )
            .await?,
        );
        service.start_worker();
        *slot = Some(Arc::clone(&service));
        Ok(service)
    }

    pub async fn current(&self) -> Option<Arc<TransferService<T>>> {
        self.inner.lock().await.clone()
    }

    pub async fn reset(&self) {
        let old = self.inner.lock().await.take();
        if let Some(service) = old {
            service.shutdown();
        }
    }
}

#[cfg(test)]
#[path = "transfer_tests.rs"]
pub(crate) mod tests;
