use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::audio_editor::decode::{SeekAnchor, SourceFormatInfo};
use crate::audio_editor::pcm_cache::{DiskCache, PcmMemoryCache, PeaksStore};
use crate::audio_editor::source::{AeError, SourceCache, SourceMeta, SourceRecord};
use crate::audio_editor::workspace_cache::WorkspaceFileCache;
pub(super) const DRIVE_BASE_URL: &str = "https://www.googleapis.com";
pub(super) const PCM_WINDOW_MAX_FRAMES: u64 = 300_000;
pub(super) const SYNC_PEAK_DECODE_MAX_CHUNKS: usize = 6;

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct SeekCacheEntry {
    pub(super) info: SourceFormatInfo,
    pub(super) anchors: Vec<SeekAnchor>,
}

pub struct OpenSource {
    pub source_id: String,
    pub meta: SourceMeta,
    pub info: SourceFormatInfo,
    pub anchors: Vec<SeekAnchor>,
    pub record: Arc<Mutex<SourceRecord>>,
    pub peaks: Mutex<PeaksStore>,
    pub peaks_cached: bool,
    pub(super) peaks_pinned: AtomicBool,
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

pub(super) struct ActiveWorkspaceState {
    pub(super) id: String,
    pub(super) dir: PathBuf,
    pub(super) entered_at_ms: u64,
    pub(super) sources: HashMap<String, SourceMeta>,
}

pub(super) struct WorkspaceRetentionState {
    pub(super) active: Option<ActiveWorkspaceState>,
    /// None = Never; default 5 minutes.
    pub(super) retention_seconds: Option<u64>,
}

pub(super) static WORKSPACE_INSTANCE_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct AudioEditorCore {
    pub(super) source_cache: SourceCache,
    pub(super) registry: Mutex<HashMap<String, Arc<Mutex<SourceRecord>>>>,
    pub(super) open: Mutex<HashMap<String, Arc<OpenSource>>>,
    pub(super) owners: Mutex<HashMap<String, HashSet<String>>>,
    /// Current clip reference count per source id (synced from the EDL).
    pub(super) source_refs: Mutex<HashMap<String, u32>>,
    /// Serializes replay of out-of-order EDL sync commands.
    pub(super) sync_lock: Mutex<()>,
    pub(super) pcm_mem: Mutex<PcmMemoryCache>,
    pub(super) disk: DiskCache,
    /// Two-tier RAM/temp cache holding whole workspace files (encoded source
    /// bytes), capped at 700 MiB RAM with LRU spill to contiguous temp files.
    pub(super) workspace_files: WorkspaceFileCache,
    pub(super) workspace_temp_root: PathBuf,
    pub(super) workspace_retention: Mutex<WorkspaceRetentionState>,
    pub(super) owner_instance: String,
    pub(super) inflight: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    pub(super) client: reqwest::Client,
}
