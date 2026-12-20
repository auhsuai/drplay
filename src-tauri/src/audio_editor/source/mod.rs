//! Local chunked file store for the audio editor.
//!
//! Drive media (`files.get?alt=media`) is fetched in 4-8 MB Range chunks at
//! absolute offsets into a sparse temp file. Every written chunk is recorded
//! in a sidecar bitmap written atomically (tmp + rename) so an interrupted
//! download resumes only the missing chunks.

mod cache;
mod download;
mod error;
mod types;

pub use cache::SourceCache;
pub use download::{
    download_chunk, file_md5, load_source, parse_content_range, retry_after_ms,
    verify_complete_source,
};
pub use error::AeError;
pub use types::{
    sanitize_file_id, sanitize_file_name, ChunkResult, PrepareResult, SourceMeta, SourceRecord,
    DEFAULT_CHUNK_SIZE, DEFAULT_SOURCE_DISK_BUDGET_BYTES, MAX_CHUNK_SIZE, MIN_CHUNK_SIZE,
};

#[cfg(test)]
mod tests;
