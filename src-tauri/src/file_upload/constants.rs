//! Every tunable value the upload engine has, in one place.
//!
//! The `pub` constants are part of the engine's API (P2 reads the chunk-size
//! range to build the Settings field); the `pub(crate)` ones are internal
//! policy and must not leak out of this module.

use std::time::Duration;

// ---------------------------------------------------------------------------
// Chunk sizes and file limits
// ---------------------------------------------------------------------------

/// Default chunk size: 8 MiB, the default rclone ships for Drive and a power
/// of two, so it satisfies both the "multiple of 256 KiB" rule Google
/// documents and the "power of two" rule rclone enforces. It is only the
/// *default*: the value actually used comes from
/// [`crate::file_upload::UploadRequest::chunk_size`] (a Settings field).
pub const DEFAULT_CHUNK_SIZE: u64 = 8 * 1024 * 1024;

/// Smallest chunk Google accepts: chunks must be a multiple of 256 KiB,
/// except the final one that completes the upload.
pub const MIN_CHUNK_SIZE: u64 = 256 * 1024;

/// Largest chunk the engine will send. Every chunk is buffered in memory, so
/// this is a RAM ceiling, not a protocol limit (Google has none).
pub const MAX_CHUNK_SIZE: u64 = 32 * 1024 * 1024;

/// Files at or below this size could go up as a single `uploadType=multipart`
/// request (one round-trip instead of two). P1 keeps the resumable path for
/// every size; the constant is here so the later switch has a name to compare
/// against instead of a magic number.
pub const UPLOAD_CUTOFF: u64 = 8 * 1024 * 1024;

/// Drive's per-file ceiling (5 TiB). Anything larger is rejected before a
/// single byte is read or sent.
pub const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Folder tree scan (P12a)
// ---------------------------------------------------------------------------

/// Deepest subdirectory a folder scan reports, counted from the picked root
/// (root is depth 0). Deep enough for any real music library (an
/// `Artist/Album/CD/Track` nesting is 4) and small enough that a pathological
/// tree — or a junction that slipped past the symlink check — cannot recurse
/// without bound.
pub(crate) const MAX_TREE_DEPTH: usize = 64;

/// Cap on files + directories in one scan. A folder upload creates one Drive
/// folder per entry, so this is also the ceiling on API calls the caller will
/// make from one pick; past it the scan stops and reports `truncated`.
pub(crate) const MAX_TREE_ENTRIES: usize = 20_000;

// ---------------------------------------------------------------------------
// Timeouts, attempts, backoff
// ---------------------------------------------------------------------------

/// No byte moved for this long: the connection is dead, not slow. A *level*
/// guard, never an absolute deadline — a large file may take hours.
pub(crate) const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// A single chunk can legitimately take far longer than [`IDLE_TIMEOUT`] to
/// send on a slow uplink (8 MiB at 200 KB/s is 40 s), so the hard guard the
/// engine puts around one transport call is [`IDLE_TIMEOUT`] × this factor.
/// The byte-level "nothing moved" detection belongs to the transport
/// (`reqwest::ClientBuilder::read_timeout`); this only stops a call that never
/// resolves at all.
pub(crate) const REQUEST_GUARD_FACTOR: u32 = 30;

/// Low-level attempts for one chunk (or one session creation) before it is
/// declared failed.
pub(crate) const MAX_CHUNK_ATTEMPTS: u32 = 10;

/// High-level attempts for the whole file: a file-level retry starts a fresh
/// session at byte 0, which only a lost session (`404`) should ever need.
pub(crate) const MAX_FILE_ATTEMPTS: u32 = 3;

/// Attempt 0 waits ~1 s, then 2 s, 4 s, … capped by [`BACKOFF_MAX_MS`], with
/// ±[`JITTER_PER_MILLE`] of jitter.
pub(crate) const BACKOFF_BASE_MS: u64 = 1_000;
pub(crate) const BACKOFF_MAX_MS: u64 = 60_000;

/// Jitter is ±20 % around the computed delay, so a fleet of clients retrying
/// a rate limit does not resynchronise into another burst.
pub(crate) const JITTER_PER_MILLE: u64 = 200;

