//! Streaming single-file download from Google Drive to disk.
//!
//! Two engines share one pipeline, and the file's own total picks the engine
//! (never a failed request, so the same file always takes the same path):
//!
//! ```text
//! start_file_download (Tauri command, Channel progress)
//!     |
//! download_file (transport-injected core, testable without the network)
//!     |
//!     +-- total known and >= MIN_PARALLEL_TOTAL
//!     |      -> download_segmented
//!     |         .part at full length (sparse on Windows) + v2 sidecar
//!     |         up to MAX_SEGMENT_CONNECTIONS concurrent Range requests
//!     |
//!     +-- otherwise
//!            -> download_single_stream
//!               appended .part + v1 sidecar, one Range request at a time
//!     |
//!   size gate -> MD5 gate -> rename
//! ```
//!
//! Rules that must not be reordered or weakened:
//!
//! * Bytes are streamed chunk-by-chunk into `<dest>.part` in the destination
//!   directory (same filesystem, so the final `rename` is atomic). The whole
//!   file is never held in memory.
//! * The `.part` file is kept on network/timeout/disk errors so a later run
//!   can resume it with `Range`; it is deleted when the bytes cannot be
//!   trusted (no usable sidecar, a changed validator, a server that ignored
//!   the range), or when a *completed* stream fails verification (a retry then
//!   starts clean instead of re-verifying the same bad bytes forever). A user
//!   cancel keeps it for a later resume.
//! * Resume state is a checkpoint, not a mirror. The single-stream engine
//!   appends at the part length, so it records one flushed prefix in a v1
//!   sidecar (`downloaded`) every [`SIDECAR_PERSIST_BYTES`] and trims the part
//!   back to it on the next run. The segmented engine writes at absolute
//!   offsets, so it records every flushed interval in a v2 sidecar (sorted,
//!   merged `ranges`) and the next run re-fetches exactly the gaps. Both
//!   formats are read by [`load_resume_state`]: a part whose sidecar is
//!   another version is migrated, never deleted.
//! * Segmented planning: `total` minus the trusted intervals, split into
//!   pieces of `max(MIN_SEGMENT_BYTES, ceil(remaining / MAX_SEGMENT_CONNECTIONS))`
//!   and run in waves of at most [`MAX_SEGMENT_CONNECTIONS`] requests. Every
//!   worker owns one segment, writes at its own offset, and retries from its
//!   own flushed offset — never from zero, never from another segment.
//! * Failure handling: a segment cut, a wrong `Content-Range` start, 429 and
//!   5xx are retried per segment with the same bounded backoff as before. A
//!   200 answer to a ranged request means the server ignored `Range`: the
//!   whole segmented run aborts, drops the part, and re-runs the single-stream
//!   path from zero. A changed ETag drops the part and restarts the run once.
//!   A fatal error in one worker aborts the others through a shared flag +
//!   `Notify`, so a doomed run never keeps downloading in the background.
//! * Timeouts are idle timeouts (no byte for [`IDLE_TIMEOUT`]), never an
//!   absolute deadline for the whole file. Every worker's body wait also
//!   selects on the run-local abort and the pause/cancel notification, so a
//!   blocked read is never only interruptible by the idle timeout.
//! * Retries cover only 429 / 5xx and 403-with-a-rate-limit-reason, with
//!   exponential backoff + jitter and `Retry-After` honoured. A 401 refreshes
//!   the access token once (through the same vault + `auth.rs` path the
//!   stream proxy uses, single-flight across workers) and continues with a
//!   fresh `Range` request.
//! * Single-stream resume follows the status table in [`decide_resume`]: 206
//!   with the expected offset appends; 200 after a `Range` request means the
//!   server ignored the range and the part must be truncated first —
//!   appending a 200 body to a partial file would corrupt it; 416 with a
//!   complete part goes straight to verification.
//! * Integrity: the length gate runs first, then the MD5 gate against the
//!   `md5Checksum` Drive reports for binary files. Before either gate the
//!   segmented engine proves every byte of `[0, total)` is covered by a
//!   flushed interval, so an in-memory file with holes can never be
//!   published. Drive does NOT report a SHA-256 for user files, so no SHA-256
//!   is ever invented here. When no MD5 is available the size gate is the only
//!   check, and that is reported honestly (no fabricated checksum).
//!
//! Out of scope for this step (deliberately): multi-file queues, speed
//! limiting, Google Docs export, Drive shortcuts. Folder downloads (Step 2)
//! reuse this module per file and only add `ensure_download_directory`
//! below, which creates the destination tree with the same `create_dir_all`
//! the single-file path already uses.

use std::collections::HashMap;
use std::io::{ErrorKind, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::future::{join_all, BoxFuture};
use futures_util::Stream;
use futures_util::StreamExt;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::Notify;

// The redirect-hop credential policy is owned by the stream proxy: a download
// follows the same rule (Bearer to the configured origin only, non-https hops
// refused), so the token can never be handed to a redirect target.
use crate::stream_proxy::{plan_redirect_hop, HopPlan};
use crate::drive_resource_key::{header_value as drive_resource_key_header, DRIVE_RESOURCE_KEYS_HEADER};

/// No byte for this long mid-stream: the network is dead, not slow. The
/// header phase has its own (shorter) deadline in the transport; this only
/// bounds gaps between body chunks, so a multi-GB file is never cut off for
/// being large.
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// Bound on the wait for response *headers* (connect + TLS + the server's
/// answer), applied per request in `HttpFileTransport::fetch`. The body is
/// deliberately excluded: a large file is bounded by [`IDLE_TIMEOUT`] between
/// chunks, never by total size. A peer that accepts the socket but never
/// answers would otherwise wedge the attempt (and the claimed id) forever.
const HEADER_TIMEOUT: Duration = Duration::from_secs(15);
/// How many network attempts (each a fresh request, resumed from the current
/// `.part` length) before the download gives up. The 401 token refresh does
/// not consume an attempt.
const MAX_ATTEMPTS: u32 = 3;
/// Drive redirects `files/{id}?alt=media` to a signed host; each hop is
/// followed manually so the credential policy can be applied per hop
/// (`Authorization` only to the start URL's origin, never cross-origin).
const MAX_REDIRECTS: u32 = 10;
/// Buffered writer capacity for the `.part` file. 64 KiB keeps syscalls low
/// without holding a meaningful amount of memory.
const WRITE_BUF_CAPACITY: usize = 64 * 1024;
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
const SIDECAR_PERSIST_BYTES: u64 = 8 * 1024 * 1024;
/// How many HTTP Range requests one segmented file may have in flight at
/// once. Drive tolerates a handful of parallel ranges per file; eight keeps
/// a single file moving without looking like a scrape or multiplying the
/// per-user rate limit.
const MAX_SEGMENT_CONNECTIONS: usize = 8;
/// Below this total the segmented engine is not worth its bookkeeping (a
/// short file arrives in one round trip anyway), so the single-stream engine
/// runs unchanged: same request shape, same v1 sidecar, same resume rules.
const MIN_PARALLEL_TOTAL: u64 = 32 * 1024 * 1024;
/// Never slice a segment thinner than this, even when that produces fewer
/// than [`MAX_SEGMENT_CONNECTIONS`] segments: tiny ranges cost a full HTTP
/// round trip each and can trip Drive's per-request rate limit.
const MIN_SEGMENT_BYTES: u64 = 4 * 1024 * 1024;
/// Floor for a segmented checkpoint interval, so a short segment is still
/// checkpointed at a useful granularity instead of on every chunk.
const MIN_SEGMENT_PERSIST_BYTES: u64 = 1024 * 1024;
/// Bytes read at a time when re-hashing a resumed `.part` prefix.
const HASH_READ_CHUNK: usize = 1024 * 1024;
/// Rename retries on Windows: antivirus/indexer can briefly hold a fresh
/// file, so a single failed rename is not a failed download.
const RENAME_RETRIES: u32 = 3;
/// Progress is emitted at most this often, or immediately when the whole
/// percent advances (same shape as `playback_runtime::download`).
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(200);
const PROGRESS_PERCENT_STEP: u64 = 1;

/// Drive API origin for `files/{id}?alt=media`.
const DRIVE_FILES_URL: &str = "https://www.googleapis.com/drive/v3/files";

/// Longest slice of a server error body quoted into an error message. A
/// Drive error body is a short JSON object; 500 characters is enough for the
/// reason plus its message, and small enough that a log line stays readable.
const MAX_ERROR_DETAIL_CHARS: usize = 500;

/// A run of this many credential characters is treated as an opaque secret
/// (a bearer token or API key) instead of prose, and replaced by
/// [`REDACTED`]. Real Drive error messages are camelCase reasons whose
/// longest runs are well under this length, so prose is never mangled.
const MIN_SECRET_RUN_CHARS: usize = 40;

/// What a redacted credential becomes in a message.
const REDACTED: &str = "[redacted]";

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
fn sanitize_error_detail(raw: &str) -> String {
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

// ---------------------------------------------------------------------------
// Resume bookkeeping
// ---------------------------------------------------------------------------

/// What a response status means for the `.part` file on disk.
///
/// The 200 case is the trap: a server that ignores `Range` answers 200 with
/// the *whole* file, so appending that body to a partial file corrupts it.
/// A 200 after a ranged request therefore always restarts from zero.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeAction {
    /// Append the body at `offset`.
    Append,
    /// Delete the `.part` file and start from zero.
    Restart,
    /// The part is already complete: verify it, then publish.
    VerifyAndPublish,
}

/// Pure resume decision, so the status table is testable without a network.
///
/// `offset` is the current `.part` length; `content_range_start` is the
/// start of the `Content-Range` header on a 206 (if any); `total` is the
/// known full size (if any).
pub fn decide_resume(
    status: u16,
    offset: u64,
    content_range_start: Option<u64>,
    total: Option<u64>,
) -> ResumeAction {
    match status {
        206 => {
            // A 206 that starts anywhere other than our offset is a different
            // byte range than the one we asked for: never append it.
            if content_range_start == Some(offset) {
                ResumeAction::Append
            } else {
                ResumeAction::Restart
            }
        }
        200 => {
            if offset == 0 {
                ResumeAction::Append
            } else {
                ResumeAction::Restart
            }
        }
        416 => {
            // Range not satisfiable: only a complete part can be salvaged.
            if offset > 0 && total == Some(offset) {
                ResumeAction::VerifyAndPublish
            } else {
                ResumeAction::Restart
            }
        }
        _ => ResumeAction::Restart,
    }
}

/// Parse a `Retry-After` header value (numeric seconds only; HTTP-dates are
/// ignored rather than misread).
pub fn parse_retry_after_secs(value: &str) -> Option<u64> {
    value.trim().parse().ok()
}

/// Exponential backoff with jitter, capped at 32 s: `min(1000 * 2^attempt,
/// 32000) + [0, 1000) ms` from the wall clock (no extra RNG dependency).
/// A server-sent `Retry-After` wins over the computed delay.
pub fn backoff_delay_ms(attempt: u32, retry_after_secs: Option<u64>) -> u64 {
    if let Some(secs) = retry_after_secs {
        return secs.saturating_mul(1000).min(32_000);
    }
    let base = 1000u64.saturating_mul(1u64 << attempt.min(15));
    let jitter = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64 % 1000)
        .unwrap_or(0);
    base.min(32_000).saturating_add(jitter)
}

/// Sidecar written next to the `.part` file (`<dest>.part.json`) so a resume
/// survives an app restart. `downloaded` is the last flushed checkpoint, not
/// necessarily the whole part: after a kill the `.part` can be longer (those
/// bytes were never recorded and are re-fetched), so the next run trims the
/// part back to this length. The ETag / Last-Modified pair is the *only*
/// validator sent back as `If-Range` (one validator, never both).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct PartSidecar {
    file_id: String,
    total: Option<u64>,
    etag: Option<String>,
    last_modified: Option<String>,
    downloaded: u64,
}

pub(crate) fn part_path_for(dest: &Path) -> PathBuf {
    let mut s = dest.as_os_str().to_owned();
    s.push(".part");
    PathBuf::from(s)
}

fn sidecar_path_for(part: &Path) -> PathBuf {
    let mut s = part.as_os_str().to_owned();
    s.push(".json");
    PathBuf::from(s)
}

fn write_sidecar(path: &Path, sidecar: &PartSidecar) {
    if let Ok(json) = serde_json::to_string(sidecar) {
        let _ = std::fs::write(path, json);
    }
}

/// Reads a v1 sidecar. Production reads both versions through
/// [`read_sidecar_any`]; this stricter helper is what the v1 resume tests
/// assert against, so it stays test-only instead of claiming a production
/// caller it no longer has.
#[cfg(test)]
fn read_sidecar(path: &Path) -> Option<PartSidecar> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

// ---------------------------------------------------------------------------
// Segmented resume bookkeeping (v2 sidecar)
// ---------------------------------------------------------------------------

/// The version tag that separates a v2 sidecar from the v1 shape. v1 has no
/// `version` field at all, so the tag is unambiguous.
const PART_SIDECAR_VERSION_V2: u32 = 2;

/// Half-open byte interval `[start, end)`.
///
/// Every range in a v2 sidecar means "these bytes are on disk and were
/// flushed by the worker that owned them", which is exactly what makes them
/// safe to trust on the next run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct ByteRange {
    start: u64,
    end: u64,
}

impl ByteRange {
    fn len(self) -> u64 {
        self.end.saturating_sub(self.start)
    }
}

/// Resume record for the segmented engine.
///
/// Deliberately a different JSON shape (not a widened v1): the two engines
/// checkpoint different things — a prefix versus a set of intervals — and a
/// reader that mixed them up would either trust bytes it must re-fetch or
/// throw away bytes it could keep.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct PartSidecarV2 {
    version: u32,
    file_id: String,
    total: u64,
    etag: Option<String>,
    last_modified: Option<String>,
    ranges: Vec<ByteRange>,
}

fn write_sidecar_v2(path: &Path, sidecar: &PartSidecarV2) {
    if let Ok(json) = serde_json::to_string(sidecar) {
        let _ = std::fs::write(path, json);
    }
}

/// Either sidecar version, as found on disk.
enum StoredSidecar {
    V1(PartSidecar),
    V2(PartSidecarV2),
}

/// Reads whichever sidecar version is on disk. The `version` tag is checked
/// before the v1 parse: a v2 file has no `downloaded` field, so parsing it as
/// v1 would fail and the part would be discarded for the wrong reason.
fn read_sidecar_any(path: &Path) -> Option<StoredSidecar> {
    let raw = std::fs::read_to_string(path).ok()?;
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
        if value.get("version").and_then(|v| v.as_u64()) == Some(PART_SIDECAR_VERSION_V2 as u64) {
            return serde_json::from_value::<PartSidecarV2>(value)
                .ok()
                .map(StoredSidecar::V2);
        }
    }
    serde_json::from_str::<PartSidecar>(&raw)
        .ok()
        .map(StoredSidecar::V1)
}

/// Sorts, drops empty intervals and merges overlapping *or adjacent* ones.
///
/// Adjacent ranges are merged on purpose: `[0, 4)` and `[4, 8)` are one
/// contiguous run of trusted bytes, and keeping them apart would make the
/// coverage check report a hole that is not there.
fn merge_ranges(mut ranges: Vec<ByteRange>) -> Vec<ByteRange> {
    ranges.retain(|r| r.end > r.start);
    ranges.sort_by_key(|r| (r.start, r.end));
    let mut merged: Vec<ByteRange> = Vec::with_capacity(ranges.len());
    for range in ranges {
        match merged.last_mut() {
            Some(last) if range.start <= last.end => {
                if range.end > last.end {
                    last.end = range.end;
                }
            }
            _ => merged.push(range),
        }
    }
    merged
}

/// The complement of `ranges` inside `[0, total)`: exactly the bytes still
/// missing, in order, with no overlap between them.
fn missing_ranges(total: u64, ranges: &[ByteRange]) -> Vec<ByteRange> {
    let mut missing = Vec::new();
    let mut cursor = 0u64;
    for range in merge_ranges(ranges.to_vec()) {
        let start = range.start.min(total);
        let end = range.end.min(total);
        if start > cursor {
            missing.push(ByteRange {
                start: cursor,
                end: start,
            });
        }
        cursor = cursor.max(end);
    }
    if cursor < total {
        missing.push(ByteRange {
            start: cursor,
            end: total,
        });
    }
    missing
}

/// End of the contiguous trusted run that starts at byte 0 (0 when the first
/// byte is not trusted). The single-stream engine appends at the part length,
/// so only this prefix can survive a migration to it.
fn contiguous_prefix(ranges: &[ByteRange]) -> u64 {
    match merge_ranges(ranges.to_vec()).first() {
        Some(first) if first.start == 0 => first.end,
        _ => 0,
    }
}

/// `true` when the merged ranges are one interval covering `[0, total)`.
fn covers_whole_file(total: u64, ranges: &[ByteRange]) -> bool {
    let merged = merge_ranges(ranges.to_vec());
    merged.len() == 1 && merged[0].start == 0 && merged[0].end == total
}

fn covered_bytes(ranges: &[ByteRange]) -> u64 {
    merge_ranges(ranges.to_vec())
        .into_iter()
        .map(ByteRange::len)
        .sum()
}

/// Width of one planned segment: `max(MIN_SEGMENT_BYTES, ceil(remaining /
/// MAX_SEGMENT_CONNECTIONS))`. The ceiling keeps a fresh download at or below
/// one full wave; the floor keeps a resumed download from slicing the tail
/// into many tiny requests.
fn segment_width(remaining: u64) -> u64 {
    let wave = MAX_SEGMENT_CONNECTIONS as u64;
    let even = remaining.div_ceil(wave.max(1));
    even.max(MIN_SEGMENT_BYTES).max(1)
}

/// One contiguous piece of the file that a single worker owns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Segment {
    start: u64,
    end: u64,
}

/// Splits the missing bytes into worker segments. Together the segments cover
/// every missing byte exactly once and never touch a trusted interval.
fn plan_segments(total: u64, flushed: &[ByteRange]) -> Vec<Segment> {
    let missing = missing_ranges(total, flushed);
    let remaining: u64 = missing.iter().map(|r| r.len()).sum();
    if remaining == 0 {
        return Vec::new();
    }
    let width = segment_width(remaining);
    let mut segments = Vec::new();
    for range in missing {
        let mut cursor = range.start;
        while cursor < range.end {
            let end = cursor.saturating_add(width).min(range.end);
            segments.push(Segment {
                start: cursor,
                end,
            });
            cursor = end;
        }
    }
    segments
}

/// How much new data a segment may write before it refreshes its own flushed
/// interval: `min(SIDECAR_PERSIST_BYTES, max(1 MiB, segment_len / 4))`.
fn segment_persist_bytes(segment: Segment) -> u64 {
    let len = segment.end.saturating_sub(segment.start);
    let derived = (len / 4).max(MIN_SEGMENT_PERSIST_BYTES);
    SIDECAR_PERSIST_BYTES.min(derived).max(1)
}

/// `true` when a v2 range list is structurally trustworthy: every interval is
/// non-empty, inside the total, and no two overlap (merging must not change
/// the list, which also rejects unsorted input).
fn ranges_are_sane(ranges: &[ByteRange], total: u64) -> bool {
    if ranges.iter().any(|r| r.start >= r.end || r.end > total) {
        return false;
    }
    merge_ranges(ranges.to_vec()).len() == ranges.len()
}

/// Clamps recorded ranges to the bytes the part can actually hold and merges
/// them. A range past the part length cannot be trusted: those bytes may
/// never have reached the disk.
fn clamp_ranges(ranges: &[ByteRange], part_len: u64, total: u64) -> Vec<ByteRange> {
    let limit = part_len.min(total);
    let clamped: Vec<ByteRange> = ranges
        .iter()
        .map(|r| ByteRange {
            start: r.start.min(limit),
            end: r.end.min(limit),
        })
        .filter(|r| r.end > r.start)
        .collect();
    merge_ranges(clamped)
}

/// Which sidecar the resume state came from. Only the mode decision needs it:
/// a v2 total is authoritative even when the frontend could not fetch the
/// metadata, while a v1 total must not promote a run to the segmented engine
/// (a v1 checkpoint is a prefix and the single-stream path is what produced
/// it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SidecarOrigin {
    None,
    V1,
    V2,
}

/// Everything the two engines need from disk, read exactly once.
struct ResumeState {
    /// Real length of the `.part` after any trim/truncate done while loading.
    part_len: u64,
    total: Option<u64>,
    /// Trusted, merged, non-overlapping intervals (empty on a fresh start).
    ranges: Vec<ByteRange>,
    etag: Option<String>,
    last_modified: Option<String>,
    origin: SidecarOrigin,
}

impl ResumeState {
    fn empty(total: Option<u64>) -> Self {
        Self {
            part_len: 0,
            total,
            ranges: Vec::new(),
            etag: None,
            last_modified: None,
            origin: SidecarOrigin::None,
        }
    }
}

/// Reads the resume state for `part`, repairing what it can and dropping what
/// it cannot trust.
///
/// A part whose sidecar is merely the *other version* is migrated, never
/// deleted — that is the whole point of keeping both formats. A part with no
/// sidecar, the wrong `file_id`, or ranges that cannot be repaired is deleted
/// together with its sidecar, exactly like the v1 rules always did: appending
/// to bytes that belong to something else would corrupt the file.
async fn load_resume_state(
    part: &Path,
    sidecar_path: &Path,
    req: &FileDownloadRequest,
) -> ResumeState {
    let part_len = tokio::fs::metadata(part)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    if part_len == 0 {
        // Nothing on disk to trust. A sidecar left over from an already
        // published/removed part is simply overwritten by the next run.
        return ResumeState::empty(req.expected_size);
    }

    let Some(stored) = read_sidecar_any(sidecar_path) else {
        discard_part(part, sidecar_path).await;
        return ResumeState::empty(req.expected_size);
    };

    match stored {
        StoredSidecar::V1(sidecar) => {
            // The v1 validity rules are unchanged from the single-stream era.
            let total_ok = sidecar.total.is_none_or(|t| sidecar.downloaded <= t);
            let size_ok = req
                .expected_size
                .is_none_or(|e| sidecar.total.is_none_or(|t| t == e));
            let usable = sidecar.file_id == req.file_id
                && sidecar.downloaded > 0
                && sidecar.downloaded <= part_len
                && total_ok
                && size_ok;
            if !usable {
                discard_part(part, sidecar_path).await;
                return ResumeState::empty(req.expected_size);
            }
            // A part longer than the checkpoint is normal after a kill or a
            // lost flush: trim back to the checkpoint and re-fetch that tail.
            let trimmed = sidecar.downloaded == part_len
                || truncate_part_to(part, sidecar.downloaded).await;
            if !trimmed {
                discard_part(part, sidecar_path).await;
                return ResumeState::empty(req.expected_size);
            }
            ResumeState {
                part_len: sidecar.downloaded,
                total: sidecar.total.or(req.expected_size),
                ranges: vec![ByteRange {
                    start: 0,
                    end: sidecar.downloaded,
                }],
                etag: sidecar.etag,
                last_modified: sidecar.last_modified,
                origin: SidecarOrigin::V1,
            }
        }
        StoredSidecar::V2(sidecar) => {
            let size_ok = req.expected_size.is_none_or(|e| e == sidecar.total);
            if sidecar.file_id != req.file_id
                || !size_ok
                || !ranges_are_sane(&sidecar.ranges, sidecar.total)
            {
                discard_part(part, sidecar_path).await;
                return ResumeState::empty(req.expected_size);
            }
            // A part past the declared total is a leftover from a run that
            // never finished sizing it: cut it to the total so no worker can
            // write at an offset the plan does not know about.
            let mut len = part_len;
            if len > sidecar.total {
                if !truncate_part_to(part, sidecar.total).await {
                    discard_part(part, sidecar_path).await;
                    return ResumeState::empty(req.expected_size);
                }
                len = sidecar.total;
            }
            // A part shorter than the total is left alone: the segmented
            // engine extends it (`set_len`) before the first worker starts.
            ResumeState {
                part_len: len,
                total: Some(sidecar.total),
                ranges: clamp_ranges(&sidecar.ranges, len, sidecar.total),
                etag: sidecar.etag,
                last_modified: sidecar.last_modified,
                origin: SidecarOrigin::V2,
            }
        }
    }
}

/// Drops a part whose bytes cannot be trusted together with its sidecar.
async fn discard_part(part: &Path, sidecar_path: &Path) {
    let _ = tokio::fs::remove_file(part).await;
    let _ = tokio::fs::remove_file(sidecar_path).await;
}


