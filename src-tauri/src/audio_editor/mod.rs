//! Audio editor backend: Drive Range transfer store, Symphonia decode/seek,
//! PCM caches, binary peaks and the three-thread playback engine.

pub mod channels;
pub mod decode;
pub mod engine;
pub mod export;
pub mod pcm_cache;
pub mod project_store;
pub mod source;
pub mod workspace_cache;
pub mod workspace_retention;

mod commands;
mod core;
mod core_decode;
mod core_peaks;
mod core_sources;
mod core_workspace;
mod state;
mod types;

pub use commands::*;
pub use state::AudioEditorState;
pub use types::{
    AudioEditorCore, DeviceInfo, OpenSource, OpenSourceResult, PeaksProgress, PeaksRangeResult,
    PcmWindowResult, SourceRefCount, SyncSourceRefsResult, WorkspaceLifecycleResult,
    WorkspaceRetentionResult, WorkspaceSweepResult,
};

/// Unused helper kept private: ensures peaks header size matches TS constant.
const _: () = assert!(crate::audio_editor::pcm_cache::PEAKS_HEADER_BYTES == 20);

#[cfg(test)]
mod tests;
