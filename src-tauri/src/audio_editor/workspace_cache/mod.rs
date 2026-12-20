//! Two-tier workspace file cache for the audio editor.
//!
//! Editing a loaded workspace file must not stream from Drive: the whole file
//! lives either in RAM (`Vec<u8>`) or in one contiguous temp file. The total
//! RAM held by workspace files is capped at `DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES`
//! (700 MiB); when it is exceeded the least-recently-used RAM entries are
//! spilled to temp files and stay readable transparently.

mod cache;
mod entries;
mod file;
mod lease;

#[cfg(test)]
mod tests;

pub use cache::WorkspaceFileCache;
pub use file::{WorkspaceFile, WorkspaceReader};
pub use lease::{
    sanitize_workspace_id, workspace_dir_for_root, WorkspaceTier,
    DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES, DEFAULT_WORKSPACE_ID,
};
