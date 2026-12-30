use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use crate::file_download::FileDownloadError;
use super::super::error::TelegramErrorPayload;
use super::super::scheduler::{
    CachedFile, CdnError, CdnRedirect, FileRefError, FileRefKey, FileReference, FileRefResolver,
    PremiumLimitNotice, Priority, RequestId, RequestKind, Scheduler, SchedulerError,
    SparseCacheError, SparseChunkCache, TransportError, UploadError, UploadFileRequest,
    BULK_PART_SIZE_BYTES, SPARSE_CHUNK_SIZE_BYTES,
};
use super::super::transport::TransferTransport;

pub type ClockFn = Arc<dyn Fn() -> u64 + Send + Sync>;
pub type PremiumNoticeSink = Arc<dyn Fn(PremiumLimitNotice) + Send + Sync>;

pub(super) const MS_PER_SECOND: u64 = 1_000;
pub(super) const IDLE_WAIT_HINT_MS: u64 = 100;
pub(super) const PERCENT_MAX: u64 = 100;
/// A 512 KiB bulk request covers this many 128 KiB sparse cache chunks.
pub(super) const CHUNKS_PER_BULK_REQUEST: u64 = BULK_PART_SIZE_BYTES / SPARSE_CHUNK_SIZE_BYTES;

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
    super::super::client::parse_peer_id(raw).and_then(|peer| peer.bot_api_dialog_id())
}

/// A transfer entry prepared for one copy operation. `file_key` is the
/// scoped key of the cache entry backing this copy (the persistent key for
/// disk-backed copies, or a per-copy RAM key).
pub struct PreparedTransfer {
    pub metadata: TelegramTransferMetadata,
    pub file_key: String,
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
    /// When set, `peer_id` + this id point at a split-copy manifest document
    /// and all parts are assembled into one file at `dest_path`.
    #[serde(default)]
    pub manifest_message_id: Option<i32>,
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

pub(super) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone)]
pub(super) struct FileEntry {
    pub(super) metadata: TelegramTransferMetadata,
    pub(super) key: FileRefKey,
    pub(super) cached: CachedFile,
    pub(super) dc_id: i32,
    pub(super) current_reference: FileReference,
    pub(super) reference_generation: u64,
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct ChunkKey {
    pub(super) file_key: String,
    pub(super) index: u64,
}

#[derive(Clone)]
pub(super) struct PendingRequest {
    pub(super) request_id: RequestId,
    pub(super) file_key: String,
    pub(super) start_index: u64,
    pub(super) chunk_count: u64,
    pub(super) priority: Priority,
    pub(super) kind: RequestKind,
    pub(super) download_id: Option<String>,
}

#[derive(Clone)]
pub(super) struct CdnContext {
    pub(super) redirect: CdnRedirect,
    pub(super) master_dc_id: i32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum DownloadState {
    Running,
    Paused,
    Cancelled,
}

pub(super) struct DownloadControl {
    pub(super) state: Mutex<DownloadState>,
    pub(super) notify: Notify,
}

pub(super) struct ServiceState {
    pub(super) scheduler: Scheduler,
    pub(super) files: HashMap<String, FileEntry>,
    /// Maps each covered cache chunk to the active scheduler request owning it.
    pub(super) chunk_requests: HashMap<ChunkKey, RequestId>,
    pub(super) pending_requests: HashMap<RequestId, PendingRequest>,
    pub(super) failed_chunks: HashMap<ChunkKey, TransferError>,
    pub(super) cdn_redirects: HashMap<String, CdnContext>,
    pub(super) downloads: HashMap<String, Arc<DownloadControl>>,
    pub(super) worker_handle: Option<JoinHandle<()>>,
    pub(super) shutdown: bool,
}

pub(super) struct Inner<T: TransferTransport> {
    pub(super) transport: Arc<T>,
    pub(super) resolver: FileRefResolver<Arc<T>>,
    pub(super) cache: SparseChunkCache,
    pub(super) clock: ClockFn,
    pub(super) notice_sink: PremiumNoticeSink,
    pub(super) state: Mutex<ServiceState>,
    pub(super) pump_lock: tokio::sync::Mutex<()>,
    pub(super) work_notify: Notify,
    pub(super) progress_notify: Notify,
    pub(super) dc_ids: Vec<i32>,
}

pub struct TransferService<T: TransferTransport> {
    pub(super) inner: Arc<Inner<T>>,
}

pub(super) struct WorkItem {
    pub(super) grant_id: RequestId,
    pub(super) file_key: String,
    pub(super) file_ref_key: FileRefKey,
    pub(super) start_index: u64,
    pub(super) chunk_count: u64,
    pub(super) cached: CachedFile,
    pub(super) reference_generation: u64,
    pub(super) cdn: Option<CdnContext>,
    pub(super) request: UploadFileRequest,
}

pub(super) enum WorkOutcome {
    Bytes(Vec<u8>),
    CdnCached(u64),
    Redirect(CdnRedirect),
    UploadError(UploadError),
    CdnError(CdnError),
}

pub(super) fn remove_pending_request(
    st: &mut ServiceState,
    request_id: RequestId,
) -> Option<PendingRequest> {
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

pub(super) fn cancel_pending_request(st: &mut ServiceState, request_id: RequestId, now: u64) {
    match st.scheduler.cancel(request_id, now) {
        Ok(()) | Err(SchedulerError::UnknownRequest(_)) => {}
        Err(err) => log::warn!(
            "[telegram][transfer] scheduler cancel rejected request {request_id}: {err}"
        ),
    }
    remove_pending_request(st, request_id);
}
