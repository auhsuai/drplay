use serde::{Deserialize, Serialize};
use std::time::Duration;

/// No byte for this long mid-stream: the network is dead, not slow. The
/// header phase has its own (shorter) deadline in the transport; this only
/// bounds gaps between body chunks, so a multi-GB file is never cut off for
/// being large.
pub(super) const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// Bound on the wait for response *headers* (connect + TLS + the server's
/// answer), applied per request in `HttpFileTransport::fetch`. The body is
/// deliberately excluded: a large file is bounded by [`IDLE_TIMEOUT`] between
/// chunks, never by total size. A peer that accepts the socket but never
/// answers would otherwise wedge the attempt (and the claimed id) forever.
pub(super) const HEADER_TIMEOUT: Duration = Duration::from_secs(15);
/// How many network attempts (each a fresh request, resumed from the current
/// `.part` length) before the download gives up. The 401 token refresh does
/// not consume an attempt.
pub(super) const MAX_ATTEMPTS: u32 = 3;
/// Drive redirects `files/{id}?alt=media` to a signed host; each hop is
/// followed manually so the credential policy can be applied per hop
/// (`Authorization` only to the start URL's origin, never cross-origin).
pub(super) const MAX_REDIRECTS: u32 = 10;
/// Buffered writer capacity for the `.part` file. 64 KiB keeps syscalls low
/// without holding a meaningful amount of memory.
pub(super) const WRITE_BUF_CAPACITY: usize = 64 * 1024;
/// How much *new* streamed data may land in the `.part` file before the
/// resume sidecar is refreshed. A process kill (app closed, crash, OS kill)
/// drops the download future without running the cancel / pause / retry
/// branches, so without a periodic checkpoint the `.part` bytes are orphaned
/// and the next run discards them and restarts from zero. The writer is
/// flushed first and the persisted `downloaded` is the real file length, so
/// each checkpoint is a flushed prefix the next run can safely trim back to
/// rather than a buffered count a kill could lose. The segmented engine uses
/// it as the *upper bound* for its own per-segment interval
/// ([`segment_persist_bytes`]), because a segment is often shorter than this.
pub(super) const SIDECAR_PERSIST_BYTES: u64 = 8 * 1024 * 1024;
/// How many HTTP Range requests one segmented file may have in flight at
/// once. Drive tolerates a handful of parallel ranges per file; eight keeps
/// a single file moving without looking like a scrape or multiplying the
/// per-user rate limit.
pub(super) const MAX_SEGMENT_CONNECTIONS: usize = 8;
/// Below this total the segmented engine is not worth its bookkeeping (a
/// short file arrives in one round trip anyway), so the single-stream engine
/// runs unchanged: same request shape, same v1 sidecar, same resume rules.
pub(super) const MIN_PARALLEL_TOTAL: u64 = 32 * 1024 * 1024;
/// Never slice a segment thinner than this, even when that produces fewer
/// than [`MAX_SEGMENT_CONNECTIONS`] segments: tiny ranges cost a full HTTP
/// round trip each and can trip Drive's per-request rate limit.
pub(super) const MIN_SEGMENT_BYTES: u64 = 4 * 1024 * 1024;
/// Floor for a segmented checkpoint interval, so a short segment is still
/// checkpointed at a useful granularity instead of on every chunk.
pub(super) const MIN_SEGMENT_PERSIST_BYTES: u64 = 1024 * 1024;
/// Bytes read at a time when re-hashing a resumed `.part` prefix.
pub(super) const HASH_READ_CHUNK: usize = 1024 * 1024;
/// Rename retries on Windows: antivirus/indexer can briefly hold a fresh
/// file, so a single failed rename is not a failed download.
pub(super) const RENAME_RETRIES: u32 = 3;
/// Progress is emitted at most this often, or immediately when the whole
/// percent advances (same shape as `playback_runtime::download`).
pub(super) const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(200);
pub(super) const PROGRESS_PERCENT_STEP: u64 = 1;

/// Drive API origin for `files/{id}?alt=media`.
pub(super) const DRIVE_FILES_URL: &str = "https://www.googleapis.com/drive/v3/files";

/// Longest slice of a server error body quoted into an error message. A
/// Drive error body is a short JSON object; 500 characters is enough for the
/// reason plus its message, and small enough that a log line stays readable.
pub(super) const MAX_ERROR_DETAIL_CHARS: usize = 500;

/// A run of this many credential characters is treated as an opaque secret
/// (a bearer token or API key) instead of prose, and replaced by
/// [`REDACTED`]. Real Drive error messages are camelCase reasons whose
/// longest runs are well under this length, so prose is never mangled.
pub(super) const MIN_SECRET_RUN_CHARS: usize = 40;

/// What a redacted credential becomes in a message.
pub(super) const REDACTED: &str = "[redacted]";

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// What the frontend passes to `start_file_download`.
///
/// `expected_size` / `md5` come from a `files.get?fields=size,md5Checksum`
/// call the frontend makes before starting; both are optional because the
/// metadata call itself can fail — the download then falls back to the
/// `Content-Length` / `Content-Range` the server reports, and to the size
/// gate only when no MD5 is available.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDownloadRequest {
    pub download_id: String,
    pub file_id: String,
    pub dest_path: String,
    pub token: String,
    pub expected_size: Option<u64>,
    pub md5: Option<String>,
    /// Drive resourceKey for link-shared files. Absent/empty keeps the request
    /// header-free and behavior unchanged.
    #[serde(default)]
    pub resource_key: Option<String>,
}