/// Cuts a `.part` file back to `len` bytes before a resume appends to it.
///
/// Used when the last recorded checkpoint is behind the part: the bytes past
/// the checkpoint were never persisted (a kill, or a flush that did not reach
/// the disk) and the final chunk may be half written, so they are re-fetched
/// instead of trusted. Returns `false` when the file cannot be opened for
/// writing or trimmed — appending over bytes that could not be removed would
/// splice unknown data into the middle of the file, so the caller then treats
/// the part as unusable and restarts from zero.
async fn truncate_part_to(part: &Path, len: u64) -> bool {
    let Ok(file) = tokio::fs::OpenOptions::new().write(true).open(part).await else {
        return false;
    };
    file.set_len(len).await.is_ok()
}

/// Free bytes available on the volume holding `path`, or `None` when the
/// platform cannot answer (the caller then skips the pre-flight check
/// instead of blocking the download on an unknown).
pub fn free_space_available(path: &Path) -> Option<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide.push(0);
        let mut free: u64 = 0;
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut free,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            Some(free)
        } else {
            None
        }
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        let cpath = CString::new(path.as_os_str().as_encoded_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) };
        if rc == 0 {
            Some(stat.f_bavail * stat.f_frsize)
        } else {
            None
        }
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = path;
        None
    }
}

// ---------------------------------------------------------------------------
// Pause / cancel registry
// ---------------------------------------------------------------------------

/// Shared control for one running download. `paused` is a level (not an
/// edge): the worker re-checks it after every chunk, and `notify` wakes it
/// the moment pause/cancel changes.
pub struct DownloadControl {
    pub cancelled: AtomicBool,
    pub paused: AtomicBool,
    pub notify: Notify,
}

impl DownloadControl {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }
}

static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<DownloadControl>>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<String, Arc<DownloadControl>>> {
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Try to claim `download_id` for a new download. Returns `None` when a
/// download with this id is already running — the start command turns that
/// into `already_in_progress` instead of racing the same `.part` file.
pub fn try_register(download_id: &str) -> Option<Arc<DownloadControl>> {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    if map.contains_key(download_id) {
        return None;
    }
    let control = Arc::new(DownloadControl::new());
    map.insert(download_id.to_string(), control.clone());
    Some(control)
}

/// Signal a running download. Returns `true` when a control existed.
/// `resume` clears `paused`; `pause` sets it; `cancel` sets `cancelled`
/// (and also wakes a paused worker so it can observe the cancel).
pub fn signal_download(download_id: &str, action: DownloadAction) -> bool {
    let control = {
        let map = registry().lock().unwrap_or_else(|e| e.into_inner());
        map.get(download_id).cloned()
    };
    let Some(control) = control else {
        return false;
    };
    match action {
        DownloadAction::Pause => control.paused.store(true, Ordering::SeqCst),
        DownloadAction::Resume => control.paused.store(false, Ordering::SeqCst),
        DownloadAction::Cancel => control.cancelled.store(true, Ordering::SeqCst),
    }
    control.notify.notify_waiters();
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadAction {
    Pause,
    Resume,
    Cancel,
}

fn unregister(download_id: &str) {
    if let Ok(mut map) = registry().lock() {
        map.remove(download_id);
    }
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/// One download request to the transport: the URL, the current token, and
/// the resume headers (only set when resuming from a non-empty `.part`).
#[derive(Debug, Clone)]
pub struct FetchRequest {
    pub url: String,
    pub token: String,
    pub range_start: Option<u64>,
    /// A single validator for `If-Range`: ETag preferred, Last-Modified
    /// otherwise. `None` when resuming without a known validator.
    pub if_range: Option<String>,
    /// Pre-built `X-Goog-Drive-Resource-Keys` value (`fileId/resourceKey`),
    /// sent only to the start URL's origin (same policy as the Bearer token).
    pub resource_key_header: Option<String>,
}

/// What the transport hands back. `stream` is `Some` only for 200/206;
/// other statuses carry a short `error_detail` instead (the transport reads
/// the small error body itself so the core never has to).
///
/// No `Debug` derive on purpose: the boxed byte stream has none, and a
/// manual impl would add noise for no diagnostic value.
pub struct FetchedFile {
    pub status: u16,
    /// Full file size: `Content-Length` on a 200, the total in
    /// `Content-Range` on a 206.
    pub total: Option<u64>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub content_range_start: Option<u64>,
    /// `true` when the body names a Drive usage-limit reason (or the
    /// status is 429): the failure is a rate limit, not a permission error.
    pub rate_limited: bool,
    /// Parsed `Retry-After` seconds, when the server sent one.
    pub retry_after_secs: Option<u64>,
    pub error_detail: Option<String>,
    pub stream: Option<BoxByteStream>,
}

/// Boxed byte stream; boxed so [`FetchedFile`] is nameable in tests and in
/// the download core without leaking the concrete reqwest type.
pub type BoxByteStream =
    std::pin::Pin<Box<dyn Stream<Item = Result<Bytes, FileDownloadError>> + Send + 'static>>;

/// Injected network boundary. One method: open the download URL and hand
/// back its headers + body. Implementations must follow redirects manually
/// and attach `Authorization` only to the origin of the URL they were given
/// (`plan_redirect_hop` is the shared policy), and must map 404/410 to a
/// `FileMissing`-shaped response (status 404/410, no stream), never panic.
pub trait FileTransport: Send + Sync {
    fn fetch<'a>(
        &'a self,
        req: &'a FetchRequest,
    ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>>;
}

/// Something that can mint a fresh access token. Production reuses the OS
/// vault + `auth.rs` path the stream proxy uses; tests inject a fixed token.
pub trait TokenRefresher: Send + Sync {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, FileDownloadError>>;
}

/// Production token refresher: reads the refresh token from the OS vault and
/// mints through `auth::refresh_google_token`, persisting a rotation
/// best-effort (a failed persist must not fail a mint that already worked).
pub struct ProductionTokenRefresher;

impl TokenRefresher for ProductionTokenRefresher {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, FileDownloadError>> {
        Box::pin(async move {
            let stored =
                tauri::async_runtime::spawn_blocking(crate::token_store::get_refresh_token)
                    .await
                    .map_err(|e| FileDownloadError::AuthRefresh {
                        detail: format!("reading the stored sign-in failed: {e}"),
                    })?
                    .map_err(|e| FileDownloadError::AuthRefresh { detail: e })?;
            let refresh_token = stored.ok_or(FileDownloadError::Unauthorized)?;
            let payload = crate::auth::refresh_google_token(refresh_token)
                .await
                .map_err(|e| FileDownloadError::AuthRefresh { detail: e })?;
            let access = payload["access_token"]
                .as_str()
                .ok_or(FileDownloadError::Unauthorized)?
                .to_string();
            if let Some(rotated) = payload["refresh_token"].as_str() {
                let rotated = rotated.to_string();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    crate::token_store::set_refresh_token(rotated)
                })
                .await;
            }
            Ok(access)
        })
    }
}

/// Real transport: `reqwest` over rustls (already in the graph), redirects
/// followed manually so the Bearer token goes only to the start URL's origin.
pub struct HttpFileTransport {
    client: reqwest::Client,
    header_timeout: Duration,
}

impl HttpFileTransport {
    pub fn new() -> Result<Self, FileDownloadError> {
        Self::with_header_timeout(HEADER_TIMEOUT)
    }

    /// Same transport with an explicit header deadline. No production caller
    /// yet: it exists so the deadline is testable without a 15 s test.
    pub(crate) fn with_header_timeout(header_timeout: Duration) -> Result<Self, FileDownloadError> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            // Covers name resolution + TCP + TLS. The per-request deadline in
            // `fetch` covers the server's answer on top; both are needed
            // because a connect that hangs never reaches the request timer.
            .connect_timeout(HEADER_TIMEOUT)
            .build()
            .map_err(|e| FileDownloadError::Network {
                detail: describe_reqwest(&e),
            })?;
        Ok(Self {
            client,
            header_timeout,
        })
    }
}

impl FileTransport for HttpFileTransport {
    fn fetch<'a>(
        &'a self,
        req: &'a FetchRequest,
    ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
        Box::pin(async move {
            // Parsed once: this URL's origin is the only one ever trusted with
            // the Bearer token (see `plan_redirect_hop`). The client does not
            // auto-follow redirects, so every hop is planned here.
            let base = url::Url::parse(&req.url).map_err(|_| FileDownloadError::Network {
                detail: "the download URL is invalid".to_string(),
            })?;
            let mut current = base.clone();
            let mut hops = 0u32;
            loop {
                let plan = plan_redirect_hop(&base, &current)
                    .map_err(|refusal| FileDownloadError::Network { detail: refusal })?;
                let mut builder = self.client.get(current.clone());
                if plan == HopPlan::WithCredentials {
                    builder = builder.header("Authorization", format!("Bearer {}", req.token));
                    if let Some(value) = &req.resource_key_header {
                        builder = builder.header(DRIVE_RESOURCE_KEYS_HEADER, value);
                    }
                }
                if let Some(start) = req.range_start {
                    builder = builder.header("Range", format!("bytes={start}-"));
                    if let Some(validator) = &req.if_range {
                        builder = builder.header("If-Range", validator.clone());
                    }
                }
                // Only the wait for headers is bounded here: a body that is
                // slow but alive is `IDLE_TIMEOUT`'s job, so a multi-GB file
                // is never cut for being large. `IdleTimeout` is retryable,
                // which lets the attempt loop back off and re-read the cancel
                // flag, so a mute peer cannot wedge the id or the socket.
                let response = match tokio::time::timeout(self.header_timeout, builder.send()).await
                {
                    Err(_elapsed) => return Err(FileDownloadError::IdleTimeout),
                    Ok(Err(e)) => {
                        return Err(FileDownloadError::Network {
                            detail: describe_reqwest(&e),
                        })
                    }
                    Ok(Ok(response)) => response,
                };

                let status = response.status();
                // Manual redirect: resolve (possibly relative) Location
                // against the current URL, then check the hop against the
                // start URL before following it. A cross-origin target (the
                // signed host Drive redirects to) is followed WITHOUT the
                // token; a non-https target is refused.
                if status.is_redirection() {
                    if hops >= MAX_REDIRECTS {
                        return Err(FileDownloadError::Network {
                            detail: "too many redirects".to_string(),
                        });
                    }
                    let Some(location) = response
                        .headers()
                        .get(reqwest::header::LOCATION)
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.to_string())
                    else {
                        // A redirect with no `Location` header: the body was
                        // never read, so there is no server reason to quote.
                        return Err(FileDownloadError::HttpStatus {
                            status: status.as_u16(),
                            detail: None,
                        });
                    };
                    let target =
                        current
                            .join(&location)
                            .map_err(|_| FileDownloadError::Network {
                                detail: "the download redirect is invalid".to_string(),
                            })?;
                    if let Err(refusal) = plan_redirect_hop(&base, &target) {
                        return Err(FileDownloadError::Network { detail: refusal });
                    }
                    current = target;
                    hops += 1;
                    continue;
                }
                return Ok(response_to_fetched(response).await);
            }
        })
    }
}

/// reqwest errors can embed the full URL (including a signed redirect query
/// string). Only the classification and a short generic cause surface.
fn describe_reqwest(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "request timed out".to_string()
    } else if err.is_connect() {
        "could not connect to Google Drive".to_string()
    } else if err.is_body() || err.is_decode() {
        "the download stream was interrupted".to_string()
    } else if err.is_redirect() {
        "too many redirects".to_string()
    } else if err.is_builder() {
        "the download request could not be built".to_string()
    } else {
        "a network error occurred".to_string()
    }
}

async fn response_to_fetched(response: reqwest::Response) -> FetchedFile {
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let etag = headers
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let last_modified = headers
        .get(reqwest::header::LAST_MODIFIED)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let (total, content_range_start) = match headers
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
    {
        Some(range) => {
            // `bytes 123-456/789`: total is after the slash, start after the
            // space. A malformed value degrades to "unknown", never panics.
            let (start, total) = range
                .strip_prefix("bytes ")
                .and_then(|rest| rest.split_once('/'))
                .map(|(range_part, total_part)| {
                    (
                        range_part
                            .split_once('-')
                            .and_then(|(s, _)| s.trim().parse().ok()),
                        total_part.trim().parse().ok(),
                    )
                })
                .unwrap_or((None, None));
            (total, start)
        }
        None => (response.content_length(), None),
    };

    if status == 200 || status == 206 {
        let stream = response.bytes_stream().map(|item| {
            item.map_err(|e| FileDownloadError::Network {
                detail: describe_reqwest(&e),
            })
        });
        return FetchedFile {
            status,
            total,
            etag,
            last_modified,
            content_range_start,
            rate_limited: false,
            retry_after_secs: None,
            error_detail: None,
            stream: Some(Box::pin(stream)),
        };
    }

    // Non-2xx: read the (small) error body for the rate-limit reason, then
    // truncate — a Drive error body is JSON, never a file body.
    let body = response.text().await.unwrap_or_default();
    // `None` when the body was empty: `Display` already spells out the status,
    // so quoting a synthetic "HTTP 403" here would only repeat it. The cut is
    // applied again in `sanitize_error_detail` because that is the boundary
    // where the text becomes a message, and this field is also read directly.
    let error_detail = if body.trim().is_empty() {
        None
    } else {
        Some(body.chars().take(MAX_ERROR_DETAIL_CHARS).collect())
    };
    let rate_limited = status == 429
        || body.contains("rateLimitExceeded")
        || body.contains("userRateLimitExceeded");
    let retry_after_secs = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_retry_after_secs);
    FetchedFile {
        status,
        total,
        etag,
        last_modified,
        content_range_start,
        rate_limited,
        retry_after_secs,
        error_detail,
        stream: None,
    }
}

// ---------------------------------------------------------------------------
// Progress throttle + speed
// ---------------------------------------------------------------------------

/// Emits progress at most once per [`PROGRESS_MIN_INTERVAL`], or immediately
/// when the whole-percent counter advances. A fabricated percentage is never
/// emitted: when `total` is unknown only the time-based throttle applies.
struct ProgressThrottle {
    last_emit: Instant,
    last_percent: Option<u64>,
    last_downloaded: u64,
    last_speed_at: Instant,
    speed_ewma: Option<f64>,
}

impl ProgressThrottle {
    fn new() -> Self {
        Self {
            last_emit: Instant::now() - PROGRESS_MIN_INTERVAL,
            last_percent: None,
            last_downloaded: 0,
            last_speed_at: Instant::now(),
            speed_ewma: None,
        }
    }

    fn percent_of(downloaded: u64, total: Option<u64>) -> Option<u64> {
        total
            .filter(|t| *t > 0)
            .map(|t| ((downloaded as u128 * 100) / (t as u128)).min(100) as u64)
    }

    /// EWMA of the transfer speed in bytes/second, updated from the bytes
    /// that arrived since the previous tick.
    fn speed(&mut self, downloaded: u64) -> Option<u64> {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_speed_at).as_secs_f64();
        if elapsed <= 0.0 {
            return self.speed_ewma.map(|s| s as u64);
        }
        let delta = downloaded.saturating_sub(self.last_downloaded);
        let instant = delta as f64 / elapsed;
        self.last_speed_at = now;
        self.last_downloaded = downloaded;
        let speed = match self.speed_ewma {
            Some(prev) => 0.7 * prev + 0.3 * instant,
            None => instant,
        };
        self.speed_ewma = Some(speed);
        Some(speed as u64)
    }

    fn should_emit(
        &mut self,
        download_id: &str,
        downloaded: u64,
        total: Option<u64>,
        paused: bool,
    ) -> Option<FileDownloadProgress> {
        let percent = Self::percent_of(downloaded, total);
        let crossed_percent = match (percent, self.last_percent) {
            (Some(now), Some(prev)) => now >= prev + PROGRESS_PERCENT_STEP,
            (Some(_), None) => true,
            (None, _) => false,
        };
        let elapsed = self.last_emit.elapsed() >= PROGRESS_MIN_INTERVAL;
        if !crossed_percent && !elapsed {
            return None;
        }
        self.last_emit = Instant::now();
        self.last_percent = percent;
        let speed = self.speed(downloaded);
        Some(FileDownloadProgress::Downloading {
            download_id: download_id.to_string(),
            downloaded,
            total,
            percent: percent.map(|p| p as u8),
            speed_bytes_per_sec: speed,
            paused,
        })
    }

    fn final_report(
        &mut self,
        download_id: &str,
        downloaded: u64,
        total: Option<u64>,
    ) -> FileDownloadProgress {
        self.last_emit = Instant::now();
        self.last_percent = Self::percent_of(downloaded, total);
        FileDownloadProgress::Downloading {
            download_id: download_id.to_string(),
            downloaded,
            total,
            percent: Self::percent_of(downloaded, total).map(|p| p as u8),
            speed_bytes_per_sec: self.speed(downloaded),
            paused: false,
        }
    }
}

// ---------------------------------------------------------------------------
// Core download
// ---------------------------------------------------------------------------

/// Outcome of one stream attempt: the stream finished, or it failed in a
/// way the attempt loop may retry from the current `.part` length.
enum StreamOutcome {
    Done { downloaded: u64 },
    Retryable(FileDownloadError),
}

/// Runs one download to completion (or a terminal error), driving the
/// transport. Pure with respect to the network: every byte comes through
/// `transport`, every token refresh through `token_source`.
#[allow(clippy::too_many_lines)]
pub async fn download_file(
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    req: &FileDownloadRequest,
    control: &Arc<DownloadControl>,
    on_progress: &mut (dyn FnMut(FileDownloadProgress) + Send),
) -> Result<FileDownloadResult, FileDownloadError> {
    let dest = PathBuf::from(&req.dest_path);
    let Some(file_name) = dest.file_name().map(|n| n.to_string_lossy().into_owned()) else {
        return Err(FileDownloadError::InvalidPath {
            detail: "the destination has no file name".to_string(),
        });
    };
    if file_name.trim().is_empty() {
        return Err(FileDownloadError::InvalidPath {
            detail: "the destination file name is empty".to_string(),
        });
    }
    let parent = dest.parent().ok_or(FileDownloadError::InvalidPath {
        detail: "the destination has no parent directory".to_string(),
    })?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|e| FileDownloadError::Io {
            detail: format!("create the destination folder: {e}"),
        })?;
    if !parent.is_dir() {
        return Err(FileDownloadError::InvalidPath {
            detail: "the destination parent is not a directory".to_string(),
        });
    }

    // A destination file that is already complete needs no network at all:
    // re-running the same selection skips it instead of re-downloading the
    // whole file and then failing at publish (`std::fs::rename` refuses to
    // replace an existing file on Windows). The gate is size-only by
    // design — hashing a multi-GB file on every re-run would cost more
    // than the re-download it saves — and it only applies when the
    // frontend knew the expected size. A same-named file of a different
    // size is an error, never a silent overwrite.
    if let Ok(meta) = tokio::fs::metadata(&dest).await {
        if meta.is_dir() {
            return Err(FileDownloadError::InvalidPath {
                detail: "the destination is a directory".to_string(),
            });
        }
        match req.expected_size {
            Some(expected) if meta.len() == expected => {
                return Ok(FileDownloadResult {
                    path: dest.to_string_lossy().into_owned(),
                    size: meta.len(),
                    resumed: false,
                });
            }
            _ => {
                return Err(FileDownloadError::AlreadyExists {
                    detail: format!("\"{}\" already exists", dest.to_string_lossy()),
                });
            }
        }
    }

    // Pre-flight free-space check: refuse a download that cannot fit
    // instead of failing halfway through a multi-GB transfer.
    if let Some(expected) = req.expected_size {
        if let Some(free) = free_space_available(parent) {
            if free < expected {
                return Err(FileDownloadError::InsufficientSpace {
                    needed: expected,
                    available: free,
                });
            }
        }
    }

    let part = part_path_for(&dest);
    let sidecar_path = sidecar_path_for(&part);

    // --- Resume state -------------------------------------------------------
    // Read once, before choosing an engine: both engines resume from the same
    // trust decision (which bytes on disk may be kept), they only differ in
    // how they lay new bytes down.
    let state = load_resume_state(&part, &sidecar_path, req).await;

    // Mode selection depends only on the file's own total, so a run can never
    // switch engines because a request failed: a `.part` written by one engine
    // must always be resumed by that same engine's rules.
    let mode_total = match state.origin {
        SidecarOrigin::V2 => state.total,
        _ => req.expected_size,
    };
    if let Some(total) = mode_total {
        if total >= MIN_PARALLEL_TOTAL {
            match download_segmented(
                transport,
                token_source,
                req,
                control,
                on_progress,
                &dest,
                &part,
                &sidecar_path,
                total,
                state.ranges.clone(),
                state.etag.clone(),
                state.last_modified.clone(),
                !state.ranges.is_empty(),
            )
            .await?
            {
                SegmentedOutcome::Finished(result) => return Ok(result),
                SegmentedOutcome::FallbackToSingleStream => {
                    // The segmented engine dropped the untrustworthy part
                    // already, so the single stream starts from zero exactly
                    // like a fresh download (that is the only global fallback:
                    // a server that ignores `Range` cannot serve segments).
                    return download_single_stream(
                        transport,
                        token_source,
                        req,
                        control,
                        on_progress,
                        &dest,
                        &part,
                        &sidecar_path,
                        0,
                        req.expected_size,
                        None,
                        None,
                        false,
                    )
                    .await;
                }
            }
        }
    }

    // Single-stream mode. This engine appends at the part length, so only the
    // contiguous prefix of the trusted ranges can be reused: a fragmented
    // interval (a v2 part resumed below the threshold) has to give up its
    // islands, because appending after a gap would silently splice them.
    let mut prefix = contiguous_prefix(&state.ranges).min(state.part_len);
    if state.part_len > prefix {
        // Trim to the prefix so the append starts exactly at its end. Bytes
        // that cannot be removed would be appended over, so drop the part.
        if !truncate_part_to(&part, prefix).await {
            discard_part(&part, &sidecar_path).await;
            prefix = 0;
        }
    }
    if state.origin == SidecarOrigin::V2 && prefix > 0 {
        // Hand the file back to the v1 format this run checkpoints in, so a
        // later load trims to the same trusted prefix instead of clamping a
        // stale v2 range list onto bytes this engine appended.
        write_sidecar(
            &sidecar_path,
            &PartSidecar {
                file_id: req.file_id.clone(),
                total: state.total.or(req.expected_size),
                etag: state.etag.clone(),
                last_modified: state.last_modified.clone(),
                downloaded: prefix,
            },
        );
    }
    download_single_stream(
        transport,
        token_source,
        req,
        control,
        on_progress,
        &dest,
        &part,
        &sidecar_path,
        prefix,
        state.total.or(req.expected_size),
        state.etag,
        state.last_modified,
        prefix > 0,
    )
    .await
}

