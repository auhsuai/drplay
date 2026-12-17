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

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::audio_editor::decode::{
    decode_one_second_chunk_from_workspace, open_source_details_from_workspace, DecodedChunk,
    SeekAnchor, SourceFormatInfo, PEAK_BASE_FRAMES,
};
use crate::audio_editor::engine::{
    default_device_info, start_engine, ChunkProvider, EngineConfig, EngineHandle, EngineState,
    EngineTrack,
};
use crate::audio_editor::pcm_cache::{
    decode_peaks_header, DiskCache, PcmMemoryCache, PeaksStore,
    DEFAULT_PCM_DISK_BUDGET_BYTES, DEFAULT_PCM_MEMORY_BUDGET_BYTES,
    DEFAULT_PEAKS_DISK_BUDGET_BYTES, DEFAULT_SEEK_DISK_BUDGET_BYTES, PEAKS_HEADER_BYTES,
};
use crate::audio_editor::source::{
    download_chunk as transfer_download_chunk, sanitize_file_id, AeError, ChunkResult,
    PrepareResult, SourceCache, SourceMeta, SourceRecord, DEFAULT_CHUNK_SIZE,
    DEFAULT_SOURCE_DISK_BUDGET_BYTES,
};
use crate::audio_editor::workspace_cache::{
    workspace_dir_for_root, WorkspaceFileCache, DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES,
    DEFAULT_WORKSPACE_ID,
};
use crate::audio_editor::workspace_retention::{
    compute_deadline_ms, load_manifest, manifest_is_expired, normalize_retention_seconds,
    now_unix_ms, save_manifest, WorkspaceManifest, WorkspaceSourceMeta,
    DEFAULT_WORKSPACE_RETENTION_SECONDS, MAX_WORKSPACE_RETENTION_SECONDS,
    WORKSPACE_MANIFEST_VERSION,
};

const DRIVE_BASE_URL: &str = "https://www.googleapis.com";
const PCM_WINDOW_MAX_FRAMES: u64 = 300_000;
const SYNC_PEAK_DECODE_MAX_CHUNKS: usize = 6;

#[derive(Debug, Serialize, Deserialize)]
struct SeekCacheEntry {
    info: SourceFormatInfo,
    anchors: Vec<SeekAnchor>,
}

pub struct OpenSource {
    pub source_id: String,
    pub meta: SourceMeta,
    pub info: SourceFormatInfo,
    pub anchors: Vec<SeekAnchor>,
    pub record: Arc<Mutex<SourceRecord>>,
    pub peaks: Mutex<PeaksStore>,
    pub peaks_cached: bool,
    peaks_pinned: AtomicBool,
}

