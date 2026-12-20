use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use crate::audio_editor::decode::DecodedChunk;
use crate::audio_editor::engine::ChunkProvider;
use crate::audio_editor::pcm_cache::{
    DiskCache, PcmMemoryCache, DEFAULT_PCM_DISK_BUDGET_BYTES, DEFAULT_PCM_MEMORY_BUDGET_BYTES,
    DEFAULT_PEAKS_DISK_BUDGET_BYTES, DEFAULT_SEEK_DISK_BUDGET_BYTES,
};
use crate::audio_editor::source::{SourceCache, DEFAULT_SOURCE_DISK_BUDGET_BYTES};
use crate::audio_editor::workspace_cache::{
    WorkspaceFileCache, DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES,
};
use crate::audio_editor::workspace_retention::{
    now_unix_ms, DEFAULT_WORKSPACE_RETENTION_SECONDS,
};

use super::types::{AudioEditorCore, WorkspaceRetentionState, WORKSPACE_INSTANCE_SEQ};

impl AudioEditorCore {
    pub fn new(root: PathBuf, cache_dir: PathBuf) -> Self {
        Self::with_budgets(
            root,
            cache_dir,
            DEFAULT_SOURCE_DISK_BUDGET_BYTES,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
        )
    }

    pub fn with_budgets(
        root: PathBuf,
        cache_dir: PathBuf,
        source_budget: u64,
        pcm_ram_budget: usize,
        pcm_disk_budget: u64,
        peaks_disk_budget: u64,
        seek_disk_budget: u64,
    ) -> Self {
        Self::with_budgets_and_workspace(
            root,
            cache_dir,
            source_budget,
            pcm_ram_budget,
            pcm_disk_budget,
            peaks_disk_budget,
            seek_disk_budget,
            DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES,
        )
    }

    #[allow(clippy::too_many_arguments)] // mirrors the repo's existing builder pattern; 8 budget fields are kept flat
    pub(super) fn with_budgets_and_workspace(
        root: PathBuf,
        cache_dir: PathBuf,
        source_budget: u64,
        pcm_ram_budget: usize,
        pcm_disk_budget: u64,
        peaks_disk_budget: u64,
        seek_disk_budget: u64,
        workspace_ram_budget: u64,
    ) -> Self {
        let workspace_temp_root = cache_dir.join("workspace_files");
        let owner_instance = format!(
            "pid-{}-{}-{}",
            std::process::id(),
            now_unix_ms(),
            WORKSPACE_INSTANCE_SEQ.fetch_add(1, Ordering::Relaxed)
        );
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(5))
            .build()
            .unwrap_or_else(|err| {
                log::warn!(
                    "[audio_editor] failed to build HTTP client with redirects, using default: {}",
                    err.is_timeout()
                );
                reqwest::Client::new()
            });
        let core = Self {
            source_cache: SourceCache::new(root, source_budget),
            registry: Mutex::new(HashMap::new()),
            open: Mutex::new(HashMap::new()),
            owners: Mutex::new(HashMap::new()),
            source_refs: Mutex::new(HashMap::new()),
            sync_lock: Mutex::new(()),
            pcm_mem: Mutex::new(PcmMemoryCache::new(pcm_ram_budget)),
            disk: DiskCache::with_budgets(
                cache_dir,
                pcm_disk_budget,
                peaks_disk_budget,
                seek_disk_budget,
            ),
            workspace_files: WorkspaceFileCache::new(
                workspace_temp_root.clone(),
                workspace_ram_budget,
            ),
            workspace_temp_root,
            workspace_retention: Mutex::new(WorkspaceRetentionState {
                active: None,
                retention_seconds: Some(DEFAULT_WORKSPACE_RETENTION_SECONDS),
            }),
            owner_instance,
            inflight: Mutex::new(HashMap::new()),
            client,
        };
        // Reclaim expired orphan workspaces from killed/slept previous runs.
        if let Err(err) = core.sweep_expired_workspaces() {
            log::warn!(
                "[audio_editor] startup workspace sweep failed (code={}, message={})",
                err.code,
                err.message
            );
        }
        core
    }
}

pub(super) struct CoreProvider {
    pub(super) core: Arc<AudioEditorCore>,
}

impl ChunkProvider for CoreProvider {
    fn chunk(&self, source_id: &str, chunk_index: u64) -> Option<Arc<DecodedChunk>> {
        self.core.decode_chunk(source_id, chunk_index)
    }

    fn sync_owner_pins(&self, owner: &str, keys: &[(String, u64)]) {
        if let Err(err) = self.core.sync_owner_pins(owner, keys) {
            log::warn!("[audio_editor] sync_owner_pins failed: {}", err.code);
        }
    }

    fn release_owner(&self, owner: &str) {
        self.core.release_owner(owner);
    }
}
