use std::future::Future;
use std::pin::Pin;

use super::cdn::CdnRedirect;
use super::config::{DcOptionInfo, RuntimeLimits};
use super::core::RequestKind;
use super::file_ref::FileReference;

/// Boxed future seam matching the existing `telegram::client::BoxFut` style.
pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// One planned `upload.getFile` call routed to a selected DC route.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadFileRequest {
    pub dc_id: i32,
    pub address: String,
    pub port: u16,
    pub media_only: bool,
    pub file_key: String,
    pub offset: u64,
    pub limit: u32,
    pub kind: RequestKind,
    /// Fresh document reference attached by the transfer service. `None` when
    /// the caller asks the transport to resolve it itself.
    pub file_reference: Option<FileReference>,
}

/// RPC/transport failure mapped from Telegram's `upload.getFile` response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UploadError {
    /// `FLOOD_WAIT_X`.
    FloodWait { seconds: u64 },
    /// `FLOOD_PREMIUM_WAIT_X` (free accounts only).
    PremiumFloodWait { seconds: u64 },
    /// `FILE_MIGRATE_X`: file lives on DC X.
    FileMigrate { dc_id: i32 },
    /// `FILE_REFERENCE_EXPIRED`: refresh the document file_reference and retry.
    FileReferenceExpired,
    /// `FILE_REFERENCE_INVALID`: refresh the document file_reference and retry.
    FileReferenceInvalid,
    /// `upload.getFile` answered `upload.fileCdnRedirect` to CDN DC `dc_id`.
    CdnRedirect { dc_id: i32 },
    /// `upload.getFile` answered `upload.fileCdnRedirect` with the token,
    /// AES key/IV and file hashes needed to run the CDN downloader.
    CdnRedirectWithMetadata(Box<CdnRedirect>),
    /// Transient network/server failure (counts toward AIMD and breaker).
    Retryable,
    /// Permanent failure for this request (invalid offset, etc.).
    Fatal,
}

impl std::fmt::Display for UploadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::FloodWait { seconds } => write!(f, "FLOOD_WAIT_{seconds}"),
            Self::PremiumFloodWait { seconds } => write!(f, "FLOOD_PREMIUM_WAIT_{seconds}"),
            Self::FileMigrate { dc_id } => write!(f, "FILE_MIGRATE_{dc_id}"),
            Self::FileReferenceExpired => write!(f, "FILE_REFERENCE_EXPIRED"),
            Self::FileReferenceInvalid => write!(f, "FILE_REFERENCE_INVALID"),
            Self::CdnRedirect { dc_id } => write!(f, "CDN_REDIRECT_{dc_id}"),
            Self::CdnRedirectWithMetadata(redirect) => {
                write!(f, "CDN_REDIRECT_{}", redirect.dc_id)
            }
            Self::Retryable => write!(f, "retryable transport error"),
            Self::Fatal => write!(f, "fatal request error"),
        }
    }
}

/// Failure of runtime config / DC option fetches (`help.getAppConfig`,
/// `help.getConfig`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    Timeout,
    Network,
    Protocol(String),
    Unavailable,
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Timeout => write!(f, "timed out"),
            Self::Network => write!(f, "network error"),
            Self::Protocol(msg) => write!(f, "protocol error: {msg}"),
            Self::Unavailable => write!(f, "transport unavailable"),
        }
    }
}

/// Minimal transport seam. Slice B wires the real grammers implementation;
/// tests use a scripted fake.
pub trait UploadTransport: Send + Sync + 'static {
    /// Whether this transport can actually dial media-only DC endpoints and
    /// therefore honor the higher media-only route caps. Transports that dial
    /// the regular DC connection (grammers 0.12) must return `false`.
    fn supports_media_only(&self) -> bool {
        true
    }

    fn upload_get_file<'a>(
        &'a self,
        request: UploadFileRequest,
    ) -> BoxFut<'a, Result<Vec<u8>, UploadError>>;

    fn fetch_runtime_limits(&self) -> BoxFut<'_, Result<RuntimeLimits, TransportError>>;

    fn fetch_dc_options(&self) -> BoxFut<'_, Result<Vec<DcOptionInfo>, TransportError>>;
}