/// Returned by `start_file_download` when the file is on disk.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDownloadResult {
    pub path: String,
    pub size: u64,
    pub resumed: bool,
}

/// Progress event sent over the Tauri `Channel`.
///
/// `total` / `percent` are `None` — never zero — when the length is unknown,
/// so the UI cannot mistake "no Content-Length" for a determinate bar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub enum FileDownloadProgress {
    // NOTE: the enum-level `rename_all` only renames the variant names;
    // struct-variant field names need their own `rename_all` (serde does
    // not inherit it into variants). Without this the wire JSON would
    // carry `download_id` / `speed_bytes_per_sec` while the frontend
    // Channel type reads `downloadId` / `speedBytesPerSec`.
    #[serde(rename_all = "camelCase")]
    Downloading {
        download_id: String,
        downloaded: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        total: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        percent: Option<u8>,
        #[serde(skip_serializing_if = "Option::is_none")]
        speed_bytes_per_sec: Option<u64>,
        paused: bool,
    },
    #[serde(rename_all = "camelCase")]
    Verifying {
        download_id: String,
        downloaded: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        total: Option<u64>,
    },
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// Everything that can go wrong while downloading one user file.
///
/// `code()` is a stable snake_case slug: the frontend branches on the prefix
/// before the first `": "` to pick a localised message, so changing a slug
/// is a breaking change for the UI. `Display` never embeds our token, a
/// signed download URL, or a checksum. [`FileDownloadError::HttpStatus`] may
/// quote the *server's own* error body for context; that quote is truncated
/// and credential-redacted by [`sanitize_error_detail`] before it can reach
/// a log line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileDownloadError {
    /// Transport-level failure (DNS, TLS, connection reset, stream cut).
    Network { detail: String },
    /// The server answered, but not with a usable status.
    ///
    /// `detail` is the (already truncated) body of the server's own error
    /// response, when the transport managed to read one — a Drive 403 says
    /// *why* it refused, and that reason is the only actionable part of the
    /// failure for the user. It is never required: a redirect with no
    /// `Location` header, for instance, has no body to quote.
    HttpStatus { status: u16, detail: Option<String> },
    /// 404/410: the file is gone from Drive (deleted or trashed).
    FileMissing { status: u16 },
    /// 403 that is not a rate limit: the account may not download this file.
    Forbidden { status: u16 },
    /// 429, or 403 whose body names a Drive usage-limit reason.
    RateLimited { retry_after_secs: Option<u64> },
    /// 401, and the one token refresh did not produce a usable token.
    Unauthorized,
    /// The token refresh itself failed (vault unreadable, endpoint error).
    AuthRefresh { detail: String },
    /// No byte arrived for [`IDLE_TIMEOUT`] mid-stream.
    IdleTimeout,
    /// The user cancelled. Not a failure: the `.part` file is kept for resume.
    Cancelled,
    /// A download with this id is already running in this process.
    AlreadyInProgress,
    /// The destination path is unusable (empty name, parent not a directory).
    InvalidPath { detail: String },
    /// The destination already holds a file that is NOT the complete
    /// expected download (wrong size, or no expected size to compare
    /// against). The bulk-download flow treats this as a per-file failure
    /// instead of silently overwriting the user's file: `std::fs::rename`
    /// on Windows refuses to replace an existing file anyway, so
    /// downloading first and failing at publish would waste the transfer.
    AlreadyExists { detail: String },
    /// Not enough free space on the destination volume.
    InsufficientSpace { needed: u64, available: u64 },
    /// The finished byte count differs from the expected size.
    SizeMismatch { expected: u64, actual: u64 },
    /// The finished MD5 differs from Drive's `md5Checksum`.
    ChecksumMismatch,
    /// The verified file could not be renamed into place.
    PublishFailed { detail: String },
    /// A write/flush/sync of the `.part` file failed (incl. disk full).
    Io { detail: String },
}

impl FileDownloadError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Network { .. } => "network",
            Self::HttpStatus { .. } => "http_status",
            Self::FileMissing { .. } => "file_missing",
            Self::Forbidden { .. } => "forbidden",
            Self::RateLimited { .. } => "rate_limited",
            Self::Unauthorized => "unauthorized",
            Self::AuthRefresh { .. } => "auth_refresh",
            Self::IdleTimeout => "idle_timeout",
            Self::Cancelled => "cancelled",
            Self::AlreadyInProgress => "already_in_progress",
            Self::InvalidPath { .. } => "invalid_path",
            Self::AlreadyExists { .. } => "already_exists",
            Self::InsufficientSpace { .. } => "insufficient_space",
            Self::SizeMismatch { .. } => "size_mismatch",
            Self::ChecksumMismatch => "checksum_mismatch",
            Self::PublishFailed { .. } => "publish_failed",
            Self::Io { .. } => "io",
        }
    }

    /// Whether the attempt loop may retry this error with a fresh request.
    /// Cancellation, verification failures and user/path errors are never
    /// retried: retrying them can only repeat the same outcome.
    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::Network { .. }
                | Self::HttpStatus { .. }
                | Self::RateLimited { .. }
                | Self::IdleTimeout
                | Self::Io { .. }
        )
    }

    /// Retry-After seconds carried by a rate-limit error, if the server sent
    /// one.
    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::RateLimited { retry_after_secs } => *retry_after_secs,
            _ => None,
        }
    }
}

