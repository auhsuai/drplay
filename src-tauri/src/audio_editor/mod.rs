//! Audio editor backend: Drive Range transfer store, Symphonia decode/seek,
//! PCM caches, binary peaks and the three-thread playback engine.

pub mod channels;
pub mod decode;
pub mod engine;
pub mod export;
pub mod pcm_cache;
pub mod source;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::audio_editor::decode::{
    decode_one_second_chunk, open_source_details, DecodedChunk, SeekAnchor, SourceFormatInfo,
    PEAK_BASE_FRAMES,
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
    download_chunk as transfer_download_chunk, AeError, ChunkResult, PrepareResult, SourceCache,
    SourceMeta, SourceRecord, DEFAULT_CHUNK_SIZE, DEFAULT_SOURCE_DISK_BUDGET_BYTES,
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

pub struct AudioEditorCore {
    source_cache: SourceCache,
    registry: Mutex<HashMap<String, Arc<Mutex<SourceRecord>>>>,
    open: Mutex<HashMap<String, Arc<OpenSource>>>,
    owners: Mutex<HashMap<String, HashSet<String>>>,
    pcm_mem: Mutex<PcmMemoryCache>,
    disk: DiskCache,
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
        Self {
            source_cache: SourceCache::new(root, source_budget),
            registry: Mutex::new(HashMap::new()),
            open: Mutex::new(HashMap::new()),
            owners: Mutex::new(HashMap::new()),
            pcm_mem: Mutex::new(PcmMemoryCache::new(pcm_ram_budget)),
            disk: DiskCache::with_budgets(
                cache_dir,
                pcm_disk_budget,
                peaks_disk_budget,
                seek_disk_budget,
            ),
            inflight: Mutex::new(HashMap::new()),
            client,
        }
    }

    pub fn prepare(&self, meta: &SourceMeta, chunk_size: Option<u64>) -> Result<PrepareResult, AeError> {
        let chunk_size = chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE);
        let record = self.source_cache.prepare(meta, chunk_size)?;
        self.source_cache.pin(meta, true);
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
        // Keep the shared registry slot in sync with the chunker's writes.
        Ok(result)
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

    /// Release one source: all its owners/pins, open decode state and source
    /// cache pin (the downloaded file stays as an evictable LRU entry).
    pub fn release_source(&self, source_id: &str) {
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
        for (_owner, keys) in owners_to_release {
            for key in keys {
                if let Some((sid, chunk_index)) = Self::parse_pcm_key(&key) {
                    if let Ok(mut mem) = self.pcm_mem.lock() {
                        mem.unpin(&key);
                    }
                    if let Some(path) = self.pcm_disk_path_for(sid, chunk_index) {
                        self.disk.unpin_file(&path);
                    }
                }
            }
        }
        let open = self
            .open
            .lock()
            .ok()
            .and_then(|mut map| map.remove(source_id));
        if let Some(open) = open {
            if open.peaks_pinned.swap(false, Ordering::AcqRel) {
                let path = self
                    .disk
                    .peaks_path(source_id, open.info.size_bytes, &open.info.md5);
                self.disk.unpin_file(&path);
            }
            self.source_cache.pin(&open.meta, false);
        }
        if let Ok(mut reg) = self.registry.lock() {
            reg.remove(source_id);
        }
    }

    /// Full editor dispose/switch: release every owner, open source and pin.
    pub fn release_all(&self) {
        self.owners.lock().ok().map(|mut owners| owners.clear());
        if let Ok(mut mem) = self.pcm_mem.lock() {
            mem.clear();
        }
        self.disk.clear_pins();
        if let Ok(mut open) = self.open.lock() {
            open.clear();
        }
        if let Ok(mut reg) = self.registry.lock() {
            reg.clear();
        }
        self.source_cache.unpin_all();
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
        // Validate cached source (size + md5 when complete); mismatches are
        // discarded so stale/corrupt bytes are never opened.
        self.source_cache.validate_for_open(&record)?;
        self.source_cache.pin(&record.meta, true);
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
                let (info, anchors) = open_source_details(
                    &record.path,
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
        if !Self::chunk_ready(&open, chunk_index) {
            return None;
        }
        let sr = open.info.sample_rate.max(1);
        let start_frame = chunk_index.saturating_mul(u64::from(sr));
        if open.info.duration_frames > 0 && start_frame >= open.info.duration_frames {
            return None;
        }
        let record = open.record_snapshot().ok()?;
        let chunk = match decode_one_second_chunk(&record.path, chunk_index, sr) {
            Ok(c) => Arc::new(c),
            Err(err) => {
                log::warn!(
                    "[audio_editor] decode failed (source={}, chunk={}, code={})",
                    source_id,
                    chunk_index,
                    err.code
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
            cache.insert(key, chunk.clone());
        }
        if let Ok(mut map) = self.inflight.lock() {
            map.remove(&format!("{source_id}:{chunk_index}"));
        }
        Some(chunk)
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

pub struct AudioEditorState {
    pub core: Arc<AudioEditorCore>,
    export_dir: PathBuf,
    engine: Mutex<Option<Arc<EngineHandle>>>,
}

impl AudioEditorState {
    pub fn new(root: PathBuf, cache_dir: PathBuf) -> Self {
        let export_dir = cache_dir.join("exports");
        Self {
            core: Arc::new(AudioEditorCore::new(root, cache_dir)),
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
        self.core.clear_memory();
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
        crate::audio_editor::export::render_export(&provider, &request, &path)
    })
    .await
    .map_err(|e| AeError::new("join", format!("export task failed: {e}")))?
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
}
