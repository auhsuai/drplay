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

mod types;
mod resume;
mod control;
mod transport;
mod single;
mod segmented;
mod finish;
mod paths;
mod commands;

#[cfg(test)]
mod tests;

#[allow(unused_imports)]
pub use commands::{
    cancel_file_download, ensure_download_directory, file_download_free_space,
    pause_file_download, resume_file_download, start_file_download,
};
#[allow(unused_imports)]
pub use control::{signal_download, try_register, DownloadAction, DownloadControl};
#[allow(unused_imports)]
pub(crate) use control::unregister;
#[allow(unused_imports)]
pub use resume::{
    backoff_delay_ms, decide_resume, free_space_available, parse_retry_after_secs, ResumeAction,
};
#[allow(unused_imports)]
pub use single::download_file;
#[allow(unused_imports)]
pub use transport::{
    BoxByteStream, FetchedFile, FetchRequest, FileTransport, HttpFileTransport,
    ProductionTokenRefresher, TokenRefresher,
};
#[allow(unused_imports)]
pub use types::{
    download_error_message, FileDownloadError, FileDownloadProgress, FileDownloadRequest,
    FileDownloadResult,
};

#[allow(unused_imports)]
pub(crate) use finish::{hash_file_md5_hex, HashFileError};
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use paths::clear_download_root;
#[allow(unused_imports)]
pub(crate) use paths::{
    download_root, set_download_root, validate_download_destination, validate_download_directory,
};
#[allow(unused_imports)]
pub(crate) use resume::part_path_for;

// `#[tauri::command]` generates wrapper/name macros in `commands`; re-export
// them here so `generate_handler![file_download::<command>]` resolves the path.
pub(crate) use commands::{
    __cmd__cancel_file_download, __cmd__ensure_download_directory,
    __cmd__file_download_free_space, __cmd__pause_file_download, __cmd__resume_file_download,
    __cmd__start_file_download, __tauri_command_name_cancel_file_download,
    __tauri_command_name_ensure_download_directory, __tauri_command_name_file_download_free_space,
    __tauri_command_name_pause_file_download, __tauri_command_name_resume_file_download,
    __tauri_command_name_start_file_download,
};