// ---------------------------------------------------------------------------
// Progress + pause polling
// ---------------------------------------------------------------------------

/// Progress is emitted at most this often, or immediately when the whole
/// percent advances (same policy as `file_download`).
pub(crate) const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(200);
pub(crate) const PROGRESS_PERCENT_STEP: u8 = 1;

/// A paused worker waits on `notify`, with this cap so a missed notification
/// can never park the upload forever (mirrors `file_download`).
pub(crate) const PAUSE_POLL_INTERVAL: Duration = Duration::from_millis(250);

// ---------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------

/// Upload session endpoint; the transport adds `uploadType` and `fields`.
pub(crate) const UPLOAD_URL: &str = "https://www.googleapis.com/upload/drive/v3/files";

/// `files.generateIds`: the only source of an id Drive accepts in creation
/// metadata. One id per upload, asked for before the session exists, so a retry
/// re-sends the *same* id and Drive answers `409` instead of writing a second
/// copy of the file.
pub(crate) const GENERATE_IDS_URL: &str = "https://www.googleapis.com/drive/v3/files/generateIds";
pub(crate) const GENERATE_IDS_QUERY: &str = "count=1&space=drive&type=files";

/// `files.get`, used to read back the file a `409` says already exists.
pub(crate) const FILES_URL: &str = "https://www.googleapis.com/drive/v3/files";

/// Query string for that read-back: exactly the fields [`UploadResult`] carries,
/// so "the file is already there" is reported with the same shape as a fresh
/// upload (`fields` is what makes Drive return `size` and `md5Checksum`).
pub(crate) const FILE_FIELDS_QUERY: &str = "fields=id,name,size,md5Checksum";

/// `files.list` fields for duplicate-name lookup: mirrors the frontend
/// `DRIVE_LOOKUP_FIELDS` (`src/utils/uploadDriveLookup.ts`) so Telegram copy
/// applies the exact same conflict rules as file upload.
pub(crate) const DRIVE_LOOKUP_FIELDS: &str =
    "nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime)";
/// Page size Drive documents as the maximum for `files.list`.
pub(crate) const DRIVE_LOOKUP_PAGE_SIZE: u32 = 1_000;
/// Same safety cap as the frontend lookup: a server that keeps returning a
/// nextPageToken fails loudly instead of silently truncating the listing.
pub(crate) const DRIVE_LOOKUP_MAX_PAGES: usize = 100;
/// Include My Drive and every shared drive the user belongs to.
pub(crate) const DRIVE_LOOKUP_CORPORA: &str = "allDrives";
/// Bounded attempts for one `files.list` page on transient failures.
pub(crate) const DRIVE_LOOKUP_MAX_ATTEMPTS: u32 = 4;
/// Hard guard around the best-effort `DELETE <session URI>` on cancel.
pub(crate) const SESSION_DELETE_TIMEOUT: Duration = Duration::from_secs(15);

/// `fields` is what makes Drive return `size` / `md5Checksum` in the final
/// response — the default field set omits both.
pub(crate) const UPLOAD_FIELDS: &str = "id,name,size,md5Checksum";
pub(crate) const UPLOAD_CONTENT_TYPE: &str = "application/json; charset=UTF-8";
pub(crate) const HEADER_UPLOAD_LENGTH: &str = "X-Upload-Content-Length";
pub(crate) const HEADER_UPLOAD_MIME: &str = "X-Upload-Content-Type";

// ---------------------------------------------------------------------------
// Error-detail redaction
// ---------------------------------------------------------------------------

/// Longest slice of a server error body quoted into a message. A Drive error
/// body is a short JSON object; 500 characters is enough for the reason plus
/// its message, and small enough that a log line stays readable.
pub(crate) const MAX_ERROR_DETAIL_CHARS: usize = 500;

/// A run of this many credential characters is treated as an opaque secret
/// (a bearer token or API key) instead of prose, and replaced by
/// [`REDACTED`]. Real Drive error messages are camelCase reasons whose longest
/// runs are well under this length, so prose is never mangled.
pub(crate) const MIN_SECRET_RUN_CHARS: usize = 40;

/// What a redacted credential becomes in a message.
pub(crate) const REDACTED: &str = "[redacted]";