/// The original single-stream engine: one `Range` request at a time, appending
/// into `<dest>.part` and checkpointing the flushed prefix in a v1 sidecar.
///
/// Kept byte-for-byte in behaviour (status table, retry budget, 401 refresh,
/// sidecar writes, progress events) because a short file, an unknown total and
/// a migrated v1 checkpoint all still run through it.
#[allow(clippy::too_many_arguments)]
async fn download_single_stream(
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    req: &FileDownloadRequest,
    control: &Arc<DownloadControl>,
    on_progress: &mut (dyn FnMut(FileDownloadProgress) + Send),
    dest: &Path,
    part: &Path,
    sidecar_path: &Path,
    mut offset: u64,
    mut total: Option<u64>,
    mut etag: Option<String>,
    mut last_modified: Option<String>,
    mut resumed: bool,
) -> Result<FileDownloadResult, FileDownloadError> {
    let url = format!("{}/{}?alt=media", DRIVE_FILES_URL, req.file_id);
    let resource_key_header =
        drive_resource_key_header(&req.file_id, req.resource_key.as_deref());
    let mut token = req.token.clone();
    let mut refreshed = false;
    let mut attempt: u32 = 0;

    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            write_sidecar(
                sidecar_path,
                &PartSidecar {
                    file_id: req.file_id.clone(),
                    total,
                    etag: etag.clone(),
                    last_modified: last_modified.clone(),
                    downloaded: offset,
                },
            );
            return Err(FileDownloadError::Cancelled);
        }
        attempt += 1;

        let fetch_req = FetchRequest {
            url: url.clone(),
            token: token.clone(),
            range_start: if offset > 0 { Some(offset) } else { None },
            if_range: if offset > 0 {
                etag.clone().or_else(|| last_modified.clone())
            } else {
                None
            },
            resource_key_header: resource_key_header.clone(),
        };
        let fetched = match transport.fetch(&fetch_req).await {
            Ok(f) => f,
            Err(e) => {
                if e.is_retryable() && attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, e.retry_after_secs()))
                        .await?;
                    continue;
                }
                return Err(e);
            }
        };

        match fetched.status {
            401 if !refreshed => {
                // One refresh, then continue with a fresh Range request —
                // never re-download bytes already on disk.
                token = token_source.refresh().await?;
                refreshed = true;
                continue;
            }
            401 => return Err(FileDownloadError::Unauthorized),
            404 | 410 => {
                return Err(FileDownloadError::FileMissing {
                    status: fetched.status,
                })
            }
            403 if fetched.rate_limited => {
                let err = FileDownloadError::RateLimited {
                    retry_after_secs: fetched.retry_after_secs,
                };
                if attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, fetched.retry_after_secs))
                        .await?;
                    continue;
                }
                return Err(err);
            }
            403 => return Err(FileDownloadError::Forbidden { status: 403 }),
            429 => {
                if attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, fetched.retry_after_secs))
                        .await?;
                    continue;
                }
                return Err(FileDownloadError::RateLimited {
                    retry_after_secs: fetched.retry_after_secs,
                });
            }
            500..=599 => {
                if attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, None)).await?;
                    continue;
                }
                return Err(FileDownloadError::HttpStatus {
                    status: fetched.status,
                    detail: fetched.error_detail.clone(),
                });
            }
            200 | 206 | 416 => {}
            other => {
                return Err(FileDownloadError::HttpStatus {
                    status: other,
                    detail: fetched.error_detail.clone(),
                })
            }
        }

        // The server's own total wins over the metadata estimate for
        // progress; a disagreement with the expected size is a hard failure
        // (the file on Drive changed under us), not something to stream
        // through and discover at the size gate.
        if let Some(server_total) = fetched.total {
            if let Some(expected) = req.expected_size {
                if server_total != expected {
                    return Err(FileDownloadError::SizeMismatch {
                        expected,
                        actual: server_total,
                    });
                }
            }
            total = Some(server_total);
        }
        if offset > 0 {
            if let Some(server_etag) = &fetched.etag {
                if let Some(known_etag) = &etag {
                    if server_etag != known_etag {
                        // The file on Drive changed since the part was
                        // written: the prefix is stale, restart clean.
                        let _ = tokio::fs::remove_file(part).await;
                        let _ = tokio::fs::remove_file(sidecar_path).await;
                        offset = 0;
                        resumed = false;
                        etag = None;
                        last_modified = None;
                        if attempt < MAX_ATTEMPTS {
                            continue;
                        }
                        return Err(FileDownloadError::HttpStatus {
                            status: fetched.status,
                            detail: fetched.error_detail.clone(),
                        });
                    }
                }
            }
        }
        // Remember the fresh validators for the next attempt / sidecar.
        if fetched.etag.is_some() {
            etag = fetched.etag.clone();
        }
        if fetched.last_modified.is_some() {
            last_modified = fetched.last_modified.clone();
        }

        let action = decide_resume(fetched.status, offset, fetched.content_range_start, total);
        match action {
            ResumeAction::Restart => {
                if offset > 0 {
                    let _ = tokio::fs::remove_file(part).await;
                    let _ = tokio::fs::remove_file(sidecar_path).await;
                    offset = 0;
                    resumed = false;
                    etag = None;
                    last_modified = None;
                }
                if fetched.status == 416 {
                    // 416 with nothing resumable: the server has no bytes
                    // for us at all. Retrying the same request loops; fail.
                    return Err(FileDownloadError::HttpStatus {
                        status: 416,
                        detail: fetched.error_detail.clone(),
                    });
                }
            }
            ResumeAction::VerifyAndPublish => {
                on_progress(FileDownloadProgress::Verifying {
                    download_id: req.download_id.clone(),
                    downloaded: offset,
                    total,
                });
                return finish_download(part, sidecar_path, dest, req, offset, true).await;
            }
            ResumeAction::Append => {}
        }

        let Some(stream) = fetched.stream else {
            return Err(FileDownloadError::HttpStatus {
                status: fetched.status,
                detail: fetched.error_detail.clone(),
            });
        };

        match stream_into_part(
            stream,
            part,
            sidecar_path,
            req,
            total,
            etag.clone(),
            last_modified.clone(),
            offset,
            control,
            on_progress,
        )
        .await
        {
            Ok(StreamOutcome::Done { downloaded }) => {
                offset = downloaded;
                on_progress(FileDownloadProgress::Verifying {
                    download_id: req.download_id.clone(),
                    downloaded: offset,
                    total,
                });
                return finish_download(part, sidecar_path, dest, req, offset, resumed).await;
            }
            Ok(StreamOutcome::Retryable(err)) => {
                // The part on disk already holds the bytes written so far:
                // persist the sidecar now so the next attempt resumes from
                // there instead of restarting (a crash before this write
                // would otherwise orphan the bytes).
                offset = tokio::fs::metadata(part)
                    .await
                    .map(|m| m.len())
                    .unwrap_or(offset);
                write_sidecar(
                    sidecar_path,
                    &PartSidecar {
                        file_id: req.file_id.clone(),
                        total,
                        etag: etag.clone(),
                        last_modified: last_modified.clone(),
                        downloaded: offset,
                    },
                );
                if attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, err.retry_after_secs()))
                        .await?;
                    continue;
                }
                return Err(err);
            }
            Err(err) => return Err(err),
        }
    }
}

// ---------------------------------------------------------------------------
// Segmented engine (one large file, several Range requests)
// ---------------------------------------------------------------------------

/// What one segmented run produced.
enum SegmentedOutcome {
    /// The file is verified and on disk at its destination.
    Finished(FileDownloadResult),
    /// The server answered 200 to a ranged request, so the whole run was
    /// abandoned (part deleted) and the caller must use the single stream.
    FallbackToSingleStream,
}

/// The progress callback shared by all workers of one segmented run.
///
/// It is a `FnMut`, so it cannot be cloned into the futures and every worker
/// needs a mutable borrow. A `std::sync::Mutex` around the `&mut` makes that
/// sound; [`emit_progress`] takes the guard, calls it, and drops it in one
/// synchronous step, so a slow channel can never stall another worker's
/// network loop (and no guard is ever held across an `await`).
type ProgressFn<'a> = dyn FnMut(FileDownloadProgress) + Send + 'a;

fn emit_progress(sink: &Mutex<&mut ProgressFn<'_>>, progress: FileDownloadProgress) {
    let mut guard = sink.lock().unwrap_or_else(|e| e.into_inner());
    let callback: &mut ProgressFn<'_> = &mut **guard;
    callback(progress);
}

/// Unthrottled report (the initial event and the paused/resumed edges), with
/// the shared running total so the number never goes backwards.
fn emit_downloading_progress(run: &SegmentRun<'_>, sink: &Mutex<&mut ProgressFn<'_>>, paused: bool) {
    let downloaded = run.downloaded.load(Ordering::SeqCst);
    let total = Some(run.total);
    emit_progress(
        sink,
        FileDownloadProgress::Downloading {
            download_id: run.download_id.to_string(),
            downloaded,
            total,
            percent: ProgressThrottle::percent_of(downloaded, total).map(|p| p as u8),
            speed_bytes_per_sec: None,
            paused,
        },
    );
}

/// Throttled report for a worker's chunk. The throttle is locked just long
/// enough to decide, then the event is sent with the lock released.
fn emit_segment_progress(run: &SegmentRun<'_>, sink: &Mutex<&mut ProgressFn<'_>>) {
    let downloaded = run.downloaded.load(Ordering::SeqCst);
    let emitted = {
        let mut throttle = run.throttle.lock().unwrap_or_else(|e| e.into_inner());
        throttle.should_emit(run.download_id, downloaded, Some(run.total), false)
    };
    if let Some(progress) = emitted {
        emit_progress(sink, progress);
    }
}

/// Everything the workers of one segmented run share.
///
/// Every field is atomic or behind a `std::sync::Mutex` whose critical
/// sections are field reads and small vector merges — never an I/O wait — so
/// eight workers do not serialise on each other.
struct SegmentRun<'a> {
    part: &'a Path,
    sidecar_path: &'a Path,
    download_id: &'a str,
    file_id: &'a str,
    total: u64,
    /// The validator this run knows about. Interior-mutable because it is
    /// learned from the response: a fresh run starts with `None` (nothing was
    /// resumed), and the first accepted 206 fills it in so the sidecar records
    /// it and the next run can send `If-Range`. Guards are only held for a
    /// clone, never across an `await`.
    etag: Mutex<Option<String>>,
    last_modified: Mutex<Option<String>>,
    /// Flushed, trustworthy intervals; merged on every insert.
    ranges: Mutex<Vec<ByteRange>>,
    /// Serialises the sidecar *file* write against the snapshot it records.
    ///
    /// Up to [`MAX_SEGMENT_CONNECTIONS`] workers persist from the same wave, and
    /// two concurrent writes of the same path are not independent: they can tear
    /// the JSON (a later run then rejects the sidecar and deletes a perfectly
    /// good part), and the loser of a race can land an *older* snapshot after a
    /// newer one, silently regressing the checkpoint. Holding this lock across
    /// "merge, snapshot, write" makes the file always match one complete,
    /// monotonically newer state.
    ///
    /// This is ordering between concurrent writers, not crash atomicity: a
    /// process kill in the middle of `std::fs::write` can still tear the file,
    /// which is the pre-existing trade-off of the v1 checkpoint too.
    ///
    /// Lock order (the only one used): `sidecar_lock` then `ranges`. `snapshot()`
    /// takes only `ranges`, so it can never be part of a cycle.
    sidecar_lock: Mutex<()>,
    /// Bytes this run knows are on disk: the trusted bytes it started with plus
    /// every byte a worker wrote. Only ever grows, so progress never regresses.
    downloaded: AtomicU64,
    throttle: Mutex<ProgressThrottle>,
    /// Set between the single `paused: true` event and the single
    /// `paused: false` event that follows it.
    paused_reported: AtomicBool,
    /// Set by the first worker to hit a run-fatal condition (a fatal error, a
    /// validator change, a server that ignored `Range`). Peers stop at their
    /// next chunk boundary instead of finishing a doomed download.
    aborted: AtomicBool,
    abort_notify: Notify,
    token: Mutex<String>,
    /// Pre-built resource-key header value, identical for every segment/retry.
    resource_key_header: Option<String>,
    /// The single 401 refresh this run allows, shared by all workers.
    token_refreshed: AtomicBool,
    /// Serialises the refresh itself so eight 401s mint exactly one token.
    refresh_lock: tokio::sync::Mutex<()>,
}

impl SegmentRun<'_> {
    /// Records `[start, end)` as flushed and rewrites the v2 sidecar.
    ///
    /// Best-effort by design, like every other sidecar write in this module: a
    /// missing record costs a re-fetch, never correctness. The sidecar lock is
    /// taken *before* the merge so the interval and the snapshot that reaches
    /// the file are one atomic step, and no second worker can interleave its
    /// own write between them. Neither guard spans an `await`.
    fn persist(&self, start: u64, end: u64) {
        let _writing = self
            .sidecar_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let ranges = {
            let mut ranges = self.ranges.lock().unwrap_or_else(|e| e.into_inner());
            if end > start {
                ranges.push(ByteRange { start, end });
                *ranges = merge_ranges(std::mem::take(&mut *ranges));
            }
            ranges.clone()
        };
        self.write_sidecar_locked(&ranges);
    }

    /// Rewrites the sidecar from the current ranges and validators.
    ///
    /// Used by `record_validator` (the validator was just filled in) and for
    /// the record written before the first request. Takes the sidecar lock
    /// itself, so callers must not hold it.
    fn write_sidecar(&self) {
        let _writing = self
            .sidecar_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let ranges = self
            .ranges
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        self.write_sidecar_locked(&ranges);
    }

    /// The file write itself; the caller must hold [`Self::sidecar_lock`].
    ///
    /// Deliberately private and lock-free with respect to the sidecar lock: a
    /// `write_sidecar` that re-locked the same mutex would deadlock (a std
    /// mutex is not reentrant).
    fn write_sidecar_locked(&self, ranges: &[ByteRange]) {
        let etag = self.etag.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let last_modified = self
            .last_modified
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        write_sidecar_v2(
            self.sidecar_path,
            &PartSidecarV2 {
                version: PART_SIDECAR_VERSION_V2,
                file_id: self.file_id.to_string(),
                total: self.total,
                etag,
                last_modified,
                ranges: ranges.to_vec(),
            },
        );
    }

    /// The validator to send as `If-Range` and to compare against the server's:
    /// ETag first, Last-Modified otherwise — one validator, never both.
    fn validator_snapshot(&self) -> Option<String> {
        let etag = self.etag.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if etag.is_some() {
            return etag;
        }
        self.last_modified
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Stores the validators the server reported, on first sight only.
    ///
    /// Returns `true` when a previously empty slot was filled: the caller then
    /// writes the sidecar immediately, so a kill one chunk later still has the
    /// validator instead of leaving a whole checkpoint window recorded as
    /// `null` (which would silently disable change detection on resume).
    fn record_validator(&self, etag: Option<&str>, last_modified: Option<&str>) -> bool {
        let mut recorded = false;
        if let Some(value) = etag {
            let mut slot = self.etag.lock().unwrap_or_else(|e| e.into_inner());
            if slot.is_none() {
                *slot = Some(value.to_string());
                recorded = true;
            }
        }
        if let Some(value) = last_modified {
            let mut slot = self
                .last_modified
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if slot.is_none() {
                *slot = Some(value.to_string());
                recorded = true;
            }
        }
        recorded
    }

    /// `true` when the server's own validator contradicts the recorded one.
    /// The ETag wins when it is known, otherwise Last-Modified is compared; a
    /// response that carries no validator of the relevant kind cannot prove a
    /// change.
    fn validator_changed(&self, fetched: &FetchedFile) -> bool {
        let recorded = self.etag.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(recorded) = recorded {
            return matches!(fetched.etag.as_deref(), Some(server) if server != recorded);
        }
        let recorded = self
            .last_modified
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        match (recorded, fetched.last_modified.as_deref()) {
            (Some(recorded), Some(server)) => server != recorded,
            _ => false,
        }
    }

    fn snapshot(&self) -> Vec<ByteRange> {
        self.ranges.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn abort(&self) {
        self.aborted.store(true, Ordering::SeqCst);
        self.abort_notify.notify_waiters();
    }
}

/// Outcome of one worker's segment.
enum SegmentOutcome {
    Complete,
    Cancelled,
    /// A peer stopped the run; this worker's segment is unfinished but the
    /// cause is reported by that peer.
    Aborted,
    /// The server ignored `Range`: the run cannot continue as segments.
    FallbackFullBody,
    /// The recorded validator no longer matches the file on Drive.
    ValidatorChanged { etag: Option<String> },
    Fatal(FileDownloadError),
}

/// A run-fatal error: stop every peer *before* reporting it.
///
/// `run_waves` only sees the outcome once the whole wave is joined, so a
/// worker that merely returns would leave its peers streaming (or sleeping out
/// a 32 s backoff) for a download that is already lost.
fn fatal(run: &SegmentRun<'_>, err: FileDownloadError) -> SegmentOutcome {
    run.abort();
    SegmentOutcome::Fatal(err)
}

/// Outcome of the whole wave loop (all planned segments).
enum WaveOutcome {
    Finished,
    Cancelled,
    Fallback,
    ValidatorChanged { etag: Option<String> },
    Fatal(FileDownloadError),
}

/// Runs `segments` in waves of at most [`MAX_SEGMENT_CONNECTIONS`] concurrent
/// futures and reports the first run-level condition.
///
/// Deliberately `join_all` over borrowed futures rather than `tokio::spawn`:
/// the workers share the caller's progress callback and control handle by
/// reference, and a dropped download future (a process kill) must drop them
/// together with it.
async fn run_waves(
    segments: &[Segment],
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    url: &str,
    sink: &Mutex<&mut ProgressFn<'_>>,
) -> WaveOutcome {
    let mut index = 0;
    while index < segments.len() {
        let end = (index + MAX_SEGMENT_CONNECTIONS).min(segments.len());
        let wave = &segments[index..end];
        let results = join_all(wave.iter().map(|segment| {
            run_segment(*segment, transport, token_source, run, control, url, sink)
        }))
        .await;
        index = end;

        let mut cancelled = false;
        let mut fallback = false;
        let mut validator: Option<Option<String>> = None;
        let mut fatal: Option<FileDownloadError> = None;
        for result in results {
            match result {
                SegmentOutcome::Complete | SegmentOutcome::Aborted => {}
                SegmentOutcome::Cancelled => cancelled = true,
                SegmentOutcome::FallbackFullBody => fallback = true,
                SegmentOutcome::ValidatorChanged { etag } => {
                    if validator.is_none() {
                        validator = Some(etag);
                    }
                }
                SegmentOutcome::Fatal(err) => {
                    if fatal.is_none() {
                        fatal = Some(err);
                    }
                }
            }
        }

        // A user cancel wins over every error a worker hit on its way out: the
        // outcome the user asked for is `Cancelled`, not the write error that
        // the cancel itself caused.
        if cancelled || control.cancelled.load(Ordering::SeqCst) {
            return WaveOutcome::Cancelled;
        }
        if let Some(etag) = validator {
            return WaveOutcome::ValidatorChanged { etag };
        }
        if fallback {
            return WaveOutcome::Fallback;
        }
        if let Some(err) = fatal {
            return WaveOutcome::Fatal(err);
        }
    }
    WaveOutcome::Finished
}

/// Downloads one segment `[start, end)` into the part at its absolute offsets.
///
/// Every retry re-asks for **this segment's** current offset, so a retry never
/// re-downloads bytes another worker owns and never restarts from zero.
async fn run_segment(
    segment: Segment,
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    url: &str,
    sink: &Mutex<&mut ProgressFn<'_>>,
) -> SegmentOutcome {
    // One handle per worker, positioned explicitly before every attempt: no
    // append mode, because segments write out of order by definition.
    let mut file = match tokio::fs::OpenOptions::new().write(true).open(run.part).await {
        Ok(file) => file,
        Err(err) => return fatal(run, map_io_error("open the partial download file", err)),
    };
    let persist_every = segment_persist_bytes(segment);
    let mut cursor = segment.start;
    let mut persisted_at = segment.start;
    let mut attempt: u32 = 0;

    loop {
        // Every exit that leaves bytes behind records the flushed interval: a
        // cancel costs at most the bytes in flight, never the whole segment.
        if control.cancelled.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, cursor);
            return SegmentOutcome::Cancelled;
        }
        if run.aborted.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, cursor);
            return SegmentOutcome::Aborted;
        }
        if control.paused.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, cursor);
            persisted_at = cursor;
            if let Some(outcome) = pause_gate(run, control, sink).await {
                return outcome;
            }
            continue;
        }

        // The attempt counter is bumped before every request, exactly like the
        // single stream: a 401 retry counts as a request too, while the
        // refresh itself is bounded separately by `token_refreshed`.
        attempt += 1;
        let token = run
            .token
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let fetch_req = FetchRequest {
            url: url.to_string(),
            token: token.clone(),
            range_start: Some(cursor),
            // Built from the *current* validator snapshot, so a resume (and
            // every retry after the first response) carries `If-Range` and the
            // server can refuse to splice a changed file.
            if_range: run.validator_snapshot(),
            resource_key_header: run.resource_key_header.clone(),
        };
        let fetched = match transport.fetch(&fetch_req).await {
            Ok(fetched) => fetched,
            Err(err) => {
                if !(err.is_retryable() && attempt < MAX_ATTEMPTS) {
                    return fatal(run, err);
                }
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                match segment_backoff(
                    run,
                    control,
                    backoff_delay_ms(attempt, err.retry_after_secs()),
                )
                .await
                {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
        };

        match fetched.status {
            401 => {
                // One refresh per run, single-flight: the retry re-asks for
                // this segment's own offset, so nothing is downloaded twice.
                match refresh_segment_token(run, token_source, &token).await {
                    Ok(()) => continue,
                    Err(err) => return fatal(run, err),
                }
            }
            404 | 410 => {
                return fatal(
                    run,
                    FileDownloadError::FileMissing {
                        status: fetched.status,
                    },
                )
            }
            403 if fetched.rate_limited => {
                let err = FileDownloadError::RateLimited {
                    retry_after_secs: fetched.retry_after_secs,
                };
                if attempt >= MAX_ATTEMPTS {
                    return fatal(run, err);
                }
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                match segment_backoff(
                    run,
                    control,
                    backoff_delay_ms(attempt, fetched.retry_after_secs),
                )
                .await
                {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
            403 => {
                return fatal(run, FileDownloadError::Forbidden { status: 403 });
            }
            429 => {
                if attempt >= MAX_ATTEMPTS {
                    return fatal(
                        run,
                        FileDownloadError::RateLimited {
                            retry_after_secs: fetched.retry_after_secs,
                        },
                    );
                }
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                match segment_backoff(
                    run,
                    control,
                    backoff_delay_ms(attempt, fetched.retry_after_secs),
                )
                .await
                {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
            500..=599 => {
                if attempt >= MAX_ATTEMPTS {
                    return fatal(
                        run,
                        FileDownloadError::HttpStatus {
                            status: fetched.status,
                            detail: fetched.error_detail.clone(),
                        },
                    );
                }
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                match segment_backoff(run, control, backoff_delay_ms(attempt, None)).await {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
            200 => {
                // `Range` was ignored. A whole-file body cannot be placed into
                // one segment of a segmented plan, so stop every worker and let
                // the caller re-run the single stream from zero.
                run.abort();
                return SegmentOutcome::FallbackFullBody;
            }
            206 => {
                // A 206 that starts anywhere else is not our bytes. Retrying
                // this segment from its own flushed offset is the only answer
                // that cannot splice foreign data into the file.
                if fetched.content_range_start != Some(cursor) {
                    let err = FileDownloadError::HttpStatus {
                        status: 206,
                        detail: Some(
                            "the server answered a byte range that was not requested".to_string(),
                        ),
                    };
                    if attempt >= MAX_ATTEMPTS {
                        return fatal(run, err);
                    }
                    let _ = file.flush().await;
                    run.persist(segment.start, cursor);
                    match segment_backoff(run, control, backoff_delay_ms(attempt, None)).await {
                        SegmentSleep::Slept => continue,
                        SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                        SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                    }
                }
            }
            other => {
                return fatal(
                    run,
                    FileDownloadError::HttpStatus {
                        status: other,
                        detail: fetched.error_detail.clone(),
                    },
                )
            }
        }

        // A different validator means the file itself changed: the whole part
        // (not just this segment) is stale, so stop the run.
        if run.validator_changed(&fetched) {
            run.abort();
            return SegmentOutcome::ValidatorChanged {
                etag: fetched.etag.clone(),
            };
        }
        // Record what the server reported on first sight, and persist it at
        // once: waiting for the next checkpoint would leave a window in which
        // the sidecar says `null` even though the run is already validated.
        if run.record_validator(fetched.etag.as_deref(), fetched.last_modified.as_deref()) {
            run.write_sidecar();
        }
        // The server's own total must agree with the plan: a different total is
        // a different file, not a slow one.
        if let Some(server_total) = fetched.total {
            if server_total != run.total {
                return fatal(
                    run,
                    FileDownloadError::SizeMismatch {
                        expected: run.total,
                        actual: server_total,
                    },
                );
            }
        }

        let Some(stream) = fetched.stream else {
            return fatal(
                run,
                FileDownloadError::HttpStatus {
                    status: fetched.status,
                    detail: fetched.error_detail.clone(),
                },
            );
        };
        if let Err(err) = file.seek(SeekFrom::Start(cursor)).await {
            return fatal(run, map_io_error("seek the partial download file", err));
        }

        match stream_segment_body(
            stream,
            &mut file,
            &mut cursor,
            segment,
            persist_every,
            &mut persisted_at,
            run,
            control,
            sink,
        )
        .await
        {
            SegmentBodyOutcome::Complete => {
                if let Err(err) = file.flush().await {
                    return fatal(
                        run,
                        map_io_error("flush the partial download file", err),
                    );
                }
                // Durability before the publish gates, exactly like the single
                // stream: the bytes must be on disk, not only in the page cache.
                if let Err(err) = file.sync_all().await {
                    return fatal(
                        run,
                        map_io_error("sync the partial download file", err),
                    );
                }
                run.persist(segment.start, cursor);
                return SegmentOutcome::Complete;
            }
            SegmentBodyOutcome::Retry(err) => {
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                if attempt >= MAX_ATTEMPTS {
                    return fatal(run, err);
                }
                match segment_backoff(run, control, backoff_delay_ms(attempt, err.retry_after_secs()))
                    .await
                {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
            SegmentBodyOutcome::Stop(outcome) => return outcome,
        }
    }
}

/// Outcome of streaming one response body into one segment.
enum SegmentBodyOutcome {
    /// The segment's whole range is on disk.
    Complete,
    /// The body failed or ended early: retry this segment from its offset.
    Retry(FileDownloadError),
    /// A run-level stop (cancel, peer abort, disk error).
    Stop(SegmentOutcome),
}

/// Copies one response body into `[cursor, segment.end)` at absolute offsets.
///
/// The wait for the next chunk selects on the run-local abort, the pause/cancel
/// notification and the idle timeout, so a stream that stops producing bytes
/// never pins a worker until the 30 s idle deadline when the user (or a peer
/// that already failed) has asked it to stop.
#[allow(clippy::too_many_arguments)]
async fn stream_segment_body(
    mut stream: BoxByteStream,
    file: &mut tokio::fs::File,
    cursor: &mut u64,
    segment: Segment,
    persist_every: u64,
    persisted_at: &mut u64,
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    sink: &Mutex<&mut ProgressFn<'_>>,
) -> SegmentBodyOutcome {
    loop {
        if *cursor >= segment.end {
            return SegmentBodyOutcome::Complete;
        }
        if control.cancelled.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, *cursor);
            return SegmentBodyOutcome::Stop(SegmentOutcome::Cancelled);
        }
        if run.aborted.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, *cursor);
            return SegmentBodyOutcome::Stop(SegmentOutcome::Aborted);
        }
        if control.paused.load(Ordering::SeqCst) {
            // The pause boundary is a chunk boundary: the current chunk is
            // already written (or was never read), so the checkpoint is exact.
            if let Err(err) = file.flush().await {
                return SegmentBodyOutcome::Stop(fatal(
                    run,
                    map_io_error("flush the partial download file", err),
                ));
            }
            run.persist(segment.start, *cursor);
            *persisted_at = *cursor;
            if let Some(outcome) = pause_gate(run, control, sink).await {
                return SegmentBodyOutcome::Stop(outcome);
            }
            continue;
        }

        let next = tokio::select! {
            biased;
            () = run.abort_notify.notified() => continue,
            () = control.notify.notified() => continue,
            next = tokio::time::timeout(IDLE_TIMEOUT, stream.next()) => next,
        };
        let chunk = match next {
            Ok(Some(Ok(bytes))) => bytes,
            Ok(Some(Err(err))) => {
                let _ = file.flush().await;
                run.persist(segment.start, *cursor);
                return SegmentBodyOutcome::Retry(err);
            }
            Ok(None) => {
                // The body ended before the planned end of this segment. That
                // is a truncated response, never a complete segment.
                let _ = file.flush().await;
                run.persist(segment.start, *cursor);
                return SegmentBodyOutcome::Retry(FileDownloadError::Network {
                    detail: "the download stream ended before the requested range arrived"
                        .to_string(),
                });
            }
            Err(_elapsed) => {
                let _ = file.flush().await;
                run.persist(segment.start, *cursor);
                return SegmentBodyOutcome::Retry(FileDownloadError::IdleTimeout);
            }
        };

        // Never write past this segment: a server is free to answer a range
        // request with more bytes than asked for.
        let remaining = segment.end - *cursor;
        let take = (chunk.len() as u64).min(remaining) as usize;
        if take == 0 {
            continue;
        }
        if let Err(err) = file.write_all(&chunk[..take]).await {
            return SegmentBodyOutcome::Stop(fatal(
                run,
                map_io_error("write the partial download file", err),
            ));
        }
        *cursor += take as u64;
        // Only bytes that really reached the file count, so the percentage can
        // never claim progress the disk does not have.
        run.downloaded.fetch_add(take as u64, Ordering::SeqCst);

        if *cursor - *persisted_at >= persist_every {
            if let Err(err) = file.flush().await {
                return SegmentBodyOutcome::Stop(fatal(
                    run,
                    map_io_error("flush the partial download file", err),
                ));
            }
            run.persist(segment.start, *cursor);
            *persisted_at = *cursor;
        }
        emit_segment_progress(run, sink);
    }
}

/// Waits out a pause at a chunk boundary.
///
/// Callers must check `control.paused` first. Returns `Some` when the run must
/// stop (cancel or a peer abort), `None` when it may continue.
async fn pause_gate(
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    sink: &Mutex<&mut ProgressFn<'_>>,
) -> Option<SegmentOutcome> {
    // One paused edge per run, not one per worker: eight identical events
    // would be noise in the UI, not information.
    if run
        .paused_reported
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        emit_downloading_progress(run, sink, true);
    }
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            return Some(SegmentOutcome::Cancelled);
        }
        if run.aborted.load(Ordering::SeqCst) {
            return Some(SegmentOutcome::Aborted);
        }
        if !control.paused.load(Ordering::SeqCst) {
            break;
        }
        // A 250 ms cap keeps a missed notification from parking a worker
        // forever, exactly like the single-stream pause.
        tokio::select! {
            () = control.notify.notified() => {}
            () = run.abort_notify.notified() => {}
            () = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
    if run.paused_reported.swap(false, Ordering::SeqCst) {
        emit_downloading_progress(run, sink, false);
    }
    None
}

/// How a per-segment backoff wait ended.
enum SegmentSleep {
    Slept,
    Cancelled,
    Aborted,
}

/// Per-segment backoff: like [`sleep_with_cancel`], but a peer's abort also
/// ends the wait.
///
/// The single-stream helper is shared with the other engine (and pinned by its
/// existing behaviour), so this lives separately instead of widening it: a
/// segment waiting out a 32 s `Retry-After` must not keep a run alive when
/// another worker already proved it is doomed.
async fn segment_backoff(
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    ms: u64,
) -> SegmentSleep {
    let sleep = tokio::time::sleep(Duration::from_millis(ms));
    tokio::pin!(sleep);
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            return SegmentSleep::Cancelled;
        }
        if run.aborted.load(Ordering::SeqCst) {
            return SegmentSleep::Aborted;
        }
        tokio::select! {
            () = control.notify.notified() => {}
            () = run.abort_notify.notified() => {}
            () = &mut sleep => return SegmentSleep::Slept,
        }
    }
}

/// Refreshes the access token once per run, coordinating all workers.
///
/// `stale` is the token the request that got the 401 was sent with: a worker
/// whose peer already refreshed simply retries with the new token, so eight
/// simultaneous 401s mint exactly one token and the run allows exactly one
/// refresh (a second 401 after it means the sign-in is dead).
async fn refresh_segment_token(
    run: &SegmentRun<'_>,
    token_source: &dyn TokenRefresher,
    stale: &str,
) -> Result<(), FileDownloadError> {
    {
        let current = run.token.lock().unwrap_or_else(|e| e.into_inner());
        if current.as_str() != stale {
            return Ok(());
        }
    }
    let _refreshing = run.refresh_lock.lock().await;
    {
        let current = run.token.lock().unwrap_or_else(|e| e.into_inner());
        if current.as_str() != stale {
            return Ok(());
        }
    }
    if run.token_refreshed.swap(true, Ordering::SeqCst) {
        return Err(FileDownloadError::Unauthorized);
    }
    let fresh = token_source.refresh().await?;
    *run.token.lock().unwrap_or_else(|e| e.into_inner()) = fresh;
    Ok(())
}

/// Creates the `.part` at its final length before any worker starts.
///
/// On Windows the file is also marked sparse (best-effort): a 40 GiB download
/// then does not reserve 40 GiB before the first byte lands, and every hole is
/// still a hole if the download is abandoned. The attribute is an optimisation
/// only — a failure is ignored, and the file stays as correct as before.
async fn prepare_segmented_part(part: &Path, total: u64) -> Result<(), FileDownloadError> {
    let file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(part)
        .await
        .map_err(|e| map_io_error("open the partial download file", e))?;
    mark_sparse_best_effort(&file);
    file.set_len(total)
        .await
        .map_err(|e| map_io_error("size the partial download file", e))?;
    Ok(())
}

/// Marks `file` sparse through `FSCTL_SET_SPARSE`, ignoring every failure.
#[cfg(windows)]
fn mark_sparse_best_effort(file: &tokio::fs::File) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::IO::DeviceIoControl;
    use windows_sys::Win32::System::Ioctl::FSCTL_SET_SPARSE;

    let handle = file.as_raw_handle() as HANDLE;
    let mut returned: u32 = 0;
    // FSCTL_SET_SPARSE with no input buffer is the documented "mark sparse"
    // call. The result is intentionally discarded: on a filesystem without
    // sparse support the file is still a correct, fully allocated download.
    unsafe {
        let _ = DeviceIoControl(
            handle,
            FSCTL_SET_SPARSE,
            std::ptr::null(),
            0,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
        );
    }
}

