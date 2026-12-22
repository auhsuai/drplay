//! Wire types and the error vocabulary.
//!
//! Everything here is part of the engine's public API: `UploadRequest` is what
//! the P2 command receives from the frontend, `UploadProgress` is what it sends
//! back over the `Channel`, and `UploadError::code` is the stable slug the UI
//! maps to a localised message.

use serde::{Deserialize, Serialize};

use super::redact::sanitize_error_detail;

/// What the P2 command passes to the engine.
///
/// `chunk_size` comes from the Settings UI; `0` (or any value that is not a
/// legal chunk size) falls back to the default through
/// `chunk::normalize_chunk_size`, so a caller that never sends the field still
/// uploads correctly.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadRequest {
    pub upload_id: String,
    /// Absolute path of the file on disk.
    pub file_path: String,
    /// Destination folder on Drive.
    pub parent_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub total_size: u64,
    /// Chunk size in bytes for the resumable upload, chosen by the user in
    /// Settings. Must be a power of two in
    /// `[MIN_CHUNK_SIZE, MAX_CHUNK_SIZE]`; the engine normalises instead of
    /// rejecting, so a stale settings value can never block an upload.
    #[serde(default)]
    pub chunk_size: u64,
    pub token: String,
    /// A resumable session the frontend persisted before the app closed. P5a.
    ///
    /// `Some` means "do not create a new session": the engine asks this session
    /// how many bytes it holds and continues from there. `#[serde(default)]`
    /// keeps every older caller working — the field is simply absent.
    #[serde(default)]
    pub resume_session_uri: Option<String>,
    /// The Drive file id this upload owns, minted by `files.generateIds` (P6).
    ///
    /// A pre-generated id makes the upload idempotent: Drive answers `409` to a
    /// second creation request for the same id instead of creating a second
    /// file, so a retry after a lost answer reports the file that is already
    /// there. `None` means "the engine mints one before creating the session";
    /// a transport that cannot mint ids keeps the pre-P6 behaviour. Not a
    /// secret — a file id is not a credential, unlike the session URI.
    #[serde(default)]
    pub client_generated_id: Option<String>,
    /// An existing Drive file id to replace in place via resumable `PATCH`
    /// (Slice 2). `Some` means "update this file's content", never "create a
    /// file": no id is minted, no `409` read-back runs, and the result reports
    /// this id. It is NOT an idempotency id.
    #[serde(default)]
    pub replace_file_id: Option<String>,
    /// Actual name to send to Drive when it differs from `file_name` (Slice 2).
    #[serde(default)]
    pub effective_file_name: Option<String>,
}

/// What the engine reports once Drive has accepted the file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadResult {
    pub file_id: String,
    pub name: String,
    pub size: u64,
    pub md5_checksum: Option<String>,
}

/// One Drive child returned by `files.list` for duplicate-name lookup.
///
/// `size` is normalized from Drive's int64-as-string (or number) and is
/// `None` when the item did not report a size (e.g. a Google-native doc).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveChildEntry {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub size: Option<u64>,
    pub md5_checksum: Option<String>,
    pub modified_time: Option<String>,
}

/// Progress event sent over the Tauri `Channel` (P2). Mirrors
/// `FileDownloadProgress`: a tagged enum so the frontend switches on `stage`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub enum UploadProgress {
    // NOTE: the enum-level `rename_all` renames the variant names only; the
    // field names of a struct variant need their own `rename_all`, otherwise
    // the wire JSON would carry `upload_id` while the frontend reads
    // `uploadId`.
    #[serde(rename_all = "camelCase")]
    Uploading {
        upload_id: String,
        uploaded: u64,
        total: u64,
        percent: Option<u8>,
        speed_bytes_per_sec: Option<u64>,
        paused: bool,
    },
    /// Every byte is with Drive; the session is being closed and the file id
    /// resolved.
    #[serde(rename_all = "camelCase")]
    Finalizing { upload_id: String },
    /// The resumable session exists (created now, or resumed from the URI the
    /// frontend handed back). Emitted before the first chunk, so the UI can
    /// persist the URI and resume this upload after a restart.
    ///
    /// `session_uri` is a signed write credential for this one file: nothing
    /// logs it, and it is never put into an error message. `file_id` is the
    /// pre-generated Drive id the upload owns (P6) and is NOT a credential: the
    /// UI persists it so a retry cannot create a second file.
    #[serde(rename_all = "camelCase")]
    Session {
        upload_id: String,
        session_uri: String,
        total: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        file_id: Option<String>,
    },
}

/// An inclusive byte range of the file, plus the total size — everything a
/// `Content-Range` header needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
    pub total: u64,
}

impl ByteRange {
    /// `bytes <start>-<end>/<total>` — Drive's `Content-Range` grammar for an
    /// upload chunk (`end` is inclusive, unlike HTTP download ranges).
    pub fn content_range(&self) -> String {
        format!("bytes {}-{}/{}", self.start, self.end, self.total)
    }
}

/// What one chunk request (or one status query) tells the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChunkOutcome {
    /// `308`: the session is alive, and `next_offset` is the first byte it
    /// still wants. It may be *less* than the end of the chunk just sent.
    Incomplete { next_offset: u64 },
    /// `200`/`201`: the file exists.
    Complete { file: UploadResult },
}

