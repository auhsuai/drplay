//! Shared value types of the localhost stream proxy: the error-sink contract
//! and the context handed to both the upstream fetch and the response
//! mirroring half. Keeping them here makes the module graph a DAG:
//! `server` -> {`upstream`, `response`, `types`}, `upstream` -> `types`,
//! `response` -> `types`.

use std::{
    collections::HashMap, future::Future, io, path::PathBuf, pin::Pin, sync::Arc, time::Duration,
};

use bytes::Bytes;
use http_body_util::combinators::UnsyncBoxBody;

use super::hhpanda::HhpandaStreamHub;
use super::sieutamphim::SieutamphimStreamHub;
use super::source3::Source3StreamHub;
use super::sports::SportsStreamHub;
use super::TokenSource;
use crate::telegram::scheduler::FarSeekOutcome;
use crate::telegram::transfer::{TelegramTransferMetadata, TransferError};

/// Notified exactly once per failed file request with the fileId and a status:
/// a synthesized 502/504, the real upstream status for a non-2xx pass-through,
/// `BODY_ERROR_STATUS` when the upstream body fails mid-stream (the client has
/// already received its headers), or `IDLE_ABORT_STATUS` when the upstream body
/// stalls and the response is aborted. Never fired for 405/404-path/400 (not
/// file failures).
pub(crate) type ErrorSink = Arc<dyn Fn(String, u16) + Send + Sync>;

/// Telegram transfer seam injected into the proxy. Production wires it to
/// `TelegramState` (lazy `ensure` on the real Grammers client); tests inject
/// an adapter over a fake `TransferService`.
pub(crate) trait TelegramStreamSource: Send + Sync + 'static {
    fn prepare<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
    ) -> Pin<Box<dyn Future<Output = Result<TelegramTransferMetadata, TransferError>> + Send + 'a>>;

    fn next_slice<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        end: u64,
        wait_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, TransferError>> + Send + 'a>>;

    fn far_seek<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
        new_offset: u64,
    ) -> Pin<Box<dyn Future<Output = Result<FarSeekOutcome, TransferError>> + Send + 'a>>;

    /// Persistent cache root of the Telegram transfer cache, used by the
    /// virtual multi-part route. `None` means no cache is configured and the
    /// route answers 503 instead of guessing a temp directory.
    fn cache_root(&self) -> Option<PathBuf> {
        None
    }
}

/// Status reported to the error sink when the upstream body errors mid-stream
/// (connection reset / early EOF after 200/206 already went on the wire): the
/// response is truncated, same class of client-visible failure as the idle
/// abort, so it is reported as a synthesized 502.
pub(super) const BODY_ERROR_STATUS: u16 = 502;

/// Status reported to the error sink when the upstream body goes idle
/// mid-stream and the response is aborted. The client has already received
/// 200/206 and sees a broken body instead; 499 never appears on the wire.
/// `pub(crate)` so stream_proxy's own tests can assert the exact reported status
/// instead of hardcoding 499 next to the constant.
pub(crate) const IDLE_ABORT_STATUS: u16 = 499;

/// Retry timing for retryable upstream statuses: one base delay per retry
/// (production: 1s then 2s, with ±20% jitter added by `upstream`) and the
/// ceiling for a numeric upstream `Retry-After` (production: 5s). A struct so
/// tests can shrink the waits instead of sleeping real backoffs.
#[derive(Clone, Copy)]
pub(crate) struct RetryPolicy {
    pub(super) backoffs: [Duration; 2],
    pub(super) retry_after_cap: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            backoffs: [Duration::from_secs(1), Duration::from_secs(2)],
            retry_after_cap: Duration::from_secs(5),
        }
    }
}

pub(crate) struct ProxyContext {
    pub(super) client: reqwest::Client,
    pub(super) base_url: String,
    /// Random per-process path capability: every stream URL must carry it
    /// (`/stream/{capability}/{fileId}`), so knowing only the port does not
    /// let another local process read the owner's Drive files. Never logged.
    pub(super) capability: String,
    pub(super) tokens: Arc<dyn TokenSource>,
    pub(super) headers_timeout: Duration,
    pub(super) body_idle_timeout: Duration,
    pub(super) sink: ErrorSink,
    pub(super) telegram: Option<Arc<dyn TelegramStreamSource>>,
    /// HHPanda relay sessions + upstream client (shared with the Tauri commands).
    pub(super) hhpanda: Arc<HhpandaStreamHub>,
    /// sieutamphim relay sessions + upstream client (shared with the Tauri commands).
    pub(super) sieutamphim: Arc<SieutamphimStreamHub>,
    /// Video source 3 relay sessions + upstream client (shared with the Tauri commands).
    pub(super) source3: Arc<Source3StreamHub>,
    /// Live sports relay sessions + upstream client (shared with the Tauri commands).
    pub(super) sports: Arc<SportsStreamHub>,
    /// Last Range start requested per `(peer_id, message_id)`; a new request
    /// at least `FAR_SEEK_THRESHOLD_BYTES` away triggers `far_seek`.
    pub(super) telegram_offsets: std::sync::Mutex<HashMap<(i64, i32), u64>>,
    /// Shared virtual multi-part cache instances keyed by the Telegram cache
    /// root they were opened for. Kept in the proxy so partial chunk fills
    /// survive across requests in this process.
    pub(super) virtual_caches:
        std::sync::Mutex<HashMap<PathBuf, Arc<super::virtual_file::VirtualCacheStore>>>,
    pub(super) retry: RetryPolicy,
}

/// Fixed-message or streamed upstream body. Un-sync because reqwest's byte
/// stream is `Send` but not provably `Sync`; hyper only needs `Send`.
pub(crate) type ProxyBody = UnsyncBoxBody<Bytes, io::Error>;