#[cfg(not(windows))]
fn mark_sparse_best_effort(_file: &tokio::fs::File) {}

/// Runs one large file through the segmented engine.
///
/// The part is sized to the whole file up front, the v2 sidecar is written
/// before the first request, and each worker writes at its own absolute
/// offsets. The only run-level fallback is a server that answers 200 to a
/// ranged request; a changed validator restarts the run once.
#[allow(clippy::too_many_arguments)]
async fn download_segmented(
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    req: &FileDownloadRequest,
    control: &Arc<DownloadControl>,
    on_progress: &mut (dyn FnMut(FileDownloadProgress) + Send),
    dest: &Path,
    part: &Path,
    sidecar_path: &Path,
    total: u64,
    initial_ranges: Vec<ByteRange>,
    etag: Option<String>,
    mut last_modified: Option<String>,
    mut resumed: bool,
) -> Result<SegmentedOutcome, FileDownloadError> {
    let url = format!("{}/{}?alt=media", DRIVE_FILES_URL, req.file_id);
    let resource_key_header =
        drive_resource_key_header(&req.file_id, req.resource_key.as_deref());
    let progress_sink: Mutex<&mut ProgressFn<'_>> = Mutex::new(on_progress);
    let mut ranges = initial_ranges;
    let mut etag = etag;
    let mut restarted = false;

    loop {
        let run = SegmentRun {
            part,
            sidecar_path,
            download_id: &req.download_id,
            file_id: &req.file_id,
            total,
            etag: Mutex::new(etag.clone()),
            last_modified: Mutex::new(last_modified.clone()),
            ranges: Mutex::new(ranges.clone()),
            sidecar_lock: Mutex::new(()),
            // Only the bytes this run can already trust count as progress, so
            // a resume starts where the part actually is and never regresses.
            downloaded: AtomicU64::new(covered_bytes(&ranges)),
            throttle: Mutex::new(ProgressThrottle::new()),
            paused_reported: AtomicBool::new(false),
            aborted: AtomicBool::new(false),
            abort_notify: Notify::new(),
            token: Mutex::new(req.token.clone()),
            resource_key_header: resource_key_header.clone(),
            token_refreshed: AtomicBool::new(false),
            refresh_lock: tokio::sync::Mutex::new(()),
        };

        // Size the part and record the resume state before the first byte: a
        // kill between planning and the first checkpoint then still finds the
        // right file, the right total, and the ranges it may trust.
        prepare_segmented_part(part, total).await?;
        run.write_sidecar();
        emit_downloading_progress(&run, &progress_sink, false);

        let segments = plan_segments(total, &ranges);
        match run_waves(
            &segments,
            transport,
            token_source,
            &run,
            control,
            &url,
            &progress_sink,
        )
        .await
        {
            WaveOutcome::Finished => {}
            WaveOutcome::Cancelled => return Err(FileDownloadError::Cancelled),
            WaveOutcome::Fallback => {
                // `Range` does not work here: drop the untrustworthy part and
                // let the caller own the single-stream retry from zero.
                discard_part(part, sidecar_path).await;
                return Ok(SegmentedOutcome::FallbackToSingleStream);
            }
            WaveOutcome::ValidatorChanged { etag: fresh } => {
                if restarted {
                    // Twice in one run: the file is being rewritten under us.
                    // Failing is the honest answer, like the single stream did.
                    return Err(FileDownloadError::HttpStatus {
                        status: 206,
                        detail: Some(
                            "the file on Google Drive changed while it was downloading".to_string(),
                        ),
                    });
                }
                restarted = true;
                discard_part(part, sidecar_path).await;
                ranges.clear();
                etag = fresh;
                // The next attempt starts from zero bytes, so it did not use
                // any of the part that was just dropped: reporting `resumed`
                // would claim a prefix the published file does not contain.
                resumed = false;
                // The old Last-Modified described the replaced file; the fresh
                // run records whatever the server reports for the new one.
                last_modified = None;
                continue;
            }
            WaveOutcome::Fatal(err) => {
                if control.cancelled.load(Ordering::SeqCst) {
                    return Err(FileDownloadError::Cancelled);
                }
                return Err(err);
            }
        }

        // Coverage proof before any gate runs: publish nothing unless every
        // byte of `[0, total)` is backed by a flushed interval. A hole here
        // would mean a segment was counted done without writing its range,
        // which must surface as a failure, never as a corrupt file.
        let flushed = run.snapshot();
        if !covers_whole_file(total, &flushed) {
            return Err(FileDownloadError::SizeMismatch {
                expected: total,
                actual: covered_bytes(&flushed),
            });
        }

        emit_progress(
            &progress_sink,
            FileDownloadProgress::Verifying {
                download_id: req.download_id.clone(),
                downloaded: total,
                total: Some(total),
            },
        );
        return finish_download(part, sidecar_path, dest, req, total, resumed)
            .await
            .map(SegmentedOutcome::Finished);
    }
}

/// Sleep for `ms`, waking early when the download is cancelled. A cancel
/// during backoff must surface as [`FileDownloadError::Cancelled`], not as
/// a retry that starts after the user already gave up.
async fn sleep_with_cancel(
    control: &Arc<DownloadControl>,
    ms: u64,
) -> Result<(), FileDownloadError> {
    let sleep = tokio::time::sleep(Duration::from_millis(ms));
    tokio::pin!(sleep);
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            return Err(FileDownloadError::Cancelled);
        }
        tokio::select! {
            () = control.notify.notified() => {
                if control.cancelled.load(Ordering::SeqCst) {
                    return Err(FileDownloadError::Cancelled);
                }
            }
            () = &mut sleep => return Ok(()),
        }
    }
}

/// Flushes the buffered `.part` writer and refreshes the resume sidecar with
/// the length that is actually on disk, so every caller records the same
/// thing: the end of the last fully flushed prefix, never a buffered count.
/// Bytes written after the checkpoint are deliberately left unrecorded — the
/// next run trims the part back to this length and re-fetches the tail.
///
/// The sidecar write is best-effort *by design*: it is a resume hint, and a
/// missing hint costs a restart but can never corrupt the file, so it must not
/// fail an otherwise healthy transfer — the same contract [`write_sidecar`]
/// has for its other callers. A failed *flush* is not a hint: the bytes never
/// reached the file, so it surfaces as the usual write error. Nothing is
/// logged here on purpose (this module has no logging), and the next run
/// reports the consequence of a missing sidecar through its own error path.
async fn flush_and_persist_sidecar(
    writer: &mut tokio::io::BufWriter<tokio::fs::File>,
    part: &Path,
    sidecar_path: &Path,
    sidecar: &mut PartSidecar,
) -> Result<(), FileDownloadError> {
    writer
        .flush()
        .await
        .map_err(|e| map_io_error("flush the partial download file", e))?;
    // The recorded length must be the end of the bytes that are definitely on
    // disk: the next run trims the part back to exactly this length, so a
    // larger number would throw away good data and a buffered count would
    // claim bytes a kill could still lose.
    let Ok(meta) = tokio::fs::metadata(part).await else {
        // The part was just written through this very handle, so an
        // unreadable length is unexpected rather than fatal. Recording a
        // guessed value would only make the next run trust or discard the
        // wrong bytes, so skip the update instead of persisting a number we
        // cannot stand behind.
        return Ok(());
    };
    sidecar.downloaded = meta.len();
    write_sidecar(sidecar_path, sidecar);
    Ok(())
}

/// Streams one response body into the `.part` file, appending at `offset`.
///
/// Pausing flushes the writer and waits (without holding the stream open in
/// a busy loop); cancelling keeps the part + sidecar for a later resume.
/// The sidecar is also refreshed every [`SIDECAR_PERSIST_BYTES`] of new data
/// so a killed process (no branch of this loop runs) still resumes.
/// The MD5 is NOT folded in here: the finish step re-hashes the completed
/// part file from disk, which is the only way the hash can cover a resumed
/// prefix as well as the bytes of this attempt.
#[allow(clippy::too_many_arguments)]
async fn stream_into_part(
    mut stream: BoxByteStream,
    part: &Path,
    sidecar_path: &Path,
    req: &FileDownloadRequest,
    total: Option<u64>,
    etag: Option<String>,
    last_modified: Option<String>,
    offset: u64,
    control: &Arc<DownloadControl>,
    on_progress: &mut (dyn FnMut(FileDownloadProgress) + Send),
) -> Result<StreamOutcome, FileDownloadError> {
    let file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(part)
        .await
        .map_err(|e| map_io_error("open the partial download file", e))?;
    let mut writer = tokio::io::BufWriter::with_capacity(WRITE_BUF_CAPACITY, file);

    // Identity fields are fixed for the whole attempt; only `downloaded` is
    // refreshed, and only from the real file length (see
    // [`flush_and_persist_sidecar`]).
    let mut sidecar = PartSidecar {
        file_id: req.file_id.clone(),
        total,
        etag,
        last_modified,
        downloaded: offset,
    };
    // Length already recorded in the sidecar, so the checkpoint below measures
    // *new* streamed bytes rather than the running total.
    let mut persisted_at: u64 = offset;

    let mut throttle = ProgressThrottle::new();
    let mut downloaded: u64 = offset;
    let mut paused_reported = false;
    on_progress(FileDownloadProgress::Downloading {
        download_id: req.download_id.clone(),
        downloaded,
        total,
        percent: ProgressThrottle::percent_of(downloaded, total).map(|p| p as u8),
        speed_bytes_per_sec: None,
        paused: false,
    });

    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            // A cancel must stay a cancel: the caller maps an `Io` error here
            // to a fatal job failure, so a flush that fails must not replace
            // the user's `Cancelled` outcome. The part keeps whatever the OS
            // accepted, and the next run re-reads its real length and trims it
            // back to the recorded checkpoint, so nothing is trusted by
            // accident.
            let _ = flush_and_persist_sidecar(&mut writer, part, sidecar_path, &mut sidecar).await;
            return Ok(StreamOutcome::Retryable(FileDownloadError::Cancelled));
        }

        if control.paused.load(Ordering::SeqCst) {
            // Same reasoning as cancel: a pause is not a write failure, so a
            // failed flush (or a failed sidecar write) must not turn it into a
            // job-fatal error. The checkpoint below simply stays where it was;
            // the part length is re-read on the next run either way.
            let _ = flush_and_persist_sidecar(&mut writer, part, sidecar_path, &mut sidecar).await;
            persisted_at = downloaded;
            if !paused_reported {
                on_progress(FileDownloadProgress::Downloading {
                    download_id: req.download_id.clone(),
                    downloaded,
                    total,
                    percent: ProgressThrottle::percent_of(downloaded, total).map(|p| p as u8),
                    speed_bytes_per_sec: None,
                    paused: true,
                });
                paused_reported = true;
            }
            // Wait for resume/cancel without spinning; a 250 ms cap keeps
            // a missed notification from parking the worker forever.
            tokio::select! {
                () = control.notify.notified() => {}
                () = tokio::time::sleep(Duration::from_millis(250)) => {}
            }
            if control.paused.load(Ordering::SeqCst) {
                continue;
            }
            paused_reported = false;
            on_progress(FileDownloadProgress::Downloading {
                download_id: req.download_id.clone(),
                downloaded,
                total,
                percent: ProgressThrottle::percent_of(downloaded, total).map(|p| p as u8),
                speed_bytes_per_sec: None,
                paused: false,
            });
            continue;
        }

        let next = tokio::time::timeout(IDLE_TIMEOUT, stream.next()).await;
        let chunk = match next {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(_elapsed) => {
                let _ = writer.flush().await;
                return Ok(StreamOutcome::Retryable(FileDownloadError::IdleTimeout));
            }
        };
        let chunk = match chunk {
            Ok(bytes) => bytes,
            Err(e) => {
                let _ = writer.flush().await;
                return Ok(StreamOutcome::Retryable(e));
            }
        };
        // Hard cap on the body: a server is free to send more bytes than the
        // length it declared (chunked, or a `Content-Length`/metadata that
        // lies). Without this, the `.part` grows until the volume is full —
        // and the part is kept on error by design, so the volume stays full.
        // The over-limit chunk is never written. Retrying cannot fix a server
        // that keeps sending, so this is fatal, not retryable.
        let declared = req.expected_size.or(total);
        if let Some(limit) = declared {
            let grown = downloaded.saturating_add(chunk.len() as u64);
            if grown > limit {
                let _ = writer.flush().await;
                return Err(FileDownloadError::SizeMismatch {
                    expected: limit,
                    actual: grown,
                });
            }
        }
        writer
            .write_all(&chunk)
            .await
            .map_err(|e| map_io_error("write the partial download file", e))?;
        downloaded += chunk.len() as u64;

        // Resume checkpoint: a process kill drops this future with no branch
        // of this loop to run, so the sidecar is the only thing that keeps the
        // bytes on disk meaningful to the next run. It records the last
        // flushed prefix, not the running count: whatever lands after it is
        // trimmed and re-fetched. Local disk only — no extra network request,
        // and no progress event (the throttle below still sees exactly one
        // update per byte).
        if downloaded.saturating_sub(persisted_at) >= SIDECAR_PERSIST_BYTES {
            flush_and_persist_sidecar(&mut writer, part, sidecar_path, &mut sidecar).await?;
            persisted_at = downloaded;
        }

        if let Some(progress) = throttle.should_emit(&req.download_id, downloaded, total, false) {
            on_progress(progress);
        }
    }

    writer
        .flush()
        .await
        .map_err(|e| map_io_error("flush the partial download file", e))?;
    // Durability before the publish: the bytes must be on disk, not just in
    // the OS page cache, before the size/MD5 gates run.
    writer
        .get_ref()
        .sync_all()
        .await
        .map_err(|e| map_io_error("sync the partial download file", e))?;
    drop(writer);

    on_progress(throttle.final_report(&req.download_id, downloaded, total));

    Ok(StreamOutcome::Done { downloaded })
}

/// Verifies a completed `.part` file and publishes it as the destination.
///
/// Order: length gate first (cheap, catches truncation), MD5 gate second.
/// A verification failure deletes the part + sidecar so a retry starts
/// clean instead of re-verifying the same bad bytes. A rename failure keeps
/// the part: the bytes are good, only the move failed, and the user can
/// retry the publish without re-downloading.
#[allow(clippy::too_many_arguments)]
async fn finish_download(
    part: &Path,
    sidecar_path: &Path,
    dest: &Path,
    req: &FileDownloadRequest,
    downloaded: u64,
    resumed: bool,
) -> Result<FileDownloadResult, FileDownloadError> {
    // Length gate.
    if let Some(expected) = req.expected_size {
        if downloaded != expected {
            let _ = tokio::fs::remove_file(part).await;
            let _ = tokio::fs::remove_file(sidecar_path).await;
            return Err(FileDownloadError::SizeMismatch {
                expected,
                actual: downloaded,
            });
        }
    }
    // MD5 gate (Drive's md5Checksum, when the frontend could fetch it).
    if let Some(expected_md5) = req.md5.as_deref() {
        let actual_md5 = hash_file_md5(part).await?;
        if actual_md5.to_lowercase() != expected_md5.to_lowercase() {
            let _ = tokio::fs::remove_file(part).await;
            let _ = tokio::fs::remove_file(sidecar_path).await;
            return Err(FileDownloadError::ChecksumMismatch);
        }
    }

    // Publish: rename with retries (Windows AV/indexer can briefly hold a
    // fresh file). The part stays put on failure — the bytes are verified.
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..RENAME_RETRIES {
        match std::fs::rename(part, dest) {
            Ok(()) => {
                let _ = tokio::fs::remove_file(sidecar_path).await;
                return Ok(FileDownloadResult {
                    path: dest.to_string_lossy().into_owned(),
                    size: downloaded,
                    resumed,
                });
            }
            Err(e) => {
                last_err = Some(e);
                if attempt + 1 < RENAME_RETRIES {
                    tokio::time::sleep(Duration::from_millis(150 * (attempt as u64 + 1))).await;
                }
            }
        }
    }
    Err(FileDownloadError::PublishFailed {
        detail: last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "rename failed".to_string()),
    })
}