/// What one session-creation request tells the engine (P6).
///
/// A `409` is not an error once the request carries a pre-generated id: Drive
/// uses it to say "this id already names a finished file", so the retry that
/// would have uploaded the file twice is answered by the file it already made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InitiateOutcome {
    /// `200`: a resumable session was created; the `Location` header is the URI.
    Started { session_uri: String },
    /// `409` on a request that carried `client_generated_id`: the file exists.
    AlreadyExists { file_id: String },
}

/// Everything that can go wrong while uploading one file.
///
/// [`UploadError::code`] is a stable snake_case slug the frontend maps to a
/// localised message (the same contract as `FileDownloadError::code`), so
/// renaming a slug is a breaking change for the UI. `Display` never embeds the
/// access token or the session URI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UploadError {
    /// The user cancelled. Nothing is deleted on Drive.
    Cancelled,
    /// Reserved for a future "pause and hand control back" mode. The default
    /// engine waits in place for a resume instead (see `UploadControl`), so
    /// this variant exists only so the frontend's error table has one slug per
    /// state.
    Paused,
    /// 404/410: the resumable session is gone (expired or abandoned). The
    /// file-level loop retries with a brand-new session from byte 0.
    SessionExpired,
    /// The file is bigger than Drive's per-file ceiling.
    TooLarge { total: u64, max: u64 },
    /// Zero-byte files: `Content-Range` has no defined form for them, and
    /// Drive wants an empty multipart request instead.
    EmptyFile,
    /// 401 and no usable token afterwards (no refresh source, or it failed).
    Auth { detail: Option<String> },
    /// 429 (or 403 whose body names a usage limit).
    RateLimited { retry_after_secs: Option<u64> },
    /// Transport-level failure: DNS, TLS, connection reset, stall, timeout.
    Network { detail: String },
    /// The server answered, but not with a usable status.
    Server { status: u16, detail: Option<String> },
    /// A read of the source file failed, or the file no longer matches
    /// `total_size`.
    Io { detail: String },
    /// The server answered with something the protocol does not allow (no
    /// `Location` on a session, a `Range` that moves backwards, a final size
    /// that disagrees with the file).
    InvalidResponse { detail: String },
}

impl UploadError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::Paused => "paused",
            Self::SessionExpired => "session_expired",
            Self::TooLarge { .. } => "too_large",
            Self::EmptyFile => "empty_file",
            Self::Auth { .. } => "auth",
            Self::RateLimited { .. } => "rate_limited",
            Self::Network { .. } => "network",
            Self::Server { .. } => "server",
            Self::Io { .. } => "io",
            Self::InvalidResponse { .. } => "invalid_response",
        }
    }

    /// Whether another attempt with the same request could plausibly succeed.
    /// A lost session is *not* retryable here: it needs a new session, which is
    /// the file-level loop's job ([`UploadError::SessionExpired`]).
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Network { .. } | Self::RateLimited { .. } => true,
            // 408 Request Timeout is the transient server-side twin of a socket
            // timeout; 5xx is Drive being overloaded. Other 4xx (permission,
            // quota, malformed request) are terminal.
            Self::Server { status, .. } => *status == 408 || (500..=599).contains(status),
            _ => false,
        }
    }

    /// `Retry-After` seconds carried by a rate-limit error, if any.
    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::RateLimited { retry_after_secs } => *retry_after_secs,
            _ => None,
        }
    }
}

impl std::fmt::Display for UploadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cancelled => write!(f, "the upload was cancelled"),
            Self::Paused => write!(f, "the upload is paused"),
            Self::SessionExpired => {
                write!(f, "the upload session expired before the file was complete")
            }
            Self::TooLarge { total, max } => {
                write!(f, "the file is {total} bytes, over the {max} byte limit")
            }
            Self::EmptyFile => write!(f, "an empty file cannot be uploaded"),
            Self::Auth { detail } => {
                write!(f, "the Google sign-in expired")?;
                if let Some(detail) = detail {
                    let detail = sanitize_error_detail(detail);
                    if !detail.is_empty() {
                        write!(f, " — {detail}")?;
                    }
                }
                Ok(())
            }
            Self::RateLimited { .. } => write!(f, "Google Drive is rate limiting uploads"),
            Self::Network { detail } => write!(f, "a network error occurred: {detail}"),
            // The `the server answered with HTTP {status}` prefix stays byte
            // for byte stable (the frontend classifies on the text before the
            // first `:`); the server's own reason is appended after it.
            Self::Server { status, detail } => {
                write!(f, "the server answered with HTTP {status}")?;
                let reason = detail
                    .as_deref()
                    .map(sanitize_error_detail)
                    .unwrap_or_default();
                if !reason.is_empty() {
                    write!(f, " — {reason}")?;
                }
                Ok(())
            }
            Self::Io { detail } => write!(f, "reading the upload source failed: {detail}"),
            Self::InvalidResponse { detail } => {
                write!(f, "the upload session answered unexpectedly: {detail}")
            }
        }
    }
}

impl std::error::Error for UploadError {}

/// The command error string (P2): a stable code prefix, then user-safe prose.
pub fn upload_error_message(error: &UploadError) -> String {
    format!("{}: {error}", error.code())
}
