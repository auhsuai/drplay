//! Resumable single-file upload to Google Drive.
//!
//! P1 is the engine (transport + control + progress); P2 is [`commands`], the
//! Tauri boundary that starts a worker, forwards progress over a `Channel`,
//! addresses it by id (pause / resume / cancel) and widens the fs read scope for
//! the picked path. `lib.rs` registers exactly those five commands and holds no
//! upload logic of its own.
//!
//! ## Pipeline
//!
//! ```text
//! upload_file (transport-injected core, testable without the network)
//!     |
//!   POST /upload/drive/v3/files?uploadType=resumable&fields=...  -> session URI
//!     |
//!   PUT <session>   Content-Range: bytes <start>-<end>/<total>   -> 308 | 200
//!     |                (chunk N+1 is read off disk while this runs)
//!     |
//!   PUT <session>   Content-Range: bytes */<total> (status query) -> 200
//! ```
//!
//! Rules that must not be reordered or weakened:
//!
//! * The file is never read whole into memory: at most two chunks
//!   ([`MAX_CHUNK_SIZE`], 32 MiB) are alive at a time — the one on the wire and
//!   the one being read ahead (P3). The chunk size is a *request parameter* (a
//!   Settings value), not a constant — see [`normalize_chunk_size`].
//! * A `308` answer carries the server's real offset in `Range`. The engine
//!   seeks there before the next chunk and never assumes the server accepted
//!   everything it was sent: assuming that is the classic silent-corruption bug
//!   (bytes get skipped or replayed). A buffer read ahead for the abandoned
//!   offset is thrown away, never sent.
//! * A session the frontend persisted is handed back as
//!   [`UploadRequest::resume_session_uri`](types::UploadRequest) (P5a). The
//!   engine asks that session how far it got *before* sending anything,
//!   continues from the offset it reports, and never replaces it with a fresh
//!   one: an expired session surfaces as [`UploadError::SessionExpired`] so the
//!   caller decides, instead of a second copy of the file appearing on Drive.
//!   Every session — created or resumed — is announced with
//!   [`UploadProgress::Session`] so the UI can persist the URI.
//! * `404`/`410` on the session means the session expired (Google drops a
//!   resumable session after a week); the only correct recovery is a fresh
//!   session from byte 0, which is what the file-level attempt loop does.
//! * Retries cover only 429 / 5xx / network / a stalled transfer, with
//!   exponential backoff + jitter and `Retry-After` honoured. A 401 refreshes
//!   the token once (when a [`UploadTokenSource`] is wired up); any other 4xx
//!   (403 permission, 409 overlapping chunk) is terminal — retrying it can only
//!   repeat the same answer.
//! * Idempotency (P6): the engine mints a Drive file id with `files.generateIds`
//!   before the session exists and puts it in the creation metadata, so a retry
//!   after a lost answer addresses the *same* file. A creation answered `409`
//!   is then a success: the engine reads that file back, checks it holds every
//!   byte, and returns it without sending one. A transport that cannot mint ids
//!   keeps the pre-P6 behaviour (an upload that is not retry-safe), and the id
//!   travels to the UI on [`UploadProgress::Session`] so a restart reuses it.
//! * Pause is a *level*: the worker stops before the next chunk, keeps the
//!   session URI and the offset, so resume continues exactly where it left off.
//!   Cancel stops immediately and deletes nothing on Drive (an unfinished
//!   resumable session is garbage-collected by Google).
//! * Nothing logs or displays the access token: [`UploadError`] carries only
//!   redacted, one-line server detail.
//!
//! Read-ahead (P3) is in: [`reader::ChunkSource`] hands the engine a buffer that
//! is being filled while the previous chunk is on the wire, and the engine arms
//! the *next* one before it awaits the network. Deliberately still out of
//! scope: multipart upload for files <= [`UPLOAD_CUTOFF`] (one round-trip
//! instead of two), which would be a second request shape rather than a
//! reordering of this one.
//!
//! ## Layout
//!
//! | module | responsibility |
//! |---|---|
//! | `constants` | every tunable number, in one place |
//! | `types` | wire types, the error enum, its slugs |
//! | `chunk` | chunk-size normalisation, `308` offset arithmetic |
//! | `control` | pause / cancel registry, the waiting loops |
//! | `transport` | the network boundary and its HTTP implementation |
//! | `retry` | backoff and [`UploadTuning`] |
//! | `progress` | throttling and the speed estimate |
//! | `reader` | reading chunks off disk, one chunk ahead |
//! | `resume` | resolving a persisted session before the first chunk (P5a) |
//! | `idempotency` | the pre-generated file id that stops a retry duplicating (P6) |
//! | `engine` | the upload loop itself |
//! | `redact` | making a server error body safe to quote |
//! | `tree` | scanning a picked folder, the first step of a folder upload (P12a) |

mod chunk;
mod constants;
mod control;
mod engine;
mod idempotency;
mod progress;
mod reader;
mod redact;
mod resume;
mod retry;
mod transport;
mod tree;
mod types;

pub mod commands;

#[cfg(test)]
pub(crate) mod tests;

pub(crate) use constants::SESSION_DELETE_TIMEOUT;
pub(crate) use engine::upload_with_source;
pub(crate) use reader::{ChunkPrefetch, ChunkSource};

pub use chunk::normalize_chunk_size;
pub use constants::{
    DEFAULT_CHUNK_SIZE, MAX_CHUNK_SIZE, MAX_FILE_BYTES, MIN_CHUNK_SIZE, UPLOAD_CUTOFF,
};
pub use control::{release, signal_upload, try_register, UploadAction, UploadControl};
pub use engine::{upload_file, upload_file_with_tuning};
pub use retry::{upload_backoff_delay_ms, UploadTuning};
pub use transport::{
    parse_range_next_offset, HttpUploadTransport, UploadTokenSource, UploadTransport,
};
pub use tree::{TreeLimits, UploadTree, UploadTreeFile};
pub use types::{
    upload_error_message, ByteRange, ChunkOutcome, DriveChildEntry, InitiateOutcome, UploadError,
    UploadProgress, UploadRequest, UploadResult,
};