/// Why hashing a file failed, classified so each caller can add its own
/// user-facing context without duplicating the reader.
pub(crate) enum HashFileError {
    Open(std::io::Error),
    Read(std::io::Error),
}

/// Lowercase hex MD5 of a whole file, read sequentially in 1 MiB chunks.
/// Single implementation shared by download verification and the upload MD5
/// command (Slice 2).
pub(crate) async fn hash_file_md5_hex(path: &Path) -> Result<String, HashFileError> {
    use tokio::io::AsyncReadExt;
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(HashFileError::Open)?;
    let mut hasher = Md5::new();
    let mut buf = vec![0u8; HASH_READ_CHUNK];
    loop {
        let n = file
            .read(&mut buf)
            .await
            .map_err(HashFileError::Read)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    Ok(out)
}

/// Download-side wrapper: preserves the existing error prose exactly.
async fn hash_file_md5(path: &Path) -> Result<String, FileDownloadError> {
    hash_file_md5_hex(path)
        .await
        .map_err(|error| match error {
            HashFileError::Open(e) => FileDownloadError::Io {
                detail: format!("open the finished download to verify it: {e}"),
            },
            HashFileError::Read(e) => FileDownloadError::Io {
                detail: format!("read the finished download to verify it: {e}"),
            },
        })
}

fn map_io_error(action: &str, err: std::io::Error) -> FileDownloadError {
    let detail = match err.kind() {
        ErrorKind::PermissionDenied => format!("{action}: permission denied"),
        ErrorKind::StorageFull => format!("{action}: no space left on device"),
        ErrorKind::NotFound => format!("{action}: path not found"),
        _ => format!("{action}: {err}"),
    };
    FileDownloadError::Io { detail }
}

// ---------------------------------------------------------------------------
// Download root containment
// ---------------------------------------------------------------------------

/// The directory the user registered for downloads (`register_download_path`).
///
/// `None` until the frontend registers one. The tauri fs scope widened there is
/// consulted only by the fs *plugin*; a plain `std::fs` / `tokio::fs` call in
/// this module never sees it, so every command that creates a path keeps its
/// own containment check against this root.
static DOWNLOAD_ROOT: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn download_root_slot() -> &'static Mutex<Option<PathBuf>> {
    DOWNLOAD_ROOT.get_or_init(|| Mutex::new(None))
}

/// Records the canonical download root the commands must stay inside.
///
/// A poisoned lock still holds the last written root; recovering it is safer
/// than panicking inside a command that is only reading it.
pub(crate) fn set_download_root(root: PathBuf) {
    let mut slot = download_root_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *slot = Some(root);
}

/// Forgets the registered root (tests only: the process-wide root must not
/// leak from one test into another).
#[cfg(test)]
pub(crate) fn clear_download_root() {
    let mut slot = download_root_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *slot = None;
}