impl OpenSource {
    pub fn record_snapshot(&self) -> Result<SourceRecord, AeError> {
        self.record
            .lock()
            .map(|g| g.clone())
            .map_err(|_| AeError::new("lock", "source record lock poisoned"))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSourceResult {
    pub source_id: String,
    pub format: String,
    pub channels: u32,
    pub sample_rate: u32,
    pub bit_depth: Option<u32>,
    pub duration_frames: u64,
    pub size_bytes: u64,
    pub md5: String,
    pub seek_anchors: u32,
    pub peaks_cached: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeaksRangeResult {
    pub sample_rate: u32,
    pub level_frames: u32,
    pub start_frame: u64,
    pub data_base64: String,
    pub ready: Vec<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeaksProgress {
    pub ready_buckets: usize,
    pub total_buckets: usize,
    pub fully_ready: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcmWindowResult {
    pub sample_rate: u32,
    pub channels: u32,
    pub start_frame: u64,
    pub frames: usize,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub sample_rate: u32,
    pub channels: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRefCount {
    pub source_id: String,
    pub count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSourceRefsResult {
    /// Sources still referenced by clips but not prepared/opened on the
    /// backend (e.g. undo after the last clip was removed). The UI re-loads
    /// these from Drive.
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLifecycleResult {
    pub workspace_id: Option<String>,
    pub active: bool,
    pub retention_seconds: Option<u64>,
    pub left_at_ms: Option<u64>,
    pub deadline_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRetentionResult {
    pub retention_seconds: Option<u64>,
    pub expired: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSweepResult {
    pub expired: Vec<String>,
}

struct ActiveWorkspaceState {
    id: String,
    dir: PathBuf,
    entered_at_ms: u64,
    sources: HashMap<String, SourceMeta>,
}

struct WorkspaceRetentionState {
    active: Option<ActiveWorkspaceState>,
    /// None = Never; default 5 minutes.
    retention_seconds: Option<u64>,
}

static WORKSPACE_INSTANCE_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct AudioEditorCore {
    source_cache: SourceCache,
    registry: Mutex<HashMap<String, Arc<Mutex<SourceRecord>>>>,
    open: Mutex<HashMap<String, Arc<OpenSource>>>,
    owners: Mutex<HashMap<String, HashSet<String>>>,
    /// Current clip reference count per source id (synced from the EDL).
    source_refs: Mutex<HashMap<String, u32>>,
    /// Serializes replay of out-of-order EDL sync commands.
    sync_lock: Mutex<()>,
    pcm_mem: Mutex<PcmMemoryCache>,
    disk: DiskCache,
    /// Two-tier RAM/temp cache holding whole workspace files (encoded source
    /// bytes), capped at 700 MiB RAM with LRU spill to contiguous temp files.
    workspace_files: WorkspaceFileCache,
    workspace_temp_root: PathBuf,
    workspace_retention: Mutex<WorkspaceRetentionState>,
    owner_instance: String,
    inflight: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    client: reqwest::Client,
}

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

    fn with_budgets_and_workspace(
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

    fn workspace_key(meta: &SourceMeta) -> String {
        SourceCache::entry_key(meta)
    }

    fn remove_workspace_prefix(&self, source_id: &str) {
        let prefix = format!("{}/", sanitize_file_id(source_id));
        if let Err(err) = self.workspace_files.remove_prefix(&prefix) {
            log::warn!(
                "[audio_editor] workspace prefix cleanup failed (source={}, code={}, message={})",
                source_id,
                err.code,
                err.message
            );
        }
    }

    pub fn workspace_dir_for(&self, workspace_id: &str) -> PathBuf {
        workspace_dir_for_root(&self.workspace_temp_root, workspace_id)
    }

    pub fn active_workspace_id(&self) -> Option<String> {
        self.workspace_retention
            .lock()
            .ok()
            .and_then(|state| state.active.as_ref().map(|active| active.id.clone()))
    }

    fn build_active_manifest(
        &self,
        active: &ActiveWorkspaceState,
        retention_seconds: Option<u64>,
        now_ms: u64,
    ) -> WorkspaceManifest {
        let mut sources: Vec<WorkspaceSourceMeta> = active
            .sources
            .values()
            .map(WorkspaceSourceMeta::from_meta)
            .collect();
        sources.sort_by(|a, b| a.file_id.cmp(&b.file_id));
        WorkspaceManifest {
            version: WORKSPACE_MANIFEST_VERSION,
            workspace_id: active.id.clone(),
            owner_pid: std::process::id(),
            owner_instance: self.owner_instance.clone(),
            active: true,
            retention_seconds,
            entered_at_ms: active.entered_at_ms,
            left_at_ms: None,
            deadline_ms: None,
            last_active_at_ms: now_ms,
            sources,
        }
    }

    fn leave_active_locked(
        &self,
        state: &mut WorkspaceRetentionState,
        now_ms: u64,
    ) -> Result<Option<WorkspaceLifecycleResult>, AeError> {
        let Some(active) = state.active.take() else {
            return Ok(None);
        };
        let retention = state.retention_seconds;
        let mut sources: Vec<WorkspaceSourceMeta> = active
            .sources
            .values()
            .map(WorkspaceSourceMeta::from_meta)
            .collect();
        sources.sort_by(|a, b| a.file_id.cmp(&b.file_id));
        let manifest = WorkspaceManifest {
            version: WORKSPACE_MANIFEST_VERSION,
            workspace_id: active.id.clone(),
            owner_pid: std::process::id(),
            owner_instance: self.owner_instance.clone(),
            active: false,
            retention_seconds: retention,
            entered_at_ms: active.entered_at_ms,
            left_at_ms: Some(now_ms),
            deadline_ms: compute_deadline_ms(now_ms, retention),
            last_active_at_ms: now_ms,
            sources,
        };
        if let Err(err) = save_manifest(&active.dir, &manifest) {
            // Keep the workspace active in memory if its leave metadata failed.
            state.active = Some(active);
            return Err(err);
        }
        self.workspace_files.set_workspace(DEFAULT_WORKSPACE_ID);
        Ok(Some(WorkspaceLifecycleResult {
            workspace_id: Some(active.id),
            active: false,
            retention_seconds: retention,
            left_at_ms: Some(now_ms),
            deadline_ms: manifest.deadline_ms,
        }))
    }

    fn cleanup_expired_source(&self, meta: &SourceMeta) {
        self.release_owner_pins_for_source(&meta.file_id);
        if let Ok(mut mem) = self.pcm_mem.lock() {
            mem.remove_prefix(&format!("{}:", meta.file_id));
        }
        self.disk.remove_source_pcm_and_seek(&meta.file_id);
        self.source_cache.discard(meta);
        if let Err(err) = self.workspace_files.remove(&Self::workspace_key(meta)) {
            log::warn!(
                "[audio_editor] expired workspace entry cleanup failed (source={}, code={}, message={})",
                meta.file_id,
                err.code,
                err.message
            );
        }
        let open = self
            .open
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&meta.file_id));
        if let Some(open) = open {
            open.peaks_pinned.store(false, Ordering::Release);
        }
        if let Ok(mut reg) = self.registry.lock() {
            reg.remove(&meta.file_id);
        }
        if let Ok(mut refs) = self.source_refs.lock() {
            refs.remove(&meta.file_id);
        }
    }

    fn expire_workspace_manifest(
        &self,
        manifest: &WorkspaceManifest,
        dir: &std::path::Path,
        active: Option<&ActiveWorkspaceState>,
    ) -> Result<(), AeError> {
        let protected: HashSet<String> = active
            .map(|workspace| workspace.sources.keys().cloned().collect())
            .unwrap_or_default();
        for source in &manifest.sources {
            if protected.contains(&source.file_id) {
                continue;
            }
            self.cleanup_expired_source(&source.to_meta());
        }
        if let Err(err) = self.workspace_files.remove_workspace(&manifest.workspace_id) {
            log::warn!(
                "[audio_editor] expired workspace cache cleanup failed (workspace={}, code={}, message={})",
                manifest.workspace_id,
                err.code,
                err.message
            );
        }
        let _ = self.workspace_files.delete_dir_or_defer(dir);
        Ok(())
    }

    fn recompute_inactive_manifests(
        &self,
        now_ms: u64,
        retention_seconds: Option<u64>,
        active_id: Option<&str>,
    ) -> Result<(), AeError> {
        let workspaces_root = self.workspace_temp_root.join("workspaces");
        let read_dir = match std::fs::read_dir(&workspaces_root) {
            Ok(read_dir) => read_dir,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                return Err(AeError::new(
                    "workspace_sweep",
                    format!(
                        "scan workspace temp dir {}: {err}",
                        workspaces_root.display()
                    ),
                ))
            }
        };
        let mut first_err: Option<AeError> = None;
        for entry in read_dir.flatten() {
            let dir = entry.path();
            if !dir.is_dir() || self.workspace_files.is_dir_pending(&dir) {
                continue;
            }
            let mut manifest = match load_manifest(&dir) {
                Ok(Some(manifest)) => manifest,
                Ok(None) => continue,
                Err(err) => {
                    log::warn!(
                        "[audio_editor] workspace manifest read failed (dir={}, code={}, message={})",
                        dir.display(),
                        err.code,
                        err.message
                    );
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                    continue;
                }
            };
            if active_id == Some(manifest.workspace_id.as_str()) {
                continue;
            }
            let left_at = if manifest.active {
                manifest.last_active_at_ms
            } else {
                manifest.left_at_ms.unwrap_or(manifest.last_active_at_ms)
            };
            manifest.active = false;
            manifest.left_at_ms = Some(left_at);
            manifest.retention_seconds = retention_seconds;
            manifest.deadline_ms = compute_deadline_ms(left_at, retention_seconds);
            manifest.last_active_at_ms = manifest.last_active_at_ms.max(now_ms.min(left_at));
            if let Err(err) = save_manifest(&dir, &manifest) {
                log::warn!(
                    "[audio_editor] workspace manifest recompute failed (dir={}, code={}, message={})",
                    dir.display(),
                    err.code,
                    err.message
                );
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
        first_err.map_or(Ok(()), Err)
    }

    fn dir_older_than_ms(dir: &std::path::Path, now_ms: u64, age_ms: u64) -> bool {
        let Ok(metadata) = std::fs::metadata(dir) else {
            return false;
        };
        let Ok(modified) = metadata.modified() else {
            return false;
        };
        let modified_ms = modified
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        now_ms.saturating_sub(modified_ms) > age_ms
    }

    /// Mark a workspace active and cancel any pending expiry for it. Switching
    /// from another active workspace leaves the old one with its TTL.
    pub fn enter_workspace(
        &self,
        workspace_id: &str,
        retention_seconds: Option<u64>,
    ) -> Result<WorkspaceLifecycleResult, AeError> {
        let id = workspace_id.trim();
        if id.is_empty() {
            return Err(AeError::new(
                "workspace_invalid_id",
                "workspace id is empty",
            ));
        }
        let retention = retention_seconds.map(normalize_retention_seconds);
        let now = now_unix_ms();
        let mut state = self
            .workspace_retention
            .lock()
            .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
        if let Some(active) = state.active.as_ref() {
            if active.id != id {
                self.leave_active_locked(&mut state, now)?;
            }
        }
        state.retention_seconds = retention;
        let dir = self.workspace_dir_for(id);
        let existing = match load_manifest(&dir) {
            Ok(manifest) => manifest,
            Err(err) => {
                log::warn!(
                    "[audio_editor] workspace manifest read failed on enter (workspace={}, code={}, message={})",
                    id,
                    err.code,
                    err.message
                );
                None
            }
        };
        let mut sources: HashMap<String, SourceMeta> = HashMap::new();
        let mut entered_at = now;
        if let Some(manifest) = existing {
            if !manifest.active && manifest_is_expired(&manifest, now) {
                let _ = self.expire_workspace_manifest(&manifest, &dir, None);
            } else {
                entered_at = manifest.entered_at_ms;
                for source in &manifest.sources {
                    sources.insert(source.file_id.clone(), source.to_meta());
                }
            }
        } else if dir.exists() {
            // Orphan dir from a crash without metadata: start clean.
            let _ = self.workspace_files.delete_dir_or_defer(&dir);
        }
        if let Err(err) = std::fs::create_dir_all(&dir) {
            return Err(AeError::new(
                "workspace_dir_create",
                format!("create workspace temp dir for {id} ({}): {err}", dir.display()),
            ));
        }
        // A previous active state with the same id is refreshed in place.
        if let Some(active) = state.active.as_mut() {
            if active.id == id {
                for (key, value) in &active.sources {
                    sources.entry(key.clone()).or_insert_with(|| value.clone());
                }
            }
        }
        let active = ActiveWorkspaceState {
            id: id.to_string(),
            dir: dir.clone(),
            entered_at_ms: entered_at,
            sources,
        };
        let manifest = self.build_active_manifest(&active, retention, now);
        save_manifest(&dir, &manifest)?;
        state.active = Some(active);
        self.workspace_files.set_workspace(id);
        Ok(WorkspaceLifecycleResult {
            workspace_id: Some(id.to_string()),
            active: true,
            retention_seconds: retention,
            left_at_ms: None,
            deadline_ms: None,
        })
    }

    /// Leave the active workspace, start its TTL from now, and persist the
    /// new retention setting for counting workspaces.
    pub fn leave_workspace(
        &self,
        retention_seconds: Option<u64>,
    ) -> Result<WorkspaceLifecycleResult, AeError> {
        let retention = retention_seconds.map(normalize_retention_seconds);
        let now = now_unix_ms();
        let result = {
            let mut state = self
                .workspace_retention
                .lock()
                .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
            state.retention_seconds = retention;
            self.leave_active_locked(&mut state, now)?
        };
        let active_id = self.active_workspace_id();
        if let Err(err) = self.recompute_inactive_manifests(now, retention, active_id.as_deref()) {
            log::warn!(
                "[audio_editor] workspace retention recompute failed (code={}, message={})",
                err.code,
                err.message
            );
        }
        let _ = self.sweep_expired_workspaces_at(now);
        match result {
            Some(result) => Ok(result),
            None => Ok(WorkspaceLifecycleResult {
                workspace_id: None,
                active: false,
                retention_seconds: retention,
                left_at_ms: None,
                deadline_ms: None,
            }),
        }
    }

    /// Leave using the currently stored retention setting (editor dispose).
    pub fn leave_active_workspace_with_setting(&self) -> Result<WorkspaceLifecycleResult, AeError> {
        let now = now_unix_ms();
        let mut state = self
            .workspace_retention
            .lock()
            .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
        match self.leave_active_locked(&mut state, now)? {
            Some(result) => Ok(result),
            None => Ok(WorkspaceLifecycleResult {
                workspace_id: None,
                active: false,
                retention_seconds: state.retention_seconds,
                left_at_ms: None,
                deadline_ms: None,
            }),
        }
    }

    /// Recompute deadlines from each workspace's leave timestamp when the
    /// setting changes; Never clears deadlines, active workspace is untouched.
    pub fn set_workspace_retention(
        &self,
        retention_seconds: Option<u64>,
    ) -> Result<WorkspaceRetentionResult, AeError> {
        let retention = retention_seconds.map(normalize_retention_seconds);
        let now = now_unix_ms();
        {
            let mut state = self
                .workspace_retention
                .lock()
                .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
            state.retention_seconds = retention;
            if let Some(active) = state.active.as_ref() {
                let manifest = self.build_active_manifest(active, retention, now);
                save_manifest(&active.dir, &manifest)?;
            }
        }
        let active_id = self.active_workspace_id();
        self.recompute_inactive_manifests(now, retention, active_id.as_deref())?;
        let sweep = self.sweep_expired_workspaces_at(now)?;
        Ok(WorkspaceRetentionResult {
            retention_seconds: retention,
            expired: sweep.expired,
        })
    }

    pub fn sweep_expired_workspaces(&self) -> Result<WorkspaceSweepResult, AeError> {
        self.sweep_expired_workspaces_at(now_unix_ms())
    }

    pub fn sweep_expired_workspaces_at(
        &self,
        now_ms: u64,
    ) -> Result<WorkspaceSweepResult, AeError> {
        self.workspace_files.retry_pending_deletes();
        let state = self
            .workspace_retention
            .lock()
            .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
        let active_id = state.active.as_ref().map(|active| active.id.clone());
        let mut expired = Vec::new();
        let workspaces_root = self.workspace_temp_root.join("workspaces");
        let read_dir = match std::fs::read_dir(&workspaces_root) {
            Ok(read_dir) => read_dir,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(WorkspaceSweepResult { expired })
            }
            Err(err) => {
                return Err(AeError::new(
                    "workspace_sweep",
                    format!(
                        "scan workspace temp dir {}: {err}",
                        workspaces_root.display()
                    ),
                ))
            }
        };
        for entry in read_dir.flatten() {
            let dir = entry.path();
            if !dir.is_dir() || self.workspace_files.is_dir_pending(&dir) {
                continue;
            }
            let mut manifest = match load_manifest(&dir) {
                Ok(Some(manifest)) => manifest,
                Ok(None) => {
                    if Self::dir_older_than_ms(
                        &dir,
                        now_ms,
                        MAX_WORKSPACE_RETENTION_SECONDS * 1000,
                    ) {
                        let _ = self.workspace_files.delete_dir_or_defer(&dir);
                        expired.push(
                            dir.file_name()
                                .map(|name| name.to_string_lossy().to_string())
                                .unwrap_or_default(),
                        );
                    }
                    continue;
                }
                Err(err) => {
                    log::warn!(
                        "[audio_editor] workspace manifest read failed during sweep (dir={}, code={}, message={})",
                        dir.display(),
                        err.code,
                        err.message
                    );
                    if Self::dir_older_than_ms(
                        &dir,
                        now_ms,
                        MAX_WORKSPACE_RETENTION_SECONDS * 1000,
                    ) {
                        let _ = self.workspace_files.delete_dir_or_defer(&dir);
                        expired.push(
                            dir.file_name()
                                .map(|name| name.to_string_lossy().to_string())
                                .unwrap_or_default(),
                        );
                    }
                    continue;
                }
            };
            if manifest.active && active_id.as_deref() == Some(manifest.workspace_id.as_str()) {
                continue;
            }
            if manifest.active {
                // Stale active manifest from a killed process: convert to an
                // inactive deadline based on its last active timestamp.
                manifest.active = false;
                manifest.left_at_ms = Some(manifest.last_active_at_ms);
                manifest.deadline_ms =
                    compute_deadline_ms(manifest.last_active_at_ms, manifest.retention_seconds);
                manifest.owner_pid = std::process::id();
                manifest.owner_instance = self.owner_instance.clone();
                if let Err(err) = save_manifest(&dir, &manifest) {
                    log::warn!(
                        "[audio_editor] stale workspace manifest reconcile failed (dir={}, code={}, message={})",
                        dir.display(),
                        err.code,
                        err.message
                    );
                }
            }
            if manifest.active || !manifest_is_expired(&manifest, now_ms) {
                continue;
            }
            if let Err(err) = self.expire_workspace_manifest(&manifest, &dir, state.active.as_ref())
            {
                log::warn!(
                    "[audio_editor] workspace expiry failed (workspace={}, code={}, message={})",
                    manifest.workspace_id,
                    err.code,
                    err.message
                );
                continue;
            }
            expired.push(manifest.workspace_id);
        }
        Ok(WorkspaceSweepResult { expired })
    }

    fn note_workspace_source(&self, meta: &SourceMeta) {
        let mut state = match self.workspace_retention.lock() {
            Ok(state) => state,
            Err(_) => {
                log::warn!("[audio_editor] workspace retention lock poisoned on source note");
                return;
            }
        };
        let retention = state.retention_seconds;
        let Some(active) = state.active.as_mut() else {
            return;
        };
        let changed = active
            .sources
            .get(&meta.file_id)
            .map(|existing| existing != meta)
            .unwrap_or(true);
        if !changed {
            return;
        }
        active.sources.insert(meta.file_id.clone(), meta.clone());
        let manifest = self.build_active_manifest(active, retention, now_unix_ms());
        if let Err(err) = save_manifest(&active.dir, &manifest) {
            log::warn!(
                "[audio_editor] workspace manifest source update failed (workspace={}, source={}, code={}, message={})",
                active.id,
                meta.file_id,
                err.code,
                err.message
            );
        }
    }

    pub fn prepare(&self, meta: &SourceMeta, chunk_size: Option<u64>) -> Result<PrepareResult, AeError> {
        let chunk_size = chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE);
        let record = self.source_cache.prepare(meta, chunk_size)?;
        // The UI syncs clip references as soon as an episode starts loading,
        // before the download/prepare round-trip finishes: apply that count so
        // files being downloaded cannot be LRU-evicted mid-load.
        let desired_refs = self
            .source_refs
            .lock()
            .ok()
            .and_then(|refs| refs.get(&meta.file_id).copied())
            .unwrap_or(0);
        if desired_refs > 0 {
            self.source_cache.set_ref_count(meta, desired_refs);
        }
        let result = PrepareResult {
            file_id: record.meta.file_id.clone(),
            path: record.path.to_string_lossy().to_string(),
            chunk_size: record.chunk_size,
            chunk_count: record.chunk_count,
            done_chunks: record.done.clone(),
            complete: record.done.len() as u32 == record.chunk_count,
        };
        let mut reg = self
            .registry
            .lock()
            .map_err(|_| AeError::new("lock", "registry lock poisoned"))?;
        let slot = reg
            .entry(meta.file_id.clone())
            .or_insert_with(|| Arc::new(Mutex::new(record.clone())));
        *slot
            .lock()
            .map_err(|_| AeError::new("lock", "record lock poisoned"))? = record;
        self.note_workspace_source(meta);
        Ok(result)
    }

    pub async fn download_chunk(
        &self,
        meta: &SourceMeta,
        chunk_size: Option<u64>,
        chunk_index: u32,
        access_token: &str,
    ) -> Result<ChunkResult, AeError> {
        self.download_chunk_with_base(
            meta,
            chunk_size,
            chunk_index,
            access_token,
            DRIVE_BASE_URL,
        )
        .await
    }

    pub async fn download_chunk_with_base(
        &self,
        meta: &SourceMeta,
        chunk_size: Option<u64>,
        chunk_index: u32,
        access_token: &str,
        base_url: &str,
    ) -> Result<ChunkResult, AeError> {
        let chunk_size = chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE);
        // Ensure the record exists in the registry before downloading.
        let _ = self.prepare(meta, Some(chunk_size))?;
        let result = transfer_download_chunk(
            &self.registry,
            meta,
            &self.source_cache,
            chunk_size,
            chunk_index,
            access_token,
            base_url,
            &self.client,
        )
        .await?;
        // Mirror the downloaded chunk into the workspace two-tier file cache
        // so open/edit/decode never has to re-fetch or re-prepare.
        self.sync_chunk_to_workspace(meta, chunk_index)?;
        // Keep the shared registry slot in sync with the chunker's writes.
        Ok(result)
    }

    fn sync_chunk_to_workspace(
        &self,
        meta: &SourceMeta,
        chunk_index: u32,
    ) -> Result<(), AeError> {
        use std::io::{Read, Seek, SeekFrom};
        let record = {
            let slot = {
                let reg = self
                    .registry
                    .lock()
                    .map_err(|_| AeError::new("lock", "registry lock poisoned"))?;
                reg.get(&meta.file_id).cloned().ok_or_else(|| {
                    AeError::new("invalid_source", "source record disappeared")
                })?
            };
            let record = slot
                .lock()
                .map_err(|_| AeError::new("lock", "record lock poisoned"))?
                .clone();
            record
        };
        if chunk_index >= record.chunk_count {
            return Err(AeError::new("invalid_chunk", "chunk index out of range"));
        }
        let start = u64::from(chunk_index) * record.chunk_size;
        let end = (start + record.chunk_size).min(record.meta.size_bytes);
        let len = (end - start) as usize;
        let key = Self::workspace_key(meta);
        self.workspace_files
            .ensure(&key, &meta.name, meta.size_bytes)?;
        let mut file = std::fs::File::open(&record.path).map_err(|err| {
            AeError::new(
                "workspace_source_read",
                format!("open source for workspace chunk: {err}"),
            )
        })?;
        file.seek(SeekFrom::Start(start)).map_err(|err| {
            AeError::new(
                "workspace_source_read",
                format!("seek source for workspace chunk: {err}"),
            )
        })?;
        let mut bytes = vec![0u8; len];
        file.read_exact(&mut bytes).map_err(|err| {
            AeError::new(
                "workspace_source_read",
                format!("read source chunk for workspace: {err}"),
            )
        })?;
        self.workspace_files.write_at(&key, start, &bytes)
    }

    fn pcm_key(source_id: &str, chunk_index: u64) -> String {
        format!("{source_id}:{chunk_index}")
    }

    fn parse_pcm_key(key: &str) -> Option<(&str, u64)> {
        let (source_id, chunk) = key.rsplit_once(':')?;
        Some((source_id, chunk.parse().ok()?))
    }

    fn pcm_disk_path_for(&self, source_id: &str, chunk_index: u64) -> Option<PathBuf> {
        let open = self.get_open(source_id)?;
        Some(
            self.disk
                .chunk_path(source_id, open.info.size_bytes, &open.info.md5, chunk_index),
        )
    }

    /// Sync one owner's pinned PCM chunks (playback clip, waveform view, ...).
    /// Chunks are decoded if needed and pinned in RAM + marked pinned on disk;
    /// chunks removed from the owner are unpinned (RAM freed at refcount 0).
    pub fn sync_owner_pins(
        &self,
        owner: &str,
        keys: &[(String, u64)],
    ) -> Result<(), AeError> {
        let new_set: HashSet<String> = keys
            .iter()
            .map(|(source, chunk)| Self::pcm_key(source, *chunk))
            .collect();
        let (added, removed) = {
            let mut owners = self
                .owners
                .lock()
                .map_err(|_| AeError::new("lock", "pin owners lock poisoned"))?;
            let old = owners.get(owner).cloned().unwrap_or_default();
            let added: Vec<String> = new_set.difference(&old).cloned().collect();
            let removed: Vec<String> = old.difference(&new_set).cloned().collect();
            if new_set.is_empty() {
                owners.remove(owner);
            } else {
                owners.insert(owner.to_string(), new_set);
            }
            (added, removed)
        };
        for key in removed {
            if let Some((source_id, chunk_index)) = Self::parse_pcm_key(&key) {
                if let Ok(mut mem) = self.pcm_mem.lock() {
                    mem.unpin(&key);
                }
                if let Some(path) = self.pcm_disk_path_for(source_id, chunk_index) {
                    self.disk.unpin_file(&path);
                }
            }
        }
        let mut failed: Vec<String> = Vec::new();
        for key in added {
            let Some((source_id, chunk_index)) = Self::parse_pcm_key(&key).map(|(s, c)| (s.to_string(), c)) else {
                continue;
            };
            // Decode/load into cache first; this may return None when the
            // chunk has not been downloaded yet.
            let _ = self.decode_chunk(&source_id, chunk_index);
            let pinned = self
                .pcm_mem
                .lock()
                .map(|mut mem| mem.pin(&key))
                .unwrap_or(false);
            if !pinned {
                // Keep it out of the owner set so the next block retries once
                // the chunk becomes available.
                failed.push(key);
                continue;
            }
            if let Some(path) = self.pcm_disk_path_for(&source_id, chunk_index) {
                if path.exists() {
                    self.disk.pin_file(&path);
                }
            }
        }
        if !failed.is_empty() {
            if let Ok(mut owners) = self.owners.lock() {
                if let Some(set) = owners.get_mut(owner) {
                    for key in failed {
                        set.remove(&key);
                    }
                    if set.is_empty() {
                        owners.remove(owner);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn release_owner(&self, owner: &str) {
        let removed = self
            .owners
            .lock()
            .ok()
            .and_then(|mut owners| owners.remove(owner));
        if let Some(keys) = removed {
            for key in keys {
                if let Some((source_id, chunk_index)) = Self::parse_pcm_key(&key) {
                    if let Ok(mut mem) = self.pcm_mem.lock() {
                        mem.unpin(&key);
                    }
                    if let Some(path) = self.pcm_disk_path_for(source_id, chunk_index) {
                        self.disk.unpin_file(&path);
                    }
                }
            }
        }
    }

    pub fn set_view_pins(&self, source_id: &str, chunks: &[u64]) -> Result<(), AeError> {
        let keys: Vec<(String, u64)> = chunks
            .iter()
            .map(|idx| (source_id.to_string(), *idx))
            .collect();
        self.sync_owner_pins(&format!("view:{source_id}"), &keys)
    }

    fn source_meta(&self, source_id: &str) -> Option<SourceMeta> {
        if let Some(open) = self.get_open(source_id) {
            return Some(open.meta.clone());
        }
        let slot = self
            .registry
            .lock()
            .ok()
            .and_then(|reg| reg.get(source_id).cloned())?;
        slot.lock().ok().map(|record| record.meta.clone())
    }

    /// Remove every pin owner referencing `source_id`, releasing PCM RAM/disk
    /// pins. Returns the removed PCM chunk keys.
    fn release_owner_pins_for_source(&self, source_id: &str) -> Vec<String> {
        let owners_to_release: Vec<(String, Vec<String>)> = self
            .owners
            .lock()
            .ok()
            .map(|mut owners| {
                let mut out = Vec::new();
                for (owner, keys) in owners.iter_mut() {
                    let prefix = format!("{source_id}:");
                    let matching: Vec<String> = keys
                        .iter()
                        .filter(|k| k.starts_with(&prefix))
                        .cloned()
                        .collect();
                    if !matching.is_empty() {
                        for key in &matching {
                            keys.remove(key);
                        }
                        out.push((owner.clone(), matching));
                    }
                }
                let empty: Vec<String> = owners
                    .iter()
                    .filter(|(_, keys)| keys.is_empty())
                    .map(|(owner, _)| owner.clone())
                    .collect();
                for owner in empty {
                    owners.remove(&owner);
                }
                out
            })
            .unwrap_or_default();
        let mut released = Vec::new();
        for (_owner, keys) in owners_to_release {
            for key in keys {
                if let Some((sid, chunk_index)) = Self::parse_pcm_key(&key) {
                    if let Ok(mut mem) = self.pcm_mem.lock() {
                        mem.unpin(&key);
                    }
                    if let Some(path) = self.pcm_disk_path_for(sid, chunk_index) {
                        self.disk.unpin_file(&path);
                    }
                    released.push(key);
                }
            }
        }
        released
    }

    /// Delete a source from runtime + all caches when its clip refcount hits 0
    /// (file/track removed from the project). Immediate, not periodic GC.
    fn delete_source_internal(&self, source_id: &str, meta: &SourceMeta) {
        self.release_owner_pins_for_source(source_id);
        if let Ok(mut mem) = self.pcm_mem.lock() {
            mem.remove_prefix(&format!("{source_id}:"));
        }
        self.disk.remove_source(source_id);
        self.source_cache.discard(meta);
        if let Err(err) = self.workspace_files.remove(&Self::workspace_key(meta)) {
            log::warn!(
                "[audio_editor] workspace file remove failed (source={}, code={}, message={})",
                source_id,
                err.code,
                err.message
            );
        }
        let open = self
            .open
            .lock()
            .ok()
            .and_then(|mut map| map.remove(source_id));
        if let Some(open) = open {
            open.peaks_pinned.store(false, Ordering::Release);
        }
        if let Ok(mut reg) = self.registry.lock() {
            reg.remove(source_id);
        }
    }

    /// Sync clip references per source from the EDL (split/join/trim/paste/
    /// delete/undo/redo/track removal). A source whose count drops to 0 is
    /// deleted from RAM and disk immediately; a source still referenced keeps
    /// its cache and pins. Returns sources that are referenced but not loaded.
    pub fn sync_source_refs(
        &self,
        refs: &[SourceRefCount],
    ) -> Result<SyncSourceRefsResult, AeError> {
        let _sync_guard = self
            .sync_lock
            .lock()
            .map_err(|_| AeError::new("lock", "source refs sync lock poisoned"))?;
        let mut desired: HashMap<String, u32> = HashMap::new();
        for item in refs {
            if item.source_id.trim().is_empty() || item.count == 0 {
                continue;
            }
            let slot = desired.entry(item.source_id.clone()).or_insert(0);
            *slot = slot.saturating_add(item.count);
        }
        let old = self
            .source_refs
            .lock()
            .map_err(|_| AeError::new("lock", "source refs lock poisoned"))?
            .clone();
        let mut missing = Vec::new();
        let mut all_ids: HashSet<String> = old.keys().cloned().collect();
        all_ids.extend(desired.keys().cloned());
        for source_id in all_ids {
            let old_count = old.get(&source_id).copied().unwrap_or(0);
            let new_count = desired.get(&source_id).copied().unwrap_or(0);
            if new_count == 0 {
                if old_count > 0 {
                    if let Some(meta) = self.source_meta(&source_id) {
                        self.delete_source_internal(&source_id, &meta);
                    } else {
                        self.release_owner_pins_for_source(&source_id);
                        if let Ok(mut mem) = self.pcm_mem.lock() {
                            mem.remove_prefix(&format!("{source_id}:"));
                        }
                        self.disk.remove_source(&source_id);
                        self.remove_workspace_prefix(&source_id);
                        if let Ok(mut open) = self.open.lock() {
                            open.remove(&source_id);
                        }
                        if let Ok(mut reg) = self.registry.lock() {
                            reg.remove(&source_id);
                        }
                    }
                }
                continue;
            }
            match self.source_meta(&source_id) {
                Some(meta) => {
                    if !self.source_cache.set_ref_count(&meta, new_count) {
                        missing.push(source_id);
                    }
                }
                None => missing.push(source_id),
            }
        }
        if let Ok(mut guard) = self.source_refs.lock() {
            *guard = desired;
        }
        missing.sort();
        Ok(SyncSourceRefsResult { missing })
    }

    /// Remove a source explicitly (file/track removed from the project): all
    /// owners/pins, PCM RAM/disk, peaks/seek disk caches and the downloaded
    /// source file are deleted immediately.
    pub fn release_source(&self, source_id: &str) {
        let _guard = self.sync_lock.lock().ok();
        if let Ok(mut refs) = self.source_refs.lock() {
            refs.remove(source_id);
        }
        let meta = self.open.lock().ok().and_then(|map| {
            map.get(source_id).map(|open| open.meta.clone())
        });
        let meta = meta.or_else(|| {
            self.registry
                .lock()
                .ok()
                .and_then(|reg| reg.get(source_id).cloned())
                .and_then(|slot| slot.lock().ok().map(|rec| rec.meta.clone()))
        });
        match meta {
            Some(meta) => self.delete_source_internal(source_id, &meta),
            None => {
                self.release_owner_pins_for_source(source_id);
                if let Ok(mut mem) = self.pcm_mem.lock() {
                    mem.remove_prefix(&format!("{source_id}:"));
                }
                self.disk.remove_source(source_id);
                self.remove_workspace_prefix(source_id);
                if let Ok(mut open) = self.open.lock() {
                    open.remove(source_id);
                }
                if let Ok(mut reg) = self.registry.lock() {
                    reg.remove(source_id);
                }
            }
        }
    }

    /// Full editor dispose/switch: stop pins and clear PCM RAM, delete source
    /// files and PCM/seek disk caches for the closed project; peaks stay on
    /// disk as an LRU cache within the approved peaks budget (9A.6).
    pub fn release_all(&self) {
        let _guard = self.sync_lock.lock().ok();
        let mut metas: HashMap<String, SourceMeta> = HashMap::new();
        if let Ok(open) = self.open.lock() {
            for (id, item) in open.iter() {
                metas.insert(id.clone(), item.meta.clone());
            }
        }
        if let Ok(reg) = self.registry.lock() {
            for (id, slot) in reg.iter() {
                if let Ok(record) = slot.lock() {
                    metas.entry(id.clone()).or_insert_with(|| record.meta.clone());
                }
            }
        }
        let ref_ids: Vec<String> = self
            .source_refs
            .lock()
            .map(|refs| refs.keys().cloned().collect())
            .unwrap_or_default();
        if let Ok(mut owners) = self.owners.lock() {
            owners.clear();
        }
        if let Ok(mut mem) = self.pcm_mem.lock() {
            mem.clear();
        }
        if let Ok(mut open) = self.open.lock() {
            open.clear();
        }
        if let Ok(mut reg) = self.registry.lock() {
            reg.clear();
        }
        if let Ok(mut refs) = self.source_refs.lock() {
            refs.clear();
        }
        for (id, meta) in &metas {
            self.disk.remove_source_pcm_and_seek(id);
            self.source_cache.discard(meta);
        }
        for id in ref_ids {
            if !metas.contains_key(&id) {
                self.disk.remove_source_pcm_and_seek(&id);
            }
        }
        self.source_cache.clear_refs();
        self.disk.clear_pins();
        self.workspace_files.clear();
        if let Ok(mut state) = self.workspace_retention.lock() {
            if let Some(active) = state.active.take() {
                let _ = self.workspace_files.delete_dir_or_defer(&active.dir);
            }
        }
        let workspaces_root = self.workspace_temp_root.join("workspaces");
        if let Ok(read_dir) = std::fs::read_dir(&workspaces_root) {
            for entry in read_dir.flatten() {
                let dir = entry.path();
                if dir.is_dir() {
                    let _ = std::fs::remove_dir_all(&dir);
                }
            }
        }
    }

    pub fn open_source(&self, source_id: &str) -> Result<OpenSourceResult, AeError> {
        let record_slot = {
            let reg = self
                .registry
                .lock()
                .map_err(|_| AeError::new("lock", "registry lock poisoned"))?;
            reg.get(source_id)
                .cloned()
                .ok_or_else(|| AeError::new("unknown_source", "source was not prepared"))?
        };
        let record = record_slot
            .lock()
            .map_err(|_| AeError::new("lock", "record lock poisoned"))?
            .clone();
        self.note_workspace_source(&record.meta);
        // Validate cached source (size + md5 when complete); mismatches are
        // discarded so stale/corrupt bytes are never opened.
        self.source_cache.validate_for_open(&record)?;
        // File version changed -> rebuild every derived cache under the new key.
        self.disk.purge_other_versions(
            source_id,
            record.meta.size_bytes,
            &record.meta.md5,
        );
        // Whole workspace file lives in the two-tier RAM/temp cache; loading it
        // here means later decode/edit/seek reads never touch Drive again.
        let ws_key = Self::workspace_key(&record.meta);
        if self.workspace_files.contains(&ws_key) {
            self.workspace_files.touch(&ws_key)?;
        } else {
            self.workspace_files.replace_from_file(
                &ws_key,
                &record.meta.name,
                &record.path,
                record.meta.size_bytes,
            )?;
        }
        let workspace_source = self.workspace_files.source(&ws_key)?;
        // Seek index cache (keyed by id/size/md5) in the budgeted disk cache.
        let cached = self
            .disk
            .read_seek(source_id, record.meta.size_bytes, &record.meta.md5)
            .and_then(|raw| serde_json::from_slice::<SeekCacheEntry>(&raw).ok())
            .filter(|entry| {
                entry.info.size_bytes == record.meta.size_bytes
                    && entry.info.md5 == record.meta.md5
                    && !entry.anchors.is_empty()
            });
        let (final_info, final_anchors) = match cached {
            Some(entry) => (entry.info, entry.anchors),
            None => {
                let (info, anchors) = open_source_details_from_workspace(
                    &workspace_source,
                    record.meta.size_bytes,
                    &record.meta.md5,
                )?;
                if let Ok(raw) = serde_json::to_vec(&SeekCacheEntry {
                    info: info.clone(),
                    anchors: anchors.clone(),
                }) {
                    let _ =
                        self.disk
                            .write_seek(source_id, info.size_bytes, &info.md5, &raw);
                }
                (info, anchors)
            }
        };
        let mut peaks = PeaksStore::new(
            final_info.sample_rate,
            final_info.channels as usize,
            final_info.duration_frames,
        );
        let mut peaks_cached = false;
        if let Some(bytes) = self
            .disk
            .read_peaks(source_id, final_info.size_bytes, &final_info.md5)
        {
            if decode_peaks_header(&bytes).is_some() && peaks.load_base_peaks(&bytes) {
                peaks_cached = true;
            } else {
                // Header/sample-rate/channel mismatch: stale key content must
                // not be used and must not stay on disk.
                let path = self
                    .disk
                    .peaks_path(source_id, final_info.size_bytes, &final_info.md5);
                self.disk.remove_entry(&path);
            }
        }
        let peaks_pinned = AtomicBool::new(false);
        if peaks_cached {
            let path =
                self.disk
                    .peaks_path(source_id, final_info.size_bytes, &final_info.md5);
            if self.disk.pin_file(&path) {
                peaks_pinned.store(true, Ordering::Release);
            }
        }
        let open = Arc::new(OpenSource {
            source_id: source_id.to_string(),
            meta: record.meta.clone(),
            info: final_info.clone(),
            anchors: final_anchors,
            record: record_slot,
            peaks: Mutex::new(peaks),
            peaks_cached,
            peaks_pinned,
        });
        {
            let mut map = self
                .open
                .lock()
                .map_err(|_| AeError::new("lock", "open source lock poisoned"))?;
            map.insert(source_id.to_string(), open);
        }
        Ok(OpenSourceResult {
            source_id: source_id.to_string(),
            format: final_info.format.clone(),
            channels: final_info.channels,
            sample_rate: final_info.sample_rate,
            bit_depth: final_info.bit_depth,
            duration_frames: final_info.duration_frames,
            size_bytes: final_info.size_bytes,
            md5: final_info.md5.clone(),
            seek_anchors: final_info.seek_anchors,
            peaks_cached,
        })
    }

    fn get_open(&self, source_id: &str) -> Option<Arc<OpenSource>> {
        self.open
            .lock()
            .ok()
            .and_then(|m| m.get(source_id).cloned())
    }

    fn chunk_ready(open: &OpenSource, chunk_index: u64) -> bool {
        let Ok(record) = open.record_snapshot() else {
            return false;
        };
        if record.done.len() as u32 == record.chunk_count {
            return true;
        }
        let has = |idx: u32| record.done.binary_search(&idx).is_ok();
        if record.chunk_count == 0 {
            return false;
        }
        if !has(0) {
            return false;
        }
        let format = open.info.format.as_str();
        if (format == "m4a" || format == "mp4") && !has(record.chunk_count - 1) {
            return false;
        }
        if open.anchors.is_empty() {
            return false;
        }
        let sr = u64::from(open.info.sample_rate.max(1));
        let frame_start = chunk_index.saturating_mul(sr);
        let frame_end = frame_start
            .saturating_add(sr)
            .saturating_add(sr)
            .min(open.info.duration_frames.max(frame_start + sr));
        let byte_at = |frame: u64| -> u64 {
            open.anchors
                .iter()
                .rev()
                .find(|a| a.frame <= frame)
                .map(|a| a.byte_offset)
                .unwrap_or(0)
        };
        let start_byte = byte_at(frame_start);
        let end_byte = byte_at(frame_end) + 256 * 1024;
        let chunk_size = record.chunk_size.max(1);
        let first_dl = (start_byte / chunk_size) as u32;
        let last_dl = ((end_byte / chunk_size) as u32).min(record.chunk_count.saturating_sub(1));
        (first_dl..=last_dl).all(has)
    }

    /// Decode (or load cached) one 1-second frame-aligned chunk.
    pub fn decode_chunk(&self, source_id: &str, chunk_index: u64) -> Option<Arc<DecodedChunk>> {
        let open = self.get_open(source_id)?;
        let key = format!("{source_id}:{chunk_index}");
        if let Ok(mut cache) = self.pcm_mem.lock() {
            if let Some(c) = cache.get(&key) {
                return Some(c);
            }
        }
        if let Some(c) = self.disk.read_chunk(
            source_id,
            open.info.size_bytes,
            &open.info.md5,
            chunk_index,
            open.info.sample_rate,
            open.info.channels,
        ) {
            if let Ok(mut cache) = self.pcm_mem.lock() {
                cache.insert(key, c.clone());
            }
            return Some(c);
        }
        // Request coalescing: one mutex per (source, chunk).
        let inflight_lock = {
            let mut map = self.inflight.lock().ok()?;
            map.entry(key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _guard = inflight_lock.lock().ok()?;
        let decoded = (|| -> Option<Arc<DecodedChunk>> {
            if let Ok(mut cache) = self.pcm_mem.lock() {
                if let Some(c) = cache.get(&key) {
                    return Some(c);
                }
            }
            if let Some(c) = self.disk.read_chunk(
                source_id,
                open.info.size_bytes,
                &open.info.md5,
                chunk_index,
                open.info.sample_rate,
                open.info.channels,
            ) {
                if let Ok(mut cache) = self.pcm_mem.lock() {
                    cache.insert(key.clone(), c.clone());
                }
                return Some(c);
            }
            if !Self::chunk_ready(&open, chunk_index) {
                return None;
            }
            let sr = open.info.sample_rate.max(1);
            let start_frame = chunk_index.saturating_mul(u64::from(sr));
            if open.info.duration_frames > 0 && start_frame >= open.info.duration_frames {
                return None;
            }
            let ws_key = Self::workspace_key(&open.meta);
            let workspace_source = match self.workspace_files.source(&ws_key) {
                Ok(source) => source,
                Err(err) => {
                    log::warn!(
                        "[audio_editor] workspace source unavailable (source={}, code={}, message={})",
                        source_id,
                        err.code,
                        err.message
                    );
                    return None;
                }
            };
            let chunk =
                match decode_one_second_chunk_from_workspace(&workspace_source, chunk_index, sr) {
                    Ok(c) => Arc::new(c),
                    Err(err) => {
                        log::warn!(
                            "[audio_editor] decode failed (source={}, chunk={}, code={}, message={})",
                            source_id,
                            chunk_index,
                            err.code,
                            err.message
                        );
                        return None;
                    }
                };
            if let Ok(mut peaks) = open.peaks.lock() {
                peaks.insert_chunk(&chunk);
            }
            if let Err(err) = self.disk.write_chunk(
                source_id,
                open.info.size_bytes,
                &open.info.md5,
                chunk_index,
                &chunk,
            ) {
                log::warn!(
                    "[audio_editor] PCM disk cache write failed (source={}, chunk={}, code={})",
                    source_id,
                    chunk_index,
                    err.code
                );
            }
            if let Ok(mut cache) = self.pcm_mem.lock() {
                cache.insert(key.clone(), chunk.clone());
            }
            Some(chunk)
        })();
        if let Ok(mut map) = self.inflight.lock() {
            map.remove(&key);
        }
        decoded
    }

    fn ensure_peaks_for_chunk(&self, source_id: &str, chunk_index: u64) {
        let _ = self.decode_chunk(source_id, chunk_index);
    }

    pub fn peaks_range(
        &self,
        source_id: &str,
        level_frames: u32,
        start_frame: u64,
        end_frame: u64,
    ) -> Result<PeaksRangeResult, AeError> {
        let open = self
            .get_open(source_id)
            .ok_or_else(|| AeError::new("unknown_source", "source not open"))?;
        self.workspace_files
            .source(&Self::workspace_key(&open.meta))?;
        let sr = u64::from(open.info.sample_rate.max(1));
        let first_chunk = start_frame / sr;
        let last_chunk = end_frame.saturating_sub(1) / sr;
        let count = (last_chunk.saturating_sub(first_chunk) + 1) as usize;
        if count <= SYNC_PEAK_DECODE_MAX_CHUNKS {
            for idx in first_chunk..=last_chunk {
                self.ensure_peaks_for_chunk(source_id, idx);
            }
        }
        let peaks = open
            .peaks
            .lock()
            .map_err(|_| AeError::new("lock", "peaks lock poisoned"))?;
        let level = if level_frames == 0 {
            PEAK_BASE_FRAMES as u32
        } else {
            level_frames
        };
        let (bytes, ready) = peaks.snapshot_range(level, start_frame, end_frame);
        Ok(PeaksRangeResult {
            sample_rate: open.info.sample_rate,
            level_frames: level,
            start_frame: (start_frame / u64::from(level)) * u64::from(level),
            data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            ready,
        })
    }

    pub fn build_peaks_step(
        &self,
        source_id: &str,
        chunk_indices: &[u64],
    ) -> Result<PeaksProgress, AeError> {
        let open = self
            .get_open(source_id)
            .ok_or_else(|| AeError::new("unknown_source", "source not open"))?;
        self.workspace_files
            .source(&Self::workspace_key(&open.meta))?;
        for idx in chunk_indices {
            let _ = self.decode_chunk(source_id, *idx);
        }
        let peaks = open
            .peaks
            .lock()
            .map_err(|_| AeError::new("lock", "peaks lock poisoned"))?;
        let total = peaks.base_bucket_count();
        let ready = (0..peaks.channels)
            .map(|ch| peaks.ready_base_count(ch))
            .min()
            .unwrap_or(0);
        let fully_ready = peaks.is_fully_ready();
        if fully_ready {
            let bytes = peaks.encode_base();
            let _ = self.disk.write_peaks(
                source_id,
                open.info.size_bytes,
                &open.info.md5,
                &bytes,
            );
            if !open.peaks_pinned.swap(true, Ordering::AcqRel) {
                let path =
                    self.disk
                        .peaks_path(source_id, open.info.size_bytes, &open.info.md5);
                if !self.disk.pin_file(&path) {
                    open.peaks_pinned.store(false, Ordering::Release);
                }
            }
        }
        Ok(PeaksProgress {
            ready_buckets: ready,
            total_buckets: total,
            fully_ready,
        })
    }

    pub fn pcm_window(
        &self,
        source_id: &str,
        start_frame: u64,
        end_frame: u64,
    ) -> Result<PcmWindowResult, AeError> {
        let open = self
            .get_open(source_id)
            .ok_or_else(|| AeError::new("unknown_source", "source not open"))?;
        self.workspace_files
            .source(&Self::workspace_key(&open.meta))?;
        let sr = u64::from(open.info.sample_rate.max(1));
        let end_frame = end_frame
            .min(start_frame.saturating_add(PCM_WINDOW_MAX_FRAMES))
            .min(open.info.duration_frames.max(start_frame));
        let frames = (end_frame.saturating_sub(start_frame)) as usize;
        let channels = open.info.channels.max(1) as usize;
        let mut data = vec![vec![0f32; frames]; channels];
        if frames == 0 {
            return Ok(PcmWindowResult {
                sample_rate: open.info.sample_rate,
                channels: channels as u32,
                start_frame,
                frames: 0,
                data_base64: String::new(),
            });
        }
        let first_chunk = start_frame / sr;
        let last_chunk = (end_frame - 1) / sr;
        for idx in first_chunk..=last_chunk {
            let _ = self.decode_chunk(source_id, idx);
        }
        for ch in 0..channels {
            for (i, slot) in data[ch].iter_mut().enumerate() {
                let abs = start_frame + i as u64;
                let chunk_idx = abs / sr;
                if let Some(chunk) = self.decode_chunk(source_id, chunk_idx) {
                    let local = (abs % sr) as usize;
                    if let Some(v) = chunk.data.get(ch).and_then(|c| c.get(local)) {
                        *slot = *v;
                    }
                }
            }
        }
        let mut bytes = Vec::with_capacity(channels * frames * 4);
        for ch in 0..channels {
            for v in &data[ch] {
                bytes.extend_from_slice(&v.to_le_bytes());
            }
        }
        Ok(PcmWindowResult {
            sample_rate: open.info.sample_rate,
            channels: channels as u32,
            start_frame,
            frames,
            data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        })
    }

    /// Download chunk index containing the seek anchor for `frame` so the
    /// frontend can prioritize the bytes around the playhead.
    pub fn chunk_for_frame(&self, source_id: &str, frame: u64) -> Result<u32, AeError> {
        let open = self
            .get_open(source_id)
            .ok_or_else(|| AeError::new("unknown_source", "source not open"))?;
        let record = open.record_snapshot()?;
        if record.chunk_count == 0 {
            return Ok(0);
        }
        let byte = open
            .anchors
            .iter()
            .rev()
            .find(|a| a.frame <= frame)
            .map(|a| a.byte_offset)
            .unwrap_or_else(|| {
                if open.info.duration_frames > 0 && open.info.sample_rate > 0 {
                    let ratio = (frame as f64 / open.info.duration_frames as f64).clamp(0.0, 1.0);
                    (ratio * record.meta.size_bytes as f64) as u64
                } else {
                    0
                }
            });
        let idx = (byte / record.chunk_size.max(1)) as u32;
        Ok(idx.min(record.chunk_count.saturating_sub(1)))
    }

    pub fn clear_memory(&self) {
        self.release_all();
    }
}

struct CoreProvider {
    core: Arc<AudioEditorCore>,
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

static EXPORT_SEQ: AtomicU64 = AtomicU64::new(1);
/// Failed-upload export temp files are kept for debugging but bounded: on
/// dispose/switch only the newest few remain.
const EXPORT_TEMP_KEEP_FILES: usize = 3;

fn cleanup_export_dir(dir: &std::path::Path, keep: usize) {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, String, PathBuf)> = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        files.push((modified, entry.file_name().to_string_lossy().to_string(), path));
    }
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, name, path) in files.into_iter().skip(keep) {
        if let Err(err) = std::fs::remove_file(&path) {
            log::warn!(
                "[audio_editor] export temp cleanup failed ({}): {}",
                name,
                err
            );
        }
    }
}

pub struct AudioEditorState {
    pub core: Arc<AudioEditorCore>,
    project_root: PathBuf,
    export_dir: PathBuf,
    engine: Mutex<Option<Arc<EngineHandle>>>,
}

impl AudioEditorState {
    pub fn new(root: PathBuf, cache_dir: PathBuf) -> Self {
        let export_dir = cache_dir.join("exports");
        cleanup_export_dir(&export_dir, EXPORT_TEMP_KEEP_FILES);
        let core = Arc::new(AudioEditorCore::new(root.clone(), cache_dir));
        // App-managed TTL worker: deletes expired workspace temp files while
        // the app runs (including after system sleep) without OS help.
        let weak = Arc::downgrade(&core);
        let spawn = std::thread::Builder::new()
            .name("workspace-retention".into())
            .spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_millis(100));
                let Some(core) = weak.upgrade() else {
                    break;
                };
                if let Err(err) = core.sweep_expired_workspaces() {
                    log::warn!(
                        "[audio_editor] workspace retention sweep failed (code={}, message={})",
                        err.code,
                        err.message
                    );
                }
            });
        if let Err(err) = spawn {
            log::warn!("[audio_editor] failed to start workspace retention worker: {err}");
        }
        Self {
            project_root: root,
            core,
            export_dir,
            engine: Mutex::new(None),
        }
    }

    fn engine_handle(&self) -> Result<Option<Arc<EngineHandle>>, AeError> {
        self.engine
            .lock()
            .map(|g| g.clone())
            .map_err(|_| AeError::new("lock", "engine lock poisoned"))
    }

    fn ensure_engine(&self) -> Result<Arc<EngineHandle>, AeError> {
        if let Some(handle) = self.engine_handle()? {
            return Ok(handle);
        }
        let provider = CoreProvider {
            core: self.core.clone(),
        };
        let handle = Arc::new(start_engine(Box::new(provider))?);
        let mut guard = self
            .engine
            .lock()
            .map_err(|_| AeError::new("lock", "engine lock poisoned"))?;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        *guard = Some(handle.clone());
        Ok(handle)
    }

    fn dispose_engine(&self) -> Result<(), AeError> {
        let handle = self
            .engine
            .lock()
            .map_err(|_| AeError::new("lock", "engine lock poisoned"))?
            .take();
        if let Some(handle) = handle {
            handle.shutdown();
        }
        // Leaving the editor stops audio but keeps workspace files until the
        // retention TTL expires; EDL/project store is never touched here.
        self.core.leave_active_workspace_with_setting()?;
        cleanup_export_dir(&self.export_dir, EXPORT_TEMP_KEEP_FILES);
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn audio_editor_prepare_source(
    state: State<'_, AudioEditorState>,
    meta: SourceMeta,
    chunk_size: Option<u64>,
) -> Result<PrepareResult, AeError> {
    state.core.prepare(&meta, chunk_size)
}

#[tauri::command]
pub async fn audio_editor_download_chunk(
    state: State<'_, AudioEditorState>,
    meta: SourceMeta,
    chunk_size: Option<u64>,
    chunk_index: u32,
    access_token: String,
) -> Result<ChunkResult, AeError> {
    state
        .core
        .download_chunk(&meta, chunk_size, chunk_index, &access_token)
        .await
}

#[tauri::command]
pub async fn audio_editor_open_source(
    state: State<'_, AudioEditorState>,
    source_id: String,
) -> Result<OpenSourceResult, AeError> {
    state.core.open_source(&source_id)
}

#[tauri::command]
pub async fn audio_editor_decode_chunk(
    state: State<'_, AudioEditorState>,
    source_id: String,
    chunk_index: u64,
) -> Result<bool, AeError> {
    Ok(state.core.decode_chunk(&source_id, chunk_index).is_some())
}

#[tauri::command]
pub async fn audio_editor_peaks_range(
    state: State<'_, AudioEditorState>,
    source_id: String,
    level_frames: u32,
    start_frame: u64,
    end_frame: u64,
) -> Result<PeaksRangeResult, AeError> {
    state
        .core
        .peaks_range(&source_id, level_frames, start_frame, end_frame)
}

#[tauri::command]
pub async fn audio_editor_build_peaks_step(
    state: State<'_, AudioEditorState>,
    source_id: String,
    chunk_indices: Vec<u64>,
) -> Result<PeaksProgress, AeError> {
    state.core.build_peaks_step(&source_id, &chunk_indices)
}

#[tauri::command]
pub async fn audio_editor_pcm_window(
    state: State<'_, AudioEditorState>,
    source_id: String,
    start_frame: u64,
    end_frame: u64,
) -> Result<PcmWindowResult, AeError> {
    state.core.pcm_window(&source_id, start_frame, end_frame)
}

#[tauri::command]
pub async fn audio_editor_set_view_pins(
    state: State<'_, AudioEditorState>,
    source_id: String,
    chunk_indices: Vec<u64>,
) -> Result<(), AeError> {
    state.core.set_view_pins(&source_id, &chunk_indices)
}

#[tauri::command]
pub async fn audio_editor_release_owner(
    state: State<'_, AudioEditorState>,
    owner: String,
) -> Result<(), AeError> {
    state.core.release_owner(&owner);
    Ok(())
}

#[tauri::command]
pub async fn audio_editor_release_source(
    state: State<'_, AudioEditorState>,
    source_id: String,
) -> Result<(), AeError> {
    state.core.release_source(&source_id);
    Ok(())
}

#[tauri::command]
pub async fn audio_editor_sync_source_refs(
    state: State<'_, AudioEditorState>,
    refs: Vec<SourceRefCount>,
) -> Result<SyncSourceRefsResult, AeError> {
    state.core.sync_source_refs(&refs)
}

#[tauri::command]
pub async fn audio_editor_chunk_for_frame(
    state: State<'_, AudioEditorState>,
    source_id: String,
    frame: u64,
) -> Result<u32, AeError> {
    state.core.chunk_for_frame(&source_id, frame)
}

#[tauri::command]
pub async fn audio_editor_engine_device_info() -> Result<DeviceInfo, AeError> {
    let info = default_device_info()?;
    Ok(DeviceInfo {
        sample_rate: info.sample_rate,
        channels: info.channels,
    })
}

#[tauri::command]
pub async fn audio_editor_engine_configure(
    state: State<'_, AudioEditorState>,
    config: EngineConfig,
) -> Result<EngineState, AeError> {
    let handle = state.ensure_engine()?;
    handle.send(engine::EngineCommand::Configure(config));
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_update_tracks(
    state: State<'_, AudioEditorState>,
    tracks: Vec<EngineTrack>,
) -> Result<EngineState, AeError> {
    let handle = state
        .engine_handle()?
        .ok_or_else(|| AeError::new("engine_not_started", "audio engine is not started"))?;
    handle.send(engine::EngineCommand::UpdateTracks(tracks));
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_play(
    state: State<'_, AudioEditorState>,
    start_frame: u64,
    end_frame: Option<u64>,
) -> Result<EngineState, AeError> {
    let handle = state.ensure_engine()?;
    handle.send(engine::EngineCommand::Play {
        start_frame,
        end_frame,
    });
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_pause(
    state: State<'_, AudioEditorState>,
) -> Result<EngineState, AeError> {
    let Some(handle) = state.engine_handle()? else {
        return Err(AeError::new("engine_not_started", "audio engine is not started"));
    };
    handle.send(engine::EngineCommand::Pause);
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_seek(
    state: State<'_, AudioEditorState>,
    frame: u64,
) -> Result<EngineState, AeError> {
    let Some(handle) = state.engine_handle()? else {
        return Err(AeError::new("engine_not_started", "audio engine is not started"));
    };
    handle.send(engine::EngineCommand::Seek(frame));
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_state(
    state: State<'_, AudioEditorState>,
) -> Result<Option<EngineState>, AeError> {
    Ok(state.engine_handle()?.map(|h| h.state()))
}

#[tauri::command]
pub async fn audio_editor_enter_workspace(
    state: State<'_, AudioEditorState>,
    workspace_id: String,
    retention_seconds: Option<u64>,
) -> Result<WorkspaceLifecycleResult, AeError> {
    state.core.enter_workspace(&workspace_id, retention_seconds)
}

#[tauri::command]
pub async fn audio_editor_leave_workspace(
    state: State<'_, AudioEditorState>,
    retention_seconds: Option<u64>,
) -> Result<WorkspaceLifecycleResult, AeError> {
    state.core.leave_workspace(retention_seconds)
}

#[tauri::command]
pub async fn audio_editor_set_workspace_retention(
    state: State<'_, AudioEditorState>,
    retention_seconds: Option<u64>,
) -> Result<WorkspaceRetentionResult, AeError> {
    state.core.set_workspace_retention(retention_seconds)
}

#[tauri::command]
pub async fn audio_editor_sweep_workspaces(
    state: State<'_, AudioEditorState>,
) -> Result<WorkspaceSweepResult, AeError> {
    state.core.sweep_expired_workspaces()
}

#[tauri::command]
pub async fn audio_editor_dispose(state: State<'_, AudioEditorState>) -> Result<(), AeError> {
    state.dispose_engine()
}

#[tauri::command]
pub async fn audio_editor_render_export(
    state: State<'_, AudioEditorState>,
    request: crate::audio_editor::export::ExportRenderRequest,
) -> Result<crate::audio_editor::export::ExportArtifact, AeError> {
    let format = request.options.format.trim().to_ascii_lowercase();
    if !matches!(format.as_str(), "wav" | "flac" | "mp3" | "m4a") {
        return Err(AeError::new(
            "invalid_options",
            format!("unsupported export format {}", request.options.format),
        ));
    }
    let core = state.core.clone();
    let export_dir = state.export_dir.clone();
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&export_dir)
            .map_err(|e| AeError::new("io", format!("create export directory: {e}")))?;
        let seq = EXPORT_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = export_dir.join(format!(
            "export-{}-{seq}.{format}",
            std::process::id()
        ));
        let provider = CoreProvider { core };
        let result = crate::audio_editor::export::render_export(&provider, &request, &path);
        if result.is_err() {
            // Partial render output is useless and must not accumulate.
            let _ = std::fs::remove_file(&path);
        }
        result
    })
    .await
    .map_err(|e| AeError::new("join", format!("export task failed: {e}")))?
}

#[tauri::command]
pub async fn audio_editor_save_project(
    state: State<'_, AudioEditorState>,
    project_json: String,
) -> Result<(), AeError> {
    let root = state.project_root.clone();
    tokio::task::spawn_blocking(move || project_store::save_project(&root, &project_json))
        .await
        .map_err(|e| AeError::new("join", format!("save project task failed: {e}")))?
}

#[tauri::command]
pub async fn audio_editor_load_project(
    state: State<'_, AudioEditorState>,
) -> Result<project_store::ProjectLoadResult, AeError> {
    let root = state.project_root.clone();
    tokio::task::spawn_blocking(move || project_store::load_project(&root))
        .await
        .map_err(|e| AeError::new("join", format!("load project task failed: {e}")))?
}

#[tauri::command]
pub async fn audio_editor_discard_export(
    state: State<'_, AudioEditorState>,
    path: String,
) -> Result<(), AeError> {
    let export_dir = state.export_dir.clone();
    tokio::task::spawn_blocking(move || {
        let dir = std::fs::canonicalize(&export_dir)
            .map_err(|e| AeError::new("io", format!("export directory missing: {e}")))?;
        let target = std::fs::canonicalize(&path)
            .map_err(|e| AeError::new("io", format!("export file missing: {e}")))?;
        if target.parent() != Some(dir.as_path()) {
            return Err(AeError::new(
                "invalid_path",
                "refusing to discard a file outside the export cache",
            ));
        }
        std::fs::remove_file(&target)
            .map_err(|e| AeError::new("io", format!("discard export: {e}")))
    })
    .await
    .map_err(|e| AeError::new("join", format!("discard export task failed: {e}")))?
}

/// Unused helper kept private: ensures peaks header size matches TS constant.
const _: () = assert!(PEAKS_HEADER_BYTES == 20);

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    static SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_dirs(label: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "drplay_ae_state_{label}_{}_{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("data");
        let cache = base.join("cache");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&cache).unwrap();
        (root, cache)
    }

    fn wav_bytes(sample_rate: u32, channels: u16, seconds: f32, freq: f32) -> Vec<u8> {
        let frames = (sample_rate as f32 * seconds) as u32;
        let block_align = channels * 2;
        let data_len = frames * u32::from(block_align);
        let mut out = Vec::with_capacity((44 + data_len) as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_len).to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&(sample_rate * u32::from(block_align)).to_le_bytes());
        out.extend_from_slice(&block_align.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..frames {
            let t = i as f32 / sample_rate as f32;
            let v = (2.0 * std::f32::consts::PI * freq * t).sin() * 0.5;
            let s = (v * 32767.0) as i16;
            for c in 0..channels {
                let sample = if c == 0 { s } else { s / 2 };
                out.extend_from_slice(&sample.to_le_bytes());
            }
        }
        out
    }

    #[tokio::test]
    async fn end_to_end_download_open_decode_peaks_and_cache_reopen() {
        let (root, cache) = temp_dirs("e2e");
        let payload = wav_bytes(48000, 2, 2.0, 440.0);
        let md5 = {
            use md5::{Digest, Md5};
            let mut h = Md5::new();
            h.update(&payload);
            format!("{:x}", h.finalize())
        };
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let payload_srv = payload.clone();
        let server_thread = std::thread::spawn(move || {
            for _ in 0..4 {
                let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(3)) else {
                    break;
                };
                let range = req
                    .headers()
                    .iter()
                    .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("range"))
                    .map(|h| h.value.as_str().to_string())
                    .unwrap_or_default();
                let rest = range.trim_start_matches("bytes=");
                let (s, e) = rest.split_once('-').unwrap();
                let start: usize = s.parse().unwrap();
                let end: usize = e.parse().unwrap();
                let slice = payload_srv[start..=end].to_vec();
                let resp = tiny_http::Response::from_data(slice)
                    .with_status_code(206)
                    .with_header(
                        tiny_http::Header::from_bytes(
                            &b"Content-Range"[..],
                            format!("bytes {start}-{end}/{}", payload_srv.len()).as_bytes(),
                        )
                        .unwrap(),
                    );
                let _ = req.respond(resp);
            }
        });
        let meta = SourceMeta {
            file_id: "wav-1".into(),
            name: "tone.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5.clone(),
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        let dl = core
            .download_chunk_with_base(&meta, None, 0, "token", &base_url)
            .await
            .unwrap();
        assert!(dl.complete);
        let info = core.open_source("wav-1").unwrap();
        assert_eq!(info.format, "wav");
        assert_eq!(info.sample_rate, 48000);
        assert_eq!(info.channels, 2);
        assert_eq!(info.duration_frames, 96000);
        assert_eq!(info.md5, md5);
        assert!(info.seek_anchors >= 2);

        // Peaks snapshot for one decoded second: 188 base buckets, the last
        // bucket crosses the 1s boundary and stays unready until chunk 1.
        let chunk = core.decode_chunk("wav-1", 0).unwrap();
        assert_eq!(chunk.frames, 48000);
        let range = core.peaks_range("wav-1", 256, 0, 48000).unwrap();
        let range_bytes = base64::engine::general_purpose::STANDARD
            .decode(&range.data_base64)
            .unwrap();
        assert!(decode_peaks_header(&range_bytes).is_some());
        // chunks cover frames 0..48000=187.5 base buckets; snapshot waits for
        // full buckets, so at least 187 base buckets are ready.
        assert!(range.ready.iter().filter(|r| **r).count() >= 187);

        let win = core.pcm_window("wav-1", 1000, 1100).unwrap();
        assert_eq!(win.frames, 100);
        assert_eq!(win.channels, 2);
        assert_eq!(win.start_frame, 1000);
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&win.data_base64)
            .unwrap();
        let first = f32::from_le_bytes(raw[0..4].try_into().unwrap());
        let expected = ((2.0 * std::f32::consts::PI * 440.0 * 1000.0 / 48000.0).sin()
            * 0.5
            * 32767.0) as i16;
        let expected = f32::from(expected) / 32768.0;
        assert!((first - expected).abs() < 0.01);
        assert_eq!(core.chunk_for_frame("wav-1", 48000).unwrap(), 0);

        // Refcount pin wiring: view pins keep chunks pinned; replacing pins
        // unpins old chunks and refcount 0 frees RAM immediately.
        core.sync_owner_pins("view:wav-1", &[("wav-1".into(), 0)])
            .unwrap();
        {
            let mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("wav-1:0"), 1);
        }
        core.sync_owner_pins("view:wav-1", &[("wav-1".into(), 1)])
            .unwrap();
        {
            let mut mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("wav-1:0"), 0);
            assert!(mem.get("wav-1:0").is_none());
            assert_eq!(mem.ref_count("wav-1:1"), 1);
        }
        core.release_owner("view:wav-1");
        {
            let mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("wav-1:1"), 0);
        }

        // Decode second chunk and build full peaks cache.
        assert!(core.decode_chunk("wav-1", 1).is_some());
        let progress = core.build_peaks_step("wav-1", &[0, 1]).unwrap();
        assert!(progress.total_buckets > 0);
        // The final base bucket (frame 95744..96000) may be partial; peaks
        // store marks it ready once enough samples from chunk 1 arrive.
        let disk = DiskCache::new(cache.clone());
        let peaks_file = disk.peaks_path("wav-1", meta.size_bytes, &md5);
        assert!(peaks_file.exists());

        // Reopen a new core from disk: seek index + gzip peaks cache load.
        let core2 = AudioEditorCore::new(root.clone(), cache.clone());
        core2.prepare(&meta, None).unwrap();
        let info2 = core2.open_source("wav-1").unwrap();
        assert!(info2.peaks_cached);
        let chunk_from_disk = core2.decode_chunk("wav-1", 0).unwrap();
        assert_eq!(chunk_from_disk.frames, 48000);
        assert_eq!(core2.decode_chunk("wav-1", 1).unwrap().frames, 48000);

        // Release source frees open state + pins; dispose clears everything.
        core.release_source("wav-1");
        assert!(core.pcm_window("wav-1", 0, 10).is_err());
        core.release_all();
        core2.clear_memory();
        assert!(core2.pcm_window("wav-1", 0, 10).is_err());
        server_thread.join().unwrap();
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    fn md5_hex(bytes: &[u8]) -> String {
        use md5::{Digest, Md5};
        let mut h = Md5::new();
        h.update(bytes);
        format!("{:x}", h.finalize())
    }

    fn install_complete_source(
        core: &AudioEditorCore,
        meta: &SourceMeta,
        payload: &[u8],
    ) -> PathBuf {
        let rec = core.source_cache.prepare(meta, DEFAULT_CHUNK_SIZE).unwrap();
        fs::write(&rec.path, payload).unwrap();
        let mut sidecar = rec.path.as_os_str().to_os_string();
        sidecar.push(".chunks");
        let bitmap = serde_json::json!({
            "version": 1,
            "chunkSize": rec.chunk_size,
            "chunkCount": rec.chunk_count,
            "sizeBytes": meta.size_bytes,
            "md5": meta.md5,
            "done": (0..rec.chunk_count).collect::<Vec<u32>>(),
        });
        fs::write(
            PathBuf::from(sidecar),
            serde_json::to_vec(&bitmap).unwrap(),
        )
        .unwrap();
        let prepared = core.prepare(meta, None).unwrap();
        assert!(prepared.complete);
        rec.path
    }

    #[test]
    fn sync_source_refs_keeps_referenced_source_and_deletes_on_last_clip() {
        let (root, cache) = temp_dirs("refs_life");
        let payload = wav_bytes(48000, 2, 2.0, 440.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "life-1".into(),
            name: "life.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        let source_file = install_complete_source(&core, &meta, &payload);
        let info = core.open_source("life-1").unwrap();
        assert_eq!(info.sample_rate, 48000);
        assert!(core.decode_chunk("life-1", 0).is_some());
        let progress = core.build_peaks_step("life-1", &[0, 1]).unwrap();
        assert!(progress.fully_ready);
        let peaks_path = core
            .disk
            .peaks_path("life-1", meta.size_bytes, &meta.md5);
        let chunk_path = core.disk.chunk_path("life-1", meta.size_bytes, &meta.md5, 0);
        let seek_path = core.disk.seek_path("life-1", meta.size_bytes, &meta.md5);
        assert!(source_file.exists() && peaks_path.exists() && chunk_path.exists() && seek_path.exists());
        core.set_view_pins("life-1", &[0]).unwrap();
        core.sync_owner_pins("playback:clip-1", &[("life-1".into(), 0)])
            .unwrap();
        {
            let mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("life-1:0"), 2);
        }

        // Two clips reference the source: refcount = 2.
        let two = core
            .sync_source_refs(&[SourceRefCount {
                source_id: "life-1".into(),
                count: 2,
            }])
            .unwrap();
        assert!(two.missing.is_empty());
        assert_eq!(core.source_cache.ref_count(&meta), 2);
        // Removing one clip keeps the source and all caches alive.
        let one = core
            .sync_source_refs(&[SourceRefCount {
                source_id: "life-1".into(),
                count: 1,
            }])
            .unwrap();
        assert!(one.missing.is_empty());
        assert_eq!(core.source_cache.ref_count(&meta), 1);
        assert!(source_file.exists());
        assert!(peaks_path.exists());
        assert!(chunk_path.exists());
        assert!(seek_path.exists());
        assert!(core.pcm_window("life-1", 0, 10).is_ok());

        // Last clip removed -> refcount 0 deletes RAM + disk immediately.
        let none = core.sync_source_refs(&[]).unwrap();
        assert!(none.missing.is_empty());
        assert_eq!(core.source_cache.ref_count(&meta), 0);
        assert_eq!(core.source_cache.entry_count(), 0);
        assert!(!source_file.exists(), "source cache file must be deleted");
        assert!(!peaks_path.exists(), "peaks cache file must be deleted");
        assert!(!chunk_path.exists(), "PCM disk chunk must be deleted");
        assert!(!seek_path.exists(), "seek cache file must be deleted");
        assert_eq!(core.pcm_mem.lock().unwrap().used_bytes(), 0);
        assert_eq!(core.pcm_mem.lock().unwrap().len(), 0);
        assert_eq!(core.disk.total_bytes("pcm"), 0);
        assert_eq!(core.disk.total_bytes("peaks"), 0);
        assert_eq!(core.disk.total_bytes("seek"), 0);
        assert!(core.pcm_window("life-1", 0, 10).is_err());

        // Re-appearing reference (undo after deletion) is reported as missing.
        let back = core
            .sync_source_refs(&[SourceRefCount {
                source_id: "life-1".into(),
                count: 1,
            }])
            .unwrap();
        assert_eq!(back.missing, vec!["life-1".to_string()]);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn release_all_dispose_frees_pcm_ram_deletes_source_pcm_keeps_peaks() {
        let (root, cache) = temp_dirs("dispose_life");
        let payload = wav_bytes(48000, 2, 2.0, 330.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "dispose-1".into(),
            name: "dispose.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        let source_file = install_complete_source(&core, &meta, &payload);
        core.open_source("dispose-1").unwrap();
        assert!(core.decode_chunk("dispose-1", 0).is_some());
        assert!(core.build_peaks_step("dispose-1", &[0, 1]).unwrap().fully_ready);
        let peaks_path = core
            .disk
            .peaks_path("dispose-1", meta.size_bytes, &meta.md5);
        let chunk_path = core
            .disk
            .chunk_path("dispose-1", meta.size_bytes, &meta.md5, 0);
        let seek_path = core
            .disk
            .seek_path("dispose-1", meta.size_bytes, &meta.md5);
        core.set_view_pins("dispose-1", &[0]).unwrap();
        core.sync_source_refs(&[SourceRefCount {
            source_id: "dispose-1".into(),
            count: 1,
        }])
        .unwrap();

        core.release_all();
        assert_eq!(core.pcm_mem.lock().unwrap().used_bytes(), 0);
        assert!(!source_file.exists(), "source deleted on dispose/switch");
        assert!(!chunk_path.exists(), "PCM disk cache deleted on dispose");
        assert!(!seek_path.exists(), "seek cache deleted on dispose");
        assert!(peaks_path.exists(), "peaks stay within disk LRU budget");
        assert!(core.disk.total_bytes("peaks") <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
        assert!(core.pcm_window("dispose-1", 0, 10).is_err());

        // Reopening the same file after dispose rebuilds source but reuses peaks.
        let core2 = AudioEditorCore::new(root.clone(), cache.clone());
        install_complete_source(&core2, &meta, &payload);
        let info2 = core2.open_source("dispose-1").unwrap();
        assert!(info2.peaks_cached, "peaks cache must survive editor close");
        core2.release_source("dispose-1");
        assert!(!core2.source_cache.source_path(&meta).exists());
        assert!(!core2.disk.peaks_path("dispose-1", meta.size_bytes, &meta.md5).exists());
        assert_eq!(core2.disk.total_bytes("peaks"), 0);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn decode_chunk_does_not_leak_inflight_on_none() {
        let (root, cache) = temp_dirs("inflight");
        let payload = wav_bytes(48000, 2, 1.0, 220.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "inflight-1".into(),
            name: "inflight.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache);
        install_complete_source(&core, &meta, &payload);
        core.open_source("inflight-1").unwrap();
        assert!(core.decode_chunk("inflight-1", 99).is_none());
        assert!(core.decode_chunk("inflight-1", 98).is_none());
        assert!(
            core.inflight.lock().unwrap().is_empty(),
            "inflight entries must be removed on every return path"
        );
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn dispose_cleanup_bounds_failed_export_temp_files() {
        let (root, cache) = temp_dirs("exports_cleanup");
        let state = AudioEditorState::new(root.clone(), cache.clone());
        let export_dir = cache.join("exports");
        fs::create_dir_all(&export_dir).unwrap();
        for i in 1..=5 {
            fs::write(export_dir.join(format!("export-{i}.mp3")), b"x").unwrap();
        }
        state.dispose_engine().unwrap();
        let remaining: Vec<String> = fs::read_dir(&export_dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(remaining.len(), 3, "temp exports bounded, got {remaining:?}");
        assert!(remaining.contains(&"export-5.mp3".to_string()));
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn prepare_resets_bitmap_when_md5_changes_or_cache_broken() {
        let (root, cache) = temp_dirs("reset");
        let _ = cache;
        let core = AudioEditorCore::new(root.clone(), cache);
        let payload = wav_bytes(48000, 1, 0.1, 100.0);
        let meta = SourceMeta {
            file_id: "x".into(),
            name: "x.wav".into(),
            size_bytes: payload.len() as u64,
            md5: "bad-md5".into(),
        };
        let prepared = core.prepare(&meta, None).unwrap();
        // Write real payload to the prepared sparse file and mark complete
        // bitmap with a wrong md5 -> integrity check must reset chunks.
        fs::write(&prepared.path, &payload).unwrap();
        let mut sidecar = PathBuf::from(&prepared.path);
        let os = sidecar.as_os_str().to_os_string();
        let mut os2 = os;
        os2.push(".chunks");
        sidecar = PathBuf::from(os2);
        let bitmap = format!(
            r#"{{"version":1,"chunkSize":{},"chunkCount":1,"sizeBytes":{},"md5":"bad-md5","done":[0]}}"#,
            DEFAULT_CHUNK_SIZE,
            payload.len()
        );
        let mut f = fs::File::create(&sidecar).unwrap();
        f.write_all(bitmap.as_bytes()).unwrap();
        drop(f);
        let reset = core.prepare(&meta, None).unwrap();
        assert!(!reset.complete);
        assert!(reset.done_chunks.is_empty());
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[cfg(windows)]
    fn process_memory_bytes() -> (u64, u64) {
        #[repr(C)]
        #[derive(Default)]
        struct ProcessMemoryCounters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn GetProcessMemoryInfo(
                process: *mut std::ffi::c_void,
                counters: *mut ProcessMemoryCounters,
                cb: u32,
            ) -> i32;
        }
        let mut counters = ProcessMemoryCounters {
            cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
            ..Default::default()
        };
        let ok = unsafe {
            GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) != 0
        };
        if ok {
            (
                counters.working_set_size as u64,
                counters.peak_working_set_size as u64,
            )
        } else {
            (0, 0)
        }
    }

    #[cfg(not(windows))]
    fn process_memory_bytes() -> (u64, u64) {
        (0, 0)
    }

    fn tree_bytes(path: &std::path::Path) -> u64 {
        let Ok(read_dir) = fs::read_dir(path) else {
            return 0;
        };
        let mut total = 0;
        for entry in read_dir.flatten() {
            let p = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    total += tree_bytes(&p);
                } else if meta.is_file() {
                    total += meta.len();
                }
            }
        }
        total
    }

    fn tree_files(path: &std::path::Path) -> usize {
        let Ok(read_dir) = fs::read_dir(path) else {
            return 0;
        };
        let mut count = 0;
        for entry in read_dir.flatten() {
            let p = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    count += tree_files(&p);
                } else if meta.is_file() {
                    count += 1;
                }
            }
        }
        count
    }

    #[test]
    fn prepare_applies_early_synced_source_refs() {
        let (root, cache) = temp_dirs("early_refs");
        let payload = wav_bytes(48000, 1, 1.0, 440.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "early-1".into(),
            name: "early.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache);
        // UI syncs refs before prepare/download completes.
        let synced = core
            .sync_source_refs(&[SourceRefCount {
                source_id: "early-1".into(),
                count: 1,
            }])
            .unwrap();
        assert_eq!(synced.missing, vec!["early-1".to_string()]);
        install_complete_source(&core, &meta, &payload);
        assert_eq!(core.source_cache.ref_count(&meta), 1);
        // Tracked source can be deleted from cache even before it was opened.
        core.sync_source_refs(&[]).unwrap();
        assert_eq!(core.source_cache.entry_count(), 0);
        assert!(!core.source_cache.source_path(&meta).exists());
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn multiple_pin_owners_refcount_pcm_and_free_on_last_release() {
        let (root, cache) = temp_dirs("owner_refs");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "own-1".into(),
            name: "own.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache);
        install_complete_source(&core, &meta, &payload);
        core.open_source("own-1").unwrap();
        assert!(core.decode_chunk("own-1", 0).is_some());
        core.sync_owner_pins("view:own-1", &[("own-1".into(), 0)])
            .unwrap();
        core.sync_owner_pins("playback:c1", &[("own-1".into(), 0)])
            .unwrap();
        {
            let mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("own-1:0"), 2);
        }
        core.release_owner("view:own-1");
        {
            let mut mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("own-1:0"), 1);
            assert!(mem.get("own-1:0").is_some());
        }
        core.release_owner("playback:c1");
        {
            let mut mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("own-1:0"), 0);
            assert!(mem.get("own-1:0").is_none());
        }
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn closed_episode_peaks_stay_within_disk_budget_lru() {
        let payload = wav_bytes(48000, 1, 2.0, 550.0);
        let md5 = md5_hex(&payload);
        // First measure one compressed peaks file size with default budgets.
        let (probe_root, probe_cache) = temp_dirs("peaks_probe");
        let probe = AudioEditorCore::new(probe_root.clone(), probe_cache.clone());
        let probe_meta = SourceMeta {
            file_id: "probe".into(),
            name: "probe.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5.clone(),
        };
        install_complete_source(&probe, &probe_meta, &payload);
        probe.open_source("probe").unwrap();
        assert!(probe.build_peaks_step("probe", &[0, 1]).unwrap().fully_ready);
        probe.release_all();
        let one_peaks = probe.disk.total_bytes("peaks");
        assert!(one_peaks > 0);
        let _ = fs::remove_dir_all(probe_root.parent().unwrap());

        // Budget for exactly one peaks file: closing episode N keeps only its
        // peaks and evicts the previous one (LRU), always within budget.
        let (root, cache) = temp_dirs("peaks_budget_loop");
        let core = AudioEditorCore::with_budgets(
            root.clone(),
            cache.clone(),
            8 * 1024 * 1024,
            8 * 1024 * 1024,
            8 * 1024 * 1024,
            one_peaks,
            1024 * 1024,
        );
        let mut last_peaks: Option<PathBuf> = None;
        for i in 0..3 {
            let id = format!("peaks-ep-{i}");
            let meta = SourceMeta {
                file_id: id.clone(),
                name: "p.wav".into(),
                size_bytes: payload.len() as u64,
                md5: md5.clone(),
            };
            install_complete_source(&core, &meta, &payload);
            core.open_source(&id).unwrap();
            assert!(core.build_peaks_step(&id, &[0, 1]).unwrap().fully_ready);
            let peaks_path = core.disk.peaks_path(&id, meta.size_bytes, &meta.md5);
            assert!(peaks_path.exists());
            core.release_all();
            assert!(peaks_path.exists(), "latest closed episode peaks kept");
            if let Some(prev) = last_peaks.take() {
                assert!(!prev.exists(), "older peaks evicted by budget LRU");
            }
            last_peaks = Some(peaks_path);
            assert!(
                core.disk.total_bytes("peaks") <= one_peaks,
                "peaks disk {} > budget {}",
                core.disk.total_bytes("peaks"),
                one_peaks
            );
        }
        assert_eq!(core.disk.entry_count("peaks"), 1);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    /// Phase 5 benchmark (run explicitly): 10 consecutive episodes through the
    /// real cache/decode/peaks/edit/export/release pipeline with real fixtures.
    /// `cargo test --lib audio_editor::tests::bench_cache_loop_10_episodes -- --ignored --nocapture`
    #[tokio::test(flavor = "current_thread")]
    #[ignore]
    async fn bench_cache_loop_10_episodes() {
        use crate::audio_editor::engine::{EngineClip, StretchPreset};
        use crate::audio_editor::export::{render_export, ExportOptions, ExportRenderRequest};
        use crate::audio_editor::source::MIN_CHUNK_SIZE;

        let (root, cache) = temp_dirs("bench10");
        let export_dir = cache.join("exports");
        fs::create_dir_all(&export_dir).unwrap();
        let core = Arc::new(AudioEditorCore::new(root.clone(), cache.clone()));

        let flac = include_bytes!("fixtures/tone.flac").to_vec();
        let mp3 = include_bytes!("fixtures/tone.mp3").to_vec();
        let md5_flac = md5_hex(&flac);
        let md5_mp3 = md5_hex(&mp3);
        let flac_len = flac.len() as u64;
        let mp3_len = mp3.len() as u64;

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
        let server_thread = std::thread::spawn(move || {
            let flac = flac;
            let mp3 = mp3;
            loop {
                if stop_rx.try_recv().is_ok() {
                    break;
                }
                match server.recv_timeout(Duration::from_millis(20)) {
                    Ok(Some(req)) => {
                        let url = req.url().to_string();
                        let body = if url.contains("-dub") { &mp3 } else { &flac };
                        let range = req
                            .headers()
                            .iter()
                            .find(|h| {
                                h.field.as_str().as_str().eq_ignore_ascii_case("range")
                            })
                            .map(|h| h.value.as_str().to_string())
                            .unwrap_or_default();
                        let rest = range.trim_start_matches("bytes=");
                        let (start, end) = rest.split_once('-').unwrap_or(("0", "0"));
                        let start: usize = start.parse().unwrap_or(0);
                        let end: usize = end
                            .parse()
                            .unwrap_or(body.len().saturating_sub(1))
                            .min(body.len().saturating_sub(1));
                        let slice = body[start..=end].to_vec();
                        let resp = tiny_http::Response::from_data(slice)
                            .with_status_code(206)
                            .with_header(
                                tiny_http::Header::from_bytes(
                                    &b"Content-Range"[..],
                                    format!("bytes {start}-{end}/{}", body.len()).as_bytes(),
                                )
                                .unwrap(),
                            );
                        let _ = req.respond(resp);
                    }
                    Ok(None) | Err(_) => {}
                }
            }
        });

        let (mut baseline_ws, _) = process_memory_bytes();
        if baseline_ws == 0 {
            baseline_ws = 0;
        }
        let mut max_ws = baseline_ws;
        let mut process_peak_ws = baseline_ws;
        let mut max_pcm_ram = 0usize;
        let mut max_source_disk = 0u64;
        let mut max_pcm_disk = 0u64;
        let mut max_peaks_disk = 0u64;
        let mut max_seek_disk = 0u64;
        let mut max_episode_cache_total = 0u64;
        let mut first_episode_peak_ws = 0u64;
        let episodes = 10usize;
        for episode in 0..episodes {
            let src_id = format!("bench-{episode}-src");
            let dub_id = format!("bench-{episode}-dub");
            let src_meta = SourceMeta {
                file_id: src_id.clone(),
                name: "tone.flac".into(),
                size_bytes: flac_len,
                md5: md5_flac.clone(),
            };
            let dub_meta = SourceMeta {
                file_id: dub_id.clone(),
                name: "tone.mp3".into(),
                size_bytes: mp3_len,
                md5: md5_mp3.clone(),
            };
            for meta in [&src_meta, &dub_meta] {
                let downloaded = core
                    .download_chunk_with_base(meta, Some(MIN_CHUNK_SIZE), 0, "tok", &base_url)
                    .await
                    .unwrap();
                assert!(downloaded.complete);
            }
            core.sync_source_refs(&[
                SourceRefCount {
                    source_id: src_id.clone(),
                    count: 1,
                },
                SourceRefCount {
                    source_id: dub_id.clone(),
                    count: 1,
                },
            ])
            .unwrap();
            let src_info = core.open_source(&src_id).unwrap();
            let dub_info = core.open_source(&dub_id).unwrap();
            for info in [&src_info, &dub_info] {
                let sr = info.sample_rate.max(1);
                let chunks = ((info.duration_frames + u64::from(sr) - 1) / u64::from(sr)) as u64;
                for idx in 0..chunks {
                    assert!(core.decode_chunk(&info.source_id, idx).is_some());
                }
                let indices: Vec<u64> = (0..chunks).collect();
                let progress = core.build_peaks_step(&info.source_id, &indices).unwrap();
                assert!(progress.fully_ready);
                let view: Vec<u64> = indices.iter().take(2).copied().collect();
                core.set_view_pins(&info.source_id, &view).unwrap();
                core.sync_owner_pins(
                    &format!("playback:clip-{}", info.source_id),
                    &[(info.source_id.clone(), 0)],
                )
                .unwrap();
            }
            {
                let mem = core.pcm_mem.lock().unwrap();
                assert_eq!(mem.ref_count(&format!("{src_id}:0")), 2);
                assert_eq!(mem.ref_count(&format!("{dub_id}:0")), 2);
            }

            let project_sr = 48000u32;
            let clip_frames = 24000u64; // 0.5s export, keeps 10x4 formats quick
            let config = EngineConfig {
                sample_rate: project_sr,
                tracks: vec![
                    EngineTrack {
                        id: "t-src".into(),
                        volume_db: 0.0,
                        muted: false,
                        solo: false,
                        channels: src_info.channels,
                    },
                    EngineTrack {
                        id: "t-dub".into(),
                        volume_db: 0.0,
                        muted: false,
                        solo: false,
                        channels: dub_info.channels,
                    },
                ],
                clips: vec![
                    EngineClip {
                        id: "c-src".into(),
                        track_id: "t-src".into(),
                        source_id: src_id.clone(),
                        start_frame: 0,
                        duration_frames: clip_frames,
                        offset_frames: 0,
                        stretch: 1.0,
                        pitch_semitones: 0.0,
                        source_sample_rate: src_info.sample_rate,
                        formant_compensation: None,
                    },
                    EngineClip {
                        id: "c-dub".into(),
                        track_id: "t-dub".into(),
                        source_id: dub_id.clone(),
                        start_frame: 0,
                        duration_frames: clip_frames,
                        offset_frames: 0,
                        stretch: 1.0,
                        pitch_semitones: 0.0,
                        source_sample_rate: dub_info.sample_rate,
                        formant_compensation: None,
                    },
                ],
                formant_compensation: false,
                stretch_preset: StretchPreset::Speech,
            };
            let mut export_bytes = 0u64;
            let mut snapped_export_peak = 0u64;
            for (fmt, bit_depth) in [("wav", 16u32), ("flac", 24), ("mp3", 16), ("m4a", 16)] {
                let options = ExportOptions {
                    format: fmt.to_string(),
                    channels: "stereo".to_string(),
                    output_channels: 2,
                    channel_matrix: None,
                    sample_rate: project_sr,
                    bit_depth,
                    bit_rate_mode: "constant".to_string(),
                    quality: 2,
                    bitrate_kbps: 128,
                    flac_level: 1,
                };
                let request = ExportRenderRequest {
                    config: config.clone(),
                    options,
                };
                let out_path = export_dir.join(format!("bench-{episode}-{episode}.{fmt}"));
                let provider = CoreProvider { core: core.clone() };
                let artifact = render_export(&provider, &request, &out_path).unwrap();
                assert_eq!(artifact.format, fmt);
                assert!(artifact.size_bytes > 0);
                export_bytes += artifact.size_bytes;
                snapped_export_peak = snapped_export_peak.max(tree_bytes(&export_dir));
                // Success/skip deletes the temp artifact immediately.
                let _ = fs::remove_file(&out_path);
            }

            // Release pins and take "during episode" measurements.
            let (ws, peak_ws) = process_memory_bytes();
            let pcm_ram_used = core.pcm_mem.lock().unwrap().used_bytes();
            let source_disk = core.source_cache.total_bytes();
            let pcm_disk = core.disk.total_bytes("pcm");
            let peaks_disk = core.disk.total_bytes("peaks");
            let seek_disk = core.disk.total_bytes("seek");
            let actual_pcm_disk = tree_bytes(&cache.join("pcm"));
            let actual_peaks_disk = tree_bytes(&cache.join("peaks"));
            let actual_seek_disk = tree_bytes(&cache.join("seek"));
            let sources_dir = root.join("sources");
            let source_index_bytes = fs::metadata(sources_dir.join("index.json"))
                .map(|m| m.len())
                .unwrap_or(0);
            let actual_source_disk = tree_bytes(&sources_dir) - source_index_bytes;
            let episode_total = source_disk + pcm_disk + peaks_disk + seek_disk;
            assert_eq!(pcm_disk, actual_pcm_disk, "index matches PCM files on disk");
            assert_eq!(peaks_disk, actual_peaks_disk, "index matches peaks files on disk");
            assert_eq!(seek_disk, actual_seek_disk, "index matches seek files on disk");
            assert_eq!(source_disk, actual_source_disk, "source index matches disk");
            assert!(pcm_ram_used <= DEFAULT_PCM_MEMORY_BUDGET_BYTES);
            assert!(pcm_disk <= DEFAULT_PCM_DISK_BUDGET_BYTES);
            assert!(peaks_disk <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
            assert!(seek_disk <= DEFAULT_SEEK_DISK_BUDGET_BYTES);
            assert!(source_disk <= DEFAULT_SOURCE_DISK_BUDGET_BYTES);
            max_ws = max_ws.max(ws);
            process_peak_ws = process_peak_ws.max(peak_ws);
            max_pcm_ram = max_pcm_ram.max(pcm_ram_used);
            max_source_disk = max_source_disk.max(source_disk);
            max_pcm_disk = max_pcm_disk.max(pcm_disk);
            max_peaks_disk = max_peaks_disk.max(peaks_disk);
            max_seek_disk = max_seek_disk.max(seek_disk);
            max_episode_cache_total = max_episode_cache_total.max(episode_total);
            if episode == 0 {
                first_episode_peak_ws = ws;
            }

            let src_file = core.source_cache.source_path(&src_meta);
            let dub_file = core.source_cache.source_path(&dub_meta);
            let src_peaks = core
                .disk
                .peaks_path(&src_id, src_meta.size_bytes, &src_meta.md5);
            let dub_peaks = core
                .disk
                .peaks_path(&dub_id, dub_meta.size_bytes, &dub_meta.md5);
            let src_chunk = core
                .disk
                .chunk_path(&src_id, src_meta.size_bytes, &src_meta.md5, 0);
            let src_seek = core
                .disk
                .seek_path(&src_id, src_meta.size_bytes, &src_meta.md5);
            assert!(src_file.exists() && dub_file.exists());
            assert!(src_peaks.exists() && src_chunk.exists() && src_seek.exists());

            let mode = if episode % 2 == 0 {
                // Deleting the last clip: refcount 0 releases everything.
                core.sync_source_refs(&[]).unwrap();
                assert!(!src_file.exists() && !dub_file.exists());
                assert!(!src_peaks.exists() && !dub_peaks.exists());
                assert!(!src_chunk.exists() && !src_seek.exists());
                assert_eq!(core.disk.total_bytes("pcm"), 0);
                assert_eq!(core.disk.total_bytes("seek"), 0);
                if episode == 0 {
                    // No earlier closed episode kept peaks -> disk is empty.
                    assert_eq!(core.disk.total_bytes("peaks"), 0);
                }
                assert!(core.disk.total_bytes("peaks") <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
                "sync-zero"
            } else {
                // Closing/switching the editor: release PCM RAM + source/PCM/seek
                // disk caches; peaks stay in the disk LRU budget.
                core.release_all();
                assert!(!src_file.exists() && !dub_file.exists());
                assert!(!src_chunk.exists() && !src_seek.exists());
                assert!(src_peaks.exists(), "peaks cached across editor close");
                assert_eq!(core.disk.total_bytes("pcm"), 0);
                assert_eq!(core.disk.total_bytes("seek"), 0);
                assert!(core.disk.total_bytes("peaks") <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
                "dispose"
            };
            assert_eq!(core.pcm_mem.lock().unwrap().used_bytes(), 0);
            assert_eq!(core.pcm_mem.lock().unwrap().len(), 0);
            assert_eq!(core.source_cache.entry_count(), 0);
            assert_eq!(core.source_cache.total_bytes(), 0);
            assert!(core.inflight.lock().unwrap().is_empty());
            let (after_ws, _) = process_memory_bytes();
            let after_source = core.source_cache.total_bytes();
            let after_pcm = core.disk.total_bytes("pcm");
            let after_peaks = core.disk.total_bytes("peaks");
            let after_seek = core.disk.total_bytes("seek");
            let after_total = after_source + after_pcm + after_peaks + after_seek;
            eprintln!(
                "episode {:02}: during ws={} MiB pcm_ram={} B source={} B pcm_disk={} B peaks={} B seek={} B total={} B export_bytes={} B export_dir_peak={} B | release={} after ws={} MiB source={} B pcm_disk={} B peaks={} B seek={} B total={} B",
                episode,
                ws / (1024 * 1024),
                pcm_ram_used,
                source_disk,
                pcm_disk,
                peaks_disk,
                seek_disk,
                episode_total,
                export_bytes,
                snapped_export_peak,
                mode,
                after_ws / (1024 * 1024),
                after_source,
                after_pcm,
                after_peaks,
                after_seek,
                after_total
            );
            assert!(after_source == 0 && after_pcm == 0 && after_seek == 0);
        }

        let _ = stop_tx.send(());
        let _ = server_thread.join();
        let (final_ws, _) = process_memory_bytes();
        let final_peaks = core.disk.total_bytes("peaks");
        let final_peaks_files = tree_files(&cache.join("peaks"));
        let final_cache_files = tree_files(&cache);
        core.release_all();
        // After final dispose source files gone; peaks still within budget.
        assert_eq!(core.source_cache.total_bytes(), 0);
        assert_eq!(core.disk.total_bytes("pcm"), 0);
        assert_eq!(core.disk.total_bytes("seek"), 0);
        assert!(final_peaks <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
        eprintln!(
            "BENCH SUMMARY episodes={} baseline_ws={} MiB final_ws={} MiB max_ws={} MiB episode0_ws={} MiB process_peak_ws={} MiB max_pcm_ram={} B max_source_disk={} B max_pcm_disk={} B max_peaks_disk={} B max_seek_disk={} B max_episode_cache_total={} B final_peaks_disk={} B final_peaks_files={} total_cache_files_before_cleanup={} budgets_pcm_ram={} pcm_disk={} peaks_disk={} seek_disk={} source_disk={}",
            episodes,
            baseline_ws / (1024 * 1024),
            final_ws / (1024 * 1024),
            max_ws / (1024 * 1024),
            first_episode_peak_ws / (1024 * 1024),
            process_peak_ws / (1024 * 1024),
            max_pcm_ram,
            max_source_disk,
            max_pcm_disk,
            max_peaks_disk,
            max_seek_disk,
            max_episode_cache_total,
            final_peaks,
            final_peaks_files,
            final_cache_files,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            DEFAULT_SOURCE_DISK_BUDGET_BYTES
        );
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_files_spill_to_temp_and_decode_serves_without_source_files() {
        use crate::audio_editor::workspace_cache::WorkspaceTier;
        let (root, cache) = temp_dirs("ws_tiers");
        let payload_a = wav_bytes(48000, 2, 2.0, 440.0);
        let payload_b = wav_bytes(48000, 2, 1.0, 660.0);
        let meta_a = SourceMeta {
            file_id: "ws-a".into(),
            name: "a.wav".into(),
            size_bytes: payload_a.len() as u64,
            md5: md5_hex(&payload_a),
        };
        let meta_b = SourceMeta {
            file_id: "ws-b".into(),
            name: "b.wav".into(),
            size_bytes: payload_b.len() as u64,
            md5: md5_hex(&payload_b),
        };
        let one = payload_a.len() as u64;
        let workspace_budget = one + 1024;
        let core = AudioEditorCore::with_budgets_and_workspace(
            root.clone(),
            cache.clone(),
            DEFAULT_SOURCE_DISK_BUDGET_BYTES,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            workspace_budget,
        );
        let source_file_a = install_complete_source(&core, &meta_a, &payload_a);
        let source_file_b = install_complete_source(&core, &meta_b, &payload_b);
        let key_a = SourceCache::entry_key(&meta_a);
        let key_b = SourceCache::entry_key(&meta_b);
        assert!(!core.workspace_files.contains(&key_a));

        core.open_source("ws-a").unwrap();
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Ram));
        core.open_source("ws-b").unwrap();
        // Second open exceeds the RAM budget -> LRU entry a spills to temp.
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&key_b), Some(WorkspaceTier::Ram));
        assert_eq!(
            core.workspace_files.ram_used_bytes(),
            payload_b.len() as u64
        );
        assert!(core.workspace_files.ram_used_bytes() <= workspace_budget);
        assert_eq!(core.workspace_files.temp_used_bytes(), one);
        assert_eq!(core.workspace_files.temp_file_count(), 1);
        assert_eq!(tree_bytes(core.workspace_files.temp_dir()), one);
        assert_eq!(
            core.workspace_files.read_range(&key_a, 0, 4).unwrap(),
            b"RIFF"
        );

        // Workspace reads/decodes continue from RAM + temp even after the
        // original source files are gone (no re-download, no re-prepare).
        fs::remove_file(&source_file_a).unwrap();
        fs::remove_file(&source_file_b).unwrap();
        assert!(core.decode_chunk("ws-a", 0).is_some());
        assert!(core.decode_chunk("ws-b", 0).is_some());
        assert_eq!(core.pcm_window("ws-a", 0, 64).unwrap().frames, 64);

        // Temp failure is reported with a clear code and leaves open/source
        // metadata intact; the other workspace file keeps working.
        let temp_path = fs::read_dir(core.workspace_files.temp_dir())
            .unwrap()
            .flatten()
            .next()
            .map(|e| e.path())
            .unwrap();
        fs::remove_file(&temp_path).unwrap();
        let err = core.pcm_window("ws-a", 48000, 48064).unwrap_err();
        assert_eq!(err.code, "workspace_temp_corrupt");
        assert!(err.message.contains(&key_a), "context missing: {}", err.message);
        assert!(core.get_open("ws-a").is_some(), "source open state must survive");
        assert!(core.decode_chunk("ws-b", 0).is_some(), "other file still readable");

        core.release_source("ws-a");
        assert!(!core.workspace_files.contains(&key_a));
        assert!(core.workspace_files.contains(&key_b));
        core.release_all();
        assert_eq!(core.workspace_files.entry_count(), 0);
        assert_eq!(core.workspace_files.ram_used_bytes(), 0);
        assert_eq!(core.workspace_files.temp_used_bytes(), 0);
        assert_eq!(tree_files(core.workspace_files.temp_dir()), 0);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[tokio::test]
    async fn download_chunk_populates_workspace_cache_for_partial_and_complete_sources() {
        use crate::audio_editor::source::MIN_CHUNK_SIZE;
        use crate::audio_editor::workspace_cache::WorkspaceTier;
        let (root, cache) = temp_dirs("ws_download");
        let payload = wav_bytes(48000, 2, 22.0, 440.0);
        assert!(payload.len() as u64 > MIN_CHUNK_SIZE);
        let md5 = md5_hex(&payload);
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let payload_srv = payload.clone();
        let server_thread = std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) else {
                    break;
                };
                let range = req
                    .headers()
                    .iter()
                    .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("range"))
                    .map(|h| h.value.as_str().to_string())
                    .unwrap_or_default();
                let rest = range.trim_start_matches("bytes=");
                let (s, e) = rest.split_once('-').unwrap();
                let start: usize = s.parse().unwrap();
                let end: usize = e.parse().unwrap();
                let slice = payload_srv[start..=end].to_vec();
                let resp = tiny_http::Response::from_data(slice)
                    .with_status_code(206)
                    .with_header(
                        tiny_http::Header::from_bytes(
                            &b"Content-Range"[..],
                            format!("bytes {start}-{end}/{}", payload_srv.len()).as_bytes(),
                        )
                        .unwrap(),
                    );
                let _ = req.respond(resp);
            }
        });
        let meta = SourceMeta {
            file_id: "ws-dl".into(),
            name: "dl.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        let key = SourceCache::entry_key(&meta);
        let chunk_len = MIN_CHUNK_SIZE as usize;
        let first = core
            .download_chunk_with_base(&meta, Some(MIN_CHUNK_SIZE), 0, "tok", &base_url)
            .await
            .unwrap();
        assert!(!first.complete);
        assert_eq!(core.workspace_files.tier_of(&key), Some(WorkspaceTier::Ram));
        assert_eq!(
            core.workspace_files.read_range(&key, 0, chunk_len).unwrap(),
            payload[..chunk_len]
        );
        // Partial open reads metadata + chunk 0 straight from the workspace file.
        let partial = core.open_source("ws-dl").unwrap();
        assert_eq!(partial.format, "wav");
        assert!(core.decode_chunk("ws-dl", 0).is_some());

        let second = core
            .download_chunk_with_base(&meta, Some(MIN_CHUNK_SIZE), 1, "tok", &base_url)
            .await
            .unwrap();
        assert!(second.complete);
        assert_eq!(core.workspace_files.read_all(&key).unwrap(), payload);
        assert!(core.decode_chunk("ws-dl", 1).is_some());
        // Complete open reuses the already-loaded workspace entry.
        let full = core.open_source("ws-dl").unwrap();
        assert_eq!(full.duration_frames, partial.duration_frames);
        core.release_all();
        assert_eq!(core.workspace_files.entry_count(), 0);
        assert_eq!(tree_files(core.workspace_files.temp_dir()), 0);
        server_thread.join().unwrap();
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    fn install_large_sparse_wav(
        core: &AudioEditorCore,
        id: &str,
        file_bytes: u64,
    ) -> SourceMeta {
        let meta = SourceMeta {
            file_id: id.into(),
            name: format!("{id}.wav"),
            size_bytes: file_bytes,
            md5: String::new(),
        };
        let prepared = core.prepare(&meta, None).unwrap();
        let data_len = (file_bytes - 44) as u32;
        let channels = 1u16;
        let sample_rate = 48000u32;
        let block_align = channels * 2;
        let mut header = Vec::with_capacity(44);
        header.extend_from_slice(b"RIFF");
        header.extend_from_slice(&(36 + data_len).to_le_bytes());
        header.extend_from_slice(b"WAVE");
        header.extend_from_slice(b"fmt ");
        header.extend_from_slice(&16u32.to_le_bytes());
        header.extend_from_slice(&1u16.to_le_bytes());
        header.extend_from_slice(&channels.to_le_bytes());
        header.extend_from_slice(&sample_rate.to_le_bytes());
        header.extend_from_slice(&(sample_rate * u32::from(block_align)).to_le_bytes());
        header.extend_from_slice(&block_align.to_le_bytes());
        header.extend_from_slice(&16u16.to_le_bytes());
        header.extend_from_slice(b"data");
        header.extend_from_slice(&data_len.to_le_bytes());
        {
            use std::io::{Seek, SeekFrom};
            let mut file = fs::OpenOptions::new()
                .write(true)
                .open(&prepared.path)
                .unwrap();
            file.seek(SeekFrom::Start(0)).unwrap();
            file.write_all(&header).unwrap();
        }
        let mut sidecar = PathBuf::from(&prepared.path);
        let mut os = sidecar.as_os_str().to_os_string();
        os.push(".chunks");
        sidecar = PathBuf::from(os);
        let bitmap = serde_json::json!({
            "version": 1,
            "chunkSize": prepared.chunk_size,
            "chunkCount": prepared.chunk_count,
            "sizeBytes": meta.size_bytes,
            "md5": "",
            "done": (0..prepared.chunk_count).collect::<Vec<u32>>(),
        });
        fs::write(sidecar, serde_json::to_vec(&bitmap).unwrap()).unwrap();
        let done = core.prepare(&meta, None).unwrap();
        assert!(done.complete);
        meta
    }

    /// Acceptance (run explicitly): load 900 MiB of real workspace files
    /// through the default 700 MiB RAM budget; verify RAM cap, temp spill,
    /// transparent temp reads/decodes without source files, and cleanup.
    /// `cargo test --manifest-path src-tauri/Cargo.toml --lib audio_editor::tests::acceptance_workspace_files_700mb_ram_temp -- --ignored --nocapture --test-threads=1`
    #[test]
    #[ignore]
    fn acceptance_workspace_files_700mb_ram_temp() {
        use crate::audio_editor::workspace_cache::{
            WorkspaceTier, DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES,
        };
        use std::time::Instant;
        let file_size = 300u64 * 1024 * 1024; // 300 MiB each, 3 files = 900 MiB
        let (root, cache) = temp_dirs("ws_accept_700");
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        assert_eq!(
            core.workspace_files.ram_budget_bytes(),
            DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES
        );
        let ids = ["ws-big-1", "ws-big-2", "ws-big-3"];
        let metas: Vec<SourceMeta> = ids
            .iter()
            .map(|id| install_large_sparse_wav(&core, id, file_size))
            .collect();
        let keys: Vec<String> = metas
            .iter()
            .map(|meta| SourceCache::entry_key(meta))
            .collect();
        let (baseline_ws, _) = process_memory_bytes();
        for (id, _meta) in ids.iter().zip(metas.iter()) {
            let started = Instant::now();
            let info = core.open_source(id).unwrap();
            assert_eq!(info.size_bytes, file_size);
            eprintln!(
                "open {id}: elapsed={} ms workspace ram={} B temp={} B entries={}",
                started.elapsed().as_millis(),
                core.workspace_files.ram_used_bytes(),
                core.workspace_files.temp_used_bytes(),
                core.workspace_files.entry_count()
            );
        }
        let (loaded_ws, peak_ws) = process_memory_bytes();
        let ram_used = core.workspace_files.ram_used_bytes();
        let temp_used = core.workspace_files.temp_used_bytes();
        let actual_temp = tree_bytes(core.workspace_files.temp_dir());
        let (temp_dir_meta_len, temp_files) = {
            let mut len = 0u64;
            let mut count = 0usize;
            for entry in fs::read_dir(core.workspace_files.temp_dir())
                .unwrap()
                .flatten()
            {
                if entry.path().is_file() {
                    len += entry.metadata().unwrap().len();
                    count += 1;
                }
            }
            (len, count)
        };
        eprintln!(
            "ACCEPTANCE loaded: files={} total_loaded_bytes={} ram_budget={} ram_used={} temp_used={} entries={} tiers=[{:?},{:?},{:?}] actual_temp_bytes={} actual_temp_metadata_bytes={} temp_files={} baseline_rss={} MiB loaded_rss={} MiB peak_rss={} MiB",
            3,
            file_size * 3,
            DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES,
            ram_used,
            temp_used,
            core.workspace_files.entry_count(),
            core.workspace_files.tier_of(&keys[0]),
            core.workspace_files.tier_of(&keys[1]),
            core.workspace_files.tier_of(&keys[2]),
            actual_temp,
            temp_dir_meta_len,
            temp_files,
            baseline_ws / (1024 * 1024),
            loaded_ws / (1024 * 1024),
            peak_ws / (1024 * 1024),
        );
        assert_eq!(core.workspace_files.tier_of(&keys[0]), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&keys[1]), Some(WorkspaceTier::Ram));
        assert_eq!(core.workspace_files.tier_of(&keys[2]), Some(WorkspaceTier::Ram));
        assert!(ram_used <= DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES);
        assert_eq!(ram_used, 2 * file_size);
        assert_eq!(temp_used, file_size);
        assert_eq!(actual_temp, file_size);
        assert_eq!(temp_files, 1);
        // Transparent range read from the temp tier.
        let header = core.workspace_files.read_range(&keys[0], 0, 12).unwrap();
        assert_eq!(&header[..4], b"RIFF");
        let started = Instant::now();
        let probe = core
            .workspace_files
            .read_range(&keys[0], 200 * 1024 * 1024, 4 * 1024 * 1024)
            .unwrap();
        let temp_read_ms = started.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(probe.len(), 4 * 1024 * 1024);
        assert!(probe.iter().all(|b| *b == 0));
        // Remove the sparse drive-cache files: decode must still work from
        // workspace RAM/temp (no re-download, no re-prepare).
        for meta in &metas {
            fs::remove_file(core.source_cache.source_path(meta)).unwrap();
        }
        let started = Instant::now();
        let temp_chunk = core.decode_chunk(ids[0], 0).unwrap();
        let temp_decode_ms = started.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(temp_chunk.frames, 48000);
        let ram_chunk = core.decode_chunk(ids[2], 0).unwrap();
        assert_eq!(ram_chunk.frames, 48000);
        let (after_decode_ws, _) = process_memory_bytes();
        eprintln!(
            "ACCEPTANCE read/decode after deleting source files: temp_range_4MiB_ms={:.2} temp_decode_chunk_ms={:.2} pcm_ram_bytes={} rss_after_decode={} MiB",
            temp_read_ms,
            temp_decode_ms,
            core.pcm_mem.lock().unwrap().used_bytes(),
            after_decode_ws / (1024 * 1024)
        );
        core.release_all();
        assert_eq!(core.workspace_files.entry_count(), 0);
        assert_eq!(core.workspace_files.ram_used_bytes(), 0);
        assert_eq!(core.workspace_files.temp_used_bytes(), 0);
        assert_eq!(tree_files(core.workspace_files.temp_dir()), 0);
        assert_eq!(tree_bytes(core.workspace_files.temp_dir()), 0);
        eprintln!(
            "ACCEPTANCE cleanup: entries={} ram={} B temp={} B temp_files={}",
            core.workspace_files.entry_count(),
            core.workspace_files.ram_used_bytes(),
            core.workspace_files.temp_used_bytes(),
            tree_files(core.workspace_files.temp_dir())
        );
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    fn sample_project_json(episode: u64) -> String {
        serde_json::json!({
            "schemaVersion": 1,
            "savedAt": 1_700_000_000_000u64,
            "episode": episode,
            "edl": {"sampleRate": 48000, "tracks": [], "clips": []},
            "sources": [],
            "view": {"framesPerPixel": 600, "viewStartFrame": 0}
        })
        .to_string()
    }

    fn dir_temp_files(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .map(|rd| {
                rd.flatten()
                    .filter(|e| e.path().is_file())
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .filter(|name| name.ends_with(".tmp"))
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    #[test]
    fn workspace_leave_return_before_deadline_keeps_ram_temp_without_reload() {
        use crate::audio_editor::workspace_cache::WorkspaceTier;
        use crate::audio_editor::workspace_retention::load_manifest;
        let (root, cache) = temp_dirs("ws_leave_return");
        let payload_a = wav_bytes(48000, 2, 2.0, 440.0);
        let payload_b = wav_bytes(48000, 2, 1.0, 660.0);
        let meta_a = SourceMeta {
            file_id: "ws-a".into(),
            name: "a.wav".into(),
            size_bytes: payload_a.len() as u64,
            md5: md5_hex(&payload_a),
        };
        let meta_b = SourceMeta {
            file_id: "ws-b".into(),
            name: "b.wav".into(),
            size_bytes: payload_b.len() as u64,
            md5: md5_hex(&payload_b),
        };
        let one = payload_a.len() as u64;
        let core = AudioEditorCore::with_budgets_and_workspace(
            root.clone(),
            cache.clone(),
            DEFAULT_SOURCE_DISK_BUDGET_BYTES,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            one + 1024,
        );
        let entered = core.enter_workspace("episode-271", Some(300)).unwrap();
        assert!(entered.active);
        assert_eq!(entered.retention_seconds, Some(300));
        let ws_dir = core.workspace_dir_for("episode-271");
        let source_file_a = install_complete_source(&core, &meta_a, &payload_a);
        let source_file_b = install_complete_source(&core, &meta_b, &payload_b);
        let key_a = SourceCache::entry_key(&meta_a);
        let key_b = SourceCache::entry_key(&meta_b);
        core.open_source("ws-a").unwrap();
        core.open_source("ws-b").unwrap();
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&key_b), Some(WorkspaceTier::Ram));
        assert!(core.decode_chunk("ws-a", 0).is_some());
        assert!(core.decode_chunk("ws-b", 0).is_some());
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert!(manifest.active);
        assert_eq!(manifest.owner_pid, std::process::id());
        assert_eq!(manifest.retention_seconds, Some(300));
        assert_eq!(manifest.deadline_ms, None);
        assert_eq!(manifest.sources.len(), 2, "sources persisted for orphan sweep");
        let temp_files_before = dir_temp_files(&ws_dir);
        assert_eq!(temp_files_before.len(), 1);

        let left = core.leave_workspace(Some(300)).unwrap();
        assert!(!left.active);
        assert_eq!(left.workspace_id.as_deref(), Some("episode-271"));
        let left_at = left.left_at_ms.unwrap();
        assert_eq!(left.deadline_ms, Some(left_at + 300_000));
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert!(!manifest.active);
        assert_eq!(manifest.left_at_ms, Some(left_at));
        assert_eq!(manifest.deadline_ms, Some(left_at + 300_000));
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&key_b), Some(WorkspaceTier::Ram));
        assert_eq!(dir_temp_files(&ws_dir), temp_files_before);
        assert!(source_file_a.exists() && source_file_b.exists());

        // Return before the deadline: active again, no reload/reprepare, files intact.
        let resumed = core.enter_workspace("episode-271", Some(300)).unwrap();
        assert!(resumed.active);
        assert_eq!(resumed.deadline_ms, None);
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert!(manifest.active);
        assert_eq!(manifest.deadline_ms, None);
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&key_b), Some(WorkspaceTier::Ram));
        assert_eq!(dir_temp_files(&ws_dir), temp_files_before);
        let prepared = core.prepare(&meta_a, None).unwrap();
        assert!(prepared.complete, "source stays downloaded; no re-fetch");
        core.open_source("ws-a").unwrap();
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(dir_temp_files(&ws_dir), temp_files_before);
        assert!(core.decode_chunk("ws-a", 0).is_some());
        assert!(source_file_a.exists() && source_file_b.exists());
        core.release_all();
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_expiry_deletes_ram_temp_and_keeps_project_store() {
        use crate::audio_editor::workspace_retention::{load_manifest, manifest_path};
        let (root, cache) = temp_dirs("ws_expire_project");
        let payload_a = wav_bytes(48000, 2, 2.0, 440.0);
        let payload_b = wav_bytes(48000, 2, 1.0, 660.0);
        let meta_a = SourceMeta {
            file_id: "exp-a".into(),
            name: "a.wav".into(),
            size_bytes: payload_a.len() as u64,
            md5: md5_hex(&payload_a),
        };
        let meta_b = SourceMeta {
            file_id: "exp-b".into(),
            name: "b.wav".into(),
            size_bytes: payload_b.len() as u64,
            md5: md5_hex(&payload_b),
        };
        let one = payload_a.len() as u64;
        let core = AudioEditorCore::with_budgets_and_workspace(
            root.clone(),
            cache.clone(),
            DEFAULT_SOURCE_DISK_BUDGET_BYTES,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            one + 1024,
        );
        core.enter_workspace("episode-exp", Some(1)).unwrap();
        let ws_dir = core.workspace_dir_for("episode-exp");
        let source_file_a = install_complete_source(&core, &meta_a, &payload_a);
        let source_file_b = install_complete_source(&core, &meta_b, &payload_b);
        core.open_source("exp-a").unwrap();
        core.open_source("exp-b").unwrap();
        assert!(core.decode_chunk("exp-a", 0).is_some());
        let project_json = sample_project_json(271);
        project_store::save_project(&root, &project_json).unwrap();
        let project_file = project_store::project_path(&root);
        let project_before = fs::read(&project_file).unwrap();

        let left = core.leave_workspace(Some(1)).unwrap();
        let left_at = left.left_at_ms.unwrap();
        let deadline = left.deadline_ms.unwrap();
        assert_eq!(deadline, left_at + 1000);
        assert!(load_manifest(&ws_dir).unwrap().is_some());

        let early = core.sweep_expired_workspaces_at(deadline - 1).unwrap();
        assert!(early.expired.is_empty());
        assert_eq!(core.workspace_files.entry_count(), 2);
        assert!(ws_dir.exists() && source_file_a.exists() && source_file_b.exists());

        let expired = core.sweep_expired_workspaces_at(deadline).unwrap();
        assert_eq!(expired.expired, vec!["episode-exp".to_string()]);
        assert_eq!(core.workspace_files.entry_count(), 0);
        assert_eq!(core.workspace_files.ram_used_bytes(), 0);
        assert_eq!(core.workspace_files.temp_used_bytes(), 0);
        assert!(!ws_dir.exists(), "workspace temp dir removed");
        assert!(!manifest_path(&ws_dir).exists());
        assert!(!source_file_a.exists() && !source_file_b.exists());
        assert!(core.open.lock().unwrap().is_empty());
        assert!(core.registry.lock().unwrap().is_empty());
        assert!(core.pcm_window("exp-a", 0, 8).is_err());

        assert!(project_file.exists(), "project file preserved");
        assert_eq!(fs::read(&project_file).unwrap(), project_before);
        let loaded = project_store::load_project(&root).unwrap();
        assert_eq!(loaded.content.as_deref(), Some(project_json.as_str()));
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_never_retention_keeps_files_and_cancels_deadlines() {
        use crate::audio_editor::workspace_retention::load_manifest;
        let (root, cache) = temp_dirs("ws_never");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let meta = SourceMeta {
            file_id: "never-1".into(),
            name: "never.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        core.enter_workspace("episode-never", Some(1)).unwrap();
        let ws_dir = core.workspace_dir_for("episode-never");
        let source_file = install_complete_source(&core, &meta, &payload);
        core.open_source("never-1").unwrap();
        let key = SourceCache::entry_key(&meta);
        let left = core.leave_workspace(None).unwrap();
        assert_eq!(left.retention_seconds, None);
        assert_eq!(left.deadline_ms, None);
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert_eq!(manifest.retention_seconds, None);
        assert_eq!(manifest.deadline_ms, None);
        let far = workspace_retention::now_unix_ms() + 365 * 24 * 3600 * 1000;
        assert!(core.sweep_expired_workspaces_at(far).unwrap().expired.is_empty());
        assert!(core.workspace_files.contains(&key));
        assert!(source_file.exists() && ws_dir.exists());

        // Shortening while inactive recomputes from the leave timestamp.
        let left_at = manifest.left_at_ms.unwrap();
        core.set_workspace_retention(Some(10)).unwrap();
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert_eq!(manifest.deadline_ms, Some(left_at + 10_000));
        assert!(core.sweep_expired_workspaces_at(left_at + 9_999).unwrap().expired.is_empty());
        assert!(core.workspace_files.contains(&key));
        let expired = core.sweep_expired_workspaces_at(left_at + 10_000).unwrap();
        assert_eq!(expired.expired, vec!["episode-never".to_string()]);
        assert!(!core.workspace_files.contains(&key));
        assert!(!source_file.exists() && !ws_dir.exists());

        // Never cancels an existing deadline.
        let meta2 = SourceMeta {
            file_id: "never-2".into(),
            name: "never2.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        core.enter_workspace("episode-cancel", Some(60)).unwrap();
        let ws_dir2 = core.workspace_dir_for("episode-cancel");
        install_complete_source(&core, &meta2, &payload);
        core.open_source("never-2").unwrap();
        let left2 = core.leave_workspace(Some(60)).unwrap();
        assert!(left2.deadline_ms.is_some());
        core.set_workspace_retention(None).unwrap();
        let manifest2 = load_manifest(&ws_dir2).unwrap().unwrap();
        assert_eq!(manifest2.retention_seconds, None);
        assert_eq!(manifest2.deadline_ms, None);
        assert!(core.sweep_expired_workspaces_at(far).unwrap().expired.is_empty());
        assert!(core.workspace_files.contains(&SourceCache::entry_key(&meta2)));
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_retention_change_recomputes_and_never_expires_active() {
        use crate::audio_editor::workspace_retention::load_manifest;
        let (root, cache) = temp_dirs("ws_change");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let meta_a = SourceMeta {
            file_id: "chg-a".into(),
            name: "a.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        core.enter_workspace("episode-active", Some(60)).unwrap();
        let active_dir = core.workspace_dir_for("episode-active");
        install_complete_source(&core, &meta_a, &payload);
        core.open_source("chg-a").unwrap();
        let key_a = SourceCache::entry_key(&meta_a);

        // TTL changes and huge sweep timestamps never delete the active workspace.
        core.set_workspace_retention(Some(1)).unwrap();
        let manifest = load_manifest(&active_dir).unwrap().unwrap();
        assert!(manifest.active);
        assert_eq!(manifest.retention_seconds, Some(1));
        assert_eq!(manifest.deadline_ms, None);
        let far = workspace_retention::now_unix_ms() + 10_000_000;
        assert!(core.sweep_expired_workspaces_at(far).unwrap().expired.is_empty());
        assert!(core.workspace_files.contains(&key_a));
        assert!(active_dir.exists());

        let left = core.leave_workspace(Some(60)).unwrap();
        let left_at = left.left_at_ms.unwrap();
        assert_eq!(left.deadline_ms, Some(left_at + 60_000));
        // Extend then shorten: deadline always recomputed from leave time.
        core.set_workspace_retention(Some(120)).unwrap();
        let manifest = load_manifest(&active_dir).unwrap().unwrap();
        assert_eq!(manifest.deadline_ms, Some(left_at + 120_000));
        assert!(core
            .sweep_expired_workspaces_at(left_at + 70_000)
            .unwrap()
            .expired
            .is_empty());
        core.set_workspace_retention(Some(30)).unwrap();
        let manifest = load_manifest(&active_dir).unwrap().unwrap();
        assert_eq!(manifest.deadline_ms, Some(left_at + 30_000));
        assert!(core
            .sweep_expired_workspaces_at(left_at + 29_999)
            .unwrap()
            .expired
            .is_empty());
        let expired = core
            .sweep_expired_workspaces_at(left_at + 30_000)
            .unwrap();
        assert_eq!(expired.expired, vec!["episode-active".to_string()]);
        assert!(!core.workspace_files.contains(&key_a));
        assert!(!active_dir.exists());

        // A second active workspace is protected while an older inactive one expires.
        let core2 = AudioEditorCore::new(root.clone(), cache.clone());
        core2.enter_workspace("episode-old", Some(10)).unwrap();
        let old_dir = core2.workspace_dir_for("episode-old");
        let meta_old = SourceMeta {
            file_id: "chg-old".into(),
            name: "old.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        install_complete_source(&core2, &meta_old, &payload);
        core2.open_source("chg-old").unwrap();
        let old_left = core2.leave_workspace(Some(10)).unwrap();
        core2.enter_workspace("episode-new", Some(60)).unwrap();
        let new_dir = core2.workspace_dir_for("episode-new");
        assert_ne!(old_dir, new_dir, "each workspace owns its own temp dir");
        let meta_new = SourceMeta {
            file_id: "chg-new".into(),
            name: "new.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        install_complete_source(&core2, &meta_new, &payload);
        core2.open_source("chg-new").unwrap();
        let new_key = SourceCache::entry_key(&meta_new);
        let prior = load_manifest(&new_dir).unwrap().unwrap();
        let expired = core2
            .sweep_expired_workspaces_at(old_left.deadline_ms.unwrap())
            .unwrap();
        assert_eq!(expired.expired, vec!["episode-old".to_string()]);
        assert!(!old_dir.exists());
        assert!(new_dir.exists());
        assert_eq!(load_manifest(&new_dir).unwrap().unwrap().active, true);
        assert!(core2.workspace_files.contains(&new_key));
        assert!(core2.workspace_files.tier_of(&new_key).is_some());
        let _ = prior;
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_ttl_persists_across_restart_and_cleans_stale_orphans() {
        use crate::audio_editor::workspace_retention::{
            load_manifest, now_unix_ms, save_manifest,
        };
        let (root, cache) = temp_dirs("ws_restart");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let make_meta = |id: &str| SourceMeta {
            file_id: id.into(),
            name: format!("{id}.wav"),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };

        // A: inactive workspace expires while the app is restarted.
        let meta_a = make_meta("restart-a");
        {
            let core = AudioEditorCore::new(root.clone(), cache.clone());
            core.enter_workspace("episode-restart-a", Some(1)).unwrap();
            install_complete_source(&core, &meta_a, &payload);
            core.open_source("restart-a").unwrap();
            core.leave_workspace(Some(1)).unwrap();
            assert!(core.workspace_dir_for("episode-restart-a").exists());
            assert!(core.source_cache.source_path(&meta_a).exists());
        }
        std::thread::sleep(Duration::from_millis(1100));
        {
            let core2 = AudioEditorCore::new(root.clone(), cache.clone());
            assert!(!core2.workspace_dir_for("episode-restart-a").exists());
            assert!(!core2.source_cache.source_path(&meta_a).exists());
        }

        // B: unexpired workspace survives restart, then expires at its deadline.
        let meta_b = make_meta("restart-b");
        let deadline_b;
        {
            let core = AudioEditorCore::new(root.clone(), cache.clone());
            core.enter_workspace("episode-restart-b", Some(300)).unwrap();
            install_complete_source(&core, &meta_b, &payload);
            core.open_source("restart-b").unwrap();
            deadline_b = core.leave_workspace(Some(300)).unwrap().deadline_ms.unwrap();
            assert!(core.workspace_dir_for("episode-restart-b").exists());
        }
        {
            let core2 = AudioEditorCore::new(root.clone(), cache.clone());
            let dir_b = core2.workspace_dir_for("episode-restart-b");
            assert!(dir_b.exists(), "unexpired workspace survives restart");
            let manifest = load_manifest(&dir_b).unwrap().unwrap();
            assert!(!manifest.active);
            assert_eq!(manifest.deadline_ms, Some(deadline_b));
            let expired = core2
                .sweep_expired_workspaces_at(deadline_b)
                .unwrap();
            assert_eq!(expired.expired, vec!["episode-restart-b".to_string()]);
            assert!(!dir_b.exists());
        }

        // C: killed process left active=true; next startup reconciles and sweeps.
        let meta_c = make_meta("restart-c");
        {
            let core = AudioEditorCore::new(root.clone(), cache.clone());
            core.enter_workspace("episode-restart-c", Some(1)).unwrap();
            install_complete_source(&core, &meta_c, &payload);
            core.open_source("restart-c").unwrap();
            let dir_c = core.workspace_dir_for("episode-restart-c");
            let mut manifest = load_manifest(&dir_c).unwrap().unwrap();
            assert!(manifest.active);
            manifest.last_active_at_ms = now_unix_ms().saturating_sub(5_000);
            manifest.retention_seconds = Some(1);
            manifest.deadline_ms = None;
            save_manifest(&dir_c, &manifest).unwrap();
            // Drop without leaving: simulates a killed process.
        }
        {
            let core2 = AudioEditorCore::new(root.clone(), cache.clone());
            assert!(!core2.workspace_dir_for("episode-restart-c").exists());
            assert!(!core2.source_cache.source_path(&meta_c).exists());
        }

        // D: a workspace currently active in this process is never swept.
        let meta_d = make_meta("restart-d");
        {
            let core = AudioEditorCore::new(root.clone(), cache.clone());
            core.enter_workspace("episode-restart-d", Some(1)).unwrap();
            install_complete_source(&core, &meta_d, &payload);
            core.open_source("restart-d").unwrap();
            let dir_d = core.workspace_dir_for("episode-restart-d");
            let far = now_unix_ms() + 10_000_000;
            assert!(core.sweep_expired_workspaces_at(far).unwrap().expired.is_empty());
            assert!(dir_d.exists());
            assert!(core.workspace_files.contains(&SourceCache::entry_key(&meta_d)));
        }
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_expiry_defers_temp_delete_until_last_reader_drops() {
        let (root, cache) = temp_dirs("ws_defer");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let meta = SourceMeta {
            file_id: "defer-1".into(),
            name: "defer.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        let core = AudioEditorCore::with_budgets_and_workspace(
            root.clone(),
            cache.clone(),
            DEFAULT_SOURCE_DISK_BUDGET_BYTES,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            1,
        );
        core.enter_workspace("episode-defer", Some(1)).unwrap();
        let ws_dir = core.workspace_dir_for("episode-defer");
        install_complete_source(&core, &meta, &payload);
        core.open_source("defer-1").unwrap();
        let key = SourceCache::entry_key(&meta);
        let temp_path = fs::read_dir(&ws_dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension().is_some_and(|e| e == "tmp"))
            .unwrap();
        let file = core.workspace_files.source(&key).unwrap();
        let reader = file.open_reader().unwrap();
        drop(file);
        let left = core.leave_workspace(Some(1)).unwrap();
        let expired = core
            .sweep_expired_workspaces_at(left.deadline_ms.unwrap())
            .unwrap();
        assert_eq!(expired.expired, vec!["episode-defer".to_string()]);
        assert!(!core.workspace_files.contains(&key));
        assert!(temp_path.exists(), "reader still holds the temp file");
        assert!(ws_dir.exists());
        assert!(core.workspace_files.is_dir_pending(&ws_dir));
        drop(reader);
        assert!(!temp_path.exists());
        assert!(!ws_dir.exists(), "deferred dir removed after last reader");
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_auto_worker_expires_files_after_leave() {
        let (root, cache) = temp_dirs("ws_worker");
        let state = AudioEditorState::new(root.clone(), cache.clone());
        let core = state.core.clone();
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let meta = SourceMeta {
            file_id: "worker-1".into(),
            name: "worker.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        core.enter_workspace("episode-worker", Some(1)).unwrap();
        let source_file = install_complete_source(&core, &meta, &payload);
        core.open_source("worker-1").unwrap();
        let key = SourceCache::entry_key(&meta);
        let ws_dir = core.workspace_dir_for("episode-worker");
        let project_json = sample_project_json(271);
        project_store::save_project(&root, &project_json).unwrap();
        let project_file = project_store::project_path(&root);
        let project_before = fs::read(&project_file).unwrap();

        // Leaving the editor stops the engine but keeps workspace files for TTL.
        state.dispose_engine().unwrap();
        assert!(core.workspace_files.contains(&key));
        assert!(ws_dir.exists());
        assert!(source_file.exists());

        let started = std::time::Instant::now();
        let mut expired = false;
        while started.elapsed() < Duration::from_secs(5) {
            if !core.workspace_files.contains(&key) && !ws_dir.exists() {
                expired = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(expired, "retention worker must delete expired workspace");
        assert!(!source_file.exists());
        assert_eq!(fs::read(&project_file).unwrap(), project_before);
        drop(state);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }
}
