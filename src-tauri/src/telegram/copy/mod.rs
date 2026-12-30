//! On-device Telegram -> Google Drive streaming copy.
//!
//! Telegram has no server-side copy into Drive, so the app reads the track
//! through the existing transfer scheduler (P2 bulk requests, sparse cache,
//! flood/premium waits, appConfig queue limits) and feeds a Drive resumable
//! upload session through the existing `file_upload` engine.
//!
//! Pipeline:
//!
//! ```text
//! Drive engine (file_upload::upload_with_source)
//!   chunk 0 (8 MiB) -> TelegramChunkSource -> TransferService::next_bulk_slice_wait
//!                       -> sparse cache (128 KiB chunks, reused if present)
//!                       -> scheduler P2/Bulk -> upload.getFile
//!   chunk 0 PUT <session>  (only chunk 0 + one read-ahead are ever in memory)
//!   ...
//!   final file resource -> verify size + md5Checksum against md5(Telegram bytes)
//! ```
//!
//! Bounded memory/disk: the Drive engine arms at most two upload chunks
//! (`COPY_CHUNK_SIZE`, 8 MiB by default) and this module only requests the
//! sparse chunks of the slice the engine is asking for. The Telegram side has
//! no separate temp file: the persistent sparse cache is the backing store, so
//! a second pass (md5, conflict check) reuses cached chunks without fetching
//! them again.
//!
//! Session persistence: the resumable session URI is a write credential, so it
//! is stored under `<app_data>/telegram/copy_sessions/sessions.json` (owner-only
//! ACL via `telegram::storage::atomic_write`) keyed per account + track +
//! Drive destination/target, and pruned after 7 days (Drive's session expiry).
//! Nothing here logs the URI or the bearer token.

mod commands;
mod conflict;
mod manifest_source;
mod run;
mod session;
mod source;
mod types;

// The glob re-export keeps the `#[tauri::command]` helper macros reachable at
// `telegram::copy::*`, matching the path `generate_handler!` uses.
pub use commands::*;
#[allow(unused_imports)]
pub use conflict::{find_file_conflict, is_identical_file, next_keep_both_file_name};
#[allow(unused_imports)]
pub use run::{
    run_copy_with_tuning, run_copy_with_tunings, run_manifest_copy_with_tuning,
    run_manifest_copy_with_tunings,
};
#[allow(unused_imports)]
pub use session::{CopySessionKey, CopySessionStore, PersistedCopySession};
#[allow(unused_imports)]
pub use source::{inspect_copy_with, inspect_manifest_copy_with};
#[allow(unused_imports)]
pub use types::{
    TelegramCopyConflictAction, TelegramCopyConflictCandidate, TelegramCopyConflictInfo,
    TelegramCopyError, TelegramCopyErrorDto, TelegramCopyInspectRequest, TelegramCopyOutcome,
    TelegramCopyRequest, CopyTuning, COPY_CHUNK_SIZE, COPY_RAM_THRESHOLD_BYTES,
    COPY_SESSION_DIR_NAME, COPY_SESSION_TTL_MS,
};

#[cfg(test)]
use conflict::{needs_identical_hash, parse_rfc3339_ms};
// Names copy_tests.rs imported through `use super::*` when this was one file.
#[cfg(test)]
#[allow(unused_imports)]
use super::transfer::{ClockFn, TransferService};
#[cfg(test)]
#[allow(unused_imports)]
use crate::file_upload::{signal_upload, DriveChildEntry, UploadAction, UploadProgress};

#[cfg(test)]
mod tests;