impl std::fmt::Display for FileDownloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Network { detail } => write!(f, "a network error occurred: {detail}"),
            // Keep the `the server answered with HTTP {status}` prefix byte
            // for byte: the frontend classifies on the text before the first
            // `:`, and existing tests pin this exact sentence. The server's
            // own reason is appended, never prepended, so the slug prefix and
            // that first `:` are unmoved no matter what the body contains.
            Self::HttpStatus { status, detail } => {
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
            Self::FileMissing { status } => {
                write!(
                    f,
                    "the file is no longer available on Google Drive (HTTP {status})"
                )
            }
            Self::Forbidden { status } => {
                write!(f, "this account may not download the file (HTTP {status})")
            }
            Self::RateLimited { .. } => write!(f, "Google Drive is rate limiting downloads"),
            Self::Unauthorized => {
                write!(f, "the Google sign-in expired and could not be refreshed")
            }
            Self::AuthRefresh { detail } => {
                write!(f, "refreshing the Google sign-in failed: {detail}")
            }
            Self::IdleTimeout => write!(
                f,
                "the download stalled: no data arrived for {IDLE_TIMEOUT:?}"
            ),
            Self::Cancelled => write!(f, "the download was cancelled"),
            Self::AlreadyInProgress => write!(f, "a download with this id is already running"),
            Self::AlreadyExists { detail } => {
                write!(f, "a file already exists at the destination: {detail}")
            }
            Self::InvalidPath { detail } => write!(f, "the destination path is unusable: {detail}"),
            Self::InsufficientSpace { needed, available } => write!(
                f,
                "not enough free space: need {needed} bytes, {available} available"
            ),
            Self::SizeMismatch { expected, actual } => {
                write!(
                    f,
                    "the downloaded size ({actual}) differs from the expected size ({expected})"
                )
            }
            Self::ChecksumMismatch => {
                write!(f, "the download does not match the file on Google Drive")
            }
            Self::PublishFailed { detail } => write!(
                f,
                "the finished file could not be moved into place: {detail}"
            ),
            Self::Io { detail } => write!(f, "writing the download failed: {detail}"),
        }
    }
}

impl std::error::Error for FileDownloadError {}

/// The command error string: a stable code prefix, then user-safe prose.
pub fn download_error_message(error: &FileDownloadError) -> String {
    format!("{}: {error}", error.code())
}

/// `true` for characters that appear in credentials but rarely in 40+ char
/// prose runs (base64url, JWT, API-key alphabets plus their punctuation).
fn is_credential_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '~' | '+' | '/' | '=')
}

/// Make a server-supplied error body safe to embed in a one-line message.
///
/// The body comes from Google, not from us, so it cannot carry *our*
/// credentials. It can still echo a signed URL or a token a proxy or a debug
/// build put in its response, and this string ends up in logs, so:
///
/// 1. every control character (including `\n` / `\r`) becomes a space and
///    whitespace runs collapse, so the message stays one log line;
/// 2. any run of [`MIN_SECRET_RUN_CHARS`] or more credential characters is
///    replaced by [`REDACTED`] — prose has no such run, a token always does;
/// 3. the result is cut to [`MAX_ERROR_DETAIL_CHARS`] characters (chars, not
///    bytes, so a multi-byte character is never split).
pub(super) fn sanitize_error_detail(raw: &str) -> String {
    let mut spaced = String::with_capacity(raw.len());
    let mut last_was_space = true;
    for ch in raw.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !last_was_space {
                spaced.push(' ');
            }
            last_was_space = true;
        } else {
            spaced.push(ch);
            last_was_space = false;
        }
    }
    let trimmed = spaced.trim();

    let mut redacted = String::with_capacity(trimmed.len());
    let mut run_start = 0usize;
    let mut run_len = 0usize;
    for (idx, ch) in trimmed.char_indices() {
        if is_credential_char(ch) {
            if run_len == 0 {
                run_start = idx;
            }
            run_len += 1;
            continue;
        }
        if run_len >= MIN_SECRET_RUN_CHARS {
            redacted.push_str(REDACTED);
        } else if run_len > 0 {
            redacted.push_str(&trimmed[run_start..idx]);
        }
        run_len = 0;
        redacted.push(ch);
    }
    if run_len >= MIN_SECRET_RUN_CHARS {
        redacted.push_str(REDACTED);
    } else if run_len > 0 {
        redacted.push_str(&trimmed[run_start..]);
    }

    redacted.chars().take(MAX_ERROR_DETAIL_CHARS).collect()
}