/// The download root registered by the frontend, if any.
pub(crate) fn download_root() -> Option<PathBuf> {
    download_root_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Device names Windows maps to something other than a file, with any
/// extension (`CON.mp3` writes to the console). Reserved in every component,
/// not just the last one: `CON\song.mp3` is refused by the OS too.
const RESERVED_DEVICE_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Characters NTFS refuses in a name (`:` also covers the alternate-data-stream
/// syntax) plus the wildcards a Windows API would expand.
const FORBIDDEN_NAME_CHARS: &[char] = &['<', '>', ':', '"', '|', '?', '*'];

/// Why one path component cannot be used as a name, if it cannot.
fn invalid_component_reason(name: &str) -> Option<String> {
    if name.is_empty() {
        return Some("a path component is empty".to_string());
    }
    // Windows silently trims trailing spaces and dots, so "music " and "music"
    // (or ".."-adjacent "..." forms) would collide with another entry.
    if name.ends_with(' ') || name.ends_with('.') {
        return Some(format!(
            "a path component ends with a space or a dot: \"{name}\""
        ));
    }
    if let Some(ch) = name
        .chars()
        .find(|c| FORBIDDEN_NAME_CHARS.contains(c) || c.is_control())
    {
        return Some(format!(
            "a path component contains a reserved character ({ch:?}): \"{name}\""
        ));
    }
    let stem = name.split('.').next().unwrap_or(name);
    let stem = stem.trim_end_matches([' ', '.']);
    if RESERVED_DEVICE_NAMES
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
    {
        return Some(format!(
            "a path component is a reserved device name: \"{name}\""
        ));
    }
    None
}

/// Shape half of the destination checks: absolute, no relative components, no
/// component the OS cannot store. Shared by the file and folder commands so
/// both refuse the same spellings.
fn validate_download_path_shape(raw: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() {
        return Err("the destination path is empty".to_string());
    }
    let path = PathBuf::from(raw);
    // `Path::is_absolute` rejects drive-relative (`C:foo`) and rooted
    // (`\foo`) forms on Windows, and any non-`/`-leading form on Unix.
    if !path.is_absolute() {
        return Err(format!("the destination path is not absolute: \"{raw}\""));
    }
    // `components()` drops interior `.` segments, so scan the raw string too.
    // Backslash is only a separator on Windows: on Unix it is a legal filename
    // character and must not be read as a traversal.
    for segment in raw.split(|c: char| c == '/' || (cfg!(windows) && c == '\\')) {
        if segment == "." || segment == ".." {
            return Err(format!(
                "the destination path contains a relative component: \"{raw}\""
            ));
        }
    }
    for component in path.components() {
        match component {
            Component::CurDir | Component::ParentDir => {
                return Err(format!(
                    "the destination path contains a relative component: \"{raw}\""
                ))
            }
            Component::Normal(name) => {
                if let Some(reason) = invalid_component_reason(&name.to_string_lossy()) {
                    return Err(format!("{reason} (in \"{raw}\")"));
                }
            }
            // A drive/UNC prefix and the root marker are structure, not names.
            Component::Prefix(_) | Component::RootDir => {}
        }
    }
    Ok(path)
}

/// The closest ancestor of `target` that exists, so a not-yet-created folder
/// can still be resolved through symlinks/junctions before it is made.
fn nearest_existing_ancestor(target: &Path) -> Option<PathBuf> {
    let mut candidate = target;
    loop {
        if candidate.exists() {
            return Some(candidate.to_path_buf());
        }
        candidate = candidate.parent()?;
    }
}

/// Canonical form of the root the caller must stay inside.
fn canonical_download_root(root: &Path) -> Result<PathBuf, String> {
    std::fs::canonicalize(root).map_err(|e| {
        format!(
            "the download folder is not reachable: \"{}\": {e}",
            root.display()
        )
    })
}

/// Refuses a target whose closest existing ancestor resolves outside `root`,
/// and returns the canonical root the caller must re-check against after it
/// creates the missing part of the tree.
fn require_inside_root(target: &Path, root: &Path, raw: &str) -> Result<PathBuf, String> {
    let canonical_root = canonical_download_root(root)?;
    let ancestor = nearest_existing_ancestor(target)
        .ok_or_else(|| format!("the destination has no existing parent folder: \"{raw}\""))?;
    let canonical_ancestor = std::fs::canonicalize(&ancestor)
        .map_err(|e| format!("the destination folder is not reachable: \"{raw}\": {e}"))?;
    if !crate::path_scope::path_starts_with_ci(&canonical_ancestor, &canonical_root) {
        return Err(format!(
            "the destination folder is outside the download folder: \"{raw}\""
        ));
    }
    Ok(canonical_root)
}

/// Validates a webview-supplied destination file against the registered root.
///
/// The parent folder is created here (after the containment check) because the
/// destination is validated once, at the command boundary, before
/// [`download_file`] writes anything. `root == None` is the legacy fallback for
/// a process where the frontend never registered a folder: only the
/// system-directory rules of [`crate::path_scope::validate_path_for_scope`]
/// apply.
pub(crate) fn validate_download_destination(
    raw: &str,
    root: Option<&Path>,
) -> Result<PathBuf, FileDownloadError> {
    let dest = validate_download_path_shape(raw)
        .map_err(|detail| FileDownloadError::InvalidPath { detail })?;
    let Some(file_name) = dest.file_name().map(|name| name.to_os_string()) else {
        return Err(FileDownloadError::InvalidPath {
            detail: "the destination has no file name".to_string(),
        });
    };
    let parent = dest
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| FileDownloadError::InvalidPath {
            detail: "the destination has no parent directory".to_string(),
        })?;
    let invalid = |detail: String| FileDownloadError::InvalidPath { detail };
    match root {
        Some(root) => {
            let canonical_root = require_inside_root(parent, root, raw).map_err(invalid)?;
            std::fs::create_dir_all(parent).map_err(|e| FileDownloadError::Io {
                detail: format!("create the destination folder: {e}"),
            })?;
            let canonical_parent = std::fs::canonicalize(parent).map_err(|e| {
                invalid(format!(
                    "the destination folder is not reachable: \"{raw}\": {e}"
                ))
            })?;
            // Re-check after creating the tree: a symlink or junction inside it
            // could otherwise point the write outside the root.
            if !crate::path_scope::path_starts_with_ci(&canonical_parent, &canonical_root) {
                return Err(invalid(format!(
                    "the destination folder is outside the download folder: \"{raw}\""
                )));
            }
            // Refuses filesystem roots and system directories as well; it runs
            // after `create_dir_all` because its canonicalize is the existence
            // check, and before any file byte is written.
            crate::path_scope::validate_path_for_scope(&canonical_parent.to_string_lossy())
                .map_err(invalid)?;
            Ok(canonical_parent.join(file_name))
        }
        None => {
            log::warn!(
                "no download folder is registered; validating \"{raw}\" against system-directory rules only"
            );
            std::fs::create_dir_all(parent).map_err(|e| FileDownloadError::Io {
                detail: format!("create the destination folder: {e}"),
            })?;
            let canonical_parent =
                crate::path_scope::validate_path_for_scope(&parent.to_string_lossy())
                    .map_err(invalid)?;
            if !canonical_parent.is_dir() {
                return Err(invalid(
                    "the destination parent is not a directory".to_string(),
                ));
            }
            Ok(canonical_parent.join(file_name))
        }
    }
}

/// Validates a webview-supplied folder against the registered root, creating
/// it (nested, like the command it serves) only after the containment check.
pub(crate) fn validate_download_directory(
    raw: &str,
    root: Option<&Path>,
) -> Result<PathBuf, String> {
    let dir = validate_download_path_shape(raw)?;
    match root {
        Some(root) => {
            let canonical_root = require_inside_root(&dir, root, raw)?;
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("could not create the destination folder: {e}"))?;
            let canonical = std::fs::canonicalize(&dir)
                .map_err(|e| format!("could not resolve the destination folder: \"{raw}\": {e}"))?;
            if !crate::path_scope::path_starts_with_ci(&canonical, &canonical_root) {
                return Err(format!(
                    "the destination folder is outside the download folder: \"{raw}\""
                ));
            }
            if !canonical.is_dir() {
                return Err(format!("the destination is not a directory: \"{raw}\""));
            }
            crate::path_scope::validate_path_for_scope(&canonical.to_string_lossy())?;
            Ok(canonical)
        }
        None => {
            log::warn!(
                "no download folder is registered; validating \"{raw}\" against system-directory rules only"
            );
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("could not create the destination folder: {e}"))?;
            let canonical = crate::path_scope::validate_path_for_scope(&dir.to_string_lossy())?;
            if !canonical.is_dir() {
                return Err(format!("the destination is not a directory: \"{raw}\""));
            }
            Ok(canonical)
        }
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Starts a streaming download of one Drive file.
///
/// The command resolves only when the file is on disk (or the download
/// fails / is cancelled); progress arrives over `on_progress` while it
/// runs. The `download_id` is frontend-generated (`crypto.randomUUID()`)
/// and is what pause/resume/cancel address. A second start with an id that
/// is already running fails fast with `already_in_progress` instead of
/// racing the same `.part` file.
#[tauri::command]
pub async fn start_file_download(
    mut request: FileDownloadRequest,
    on_progress: Channel<FileDownloadProgress>,
) -> Result<FileDownloadResult, String> {
    let download_id = request.download_id.clone();
    // Claim the id first: a second start with an id that is already running
    // fails fast with `already_in_progress` instead of racing the same
    // `.part` file.
    let Some(control) = try_register(&download_id) else {
        return Err(download_error_message(
            &FileDownloadError::AlreadyInProgress,
        ));
    };
    // The destination comes from the webview, so it is confined to the folder
    // the user registered before `download_file` creates anything. The claim
    // above must be released by hand on this early return: nothing else would
    // unregister an id whose download never started.
    match validate_download_destination(&request.dest_path, download_root().as_deref()) {
        Ok(validated) => {
            request.dest_path = validated.to_string_lossy().into_owned();
        }
        Err(error) => {
            unregister(&download_id);
            return Err(download_error_message(&error));
        }
    }
    let transport = HttpFileTransport::new().map_err(|e| download_error_message(&e))?;
    let token_source = ProductionTokenRefresher;
    let result = download_file(
        &transport,
        &token_source,
        &request,
        &control,
        &mut |progress| {
            let _ = on_progress.send(progress);
        },
    )
    .await;
    unregister(&download_id);
    result.map_err(|e| download_error_message(&e))
}

/// Pauses a running download (the worker flushes the `.part` file and waits;
/// nothing is deleted). Returns `true` when a download with this id was
/// running. Resuming is [`resume_file_download`].
#[tauri::command]
pub fn pause_file_download(download_id: String) -> Result<bool, String> {
    Ok(signal_download(&download_id, DownloadAction::Pause))
}

/// Resumes a paused download. Returns `true` when a download with this id
/// was running.
#[tauri::command]
pub fn resume_file_download(download_id: String) -> Result<bool, String> {
    Ok(signal_download(&download_id, DownloadAction::Resume))
}

/// Cancels a running download. The `.part` file and its sidecar are kept so
/// a later start with the same destination resumes instead of restarting.
/// Returns `true` when a download with this id was running.
#[tauri::command]
pub fn cancel_file_download(download_id: String) -> Result<bool, String> {
    Ok(signal_download(&download_id, DownloadAction::Cancel))
}

/// Free bytes on the volume holding `dir`, or `null` when the platform
/// cannot answer. The frontend uses it for the pre-flight warning in the
/// download dialog; the start command re-checks the same value itself, so
/// a race between the dialog and the start can only make the warning
/// stale, never the download wrong.
#[tauri::command]
pub fn file_download_free_space(dir: String) -> Result<Option<u64>, String> {
    let path = PathBuf::from(&dir);
    if !path.is_dir() {
        return Err(format!("not a directory: \"{dir}\""));
    }
    Ok(free_space_available(&path))
}

/// Create the destination directory tree for a folder download
/// (`create_dir_all`, so nested subfolders are created in one call).
/// Deliberately a Rust command, not the frontend fs plugin: the
/// capabilities file grants no `fs:allow-mkdir`, and the single-file
/// download already creates its parent the same way inside
/// `download_file`. The root folder is created even when every file in
/// it is skipped, so the user still sees the (empty) folder.
#[tauri::command]
pub fn ensure_download_directory(path: String) -> Result<(), String> {
    let dir = validate_download_directory(&path, download_root().as_deref())?;
    if !dir.is_dir() {
        return Err(format!("the destination is not a directory: \"{path}\""));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::stream;
    use std::sync::atomic::AtomicUsize;

    fn no_progress(_: FileDownloadProgress) {}

    fn req(dest: &Path) -> FileDownloadRequest {
        FileDownloadRequest {
            download_id: "dl-1".to_string(),
            file_id: "file-1".to_string(),
            dest_path: dest.to_string_lossy().into_owned(),
            token: "tok".to_string(),
            expected_size: None,
            md5: None,
            resource_key: None,
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay_file_download_{}_{}",
            std::process::id(),
            tag
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("test fixture dir must be creatable");
        dir
    }

    /// A transport serving a fixed body with a fixed status, optionally
    /// failing the stream after `fail_after_chunks` chunks.
    struct StubTransport {
        body: Vec<u8>,
        status: u16,
        content_range_start: Option<u64>,
        total: Option<u64>,
        fail_after_chunks: Option<usize>,
        /// The server's own error body, as `response_to_fetched` would have
        /// read it for a non-2xx status.
        error_detail: Option<String>,
        calls: Arc<AtomicUsize>,
    }

    impl StubTransport {
        fn serving(body: Vec<u8>) -> Arc<Self> {
            Arc::new(Self {
                total: Some(body.len() as u64),
                body,
                status: 200,
                content_range_start: None,
                fail_after_chunks: None,
                error_detail: None,
                calls: Arc::new(AtomicUsize::new(0)),
            })
        }

        /// A transport that answers `status` with a server error body and no
        /// stream, like the real one does for any non-200/206.
        fn failing(status: u16, error_detail: &str) -> Arc<Self> {
            Arc::new(Self {
                total: None,
                body: Vec::new(),
                status,
                content_range_start: None,
                fail_after_chunks: None,
                error_detail: Some(error_detail.to_string()),
                calls: Arc::new(AtomicUsize::new(0)),
            })
        }
    }

    impl FileTransport for StubTransport {
        fn fetch<'a>(
            &'a self,
            req: &'a FetchRequest,
        ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
            let call = self.calls.fetch_add(1, Ordering::SeqCst);
            let body = self.body.clone();
            let status = self.status;
            let total = self.total;
            let start = self.content_range_start;
            let fail_after = self.fail_after_chunks;
            let error_detail = self.error_detail.clone();
            // A ranged request against a 200-only stub simulates a server
            // that ignores Range: the stub answers 200 with the whole body.
            let effective_status = if req.range_start.is_some() && status == 200 {
                200
            } else {
                status
            };
            Box::pin(async move {
                let _ = call;
                let stream: BoxByteStream = if effective_status == 200 || effective_status == 206 {
                    let chunks: Vec<Result<Bytes, FileDownloadError>> = body
                        .chunks(4)
                        .enumerate()
                        .map(|(i, c)| {
                            if let Some(limit) = fail_after {
                                if i >= limit {
                                    return Err(FileDownloadError::Network {
                                        detail: "stub stream cut".to_string(),
                                    });
                                }
                            }
                            Ok(Bytes::copy_from_slice(c))
                        })
                        .collect();
                    Box::pin(stream::iter(chunks))
                } else {
                    Box::pin(stream::empty())
                };
                Ok(FetchedFile {
                    status: effective_status,
                    total,
                    etag: Some("\"etag-1\"".to_string()),
                    last_modified: None,
                    content_range_start: start,
                    rate_limited: false,
                    retry_after_secs: None,
                    error_detail,
                    stream: if effective_status == 200 || effective_status == 206 {
                        Some(stream)
                    } else {
                        None
                    },
                })
            })
        }
    }

    struct FixedToken;
    impl TokenRefresher for FixedToken {
        fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, FileDownloadError>> {
            Box::pin(async move { Ok("fresh-tok".to_string()) })
        }
    }

    /// A transport that hands back one small chunk and then never yields
    /// again: the worker parks until it is cancelled (the 30 s idle timeout is
    /// the only other exit, and every caller cancels first).
    struct OneChunkThenStall {
        first: Bytes,
        total: u64,
    }

    impl FileTransport for OneChunkThenStall {
        fn fetch<'a>(
            &'a self,
            _req: &'a FetchRequest,
        ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
            let first = self.first.clone();
            let total = self.total;
            let stream: BoxByteStream =
                Box::pin(stream::iter([Ok(first)]).chain(stream::pending()));
            Box::pin(async move {
                Ok(FetchedFile {
                    status: 200,
                    total: Some(total),
                    etag: Some("\"etag-1\"".to_string()),
                    last_modified: None,
                    content_range_start: None,
                    rate_limited: false,
                    retry_after_secs: None,
                    error_detail: None,
                    stream: Some(stream),
                })
            })
        }
    }

    /// Wraps any transport and logs every FetchRequest it was handed, so the
    /// download engines' header propagation can be asserted without network.
    struct RecordingTransport<T: FileTransport> {
        inner: Arc<T>,
        seen: Mutex<Vec<FetchRequest>>,
    }

    impl<T: FileTransport> RecordingTransport<T> {
        fn new(inner: Arc<T>) -> Self {
            Self {
                inner,
                seen: Mutex::new(Vec::new()),
            }
        }

        fn resource_key_headers(&self) -> Vec<Option<String>> {
            self.seen
                .lock()
                .expect("recording lock")
                .iter()
                .map(|req| req.resource_key_header.clone())
                .collect()
        }
    }

    impl<T: FileTransport> FileTransport for RecordingTransport<T> {
        fn fetch<'a>(
            &'a self,
            req: &'a FetchRequest,
        ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
            self.seen
                .lock()
                .expect("recording lock")
                .push(req.clone());
            self.inner.fetch(req)
        }
    }

    #[tokio::test]
    async fn single_stream_requests_carry_the_resource_key_header() {
        let dir = temp_dir("resource_key_single");
        let dest = dir.join("song.mp3");
        let body = b"small shared body".to_vec();
        let stub = StubTransport::serving(body.clone());
        let transport = RecordingTransport::new(Arc::clone(&stub));
        let control = Arc::new(DownloadControl::new());
        let mut r = req(&dest);
        r.resource_key = Some("rk-1".to_string());
        download_file(&transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("single-stream download must succeed");
        let headers = transport.resource_key_headers();
        assert!(!headers.is_empty());
        assert!(
            headers.iter().all(|h| h.as_deref() == Some("file-1/rk-1")),
            "every single-stream request must carry fileId/resourceKey: {headers:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);

        let dir = temp_dir("resource_key_single_none");
        let dest = dir.join("plain.mp3");
        let stub = StubTransport::serving(b"plain".to_vec());
        let transport = RecordingTransport::new(Arc::clone(&stub));
        let control = Arc::new(DownloadControl::new());
        download_file(
            &transport,
            &FixedToken,
            &req(&dest),
            &control,
            &mut no_progress,
        )
        .await
        .expect("plain download must succeed");
        assert!(
            transport
                .resource_key_headers()
                .iter()
                .all(|h| h.is_none()),
            "a file without resourceKey must keep the request header-free"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn segmented_requests_carry_the_resource_key_header() {
        let dir = temp_dir("resource_key_segmented");
        let dest = dir.join("big.bin");
        let body = pattern_body(SEGMENTED_TOTAL);
        let stub = Arc::new(SegmentStub::new(Arc::clone(&body)));
        let transport = RecordingTransport::new(Arc::clone(&stub));
        let mut r = req(&dest);
        r.expected_size = Some(SEGMENTED_TOTAL as u64);
        r.resource_key = Some("rk-1".to_string());
        let control = Arc::new(DownloadControl::new());
        download_file(&transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("segmented download must succeed");
        let headers = transport.resource_key_headers();
        assert_eq!(headers.len(), MAX_SEGMENT_CONNECTIONS);
        assert!(
            headers.iter().all(|h| h.as_deref() == Some("file-1/rk-1")),
            "every segmented request must carry fileId/resourceKey: {headers:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // --- decide_resume ------------------------------------------------------

    #[test]
    fn resume_table_206_200_416() {
        // 206 starting exactly at our offset appends.
        assert_eq!(
            decide_resume(206, 100, Some(100), Some(1000)),
            ResumeAction::Append
        );
        // 206 starting anywhere else restarts — appending it would corrupt.
        assert_eq!(
            decide_resume(206, 100, Some(0), Some(1000)),
            ResumeAction::Restart
        );
        assert_eq!(
            decide_resume(206, 100, None, Some(1000)),
            ResumeAction::Restart
        );
        // 200 with an empty part is a normal fresh download.
        assert_eq!(
            decide_resume(200, 0, None, Some(1000)),
            ResumeAction::Append
        );
        // 200 after a Range request means the server ignored the range:
        // appending the whole body to a partial file would corrupt it.
        assert_eq!(
            decide_resume(200, 100, None, Some(1000)),
            ResumeAction::Restart
        );
        // 416 with a complete part goes straight to verification.
        assert_eq!(
            decide_resume(416, 1000, None, Some(1000)),
            ResumeAction::VerifyAndPublish
        );
        // 416 with an incomplete part restarts.
        assert_eq!(
            decide_resume(416, 100, None, Some(1000)),
            ResumeAction::Restart
        );
        assert_eq!(
            decide_resume(416, 0, None, Some(1000)),
            ResumeAction::Restart
        );
    }

    // NOTE: the old `content_range_parsing` test covered the standalone
    // `parse_content_range_start` helper, which was dead code (nothing called
    // it — the real parse runs inline in `response_to_fetched`). The helper is
    // gone, so the parse itself is no longer unit-tested; only
    // `decide_resume` (its only consumer) is. Re-extracting the inline parse
    // is a separate task.

    #[test]
    fn backoff_is_bounded_and_retry_after_wins() {
        assert_eq!(backoff_delay_ms(0, Some(5)), 5_000);
        assert_eq!(
            backoff_delay_ms(0, Some(99)),
            32_000,
            "Retry-After is capped at 32 s"
        );
        let first = backoff_delay_ms(0, None);
        assert!(
            (1_000..=2_000).contains(&first),
            "attempt 0 is ~1 s + jitter: {first}"
        );
        let late = backoff_delay_ms(10, None);
        assert!(
            (32_000..=33_000).contains(&late),
            "backoff caps at 32 s + jitter: {late}"
        );
    }

    // --- HttpStatus detail (the server's own reason) ------------------------

    /// The frontend picks a localised message from the text *before the first
    /// `:`* (`classifyDownloadError` in `src/utils/fileDownload.ts`), so the
    /// slug must survive any detail — including a detail that contains `:`.
    fn frontend_code_of(message: &str) -> &str {
        message.split(':').next().unwrap_or_default().trim()
    }

    #[test]
    fn http_status_detail_is_appended_after_the_unchanged_prefix() {
        let err = FileDownloadError::HttpStatus {
            status: 403,
            detail: Some("The user does not have sufficient permissions".to_string()),
        };
        let display = err.to_string();
        assert!(
            display.starts_with("the server answered with HTTP 403"),
            "the fixed prefix must not move: {display}"
        );
        assert!(
            display.contains("The user does not have sufficient permissions"),
            "the server's own reason must reach the message: {display}"
        );
        assert_eq!(
            download_error_message(&err),
            format!("http_status: {display}"),
            "the command string is always `<slug>: <display>`"
        );
    }

    #[test]
    fn http_status_without_detail_keeps_the_old_message_exactly() {
        let err = FileDownloadError::HttpStatus {
            status: 500,
            detail: None,
        };
        assert_eq!(
            err.to_string(),
            "the server answered with HTTP 500",
            "no detail must not add a separator, a stray dash or `None`"
        );
        assert_eq!(
            download_error_message(&err),
            "http_status: the server answered with HTTP 500"
        );
        // An empty body is the same case as no body: `response_to_fetched`
        // stores `None`, but a transport is free to hand back `Some("")`.
        let empty = FileDownloadError::HttpStatus {
            status: 500,
            detail: Some(String::new()),
        };
        assert_eq!(empty.to_string(), "the server answered with HTTP 500");
        let blank = FileDownloadError::HttpStatus {
            status: 500,
            detail: Some("   \n\t ".to_string()),
        };
        assert_eq!(
            blank.to_string(),
            "the server answered with HTTP 500",
            "whitespace-only detail must not leave a dangling separator"
        );
    }

    #[test]
    fn http_status_code_slug_is_unchanged_with_and_without_detail() {
        for detail in [None, Some("rate limited: try later".to_string())] {
            let err = FileDownloadError::HttpStatus {
                status: 503,
                detail,
            };
            assert_eq!(err.code(), "http_status");
            assert!(err.is_retryable(), "5xx stays retryable");
        }
    }

    #[test]
    fn http_status_frontend_classification_survives_a_colon_in_the_detail() {
        // A real Drive body is JSON and full of `:` characters.
        let err = FileDownloadError::HttpStatus {
            status: 403,
            detail: Some(r#"{"error":{"code":403,"message":"forbidden"}}"#.to_string()),
        };
        let message = download_error_message(&err);
        assert_eq!(
            frontend_code_of(&message),
            "http_status",
            "the first `:` still ends the slug: {message}"
        );
        // And the same holds for the plain URL/prose shape of the body.
        let prose = download_error_message(&FileDownloadError::HttpStatus {
            status: 404,
            detail: Some("notFound: File not found: abc123".to_string()),
        });
        assert_eq!(frontend_code_of(&prose), "http_status", "{prose}");
    }

    #[test]
    fn http_status_detail_is_flattened_to_one_line() {
        let err = FileDownloadError::HttpStatus {
            status: 403,
            detail: Some("line one\r\nline two\n\tline three".to_string()),
        };
        let display = err.to_string();
        assert!(
            !display.contains('\n') && !display.contains('\r'),
            "a logged error must stay on one line: {display:?}"
        );
        assert!(
            display.contains("line one line two line three"),
            "{display:?}"
        );
    }

    #[test]
    fn http_status_detail_is_truncated_and_redacts_credentials() {
        // A long body is cut so a log line stays readable. The fixture is
        // spaced prose, not one long run: a 1000-char unbroken run IS
        // credential-shaped and is redacted (asserted separately below).
        let long = "word ".repeat(MAX_ERROR_DETAIL_CHARS);
        assert_eq!(
            sanitize_error_detail(&long).chars().count(),
            MAX_ERROR_DETAIL_CHARS
        );

        // A token-shaped run (no spaces, long) is replaced wholesale.
        let token = "A1b2C3d4E5".repeat(6);
        let with_token = format!("access denied for bearer {token} (reason: forbidden)");
        let cleaned = sanitize_error_detail(&with_token);
        assert!(
            !cleaned.contains(&token),
            "a bearer-shaped run must not survive: {cleaned}"
        );
        assert!(cleaned.contains(REDACTED), "{cleaned}");
        assert!(
            cleaned.contains("access denied for bearer"),
            "the prose around a secret must survive: {cleaned}"
        );
        assert!(cleaned.ends_with("(reason: forbidden)"), "{cleaned}");

        // Prose is left alone: real Drive reasons are camelCase, no 40-char run.
        let prose = r#"{"error":{"code":403,"message":"The user does not have sufficient permissions for this file"}}"#;
        assert_eq!(sanitize_error_detail(prose), prose);
    }

    /// The whole point of the change: the reason Drive sent must travel from
    /// the transport's `FetchedFile.error_detail` to the error message the
    /// frontend shows, instead of being dropped on the floor.
    #[tokio::test]
    async fn server_error_body_reaches_the_download_error_message() {
        let dir = temp_dir("error-detail");
        let dest = dir.join("song.mp3");
        // 400 takes the catch-all arm (an unmapped status) with no retry.
        let reason = r#"{"error":{"code":400,"message":"Invalid Value: bad file id"}}"#;
        let transport = StubTransport::failing(400, reason);
        let control = Arc::new(DownloadControl::new());
        let err = download_file(
            &*transport,
            &FixedToken,
            &req(&dest),
            &control,
            &mut no_progress,
        )
        .await
        .expect_err("a 400 must fail the download");
        let message = download_error_message(&err);
        assert!(
            message.starts_with("http_status: the server answered with HTTP 400"),
            "the slug prefix is unchanged: {message}"
        );
        assert!(
            message.contains("Invalid Value: bad file id"),
            "Drive's own reason must reach the UI: {message}"
        );
        // 5xx reaches the same variant after the retries run out.
        let transport = StubTransport::failing(503, "backendError: try again");
        let control = Arc::new(DownloadControl::new());
        let err = download_file(
            &*transport,
            &FixedToken,
            &req(&dest),
            &control,
            &mut no_progress,
        )
        .await
        .expect_err("a 503 must fail the download");
        let message = download_error_message(&err);
        assert_eq!(err.code(), "http_status");
        assert!(
            message.contains("backendError"),
            "the retry-exhausted 5xx must keep the server reason too: {message}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn error_codes_are_stable_slugs() {
        assert_eq!(FileDownloadError::Cancelled.code(), "cancelled");
        assert_eq!(
            FileDownloadError::ChecksumMismatch.code(),
            "checksum_mismatch"
        );
        assert_eq!(
            FileDownloadError::InsufficientSpace {
                needed: 1,
                available: 0
            }
            .code(),
            "insufficient_space"
        );
        assert_eq!(
            download_error_message(&FileDownloadError::FileMissing { status: 404 }),
            "file_missing: the file is no longer available on Google Drive (HTTP 404)"
        );
        assert!(!FileDownloadError::ChecksumMismatch.is_retryable());
        assert!(!FileDownloadError::Cancelled.is_retryable());
        assert!(FileDownloadError::IdleTimeout.is_retryable());
        assert!(FileDownloadError::Network { detail: "x".into() }.is_retryable());
    }

    #[test]
    fn free_space_answers_for_a_real_directory() {
        let dir = temp_dir("free_space");
        let free = free_space_available(&dir);
        assert!(free.is_some(), "a real temp dir must report free space");
        assert!(free.unwrap() > 0, "free space must be positive");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn progress_never_fabricates_a_percentage() {
        // `percent_of` is the single source of truth for the percentage that
        // goes on the wire (the old `FileDownloadProgress::percent()` was a
        // second, dead copy of it and has been removed).
        assert_eq!(ProgressThrottle::percent_of(25, Some(100)), Some(25));
        assert_eq!(ProgressThrottle::percent_of(25, None), None);
        assert_eq!(
            ProgressThrottle::percent_of(25, Some(0)),
            None,
            "a zero total is an unknown total, never a division by zero"
        );
        assert_eq!(
            ProgressThrottle::percent_of(500, Some(100)),
            Some(100),
            "an over-running download is clamped, never 500%"
        );
        let unknown = FileDownloadProgress::Downloading {
            download_id: "d".into(),
            downloaded: 25,
            total: None,
            percent: None,
            speed_bytes_per_sec: None,
            paused: false,
        };
        let json = serde_json::to_string(&unknown).unwrap();
        assert_eq!(
            json, r#"{"stage":"downloading","downloadId":"d","downloaded":25,"paused":false}"#,
            "unknown total/percent/speed must be absent, never zero"
        );
    }

    // --- end-to-end through the stub transport ------------------------------

    #[tokio::test]
    async fn whole_file_streams_to_disk_and_publishes() {
        let dir = temp_dir("whole");
        let dest = dir.join("song.mp3");
        let body = b"a small but genuine media payload".to_vec();
        let mut r = req(&dest);
        r.expected_size = Some(body.len() as u64);
        // Correct MD5 for the body.
        let mut hasher = Md5::new();
        hasher.update(&body);
        let mut hex = String::new();
        for b in hasher.finalize() {
            hex.push_str(&format!("{b:02x}"));
        }
        r.md5 = Some(hex);

        let transport = StubTransport::serving(body.clone());
        let control = Arc::new(DownloadControl::new());
        let mut seen = Vec::new();
        let out = download_file(&*transport, &FixedToken, &r, &control, &mut |p| {
            seen.push(p)
        })
        .await
        .expect("a matching stub download must succeed");

        assert_eq!(out.path, dest.to_string_lossy());
        assert_eq!(out.size, body.len() as u64);
        assert!(!out.resumed);
        assert_eq!(std::fs::read(&dest).unwrap(), body);
        assert!(
            !part_path_for(&dest).exists(),
            "no .part file may survive success"
        );
        assert!(!sidecar_path_for(&part_path_for(&dest)).exists());
        assert!(!seen.is_empty());
        let last = seen
            .iter()
            .rev()
            .find_map(|p| match p {
                FileDownloadProgress::Downloading {
                    downloaded,
                    total,
                    percent,
                    ..
                } => Some((*downloaded, *total, *percent)),
                FileDownloadProgress::Verifying { .. } => None,
            })
            .unwrap();
        assert_eq!(
            last,
            (body.len() as u64, Some(body.len() as u64), Some(100)),
            "the final download report must carry 100%"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn existing_complete_destination_is_skipped_without_network() {
        // Re-running the same selection must not re-download a file that is
        // already on disk at the expected size: the transport is never
        // called (calls stays 0) and the result reports the existing size.
        let dir = temp_dir("skip-complete");
        let dest = dir.join("song.mp3");
        let body = b"already here".to_vec();
        std::fs::write(&dest, &body).unwrap();
        let mut r = req(&dest);
        r.expected_size = Some(body.len() as u64);

        let transport = StubTransport::serving(b"different bytes".to_vec());
        let calls = Arc::clone(&transport.calls);
        let control = Arc::new(DownloadControl::new());
        let out = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("a complete destination must be skipped, not re-downloaded");
        assert_eq!(out.path, dest.to_string_lossy());
        assert_eq!(out.size, body.len() as u64);
        assert_eq!(calls.load(Ordering::SeqCst), 0, "no bytes may move");
        assert_eq!(std::fs::read(&dest).unwrap(), body);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn existing_destination_with_wrong_size_is_an_error_not_an_overwrite() {
        let dir = temp_dir("skip-wrong-size");
        let dest = dir.join("song.mp3");
        std::fs::write(&dest, b"short").unwrap();
        let mut r = req(&dest);
        r.expected_size = Some(100);

        let transport = StubTransport::serving(vec![0u8; 100]);
        let control = Arc::new(DownloadControl::new());
        let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect_err("a same-named file of a different size must fail");
        assert!(
            matches!(err, FileDownloadError::AlreadyExists { .. }),
            "{err:?}"
        );
        // The user's file is untouched.
        assert_eq!(std::fs::read(&dest).unwrap(), b"short");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn existing_destination_directory_is_an_invalid_path() {
        let dir = temp_dir("skip-is-dir");
        let dest = dir.join("song.mp3");
        std::fs::create_dir_all(&dest).unwrap();
        let mut r = req(&dest);
        r.expected_size = Some(10);

        let transport = StubTransport::serving(vec![0u8; 10]);
        let control = Arc::new(DownloadControl::new());
        let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect_err("a directory at the destination must fail");
        assert!(
            matches!(err, FileDownloadError::InvalidPath { .. }),
            "{err:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn checksum_mismatch_deletes_the_part_file() {
        let dir = temp_dir("checksum");
        let dest = dir.join("song.mp3");
        let body = vec![0xABu8; 64];
        let mut r = req(&dest);
        r.expected_size = Some(64);
        r.md5 = Some("00000000000000000000000000000000".to_string());

        let transport = StubTransport::serving(body);
        let control = Arc::new(DownloadControl::new());
        let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect_err("a wrong MD5 must fail");
        assert!(
            matches!(err, FileDownloadError::ChecksumMismatch),
            "{err:?}"
        );
        assert!(!dest.exists());
        assert!(
            !part_path_for(&dest).exists(),
            "a bad download must not leave a .part file"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn size_mismatch_is_reported() {
        let dir = temp_dir("size");
        let dest = dir.join("song.mp3");
        let body = vec![7u8; 32];
        let mut r = req(&dest);
        r.expected_size = Some(33);

        let transport = StubTransport::serving(body);
        let control = Arc::new(DownloadControl::new());
        let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect_err("a short payload must fail the size gate");
        assert!(
            matches!(
                err,
                FileDownloadError::SizeMismatch {
                    expected: 33,
                    actual: 32
                }
            ),
            "{err:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A server that keeps sending bytes with no body-length field to stop it
    /// must be cut off at the declared size instead of filling the volume: the
    /// over-limit chunk is never written and the part is left at or below the
    /// cap (the error contract keeps it, it is not deleted).
    #[tokio::test]
    async fn an_overlong_body_never_grows_the_part_past_the_declared_size() {
        let dir = temp_dir("overlong_body");
        let dest = dir.join("song.mp3");
        let r = req(&dest);

        // `total` is the only length known here (no `expected_size`).
        let transport = Arc::new(StubTransport {
            body: vec![b'x'; 20],
            status: 200,
            content_range_start: None,
            total: Some(10),
            fail_after_chunks: None,
            error_detail: None,
            calls: Arc::new(AtomicUsize::new(0)),
        });
        let control = Arc::new(DownloadControl::new());
        let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect_err("a body that outgrows the declared length must fail");
        assert!(
            matches!(err, FileDownloadError::SizeMismatch { expected: 10, .. }),
            "{err:?}"
        );
        assert!(!dest.exists(), "an overlong body must never be published");
        let part_len = std::fs::metadata(part_path_for(&dest))
            .expect("the part survives the fatal size error")
            .len();
        assert!(
            part_len <= 10,
            "the over-limit chunk reached the volume: {part_len} bytes"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Same cap when the transport lies about the length (no `total` at all)
    /// and only `expected_size` knows where the body has to stop.
    #[tokio::test]
    async fn an_overlong_body_is_capped_by_expected_size_alone() {
        let dir = temp_dir("overlong_expected_size");
        let dest = dir.join("song.mp3");
        let mut r = req(&dest);
        r.expected_size = Some(10);

        let transport = Arc::new(StubTransport {
            body: vec![b'x'; 20],
            status: 200,
            content_range_start: None,
            total: None,
            fail_after_chunks: None,
            error_detail: None,
            calls: Arc::new(AtomicUsize::new(0)),
        });
        let control = Arc::new(DownloadControl::new());
        let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect_err("a body that outgrows the expected size must fail");
        assert!(
            matches!(err, FileDownloadError::SizeMismatch { expected: 10, .. }),
            "{err:?}"
        );
        assert!(!dest.exists(), "an overlong body must never be published");
        let part_len = std::fs::metadata(part_path_for(&dest))
            .expect("the part survives the fatal size error")
            .len();
        assert!(
            part_len <= 10,
            "the over-limit chunk reached the volume: {part_len} bytes"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_cut_stream_is_retried_from_the_part_length() {
        let dir = temp_dir("retry");
        let dest = dir.join("song.mp3");
        let body: Vec<u8> = (0..40u8).collect();
        let mut r = req(&dest);
        r.expected_size = Some(40);

        // First attempt serves 200 and dies after 2 chunks (8 bytes); the
        // retry must resume with Range instead of restarting.
        let failing = Arc::new(StubTransport {
            body: body.clone(),
            status: 200,
            content_range_start: None,
            total: Some(40),
            fail_after_chunks: Some(2),
            error_detail: None,
            calls: Arc::new(AtomicUsize::new(0)),
        });
        let control = Arc::new(DownloadControl::new());
        let err = download_file(&*failing, &FixedToken, &r, &control, &mut no_progress).await;
        // The stub always fails the same way, so after MAX_ATTEMPTS the
        // download gives up — but the .part file must hold the 8 bytes.
        assert!(
            err.is_err(),
            "a permanently failing stub must eventually fail"
        );
        assert_eq!(std::fs::read(part_path_for(&dest)).unwrap().len(), 8);

        // A healthy 206 transport resumes from those 8 bytes.
        let mut resumed_body = body.clone();
        let prefix = resumed_body.drain(..8).collect::<Vec<u8>>();
        assert_eq!(prefix.len(), 8);
        let transport = Arc::new(StubTransport {
            body: resumed_body,
            status: 206,
            content_range_start: Some(8),
            total: Some(40),
            fail_after_chunks: None,
            error_detail: None,
            calls: Arc::new(AtomicUsize::new(0)),
        });
        let out = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("a 206 resume must complete the file");
        assert!(out.resumed);
        assert_eq!(std::fs::read(&dest).unwrap(), body);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn insufficient_space_is_refused_before_any_network() {
        let dir = temp_dir("space");
        let dest = dir.join("huge.mp3");
        let mut r = req(&dest);
        r.expected_size = Some(u64::MAX);

        let transport = StubTransport::serving(vec![1, 2, 3]);
        let control = Arc::new(DownloadControl::new());
        let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect_err("an impossible size must be refused up front");
        assert!(
            matches!(err, FileDownloadError::InsufficientSpace { .. }),
            "{err:?}"
        );
        assert_eq!(
            transport.calls.load(Ordering::SeqCst),
            0,
            "no request may be sent"
        );
        assert!(!dest.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cancel_keeps_the_part_file_for_resume() {
        let dir = temp_dir("cancel");
        let dest = dir.join("song.mp3");
        let body: Vec<u8> = (0..64u8).collect();
        let mut r = req(&dest);
        r.expected_size = Some(64);

        let transport = Arc::new(OneChunkThenStall {
            first: Bytes::copy_from_slice(&body[..4]),
            total: 64,
        });
        let control = Arc::new(DownloadControl::new());
        let control2 = control.clone();
        let handle = tokio::spawn(async move {
            download_file(&*transport, &FixedToken, &r, &control2, &mut no_progress).await
        });
        // Let the first chunk land, then cancel.
        tokio::time::sleep(Duration::from_millis(100)).await;
        control.cancelled.store(true, Ordering::SeqCst);
        control.notify.notify_waiters();
        let err = handle
            .await
            .expect("the task must join")
            .expect_err("cancel must fail the download");
        assert!(matches!(err, FileDownloadError::Cancelled), "{err:?}");
        assert!(
            part_path_for(&dest).exists(),
            "cancel must keep the .part file"
        );
        assert!(
            sidecar_path_for(&part_path_for(&dest)).exists(),
            "cancel must keep the sidecar"
        );
        assert_eq!(
            std::fs::read(part_path_for(&dest)).unwrap().len(),
            4,
            "one 4-byte chunk landed"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A cancel must stay a cancel: the flush + sidecar refresh is best-effort
    /// there, because an `Io` outcome is a fatal job error for the caller and
    /// the user asked to stop, not to report a disk problem.
    ///
    /// The flush-failure half of that contract cannot be faked in this test
    /// module — the writer's sink is a real `tokio::fs::File` on the test
    /// fixture volume and there is no injectable writer, so a failing flush
    /// would need a genuinely full disk or an unmounted volume. This pins the
    /// neighbouring, testable half: a sidecar that cannot be written (here its
    /// path is a directory, so `std::fs::write` fails the way an unwritable or
    /// full volume would) leaves the cancel outcome and the kept `.part`
    /// untouched.
    #[tokio::test]
    async fn a_sidecar_write_failure_does_not_change_the_cancel_outcome() {
        let dir = temp_dir("cancel_sidecar_fail");
        let dest = dir.join("song.mp3");
        let body: Vec<u8> = (0..64u8).collect();
        let mut r = req(&dest);
        r.expected_size = Some(64);

        let part = part_path_for(&dest);
        std::fs::create_dir_all(sidecar_path_for(&part))
            .expect("the unwritable sidecar fixture must be creatable");

        let transport = Arc::new(OneChunkThenStall {
            first: Bytes::copy_from_slice(&body[..4]),
            total: 64,
        });
        let control = Arc::new(DownloadControl::new());
        let control2 = control.clone();
        let handle = tokio::spawn(async move {
            download_file(&*transport, &FixedToken, &r, &control2, &mut no_progress).await
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        control.cancelled.store(true, Ordering::SeqCst);
        control.notify.notify_waiters();
        let err = handle
            .await
            .expect("the task must join")
            .expect_err("cancel must fail the download");
        assert!(
            matches!(err, FileDownloadError::Cancelled),
            "a sidecar write failure must not turn a cancel into a write error, got {err:?}"
        );
        assert!(part.exists(), "cancel must keep the .part file");
        assert_eq!(
            std::fs::read(&part).unwrap().len(),
            4,
            "one 4-byte chunk landed"
        );
        assert!(
            sidecar_path_for(&part).is_dir(),
            "the fixture must keep the sidecar path unwritable"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Chunk size and full size for the kill-resume test. Three 4 MiB chunks
    /// are streamed before the body stalls, so the part holds 12 MiB while the
    /// last checkpoint is at 8 MiB: the kill lands *between* checkpoints,
    /// which is the only case that matters (a kill on the exact boundary is
    /// already handled by writing the sidecar at the same instant).
    const KILL_CHUNK: usize = 4 * 1024 * 1024;
    const KILL_TOTAL: usize = 12 * 1024 * 1024;

    /// A process kill (app closed, crash, OS kill) drops the download future
    /// with no chance to run the cancel / pause / retry branches. The resume
    /// sidecar therefore has to be refreshed while the stream advances, or the
    /// `.part` bytes are orphaned and the next run silently restarts the whole
    /// file from zero.
    ///
    /// The recorded checkpoint is necessarily *behind* the part after a kill
    /// (the bytes written after the last checkpoint were never recorded, and
    /// the last chunk may be half written), so the next run must resume from
    /// the checkpoint and re-fetch the tail instead of demanding an exact
    /// length match.
    #[tokio::test]
    async fn a_killed_stream_is_resumable_from_the_persisted_sidecar() {
        let dir = temp_dir("killed_resume");
        let dest = dir.join("song.bin");
        let body: Vec<u8> = (0..KILL_TOTAL).map(|i| (i % 251) as u8).collect();
        let mut r = req(&dest);
        r.expected_size = Some(KILL_TOTAL as u64);

        // First run: three 4 MiB chunks arrive, then the body stops arriving
        // while the stream stays open. The server already declared the full
        // 12 MiB total, so this is an in-flight download, not a short one.
        struct KilledTransport {
            body: Vec<u8>,
        }
        impl FileTransport for KilledTransport {
            fn fetch<'a>(
                &'a self,
                _req: &'a FetchRequest,
            ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
                let chunks: Vec<Result<Bytes, FileDownloadError>> = self
                    .body
                    .chunks(KILL_CHUNK)
                    .map(|c| Ok(Bytes::copy_from_slice(c)))
                    .collect();
                let stream: BoxByteStream = Box::pin(stream::iter(chunks).chain(stream::pending()));
                let total = self.body.len() as u64;
                Box::pin(async move {
                    Ok(FetchedFile {
                        status: 200,
                        total: Some(total),
                        etag: Some("\"etag-1\"".to_string()),
                        last_modified: None,
                        content_range_start: None,
                        rate_limited: false,
                        retry_after_secs: None,
                        error_detail: None,
                        stream: Some(stream),
                    })
                })
            }
        }

        let killing = Arc::new(KilledTransport { body: body.clone() });
        let control = Arc::new(DownloadControl::new());
        let killed = tokio::time::timeout(
            Duration::from_secs(3),
            download_file(&*killing, &FixedToken, &r, &control, &mut no_progress),
        )
        .await;
        assert!(
            killed.is_err(),
            "the stalled stream must be dropped by the test timeout, like a process kill"
        );

        let part = part_path_for(&dest);
        let part_len = std::fs::metadata(&part)
            .expect("the killed stream must leave the .part file behind")
            .len();
        assert!(
            part_len >= SIDECAR_PERSIST_BYTES,
            "at least one persist window must be on disk, got {part_len} bytes"
        );
        let sidecar_file = sidecar_path_for(&part);
        assert!(
            sidecar_file.exists(),
            "a killed stream must leave a resume sidecar behind, or the next run restarts from zero"
        );
        let sidecar = read_sidecar(&sidecar_file).expect("the persisted sidecar must parse");
        assert!(
            sidecar.downloaded <= part_len,
            "the checkpoint must never be ahead of the part ({} > {part_len})",
            sidecar.downloaded
        );
        assert!(
            sidecar.downloaded >= SIDECAR_PERSIST_BYTES,
            "the periodic checkpoint must have recorded a real persist window, got {}",
            sidecar.downloaded
        );
        assert!(
            part_len > sidecar.downloaded,
            "the kill must land between checkpoints: part {part_len} vs checkpoint {}",
            sidecar.downloaded
        );
        assert_eq!(sidecar.file_id, r.file_id, "the sidecar must name the file");
        assert_eq!(
            sidecar.total,
            Some(KILL_TOTAL as u64),
            "the sidecar must keep the declared total"
        );

        // Second run: the server records the Range start it is asked for and
        // serves only the bytes after the recorded checkpoint. Nothing may be
        // fetched from zero, and the unrecorded tail must be re-fetched rather
        // than left in place and appended to.
        struct RangeRecordingTransport {
            body: Vec<u8>,
            seen: Arc<Mutex<Vec<Option<u64>>>>,
        }
        impl FileTransport for RangeRecordingTransport {
            fn fetch<'a>(
                &'a self,
                req: &'a FetchRequest,
            ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
                self.seen
                    .lock()
                    .expect("the range log is not poisoned")
                    .push(req.range_start);
                let start = req.range_start.unwrap_or(0) as usize;
                let tail = self.body[start..].to_vec();
                let chunks: Vec<Result<Bytes, FileDownloadError>> = tail
                    .chunks(KILL_CHUNK)
                    .map(|c| Ok(Bytes::copy_from_slice(c)))
                    .collect();
                let stream: BoxByteStream = Box::pin(stream::iter(chunks));
                let total = self.body.len() as u64;
                let content_range_start = Some(start as u64);
                Box::pin(async move {
                    Ok(FetchedFile {
                        status: 206,
                        total: Some(total),
                        etag: Some("\"etag-1\"".to_string()),
                        last_modified: None,
                        content_range_start,
                        rate_limited: false,
                        retry_after_secs: None,
                        error_detail: None,
                        stream: Some(stream),
                    })
                })
            }
        }

        let seen = Arc::new(Mutex::new(Vec::new()));
        let resuming = Arc::new(RangeRecordingTransport {
            body: body.clone(),
            seen: seen.clone(),
        });
        let out = download_file(&*resuming, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("the resumed run must finish");
        assert_eq!(
            *seen.lock().unwrap(),
            vec![Some(sidecar.downloaded)],
            "the resume must ask the server for exactly the bytes after the checkpoint"
        );
        assert!(out.resumed, "the second run must resume, not restart");
        assert_eq!(
            std::fs::read(&dest).expect("the finished download must be published"),
            body,
            "the published bytes must be the full 12 MiB pattern: appending after the 12 MiB \
             part instead of trimming it back to the checkpoint would leave a duplicated tail"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Serialises the tests that touch the process-wide download root: it is
    /// shared state, so a root set by one test would otherwise change what
    /// another test's command call is allowed to do.
    fn download_root_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[test]
    fn ensure_download_directory_refuses_a_path_that_escapes_the_registered_root() {
        let _guard = download_root_lock();
        let root = temp_dir("ensure_dir_escape_root");
        let escape = root.join("..").join("ensure_dir_escape_target");
        let _ = std::fs::remove_dir_all(&escape);
        set_download_root(root.clone());
        let result = ensure_download_directory(escape.to_string_lossy().into_owned());
        // The root is process-wide: put it back before another test reads it.
        clear_download_root();
        assert!(
            result.is_err(),
            "a destination outside the registered download root must be refused"
        );
        assert!(
            !escape.exists(),
            "a refused destination must not be created on disk"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_download_directory_creates_nested_tree() {
        let _guard = download_root_lock();
        let dir = temp_dir("ensure_dir");
        let nested = dir.join("Root").join("Sub").join("Deep");
        ensure_download_directory(nested.to_string_lossy().into_owned())
            .expect("nested folders must be created");
        assert!(nested.is_dir());
        // Idempotent: creating an existing tree is a no-op, not an error.
        ensure_download_directory(nested.to_string_lossy().into_owned())
            .expect("re-creating an existing folder must succeed");
        assert!(ensure_download_directory(String::new()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // --- download root containment ------------------------------------------

    #[test]
    fn validate_download_destination_accepts_a_path_inside_the_root() {
        let root = temp_dir("validate_dest_ok");
        let target = root.join("sub").join("name.mp3");
        let validated = validate_download_destination(&target.to_string_lossy(), Some(&root))
            .expect("a path inside the registered root must be accepted");
        let canonical_root = std::fs::canonicalize(&root).expect("root must canonicalize");
        assert_eq!(validated.file_name().unwrap(), "name.mp3");
        assert!(
            validated.starts_with(&canonical_root),
            "the validated destination must stay inside the root: {}",
            validated.display()
        );
        assert!(
            validated
                .parent()
                .expect("destination has a parent")
                .is_dir(),
            "the parent folder is created before the write"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn validate_download_destination_rejects_a_traversal() {
        let root = temp_dir("validate_dest_traversal");
        let target = root.join("..").join("escape.mp3");
        let error = validate_download_destination(&target.to_string_lossy(), Some(&root))
            .expect_err("a `..` component must be refused");
        assert_eq!(error.code(), "invalid_path");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn validate_download_destination_rejects_a_path_outside_the_root() {
        let root = temp_dir("validate_dest_root");
        let other = temp_dir("validate_dest_outside");
        let target = other.join("song.mp3");
        let error = validate_download_destination(&target.to_string_lossy(), Some(&root))
            .expect_err("an absolute path outside the root must be refused");
        assert_eq!(error.code(), "invalid_path");
        assert!(
            !other.join("song.mp3").exists(),
            "a refused destination must not be created"
        );
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&other);
    }

    #[test]
    fn validate_download_destination_rejects_a_destination_without_a_file_name() {
        let root = temp_dir("validate_dest_noname");
        let canonical_root = std::fs::canonicalize(&root).expect("root must canonicalize");
        // A volume root has no file name at all: "the downloads folder" itself
        // is never a file destination.
        let volume_root = canonical_root
            .ancestors()
            .last()
            .expect("a canonical path has a root")
            .to_path_buf();
        assert_eq!(volume_root.file_name(), None);
        let error = validate_download_destination(&volume_root.to_string_lossy(), Some(&root))
            .expect_err("a destination without a file name must be refused");
        assert_eq!(error.code(), "invalid_path");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn validate_download_destination_rejects_a_reserved_device_name() {
        let root = temp_dir("validate_dest_con");
        let target = root.join("CON.mp3");
        let error = validate_download_destination(&target.to_string_lossy(), Some(&root))
            .expect_err("a reserved device name must be refused");
        assert_eq!(error.code(), "invalid_path");
        assert!(!target.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn validate_download_directory_confines_the_target_to_the_root() {
        let root = temp_dir("validate_dir_root");
        let other = temp_dir("validate_dir_outside");

        let inside = root.join("sub").join("dir");
        let validated = validate_download_directory(&inside.to_string_lossy(), Some(&root))
            .expect("a folder inside the root must be accepted");
        assert!(validated.is_dir());

        let traversal = root.join("..").join("escape-dir");
        let error = validate_download_directory(&traversal.to_string_lossy(), Some(&root))
            .expect_err("a `..` component must be refused");
        assert!(error.contains("relative component"), "unexpected: {error}");
        assert!(!traversal.exists(), "a refused folder must not be created");

        let outside = other.join("dir");
        let error = validate_download_directory(&outside.to_string_lossy(), Some(&root))
            .expect_err("a folder outside the root must be refused");
        assert!(
            error.contains("outside the download folder"),
            "unexpected: {error}"
        );
        assert!(!outside.exists(), "a refused folder must not be created");

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&other);
    }

    // --- interval / planning helpers ----------------------------------------

    #[test]
    fn interval_helpers_merge_cover_and_find_the_prefix() {
        // Overlapping and adjacent intervals collapse into one run.
        assert_eq!(
            merge_ranges(vec![
                ByteRange { start: 8, end: 12 },
                ByteRange { start: 0, end: 4 },
                ByteRange { start: 4, end: 8 },
            ]),
            vec![ByteRange { start: 0, end: 12 }]
        );
        // Empty intervals are dropped, a disjoint interval survives.
        assert_eq!(
            merge_ranges(vec![
                ByteRange { start: 3, end: 3 },
                ByteRange { start: 10, end: 14 },
                ByteRange { start: 0, end: 4 },
            ]),
            vec![
                ByteRange { start: 0, end: 4 },
                ByteRange { start: 10, end: 14 }
            ]
        );
        // The complement is exactly the holes, in order.
        assert_eq!(
            missing_ranges(
                20,
                &[
                    ByteRange { start: 0, end: 4 },
                    ByteRange { start: 10, end: 14 },
                ]
            ),
            vec![
                ByteRange { start: 4, end: 10 },
                ByteRange {
                    start: 14,
                    end: 20
                },
            ]
        );
        assert!(missing_ranges(10, &[ByteRange { start: 0, end: 10 }]).is_empty());
        // Only a run that starts at byte 0 is a usable append prefix.
        assert_eq!(contiguous_prefix(&[ByteRange { start: 0, end: 6 }]), 6);
        assert_eq!(contiguous_prefix(&[ByteRange { start: 2, end: 6 }]), 0);
        assert!(covers_whole_file(
            10,
            &[
                ByteRange { start: 0, end: 6 },
                ByteRange { start: 6, end: 10 },
            ]
        ));
        assert!(!covers_whole_file(10, &[ByteRange { start: 0, end: 9 }]));
        assert_eq!(
            covered_bytes(&[
                ByteRange { start: 7, end: 9 },
                ByteRange { start: 0, end: 3 },
            ]),
            5
        );
    }

    #[test]
    fn segment_plan_covers_the_gap_exactly_once() {
        let total = MIN_PARALLEL_TOTAL;
        let segments = plan_segments(total, &[]);
        assert_eq!(
            segments.len(),
            MAX_SEGMENT_CONNECTIONS,
            "a fresh 32 MiB file is one full wave: {segments:?}"
        );
        assert_eq!(segments.first().unwrap().start, 0);
        assert_eq!(segments.last().unwrap().end, total);
        for pair in segments.windows(2) {
            assert_eq!(
                pair[0].end, pair[1].start,
                "segments must be contiguous: {segments:?}"
            );
        }
        for segment in &segments {
            assert!(
                segment.end - segment.start >= MIN_SEGMENT_BYTES,
                "a full wave never slices below MIN_SEGMENT_BYTES: {segment:?}"
            );
        }

        // A resumed plan starts exactly at the flushed range's end and still
        // covers the rest with no hole and no overlap.
        let flushed = 6 * 1024 * 1024;
        let resumed = plan_segments(total, &[ByteRange { start: 0, end: flushed }]);
        assert_eq!(resumed.first().unwrap().start, flushed);
        assert_eq!(resumed.last().unwrap().end, total);
        for pair in resumed.windows(2) {
            assert_eq!(pair[0].end, pair[1].start, "{resumed:?}");
        }
        for segment in &resumed {
            let len = segment.end - segment.start;
            assert!(
                len >= MIN_SEGMENT_BYTES || segment.end == total,
                "only a short tail may be under the minimum: {segment:?}"
            );
        }
        assert!(
            resumed.len() <= MAX_SEGMENT_CONNECTIONS,
            "the remainder still fits one wave: {resumed:?}"
        );
    }

    #[test]
    fn v2_ranges_are_validated_and_clamped() {
        let total = 100u64;
        assert!(ranges_are_sane(&[], total));
        assert!(ranges_are_sane(&[ByteRange { start: 0, end: 10 }], total));
        assert!(
            !ranges_are_sane(&[ByteRange { start: 5, end: 5 }], total),
            "an empty range is not sane"
        );
        assert!(
            !ranges_are_sane(&[ByteRange { start: 95, end: 101 }], total),
            "a range past the total is not sane"
        );
        assert!(
            !ranges_are_sane(
                &[
                    ByteRange { start: 10, end: 20 },
                    ByteRange { start: 5, end: 12 },
                ],
                total
            ),
            "overlapping ranges are not sane"
        );
        assert!(
            ranges_are_sane(
                &[
                    ByteRange { start: 30, end: 40 },
                    ByteRange { start: 10, end: 20 },
                ],
                total
            ),
            "ordering is not required: the list is merged before it is used"
        );

        // A recorded range past the part length cannot be trusted: clamp it,
        // and drop what collapses to nothing.
        assert_eq!(
            clamp_ranges(
                &[
                    ByteRange { start: 0, end: 50 },
                    ByteRange { start: 80, end: 90 },
                ],
                60,
                total
            ),
            vec![ByteRange { start: 0, end: 50 }]
        );
        assert_eq!(
            clamp_ranges(&[ByteRange { start: 0, end: 50 }], 20, total),
            vec![ByteRange { start: 0, end: 20 }]
        );
    }

    #[tokio::test]
    async fn load_resume_state_migrates_a_v1_checkpoint_into_one_range() {
        let dir = temp_dir("v1_migration_state");
        let dest = dir.join("song.bin");
        let part = part_path_for(&dest);
        std::fs::write(&part, vec![7u8; 4096]).expect("the part fixture must be writable");
        let sidecar_file = sidecar_path_for(&part);
        write_sidecar(
            &sidecar_file,
            &PartSidecar {
                file_id: "file-1".to_string(),
                total: Some(8192),
                etag: Some("\"etag-1\"".to_string()),
                last_modified: None,
                downloaded: 1024,
            },
        );

        let state = load_resume_state(&part, &sidecar_file, &req(&dest)).await;
        assert_eq!(state.origin, SidecarOrigin::V1);
        assert_eq!(state.ranges, vec![ByteRange { start: 0, end: 1024 }]);
        assert_eq!(
            state.part_len, 1024,
            "a v1 sidecar trims the part back to its checkpoint"
        );
        assert_eq!(std::fs::metadata(&part).unwrap().len(), 1024);
        assert_eq!(state.total, Some(8192));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn load_resume_state_keeps_a_v2_part_and_clamps_its_ranges() {
        let dir = temp_dir("v2_state");
        let dest = dir.join("song.bin");
        let part = part_path_for(&dest);
        std::fs::write(&part, vec![9u8; 2048]).expect("the part fixture must be writable");
        let sidecar_file = sidecar_path_for(&part);
        write_sidecar_v2(
            &sidecar_file,
            &PartSidecarV2 {
                version: PART_SIDECAR_VERSION_V2,
                file_id: "file-1".to_string(),
                total: 8192,
                etag: None,
                last_modified: None,
                ranges: vec![
                    ByteRange { start: 0, end: 1024 },
                    // Past the part length: cannot be trusted, so it is clamped
                    // away instead of being believed.
                    ByteRange {
                        start: 3000,
                        end: 4000,
                    },
                ],
            },
        );

        let state = load_resume_state(&part, &sidecar_file, &req(&dest)).await;
        assert_eq!(state.origin, SidecarOrigin::V2);
        assert_eq!(state.ranges, vec![ByteRange { start: 0, end: 1024 }]);
        assert_eq!(state.total, Some(8192));
        assert_eq!(
            state.part_len, 2048,
            "a part shorter than the total is left for the engine to extend"
        );
        assert!(
            part.exists(),
            "a sidecar of a different version must never delete the part"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // --- segmented engine (stub transports, no network) ---------------------

    /// Exactly [`MIN_PARALLEL_TOTAL`], so these tests exercise the production
    /// threshold and segment constants instead of shrinking them.
    const SEGMENTED_TOTAL: usize = MIN_PARALLEL_TOTAL as usize;
    /// Chunk size the segmented stubs deliver: 1 MiB gives a 32 MiB body 32
    /// chunks, so a cut/stall lands mid-segment with real bytes on disk.
    const SEGMENT_CHUNK: usize = 1024 * 1024;

    fn pattern_body(len: usize) -> Arc<Vec<u8>> {
        Arc::new((0..len).map(|i| (i % 251) as u8).collect())
    }

    /// How a stub answers the *first* request for one start offset.
    #[derive(Clone, Copy)]
    enum SegmentReply {
        /// Serve `body[start..]` like a correct Drive range response.
        Full,
        /// Serve `n` chunks, then fail with a network error.
        CutAfter(usize),
        /// Serve `n` chunks, then never produce another item.
        StallAfter(usize),
        /// Answer 200 with the whole body, ignoring `Range`.
        WholeBody200,
        /// Refuse the range outright: 403 with no body, not a rate limit.
        Forbidden,
    }

    #[derive(Clone, Copy)]
    enum BodyPlan {
        Full,
        CutAfter(usize),
        StallAfter(usize),
    }

    /// Lazily chunks `body[from..]`: only one chunk is in memory per request,
    /// so a 32 MiB fixture costs 1 MiB per in-flight request, not a full copy.
    fn ranged_stream(body: Arc<Vec<u8>>, from: usize, plan: BodyPlan) -> BoxByteStream {
        Box::pin(stream::unfold(
            (from, 0usize),
            move |(pos, delivered)| {
                let body = Arc::clone(&body);
                async move {
                    match plan {
                        BodyPlan::CutAfter(limit) if delivered >= limit => Some((
                            Err(FileDownloadError::Network {
                                detail: "stub stream cut".to_string(),
                            }),
                            (pos, delivered + 1),
                        )),
                        BodyPlan::StallAfter(limit) if delivered >= limit => {
                            std::future::pending::<()>().await;
                            None
                        }
                        _ => {
                            if pos >= body.len() {
                                return None;
                            }
                            let end = (pos + SEGMENT_CHUNK).min(body.len());
                            let bytes = Bytes::copy_from_slice(&body[pos..end]);
                            Some((Ok(bytes), (end, delivered + 1)))
                        }
                    }
                }
            },
        ))
    }

    /// A transport that answers byte ranges the way Drive does, with a per-
    /// start behaviour for the failure scenarios, and records every start and
    /// `If-Range` it was asked for (that log is the assertion surface of these
    /// tests).
    struct SegmentStub {
        body: Arc<Vec<u8>>,
        replies: Mutex<HashMap<u64, SegmentReply>>,
        seen: Mutex<Vec<Option<u64>>>,
        seen_if_range: Mutex<Vec<Option<String>>>,
    }

    impl SegmentStub {
        fn new(body: Arc<Vec<u8>>) -> Self {
            Self {
                body,
                replies: Mutex::new(HashMap::new()),
                seen: Mutex::new(Vec::new()),
                seen_if_range: Mutex::new(Vec::new()),
            }
        }

        fn reply(mut self, start: u64, reply: SegmentReply) -> Self {
            self.replies
                .get_mut()
                .expect("the reply map is not poisoned")
                .insert(start, reply);
            self
        }

        fn starts(&self) -> Vec<Option<u64>> {
            let mut starts = self.seen.lock().expect("the range log is not poisoned").clone();
            starts.sort();
            starts
        }

        fn if_ranges(&self) -> Vec<Option<String>> {
            self.seen_if_range
                .lock()
                .expect("the validator log is not poisoned")
                .clone()
        }
    }

    impl FileTransport for SegmentStub {
        fn fetch<'a>(
            &'a self,
            req: &'a FetchRequest,
        ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
            let start = req.range_start;
            self.seen
                .lock()
                .expect("the range log is not poisoned")
                .push(start);
            self.seen_if_range
                .lock()
                .expect("the validator log is not poisoned")
                .push(req.if_range.clone());
            let reply = match start {
                Some(offset) => self
                    .replies
                    .lock()
                    .expect("the reply map is not poisoned")
                    .remove(&offset)
                    .unwrap_or(SegmentReply::Full),
                None => SegmentReply::Full,
            };
            let body = Arc::clone(&self.body);
            let total = body.len() as u64;
            Box::pin(async move {
                let (status, content_range_start, stream) = match reply {
                    SegmentReply::WholeBody200 => {
                        (200, None, Some(ranged_stream(body, 0, BodyPlan::Full)))
                    }
                    // A refused range: no body, so no stream and no total.
                    SegmentReply::Forbidden => (403, None, None),
                    other => {
                        let from = start.unwrap_or(0) as usize;
                        let plan = match other {
                            SegmentReply::CutAfter(n) => BodyPlan::CutAfter(n),
                            SegmentReply::StallAfter(n) => BodyPlan::StallAfter(n),
                            _ => BodyPlan::Full,
                        };
                        let status = if start.is_some() { 206 } else { 200 };
                        (status, start, Some(ranged_stream(body, from, plan)))
                    }
                };
                let has_stream = stream.is_some();
                Ok(FetchedFile {
                    status,
                    total: if has_stream { Some(total) } else { None },
                    etag: if has_stream {
                        Some("\"etag-1\"".to_string())
                    } else {
                        None
                    },
                    last_modified: None,
                    content_range_start,
                    rate_limited: false,
                    retry_after_secs: None,
                    error_detail: None,
                    stream,
                })
            })
        }
    }

    #[tokio::test]
    async fn parallel_segments_join_into_the_exact_file() {
        let dir = temp_dir("segmented_join");
        let dest = dir.join("big.bin");
        let body = pattern_body(SEGMENTED_TOTAL);
        let mut r = req(&dest);
        r.expected_size = Some(SEGMENTED_TOTAL as u64);

        let stub = Arc::new(SegmentStub::new(Arc::clone(&body)));
        let control = Arc::new(DownloadControl::new());
        let out = download_file(&*stub, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("a healthy ranged server must complete");

        let expected: Vec<Option<u64>> = (0..MAX_SEGMENT_CONNECTIONS as u64)
            .map(|i| Some(i * MIN_SEGMENT_BYTES))
            .collect();
        assert_eq!(
            stub.starts(),
            expected,
            "eight segments of 4 MiB, each requested exactly once: one wave, so at most eight in flight"
        );
        assert_eq!(out.size, SEGMENTED_TOTAL as u64);
        assert!(!out.resumed, "a fresh segmented download is not a resume");
        assert_eq!(
            std::fs::read(&dest).expect("the file must be published"),
            *body,
            "the joined segments must be byte-identical to the body"
        );
        assert!(!part_path_for(&dest).exists(), "no .part may survive success");
        assert!(
            !sidecar_path_for(&part_path_for(&dest)).exists(),
            "a published file must not keep its sidecar"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_failed_segment_retries_only_that_segment() {
        let dir = temp_dir("segmented_retry");
        let dest = dir.join("big.bin");
        let body = pattern_body(SEGMENTED_TOTAL);
        let mut r = req(&dest);
        r.expected_size = Some(SEGMENTED_TOTAL as u64);

        // The third segment (8..12 MiB) is cut after its first 1 MiB chunk.
        let cut_at = 2 * MIN_SEGMENT_BYTES;
        let stub = Arc::new(
            SegmentStub::new(Arc::clone(&body)).reply(cut_at, SegmentReply::CutAfter(1)),
        );
        let control = Arc::new(DownloadControl::new());
        let out = download_file(&*stub, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("a cut segment must be retried, not fail the download");

        let starts = stub.starts();
        assert!(
            starts.contains(&Some(cut_at)),
            "the doomed segment must be requested: {starts:?}"
        );
        assert!(
            starts.contains(&Some(cut_at + SEGMENT_CHUNK as u64)),
            "the retry must resume at that segment's own flushed offset: {starts:?}"
        );
        for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
            let start = Some(i * MIN_SEGMENT_BYTES);
            if start == Some(cut_at) {
                continue;
            }
            assert_eq!(
                starts.iter().filter(|s| **s == start).count(),
                1,
                "segment {start:?} must be requested exactly once: {starts:?}"
            );
        }
        assert_eq!(
            starts.len(),
            MAX_SEGMENT_CONNECTIONS + 1,
            "exactly one retry, nothing else re-requested: {starts:?}"
        );
        assert_eq!(out.size, SEGMENTED_TOTAL as u64);
        assert_eq!(std::fs::read(&dest).unwrap(), *body);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_server_that_ignores_range_falls_back_to_one_stream() {
        let dir = temp_dir("segmented_fallback");
        let dest = dir.join("big.bin");
        let body = pattern_body(SEGMENTED_TOTAL);
        let mut r = req(&dest);
        r.expected_size = Some(SEGMENTED_TOTAL as u64);

        // Every ranged request is answered 200 with the whole file.
        let mut stub = SegmentStub::new(Arc::clone(&body));
        for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
            stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::WholeBody200);
        }
        let stub = Arc::new(stub);
        let control = Arc::new(DownloadControl::new());
        let out = download_file(&*stub, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("the fallback single stream must complete");

        let starts = stub.starts();
        assert!(
            starts.iter().any(|s| s.is_some()),
            "the segmented attempt must happen first: {starts:?}"
        );
        assert!(
            starts.contains(&None),
            "the fallback must be one clean request without Range: {starts:?}"
        );
        assert_eq!(
            std::fs::read(&dest).expect("the fallback must publish the file"),
            *body,
            "a 200 body appended to a partial file would duplicate bytes"
        );
        assert_eq!(out.size, SEGMENTED_TOTAL as u64);
        assert!(!out.resumed, "the fallback restarts from zero");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_killed_segment_transfer_resumes_from_the_flushed_ranges() {
        let dir = temp_dir("segmented_killed");
        let dest = dir.join("big.bin");
        let body = pattern_body(SEGMENTED_TOTAL);
        let mut r = req(&dest);
        r.expected_size = Some(SEGMENTED_TOTAL as u64);

        // Every segment delivers 2 MiB and then stalls, so the kill lands with
        // real flushed bytes on disk and the rest of every segment missing.
        let mut stub = SegmentStub::new(Arc::clone(&body));
        for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
            stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::StallAfter(2));
        }
        let stub = Arc::new(stub);
        let control = Arc::new(DownloadControl::new());
        let killed = tokio::time::timeout(
            Duration::from_secs(3),
            download_file(&*stub, &FixedToken, &r, &control, &mut no_progress),
        )
        .await;
        assert!(
            killed.is_err(),
            "the stalled segments must be dropped by the test timeout, like a process kill"
        );

        let part = part_path_for(&dest);
        let part_len = std::fs::metadata(&part)
            .expect("the killed run must leave the part behind")
            .len();
        assert_eq!(
            part_len, SEGMENTED_TOTAL as u64,
            "the part is sized to the whole file before the first request"
        );
        let sidecar_file = sidecar_path_for(&part);
        let StoredSidecar::V2(sidecar) =
            read_sidecar_any(&sidecar_file).expect("the killed run must leave a sidecar")
        else {
            panic!("a segmented part must checkpoint a v2 sidecar");
        };
        assert!(
            !sidecar.ranges.is_empty(),
            "every worker must have flushed its interval before stalling"
        );
        assert!(
            sidecar.ranges.iter().all(|range| range.end <= part_len),
            "a recorded range must never be past the part: {:?}",
            sidecar.ranges
        );

        // Resume: the engine may only ask for the bytes after each flushed
        // range, so every requested start is a recorded range end.
        let resuming = Arc::new(SegmentStub::new(Arc::clone(&body)));
        let out = download_file(&*resuming, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("the resumed run must finish");
        let starts = resuming.starts();
        let ends: Vec<u64> = sidecar.ranges.iter().map(|range| range.end).collect();
        assert!(out.resumed, "a part with flushed ranges must resume");
        assert!(!starts.is_empty(), "the resumed run must request the holes");
        for start in &starts {
            let start = start.unwrap_or_else(|| {
                panic!("a resumed part must never be fetched as one whole body: {starts:?}")
            });
            assert!(
                start > 0,
                "no request may start at zero on a resumed part: {starts:?}"
            );
            assert!(
                ends.contains(&start),
                "every request must start at a recorded range end: {starts:?} vs {ends:?}"
            );
        }
        assert_eq!(
            std::fs::read(&dest).expect("the resumed file must be published"),
            *body,
            "resuming the holes must reproduce the body byte for byte"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_old_v1_sidecar_is_migrated_instead_of_restarting() {
        let dir = temp_dir("segmented_v1_migration");
        let dest = dir.join("big.bin");
        let body = pattern_body(SEGMENTED_TOTAL);
        let part = part_path_for(&dest);
        let checkpoint: u64 = 6 * 1024 * 1024;
        // The commit-351c3652 shape: a part longer than its v1 checkpoint.
        std::fs::write(&part, &body[..7 * 1024 * 1024]).expect("the part fixture must be writable");
        write_sidecar(
            &sidecar_path_for(&part),
            &PartSidecar {
                file_id: "file-1".to_string(),
                total: Some(SEGMENTED_TOTAL as u64),
                etag: Some("\"etag-1\"".to_string()),
                last_modified: None,
                downloaded: checkpoint,
            },
        );
        let mut r = req(&dest);
        r.expected_size = Some(SEGMENTED_TOTAL as u64);

        let stub = Arc::new(SegmentStub::new(Arc::clone(&body)));
        let control = Arc::new(DownloadControl::new());
        let out = download_file(&*stub, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("a v1 checkpoint must be migrated, not restarted");

        let starts = stub.starts();
        assert!(out.resumed, "the v1 checkpoint must count as a resume");
        assert!(
            !starts.is_empty(),
            "a migrated part must still fetch the bytes after its checkpoint"
        );
        assert!(
            starts.len() > 1,
            "26 MiB left must be split across the segment planner, not fetched in one stream: {starts:?}"
        );
        for start in &starts {
            let start = start.expect("a migrated part must be resumed with Range");
            assert!(
                start >= checkpoint,
                "no request may start inside the trusted prefix: {starts:?}"
            );
        }
        assert_eq!(out.size, SEGMENTED_TOTAL as u64);
        assert_eq!(
            std::fs::read(&dest).expect("the migrated file must be published"),
            *body,
            "trimming to the checkpoint and extending to the total must not corrupt the part"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cancel_during_a_segmented_transfer_keeps_the_part_and_sidecar() {
        let dir = temp_dir("segmented_cancel");
        let dest = dir.join("big.bin");
        let body = pattern_body(SEGMENTED_TOTAL);
        let mut r = req(&dest);
        r.expected_size = Some(SEGMENTED_TOTAL as u64);

        // Each segment writes one chunk and then blocks: the cancel must
        // interrupt the blocked body read, not wait out the idle timeout.
        let mut stub = SegmentStub::new(Arc::clone(&body));
        for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
            stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::StallAfter(1));
        }
        let stub = Arc::new(stub);
        let control = Arc::new(DownloadControl::new());
        let control2 = Arc::clone(&control);
        let handle = tokio::spawn(async move {
            download_file(&*stub, &FixedToken, &r, &control2, &mut no_progress).await
        });
        tokio::time::sleep(Duration::from_millis(150)).await;
        control.cancelled.store(true, Ordering::SeqCst);
        control.notify.notify_waiters();
        let err = handle
            .await
            .expect("the task must join")
            .expect_err("cancel must fail the download");
        assert!(matches!(err, FileDownloadError::Cancelled), "{err:?}");

        let part = part_path_for(&dest);
        assert!(part.exists(), "cancel must keep the .part file");
        let sidecar_file = sidecar_path_for(&part);
        assert!(sidecar_file.exists(), "cancel must keep the sidecar");
        let StoredSidecar::V2(sidecar) =
            read_sidecar_any(&sidecar_file).expect("the kept sidecar must parse")
        else {
            panic!("a cancelled segmented run must keep a v2 sidecar");
        };
        assert_eq!(sidecar.version, PART_SIDECAR_VERSION_V2);
        assert_eq!(sidecar.total, SEGMENTED_TOTAL as u64);
        let part_len = std::fs::metadata(&part).unwrap().len();
        assert!(
            sidecar.ranges.iter().all(|range| range.end <= part_len),
            "a cancelled run must not record bytes it did not flush: {:?}",
            sidecar.ranges
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A fresh segmented run starts with no validator (nothing was resumed).
    /// If it never records the server's ETag, the next run cannot send
    /// `If-Range`, so a file replaced on Drive with the same size would be
    /// silently spliced into the old part. The single-stream engine has always
    /// recorded it; segmented must too.
    #[tokio::test]
    async fn a_fresh_segmented_run_records_the_validator_in_its_sidecar() {
        let dir = temp_dir("segmented_validator");
        let dest = dir.join("big.bin");
        let body = pattern_body(SEGMENTED_TOTAL);
        let mut r = req(&dest);
        r.expected_size = Some(SEGMENTED_TOTAL as u64);

        // Same stall pattern as the kill test: the run is dropped with real
        // flushed bytes and no chance to finish.
        let mut stub = SegmentStub::new(Arc::clone(&body));
        for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
            stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::StallAfter(2));
        }
        let stub = Arc::new(stub);
        let control = Arc::new(DownloadControl::new());
        let killed = tokio::time::timeout(
            Duration::from_secs(3),
            download_file(&*stub, &FixedToken, &r, &control, &mut no_progress),
        )
        .await;
        assert!(
            killed.is_err(),
            "the stalled segments must be dropped by the test timeout, like a process kill"
        );

        let part = part_path_for(&dest);
        let sidecar_file = sidecar_path_for(&part);
        let StoredSidecar::V2(sidecar) =
            read_sidecar_any(&sidecar_file).expect("the killed run must leave a sidecar")
        else {
            panic!("a segmented part must checkpoint a v2 sidecar");
        };
        assert_eq!(
            sidecar.etag,
            Some("\"etag-1\"".to_string()),
            "a fresh segmented run must record the server validator, or no resume can detect a changed file"
        );
        assert!(
            !sidecar.ranges.is_empty(),
            "the validator test needs flushed bytes to resume from"
        );

        // The resume must send that validator as `If-Range` on every request.
        let resuming = Arc::new(SegmentStub::new(Arc::clone(&body)));
        let out = download_file(&*resuming, &FixedToken, &r, &control, &mut no_progress)
            .await
            .expect("the resumed run must finish");
        let if_ranges = resuming.if_ranges();
        assert!(
            !if_ranges.is_empty(),
            "the resumed run must request the holes"
        );
        for value in &if_ranges {
            assert_eq!(
                *value,
                Some("\"etag-1\"".to_string()),
                "every resumed request must carry the recorded validator: {if_ranges:?}"
            );
        }
        assert!(out.resumed, "a part with flushed ranges must resume");
        assert_eq!(
            std::fs::read(&dest).expect("the resumed file must be published"),
            *body,
            "recording the validator must not change the downloaded bytes"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One tiny_http fixture standing in for a Drive host: answers every
    /// request with a fixed status/body (plus an optional `Location`), records
    /// the `Authorization` header it saw, and stops with the test scope.
    struct FixtureServer {
        port: u16,
        authorization: Arc<Mutex<Option<String>>>,
        resource_key: Arc<Mutex<Option<String>>>,
        server: Arc<tiny_http::Server>,
        worker: Option<std::thread::JoinHandle<()>>,
    }

    impl FixtureServer {
        fn spawn(status: u16, body: &'static [u8], location: Option<String>) -> Self {
            let server = Arc::new(
                tiny_http::Server::http("127.0.0.1:0").expect("fixture transport must bind"),
            );
            let port = server
                .server_addr()
                .to_ip()
                .expect("fixture transport address")
                .port();
            let authorization = Arc::new(Mutex::new(None));
            let resource_key = Arc::new(Mutex::new(None));
            let worker = {
                let server = Arc::clone(&server);
                let authorization = Arc::clone(&authorization);
                let resource_key = Arc::clone(&resource_key);
                std::thread::spawn(move || loop {
                    let request = match server.recv() {
                        Ok(request) => request,
                        // `unblock` (the fixture's shutdown) is the only
                        // reason `recv` fails here.
                        Err(_) => break,
                    };
                    let seen = request
                        .headers()
                        .iter()
                        .find(|header| {
                            header
                                .field
                                .as_str()
                                .as_str()
                                .eq_ignore_ascii_case("authorization")
                        })
                        .map(|header| header.value.as_str().to_string());
                    *authorization.lock().expect("fixture auth lock") = seen;
                    let seen_key = request
                        .headers()
                        .iter()
                        .find(|header| {
                            header
                                .field
                                .as_str()
                                .as_str()
                                .eq_ignore_ascii_case("x-goog-drive-resource-keys")
                        })
                        .map(|header| header.value.as_str().to_string());
                    *resource_key.lock().expect("fixture resource key lock") = seen_key;
                    let mut response =
                        tiny_http::Response::from_data(body.to_vec()).with_status_code(status);
                    if let Some(location) = &location {
                        response.add_header(
                            tiny_http::Header::from_bytes(&b"Location"[..], location.as_bytes())
                                .expect("fixture Location header must be valid"),
                        );
                    }
                    let _ = request.respond(response);
                })
            };
            Self {
                port,
                authorization,
                resource_key,
                server,
                worker: Some(worker),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("http://127.0.0.1:{}{path}", self.port)
        }

        fn authorization(&self) -> Option<String> {
            self.authorization
                .lock()
                .expect("fixture auth lock")
                .clone()
        }

        fn resource_key(&self) -> Option<String> {
            self.resource_key
                .lock()
                .expect("fixture resource key lock")
                .clone()
        }
    }

    impl Drop for FixtureServer {
        fn drop(&mut self) {
            // The worker parks in `recv`; `unblock` makes it return an error
            // so it can break out, and the join keeps the fixture from leaking
            // a thread (also on the panic path of a failed assertion).
            self.server.unblock();
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    /// Link-shared files need the resource-key header on same-origin hops and
    /// must never leak it to a foreign redirect origin (same rule as Bearer).
    #[tokio::test]
    async fn resource_key_header_follows_the_credential_origin_policy() {
        const RESOURCE_KEY: &str = "file-9/rk-9";
        let final_host = FixtureServer::spawn(200, b"small body", None);
        let redirecting_host =
            FixtureServer::spawn(302, b"", Some(final_host.url("/final")));
        let transport = HttpFileTransport::new().expect("transport must build");
        let fetched = transport
            .fetch(&FetchRequest {
                url: redirecting_host.url("/start"),
                token: "tok".to_string(),
                range_start: None,
                if_range: None,
                resource_key_header: Some(RESOURCE_KEY.to_string()),
            })
            .await
            .expect("the redirect chain must be followed");
        assert_eq!(fetched.status, 200);
        assert_eq!(
            redirecting_host.resource_key().as_deref(),
            Some(RESOURCE_KEY),
            "the start origin gets the resource-key header"
        );
        assert_eq!(
            final_host.resource_key(),
            None,
            "a foreign redirect origin must never receive the resource-key header"
        );

        let same_origin = FixtureServer::spawn(200, b"ok", None);
        let fetched = transport
            .fetch(&FetchRequest {
                url: same_origin.url("/start"),
                token: "tok".to_string(),
                range_start: None,
                if_range: None,
                resource_key_header: Some(RESOURCE_KEY.to_string()),
            })
            .await
            .expect("same-origin fetch must succeed");
        assert_eq!(fetched.status, 200);
        assert_eq!(
            same_origin.resource_key().as_deref(),
            Some(RESOURCE_KEY),
            "a same-origin request sends the resource-key header"
        );
    }

    /// A same-origin redirect chain re-applies the resource-key header on the
    /// next hop, while a foreign hop still drops it.
    #[tokio::test]
    async fn same_origin_redirect_keeps_the_resource_key_header() {
        const RESOURCE_KEY: &str = "file-9/rk-9";
        let server = Arc::new(
            tiny_http::Server::http("127.0.0.1:0").expect("fixture server must bind"),
        );
        let port = server
            .server_addr()
            .to_ip()
            .expect("fixture address")
            .port();
        let seen = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
        let worker = {
            let server = Arc::clone(&server);
            let seen = Arc::clone(&seen);
            std::thread::spawn(move || loop {
                let request = match server.recv() {
                    Ok(request) => request,
                    Err(_) => break,
                };
                let header = request
                    .headers()
                    .iter()
                    .find(|h| {
                        h.field
                            .as_str()
                            .as_str()
                            .eq_ignore_ascii_case("x-goog-drive-resource-keys")
                    })
                    .map(|h| h.value.as_str().to_string());
                let first = {
                    let mut seen = seen.lock().expect("seen lock");
                    seen.push(header);
                    seen.len() == 1
                };
                let response = if first {
                    let mut r = tiny_http::Response::from_data(Vec::new()).with_status_code(302);
                    r.add_header(
                        tiny_http::Header::from_bytes(&b"Location"[..], b"/final")
                            .expect("location header"),
                    );
                    r
                } else {
                    tiny_http::Response::from_data(b"final".to_vec()).with_status_code(200)
                };
                let _ = request.respond(response);
            })
        };
        let transport = HttpFileTransport::new().expect("transport must build");
        let fetched = transport
            .fetch(&FetchRequest {
                url: format!("http://127.0.0.1:{port}/start"),
                token: "tok".to_string(),
                range_start: None,
                if_range: None,
                resource_key_header: Some(RESOURCE_KEY.to_string()),
            })
            .await
            .expect("same-origin redirect must be followed");
        assert_eq!(fetched.status, 200);
        let seen = seen.lock().expect("seen lock").clone();
        assert_eq!(
            seen,
            vec![Some(RESOURCE_KEY.to_string()), Some(RESOURCE_KEY.to_string())],
            "both same-origin hops send the resource-key header"
        );
        server.unblock();
        let _ = worker.join();
    }

    /// F1: a redirect to another origin must be followed WITHOUT the Bearer
    /// token. The token belongs to the URL the download started from; handing
    /// it to whatever host a 3xx names (here a second port on 127.0.0.1) is
    /// exactly the leak this test pins.
    #[tokio::test]
    async fn a_cross_origin_redirect_is_followed_without_the_bearer_token() {
        const TOKEN: &str = "fake-token-not-a-real-credential";
        let final_host = FixtureServer::spawn(200, b"small body", None);
        let redirecting_host = FixtureServer::spawn(302, b"", Some(final_host.url("/final")));
        let transport = HttpFileTransport::new().expect("transport must build");
        let fetched = transport
            .fetch(&FetchRequest {
                url: redirecting_host.url("/start"),
                token: TOKEN.to_string(),
                range_start: None,
                if_range: None,
                resource_key_header: None,
            })
            .await
            .expect("the redirect chain must be followed");
        assert_eq!(fetched.status, 200, "the last hop's status is the result");
        assert_eq!(
            final_host.authorization(),
            None,
            "the start origin's bearer token must never reach a redirect target"
        );
        assert_eq!(
            redirecting_host.authorization(),
            Some(format!("Bearer {TOKEN}")),
            "the origin the URL was given for still gets its token"
        );
    }

    /// The credential policy must not cost the normal path its auth: a
    /// same-origin request (no redirect) still sends the Bearer token.
    #[tokio::test]
    async fn a_same_origin_request_keeps_the_bearer_token() {
        const TOKEN: &str = "fake-token-not-a-real-credential";
        let host = FixtureServer::spawn(200, b"small body", None);
        let transport = HttpFileTransport::new().expect("transport must build");
        let fetched = transport
            .fetch(&FetchRequest {
                url: host.url("/file"),
                token: TOKEN.to_string(),
                range_start: None,
                if_range: None,
                resource_key_header: None,
            })
            .await
            .expect("a 200 must succeed");
        assert_eq!(fetched.status, 200);
        assert_eq!(
            host.authorization(),
            Some(format!("Bearer {TOKEN}")),
            "a same-origin request must keep the bearer token"
        );
    }

    /// F8: a peer that accepts the TCP connection but never writes the status
    /// line or headers must not wedge the fetch. Without a header deadline the
    /// future never resolves (`cancel_file_download` only sets a flag the loop
    /// re-reads *after* the response arrives), so the outer budget below is
    /// what fails: "the fetch future must be bounded".
    #[tokio::test]
    async fn a_silent_header_phase_returns_idle_timeout() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")
            .expect("the silent fixture must bind a local port");
        let port = listener
            .local_addr()
            .expect("the silent fixture needs a local address")
            .port();
        // Accepts, then says nothing for long enough that only the transport's
        // own deadline can end the wait. Detached on purpose: joining it would
        // make this test slower than the deadline it pins.
        let _silent = std::thread::spawn(move || {
            if let Ok((socket, _)) = listener.accept() {
                std::thread::sleep(Duration::from_secs(3));
                // Held until the sleep ends: the socket stays open, so the
                // client keeps waiting on a peer that is alive but mute.
                drop(socket);
            }
        });

        let transport = HttpFileTransport::with_header_timeout(Duration::from_millis(100))
            .expect("transport must build");
        let fetched = tokio::time::timeout(
            Duration::from_secs(2),
            transport.fetch(&FetchRequest {
                url: format!("http://127.0.0.1:{port}/silent"),
                token: "fake-token-not-a-real-credential".to_string(),
                range_start: None,
                if_range: None,
                resource_key_header: None,
            }),
        )
        .await
        .expect("the fetch future must be bounded: a silent header phase wedged it");

        match fetched {
            Err(FileDownloadError::IdleTimeout) => {}
            Ok(fetched) => panic!(
                "a silent header phase must fail, got status {}",
                fetched.status
            ),
            Err(other) => {
                panic!("a silent header phase must be the retryable idle timeout, got {other:?}")
            }
        }
    }

    /// The new header deadline must not disturb the normal path: an immediate
    /// 200 still completes under the default budget.
    #[tokio::test]
    async fn a_fast_response_still_succeeds_under_the_default_header_timeout() {
        let host = FixtureServer::spawn(200, b"small body", None);
        let transport = HttpFileTransport::new().expect("transport must build");
        assert_eq!(
            transport.header_timeout, HEADER_TIMEOUT,
            "the production transport must use the module default"
        );
        let fetched = tokio::time::timeout(
            Duration::from_secs(2),
            transport.fetch(&FetchRequest {
                url: host.url("/file"),
                token: "fake-token-not-a-real-credential".to_string(),
                range_start: None,
                if_range: None,
                resource_key_header: None,
            }),
        )
        .await
        .expect("an immediate header phase must not hit the deadline")
        .expect("a 200 must succeed");
        assert_eq!(fetched.status, 200);
    }

    /// A fatal error is run-level, not segment-level: the peers must stop at
    /// their next chunk boundary (or their backoff wait) instead of streaming
    /// a doomed file until the idle deadline.
    #[tokio::test]
    async fn a_fatal_segment_error_stops_the_other_workers() {
        let dir = temp_dir("segmented_fatal");
        let dest = dir.join("big.bin");
        let body = pattern_body(SEGMENTED_TOTAL);
        let mut r = req(&dest);
        r.expected_size = Some(SEGMENTED_TOTAL as u64);

        // One segment is refused outright; every peer produces one chunk and
        // then blocks. A run that does not abort its peers can only finish via
        // the 30 s idle deadline, so the 2 s budget is the real assertion.
        let mut stub = SegmentStub::new(Arc::clone(&body)).reply(0, SegmentReply::Forbidden);
        for i in 1..MAX_SEGMENT_CONNECTIONS as u64 {
            stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::StallAfter(1));
        }
        let stub = Arc::new(stub);
        let control = Arc::new(DownloadControl::new());
        let err = tokio::time::timeout(
            Duration::from_secs(2),
            download_file(&*stub, &FixedToken, &r, &control, &mut no_progress),
        )
        .await
        .expect("a fatal segment error must abort its peers instead of waiting out the idle timeout")
        .expect_err("a 403 must fail the download");
        assert!(
            matches!(err, FileDownloadError::Forbidden { status: 403 }),
            "{err:?}"
        );

        let part = part_path_for(&dest);
        assert!(
            part.exists(),
            "a fatal error must keep the .part file so a later run can resume"
        );
        assert!(
            sidecar_path_for(&part).exists(),
            "a fatal error must keep the sidecar so a later run can resume"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
