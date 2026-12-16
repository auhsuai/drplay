//! Decoded PCM caches (memory LRU + refcount, atomic disk chunks) and the
//! BBC-style binary peaks builder/pyramid.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use super::decode::{DecodedChunk, PEAK_BASE_FRAMES};
use super::source::{file_md5, sanitize_file_id, AeError};

/// Default in-memory PCM budget (proposal, pending user approval). Two 1h
/// stereo sources at 48 kHz need ~1.4 GB decoded end-to-end; 256 MB holds
/// ~11 minutes of stereo 48 kHz f32 around the playhead/waveform view.
pub const DEFAULT_PCM_MEMORY_BUDGET_BYTES: usize = 256 * 1024 * 1024;
/// Proposed disk budgets (pending user approval): decoded PCM disk cache
/// ~2 GiB, peaks disk cache ~128 MiB (~0.5-1% of source), seek index ~16 MiB.
pub const DEFAULT_PCM_DISK_BUDGET_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const DEFAULT_PEAKS_DISK_BUDGET_BYTES: u64 = 128 * 1024 * 1024;
pub const DEFAULT_SEEK_DISK_BUDGET_BYTES: u64 = 16 * 1024 * 1024;
pub const PEAKS_MAGIC: &[u8; 4] = b"BBCP";
pub const PEAKS_VERSION: u16 = 1;
pub const PEAKS_HEADER_BYTES: usize = 20;
pub const PEAKS_BYTES_PER_BUCKET_PER_CHANNEL: usize = 6;
pub const PEAK_LEVELS: [u32; 5] = [256, 1024, 4096, 16384, 65536];
const PCM_CHUNK_MAGIC: &[u8; 4] = b"AEPC";
const PCM_CHUNK_VERSION: u16 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeakBucket {
    pub min: i16,
    pub max: i16,
    pub rms: u16,
}

fn to_i16(v: f32) -> i16 {
    let scaled = if v < 0.0 { (v * 32767.0).floor() } else { (v * 32767.0).round() };
    scaled.clamp(-32768.0, 32767.0) as i16
}

fn bucket_from_samples(samples: &[f32]) -> PeakBucket {
    let mut min = 0f32;
    let mut max = 0f32;
    let mut sum_sq = 0f64;
    for s in samples {
        if *s < min {
            min = *s;
        }
        if *s > max {
            max = *s;
        }
        sum_sq += f64::from(*s) * f64::from(*s);
    }
    let rms = (sum_sq / samples.len().max(1) as f64).sqrt();
    PeakBucket {
        min: to_i16(min),
        max: to_i16(max),
        rms: (rms * 65535.0).round().clamp(0.0, 65535.0) as u16,
    }
}

/// Compute base-level (256 frame) buckets directly from a decoded chunk.
pub fn base_buckets_from_chunk(chunk: &DecodedChunk, channel: usize) -> Vec<(u64, PeakBucket)> {
    let mut out = Vec::new();
    if chunk.frames == 0 || channel >= chunk.data.len() {
        return out;
    }
    let data = &chunk.data[channel];
    let mut frame = chunk.start_frame;
    let end = chunk.start_frame + chunk.frames as u64;
    while frame < end {
        let bucket_index = frame / PEAK_BASE_FRAMES;
        let bucket_start = bucket_index * PEAK_BASE_FRAMES;
        let bucket_end = bucket_start + PEAK_BASE_FRAMES;
        // Only emit buckets fully covered by this chunk.
        if bucket_start < chunk.start_frame || bucket_end > end {
            break;
        }
        let local = (bucket_start - chunk.start_frame) as usize;
        let slice = &data[local..local + PEAK_BASE_FRAMES as usize];
        out.push((bucket_index, bucket_from_samples(slice)));
        frame = bucket_end;
    }
    out
}

pub fn merge_buckets(buckets: &[PeakBucket]) -> PeakBucket {
    if buckets.is_empty() {
        return PeakBucket { min: 0, max: 0, rms: 0 };
    }
    let mut min = i16::MAX;
    let mut max = i16::MIN;
    let mut sum_sq = 0f64;
    for b in buckets {
        min = min.min(b.min);
        max = max.max(b.max);
        sum_sq += f64::from(b.rms) * f64::from(b.rms);
    }
    let rms = (sum_sq / buckets.len() as f64).sqrt().round();
    PeakBucket {
        min,
        max,
        rms: rms.clamp(0.0, 65535.0) as u16,
    }
}

pub fn encode_peaks(
    sample_rate: u32,
    frames_per_bucket: u32,
    channels: &[Vec<PeakBucket>],
) -> Vec<u8> {
    let bucket_count = channels.first().map(|c| c.len()).unwrap_or(0);
    let ch_count = channels.len();
    let mut buf = Vec::with_capacity(
        PEAKS_HEADER_BYTES + ch_count * bucket_count * PEAKS_BYTES_PER_BUCKET_PER_CHANNEL,
    );
    buf.extend_from_slice(PEAKS_MAGIC);
    buf.extend_from_slice(&PEAKS_VERSION.to_le_bytes());
    buf.extend_from_slice(&(ch_count as u16).to_le_bytes());
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&frames_per_bucket.to_le_bytes());
    buf.extend_from_slice(&(bucket_count as u32).to_le_bytes());
    for b in 0..bucket_count {
        for ch in channels {
            let bucket = ch.get(b).copied().unwrap_or(PeakBucket { min: 0, max: 0, rms: 0 });
            buf.extend_from_slice(&bucket.min.to_le_bytes());
            buf.extend_from_slice(&bucket.max.to_le_bytes());
            buf.extend_from_slice(&bucket.rms.to_le_bytes());
        }
    }
    buf
}

pub fn decode_peaks_header(bytes: &[u8]) -> Option<(u32, u32, usize, usize)> {
    if bytes.len() < PEAKS_HEADER_BYTES || &bytes[0..4] != PEAKS_MAGIC {
        return None;
    }
    let version = u16::from_le_bytes([bytes[4], bytes[5]]);
    if version != PEAKS_VERSION {
        return None;
    }
    let channels = u16::from_le_bytes([bytes[6], bytes[7]]) as usize;
    let sample_rate = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let fpb = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    let buckets = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) as usize;
    let expected = PEAKS_HEADER_BYTES + channels * buckets * PEAKS_BYTES_PER_BUCKET_PER_CHANNEL;
    if bytes.len() != expected {
        return None;
    }
    Some((sample_rate, fpb, channels, buckets))
}

/// Peaks store for one open source. Base buckets are filled on demand from
/// decoded chunks and persisted as one BBC file once complete.
#[derive(Debug, Clone, Copy, Default)]
struct PartialPeak {
    min: f32,
    max: f32,
    sum_sq: f64,
    count: u32,
}

pub struct PeaksStore {
    pub sample_rate: u32,
    pub channels: usize,
    pub total_frames: u64,
    base_bucket_count: usize,
    base: Vec<Vec<Option<PeakBucket>>>,
    partial: Vec<Vec<PartialPeak>>,
}

impl PeaksStore {
    pub fn new(sample_rate: u32, channels: usize, total_frames: u64) -> Self {
        let base_bucket_count =
            ((total_frames + PEAK_BASE_FRAMES - 1) / PEAK_BASE_FRAMES) as usize;
        Self {
            sample_rate,
            channels,
            total_frames,
            base_bucket_count,
            base: vec![vec![None; base_bucket_count]; channels],
            partial: vec![vec![PartialPeak::default(); base_bucket_count]; channels],
        }
    }

    pub fn base_bucket_count(&self) -> usize {
        self.base_bucket_count
    }

    pub fn expected_bucket_frames(&self, bucket_index: usize) -> u32 {
        let start = bucket_index as u64 * PEAK_BASE_FRAMES;
        let remaining = self.total_frames.saturating_sub(start);
        remaining.min(PEAK_BASE_FRAMES) as u32
    }

    pub fn insert_chunk(&mut self, chunk: &DecodedChunk) {
        if chunk.frames == 0 {
            return;
        }
        let chunk_start = chunk.start_frame;
        let chunk_end = chunk.start_frame + chunk.frames as u64;
        for ch in 0..self.channels {
            let Some(data) = chunk.data.get(ch) else {
                continue;
            };
            let first_bucket = (chunk_start / PEAK_BASE_FRAMES) as usize;
            let last_bucket = ((chunk_end - 1) / PEAK_BASE_FRAMES) as usize;
            for b in first_bucket..=last_bucket {
                if b >= self.base_bucket_count || self.base[ch][b].is_some() {
                    continue;
                }
                let bucket_start = b as u64 * PEAK_BASE_FRAMES;
                let bucket_end = (bucket_start + PEAK_BASE_FRAMES).min(chunk_end);
                let lo = bucket_start.max(chunk_start);
                let hi = bucket_end;
                if hi <= lo {
                    continue;
                }
                let local_start = (lo - chunk_start) as usize;
                let local_end = (hi - chunk_start) as usize;
                let partial = &mut self.partial[ch][b];
                for s in &data[local_start.min(data.len())..local_end.min(data.len())] {
                    if *s < partial.min {
                        partial.min = *s;
                    }
                    if *s > partial.max {
                        partial.max = *s;
                    }
                    partial.sum_sq += f64::from(*s) * f64::from(*s);
                    partial.count += 1;
                }
                let expected = (self.total_frames.saturating_sub(b as u64 * PEAK_BASE_FRAMES))
                    .min(PEAK_BASE_FRAMES) as u32;
                if partial.count >= expected && expected > 0 {
                    let rms = (partial.sum_sq / f64::from(partial.count)).sqrt();
                    self.base[ch][b] = Some(PeakBucket {
                        min: to_i16(partial.min),
                        max: to_i16(partial.max),
                        rms: (rms * 65535.0).round().clamp(0.0, 65535.0) as u16,
                    });
                }
            }
        }
    }

    pub fn ready_base_count(&self, channel: usize) -> usize {
        self.base
            .get(channel)
            .map(|c| c.iter().take_while(|b| b.is_some()).count())
            .unwrap_or(0)
    }

    pub fn is_fully_ready(&self) -> bool {
        (0..self.channels).all(|ch| {
            self.base
                .get(ch)
                .map(|c| c.iter().all(|b| b.is_some()))
                .unwrap_or(false)
        })
    }

    /// Encode base-level peaks for the whole file; unset buckets are zeros.
    pub fn encode_base(&self) -> Vec<u8> {
        let zero = PeakBucket { min: 0, max: 0, rms: 0 };
        let channels: Vec<Vec<PeakBucket>> = (0..self.channels)
            .map(|ch| {
                self.base[ch]
                    .iter()
                    .map(|b| b.unwrap_or(zero))
                    .collect::<Vec<_>>()
            })
            .collect();
        encode_peaks(
            self.sample_rate,
            PEAK_BASE_FRAMES as u32,
            &channels,
        )
    }

    pub fn load_base_peaks(&mut self, bytes: &[u8]) -> bool {
        let Some((sr, fpb, channels, buckets)) = decode_peaks_header(bytes) else {
            return false;
        };
        if sr != self.sample_rate
            || fpb != PEAK_BASE_FRAMES as u32
            || channels != self.channels
            || buckets < self.base_bucket_count
        {
            return false;
        }
        let mut offset = PEAKS_HEADER_BYTES;
        for b in 0..buckets {
            for ch in 0..channels {
                if offset + 6 > bytes.len() {
                    return false;
                }
                let min = i16::from_le_bytes([bytes[offset], bytes[offset + 1]]);
                let max = i16::from_le_bytes([bytes[offset + 2], bytes[offset + 3]]);
                let rms = u16::from_le_bytes([bytes[offset + 4], bytes[offset + 5]]);
                offset += 6;
                if let Some(slot) = self.base[ch].get_mut(b) {
                    *slot = Some(PeakBucket { min, max, rms });
                }
            }
        }
        true
    }

    /// Return encoded buckets at the requested level (one of PEAK_LEVELS) for
    /// base bucket range [start_bucket, end_bucket). `ready` marks buckets
    /// whose underlying base buckets are all present.
    pub fn snapshot_range(
        &self,
        level_frames: u32,
        start_frame: u64,
        end_frame: u64,
    ) -> (Vec<u8>, Vec<bool>) {
        if !PEAK_LEVELS.contains(&level_frames) {
            return (Vec::new(), Vec::new());
        }
        let ratio = (level_frames / PEAK_BASE_FRAMES as u32) as usize;
        let start_base = (start_frame / PEAK_BASE_FRAMES) as usize;
        let end_base = ((end_frame + PEAK_BASE_FRAMES - 1) / PEAK_BASE_FRAMES) as usize;
        let start_base = start_base.min(self.base_bucket_count);
        let end_base = end_base.min(self.base_bucket_count);
        let start_out = start_base / ratio;
        let end_out = (end_base + ratio - 1) / ratio;
        let out_count = end_out.saturating_sub(start_out);
        let mut channels_out: Vec<Vec<PeakBucket>> =
            vec![vec![PeakBucket { min: 0, max: 0, rms: 0 }; out_count]; self.channels];
        let mut ready = Vec::with_capacity(out_count);
        for out_idx in 0..out_count {
            let base_start = (start_out + out_idx) * ratio;
            let base_end = (base_start + ratio).min(self.base_bucket_count);
            let mut all_ready = base_end > base_start;
            for ch in 0..self.channels {
                let mut parts = Vec::new();
                for b in base_start..base_end {
                    match self.base.get(ch).and_then(|c| c.get(b)).and_then(|x| *x) {
                        Some(bucket) => parts.push(bucket),
                        None => {
                            all_ready = false;
                        }
                    }
                }
                if !parts.is_empty() && parts.len() == base_end - base_start {
                    channels_out[ch][out_idx] = merge_buckets(&parts);
                }
            }
            ready.push(all_ready);
        }
        let bytes = encode_peaks(self.sample_rate, level_frames, &channels_out);
        (bytes, ready)
    }
}

/// Fixed-budget LRU cache with refcount pinning for decoded PCM chunks.
pub struct PcmMemoryCache {
    entries: HashMap<String, (Arc<DecodedChunk>, usize)>,
    order: Vec<String>,
    refcounts: HashMap<String, u32>,
    max_bytes: usize,
    used_bytes: usize,
}

impl PcmMemoryCache {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: Vec::new(),
            refcounts: HashMap::new(),
            max_bytes,
            used_bytes: 0,
        }
    }

    pub fn used_bytes(&self) -> usize {
        self.used_bytes
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&mut self, key: &str) -> Option<Arc<DecodedChunk>> {
        let (chunk, _) = self.entries.get(key)?.clone();
        self.touch(key);
        Some(chunk)
    }

    fn touch(&mut self, key: &str) {
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push(key.to_string());
    }

    pub fn insert(&mut self, key: String, chunk: Arc<DecodedChunk>) -> bool {
        let bytes = chunk.bytes();
        if bytes > self.max_bytes {
            return false;
        }
        if let Some((old, old_bytes)) = self.entries.remove(&key) {
            self.used_bytes = self.used_bytes.saturating_sub(old_bytes);
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while self.used_bytes + bytes > self.max_bytes {
            if !self.evict_one(&key) {
                return false;
            }
        }
        self.entries.insert(key.clone(), (chunk, bytes));
        self.order.push(key);
        self.used_bytes += bytes;
        true
    }

    fn evict_one(&mut self, skip: &str) -> bool {
        let victim = self
            .order
            .iter()
            .find(|k| {
                k.as_str() != skip && self.refcounts.get(*k).copied().unwrap_or(0) == 0
            })
            .cloned();
        let Some(victim) = victim else {
            return false;
        };
        if let Some((_, bytes)) = self.entries.remove(&victim) {
            self.used_bytes = self.used_bytes.saturating_sub(bytes);
        }
        self.order.retain(|k| k != &victim);
        self.refcounts.remove(&victim);
        true
    }

    pub fn pin(&mut self, key: &str) -> bool {
        if !self.entries.contains_key(key) {
            return false;
        }
        *self.refcounts.entry(key.to_string()).or_insert(0) += 1;
        true
    }

    /// Drop one pin. When the refcount reaches 0 the chunk is released
    /// immediately (freed from RAM) as required by the cache contract.
    pub fn unpin(&mut self, key: &str) {
        let release = match self.refcounts.get_mut(key) {
            Some(count) => {
                *count = count.saturating_sub(1);
                *count == 0
            }
            None => false,
        };
        if release {
            if let Some((_, bytes)) = self.entries.remove(key) {
                self.used_bytes = self.used_bytes.saturating_sub(bytes);
            }
            self.order.retain(|k| k != key);
            self.refcounts.remove(key);
        }
    }

    pub fn ref_count(&self, key: &str) -> u32 {
        self.refcounts.get(key).copied().unwrap_or(0)
    }

    pub fn remove(&mut self, key: &str) {
        if let Some((_, bytes)) = self.entries.remove(key) {
            self.used_bytes = self.used_bytes.saturating_sub(bytes);
        }
        self.order.retain(|k| k != key);
        self.refcounts.remove(key);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.refcounts.clear();
        self.used_bytes = 0;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DiskIndexEntry {
    kind: String,
    bytes: u64,
    last_used: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct DiskCacheIndex {
    version: u32,
    next_tick: u64,
    entries: HashMap<String, DiskIndexEntry>,
}

impl Default for DiskCacheIndex {
    fn default() -> Self {
        Self {
            version: 1,
            next_tick: 1,
            entries: HashMap::new(),
        }
    }
}

struct DiskCacheInner {
    index: DiskCacheIndex,
    pins: HashMap<String, u32>,
}

/// Atomic disk cache for decoded PCM chunks, peaks and seek indexes. Every
/// entry is keyed by (Drive id, size, md5), has a fixed per-kind byte budget
/// and is evicted least-recently-used first while unpinned.
pub struct DiskCache {
    root: PathBuf,
    budgets: HashMap<String, u64>,
    inner: Mutex<DiskCacheInner>,
}

impl DiskCache {
    pub fn new(root: PathBuf) -> Self {
        Self::with_budgets(
            root,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
        )
    }

    pub fn with_budgets(
        root: PathBuf,
        pcm_budget: u64,
        peaks_budget: u64,
        seek_budget: u64,
    ) -> Self {
        let mut budgets = HashMap::new();
        budgets.insert("pcm".to_string(), pcm_budget);
        budgets.insert("peaks".to_string(), peaks_budget);
        budgets.insert("seek".to_string(), seek_budget);
        let _ = fs::create_dir_all(&root);
        let saved: Option<DiskCacheIndex> = fs::read(root.join("cache_index.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok());
        let mut index = saved.unwrap_or_default();
        if index.version != 1 {
            index = DiskCacheIndex::default();
        }
        // Rebuild from disk so missing/stale entries cannot pin budget.
        let mut found: Vec<(String, String, u64, std::time::SystemTime)> = Vec::new();
        for kind in ["pcm", "peaks", "seek"] {
            let kind_dir = root.join(kind);
            collect_files(&kind_dir, &root, kind, &mut found);
        }
        found.sort_by_key(|(_, _, _, mtime)| *mtime);
        let mut entries = HashMap::new();
        for (key, kind, bytes, _mtime) in found {
            let saved_tick = index
                .entries
                .get(&key)
                .map(|e| e.last_used)
                .unwrap_or(0);
            let tick = if saved_tick > 0 {
                saved_tick
            } else {
                index.next_tick += 1;
                index.next_tick
            };
            index.next_tick = index.next_tick.max(tick);
            entries.insert(
                key,
                DiskIndexEntry {
                    kind,
                    bytes,
                    last_used: tick,
                },
            );
        }
        index.entries = entries;
        let inner = DiskCacheInner {
            index,
            pins: HashMap::new(),
        };
        let cache = Self {
            root,
            budgets,
            inner: Mutex::new(inner),
        };
        if let Ok(mut guard) = cache.inner.lock() {
            for kind in ["pcm", "peaks", "seek"] {
                cache.enforce_budget_locked(&mut guard, kind, None);
            }
            cache.persist_locked(&guard);
        }
        cache
    }

    fn source_dir(&self, kind: &str, source_id: &str, size: u64, md5: &str) -> PathBuf {
        let safe_md5 = sanitize_file_id(if md5.is_empty() { "nomd5" } else { md5 });
        self.root
            .join(kind)
            .join(sanitize_file_id(source_id))
            .join(format!("{size}-{safe_md5}"))
    }

    pub fn chunk_path(&self, source_id: &str, size: u64, md5: &str, chunk_index: u64) -> PathBuf {
        self.source_dir("pcm", source_id, size, md5)
            .join(format!("{chunk_index}.pcm"))
    }

    pub fn peaks_path(&self, source_id: &str, size: u64, md5: &str) -> PathBuf {
        self.source_dir("peaks", source_id, size, md5)
            .join("base.peaks.gz")
    }

    pub fn seek_path(&self, source_id: &str, size: u64, md5: &str) -> PathBuf {
        self.source_dir("seek", source_id, size, md5)
            .join("seek-index.json")
    }

    fn rel_key(&self, path: &Path) -> Option<String> {
        let rel = path.strip_prefix(&self.root).ok()?;
        Some(
            rel.components()
                .map(|c| c.as_os_str().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("/"),
        )
    }

    fn path_for_key(&self, key: &str) -> PathBuf {
        let mut path = self.root.clone();
        for part in key.split('/') {
            path.push(part);
        }
        path
    }

    fn persist_locked(&self, inner: &DiskCacheInner) {
        let Ok(raw) = serde_json::to_vec(&inner.index) else {
            return;
        };
        if let Err(err) = atomic_write_checked(&self.root.join("cache_index.json"), &raw) {
            log::warn!("[audio_editor] cache index write failed: {}", err.code);
        }
    }

    fn register_entry_locked(
        &self,
        inner: &mut DiskCacheInner,
        kind: &str,
        path: &Path,
        bytes: u64,
        protect: Option<&str>,
    ) {
        let Some(key) = self.rel_key(path) else {
            return;
        };
        inner.index.next_tick += 1;
        let tick = inner.index.next_tick;
        inner.index.entries.insert(
            key.clone(),
            DiskIndexEntry {
                kind: kind.to_string(),
                bytes,
                last_used: tick,
            },
        );
        self.enforce_budget_locked(inner, kind, protect.or(Some(key.as_str())));
        self.persist_locked(inner);
    }

    fn enforce_budget_locked(
        &self,
        inner: &mut DiskCacheInner,
        kind: &str,
        protect: Option<&str>,
    ) {
        let Some(budget) = self.budgets.get(kind).copied() else {
            return;
        };
        loop {
            let total: u64 = inner
                .index
                .entries
                .iter()
                .filter(|(_, e)| e.kind == kind)
                .map(|(_, e)| e.bytes)
                .sum();
            if total <= budget {
                return;
            }
            let victim = inner
                .index
                .entries
                .iter()
                .filter(|(k, e)| {
                    e.kind == kind
                        && inner.pins.get(k.as_str()).copied().unwrap_or(0) == 0
                        && protect != Some(k.as_str())
                })
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone());
            let Some(victim) = victim else {
                return;
            };
            let path = self.path_for_key(&victim);
            let _ = fs::remove_file(&path);
            inner.index.entries.remove(&victim);
            prune_empty_dirs(&path, &self.root);
        }
    }

    fn touch_path(&self, kind: &str, path: &Path, bytes: u64) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        self.register_entry_locked(&mut inner, kind, path, bytes, None);
    }

    fn remove_path(&self, path: &Path) {
        let _ = fs::remove_file(path);
        prune_empty_dirs(path, &self.root);
        if let Ok(mut inner) = self.inner.lock() {
            if let Some(key) = self.rel_key(path) {
                inner.index.entries.remove(&key);
                inner.pins.remove(&key);
                self.persist_locked(&inner);
            }
        }
    }

    fn write_cached(&self, kind: &str, path: &Path, bytes: &[u8]) -> Result<(), AeError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| AeError::new("io", format!("create {kind} cache dir: {e}")))?;
        }
        atomic_write_checked(path, bytes)?;
        self.touch_path(kind, path, bytes.len() as u64);
        Ok(())
    }

    /// Pin a cached disk entry so GC cannot evict it while in use.
    pub fn pin_file(&self, path: &Path) -> bool {
        let Some(key) = self.rel_key(path) else {
            return false;
        };
        let Ok(mut inner) = self.inner.lock() else {
            return false;
        };
        if !inner.index.entries.contains_key(&key) {
            return false;
        }
        *inner.pins.entry(key).or_insert(0) += 1;
        true
    }

    pub fn unpin_file(&self, path: &Path) {
        let Some(key) = self.rel_key(path) else {
            return;
        };
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if let Some(count) = inner.pins.get_mut(&key) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                inner.pins.remove(&key);
            }
        }
    }

    pub fn clear_pins(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.pins.clear();
        }
    }

    pub fn total_bytes(&self, kind: &str) -> u64 {
        self.inner
            .lock()
            .map(|inner| {
                inner
                    .index
                    .entries
                    .iter()
                    .filter(|(_, e)| e.kind == kind)
                    .map(|(_, e)| e.bytes)
                    .sum()
            })
            .unwrap_or(0)
    }

    pub fn entry_count(&self, kind: &str) -> usize {
        self.inner
            .lock()
            .map(|inner| {
                inner
                    .index
                    .entries
                    .iter()
                    .filter(|(_, e)| e.kind == kind)
                    .count()
            })
            .unwrap_or(0)
    }

    pub fn read_chunk(
        &self,
        source_id: &str,
        size: u64,
        md5: &str,
        chunk_index: u64,
        sample_rate: u32,
        channels: u32,
    ) -> Option<Arc<DecodedChunk>> {
        let path = self.chunk_path(source_id, size, md5, chunk_index);
        let bytes = fs::read(&path).ok()?;
        match decode_chunk_file(&bytes, size, md5, sample_rate, channels) {
            Some(chunk) => {
                self.touch_path("pcm", &path, bytes.len() as u64);
                Some(Arc::new(chunk))
            }
            None => {
                log::warn!(
                    "[audio_editor] discarding invalid PCM cache chunk {}",
                    path.display()
                );
                self.remove_path(&path);
                None
            }
        }
    }

    pub fn write_chunk(
        &self,
        source_id: &str,
        size: u64,
        md5: &str,
        chunk_index: u64,
        chunk: &DecodedChunk,
    ) -> Result<(), AeError> {
        let path = self.chunk_path(source_id, size, md5, chunk_index);
        let bytes = encode_chunk_file(chunk, size, md5)?;
        self.write_cached("pcm", &path, &bytes)
    }

    pub fn read_peaks(&self, source_id: &str, size: u64, md5: &str) -> Option<Vec<u8>> {
        let path = self.peaks_path(source_id, size, md5);
        let raw = fs::read(&path).ok()?;
        let mut decoder = flate2::read::GzDecoder::new(raw.as_slice());
        let mut out = Vec::new();
        match decoder.read_to_end(&mut out) {
            Ok(_) if decode_peaks_header(&out).is_some() => {
                self.touch_path("peaks", &path, raw.len() as u64);
                Some(out)
            }
            _ => {
                log::warn!(
                    "[audio_editor] discarding invalid peaks cache {}",
                    path.display()
                );
                self.remove_path(&path);
                None
            }
        }
    }

    pub fn write_peaks(
        &self,
        source_id: &str,
        size: u64,
        md5: &str,
        bytes: &[u8],
    ) -> Result<(), AeError> {
        let path = self.peaks_path(source_id, size, md5);
        let mut encoder = flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::default(),
        );
        encoder
            .write_all(bytes)
            .map_err(|e| AeError::new("io", format!("compress peaks cache: {e}")))?;
        let compressed = encoder
            .finish()
            .map_err(|e| AeError::new("io", format!("finish peaks cache: {e}")))?;
        self.write_cached("peaks", &path, &compressed)
    }

    pub fn read_seek(&self, source_id: &str, size: u64, md5: &str) -> Option<Vec<u8>> {
        let path = self.seek_path(source_id, size, md5);
        let bytes = fs::read(&path).ok()?;
        if serde_json::from_slice::<serde_json::Value>(&bytes).is_err() {
            self.remove_path(&path);
            return None;
        }
        self.touch_path("seek", &path, bytes.len() as u64);
        Some(bytes)
    }

    pub fn write_seek(
        &self,
        source_id: &str,
        size: u64,
        md5: &str,
        bytes: &[u8],
    ) -> Result<(), AeError> {
        let path = self.seek_path(source_id, size, md5);
        self.write_cached("seek", &path, bytes)
    }

    /// Validate that the cache key matches the actual source file.
    pub fn key_matches_source(&self, size: u64, md5: &str, source_path: &Path) -> bool {
        let Ok(meta) = fs::metadata(source_path) else {
            return false;
        };
        if meta.len() != size {
            return false;
        }
        if md5.is_empty() {
            return true;
        }
        file_md5(source_path)
            .map(|d| d.eq_ignore_ascii_case(md5))
            .unwrap_or(false)
    }
}

fn collect_files(
    dir: &Path,
    root: &Path,
    kind: &str,
    out: &mut Vec<(String, String, u64, std::time::SystemTime)>,
) {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            collect_files(&path, root, kind, out);
        } else if meta.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                let key = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().to_string())
                    .collect::<Vec<_>>()
                    .join("/");
                let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                out.push((key, kind.to_string(), meta.len(), mtime));
            }
        }
    }
}

fn prune_empty_dirs(path: &Path, root: &Path) {
    let mut current = path.parent();
    while let Some(dir) = current {
        if dir == root || !dir.starts_with(root) {
            break;
        }
        if fs::remove_dir(dir).is_err() {
            break;
        }
        current = dir.parent();
    }
}

fn encode_chunk_file(chunk: &DecodedChunk, source_size: u64, md5: &str) -> Result<Vec<u8>, AeError> {
    let md5_bytes = md5.as_bytes();
    let md5_len = md5_bytes.len().min(u16::MAX as usize) as u16;
    let mut buf = Vec::with_capacity(
        44 + md5_len as usize + chunk.channels as usize * chunk.frames * 4,
    );
    buf.extend_from_slice(PCM_CHUNK_MAGIC);
    buf.extend_from_slice(&PCM_CHUNK_VERSION.to_le_bytes());
    buf.extend_from_slice(&(chunk.channels as u16).to_le_bytes());
    buf.extend_from_slice(&chunk.sample_rate.to_le_bytes());
    buf.extend_from_slice(&(chunk.frames as u32).to_le_bytes());
    buf.extend_from_slice(&chunk.start_frame.to_le_bytes());
    buf.extend_from_slice(&source_size.to_le_bytes());
    buf.extend_from_slice(&md5_len.to_le_bytes());
    buf.extend_from_slice(&md5_bytes[..md5_len as usize]);
    for ch in 0..chunk.channels as usize {
        let data = chunk.data.get(ch).map(|v| v.as_slice()).unwrap_or(&[]);
        for v in data.iter().take(chunk.frames) {
            buf.extend_from_slice(&v.to_le_bytes());
        }
        for _ in data.len()..chunk.frames {
            buf.extend_from_slice(&0f32.to_le_bytes());
        }
    }
    Ok(buf)
}

fn decode_chunk_file(
    bytes: &[u8],
    expected_size: u64,
    expected_md5: &str,
    expected_sr: u32,
    expected_channels: u32,
) -> Option<DecodedChunk> {
    if bytes.len() < 28 || &bytes[0..4] != PCM_CHUNK_MAGIC {
        return None;
    }
    let version = u16::from_le_bytes([bytes[4], bytes[5]]);
    if version != PCM_CHUNK_VERSION {
        return None;
    }
    let channels = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
    let sr = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let frames = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
    let start_frame = u64::from_le_bytes(bytes[16..24].try_into().ok()?);
    let size = u64::from_le_bytes(bytes[24..32].try_into().ok()?);
    let md5_len = u16::from_le_bytes([bytes[32], bytes[33]]) as usize;
    let md5_start = 34usize;
    let md5_end = md5_start + md5_len;
    let md5 = bytes.get(md5_start..md5_end).and_then(|b| std::str::from_utf8(b).ok())?;
    if channels != expected_channels || sr != expected_sr || size != expected_size {
        return None;
    }
    if !expected_md5.is_empty() && !md5.eq_ignore_ascii_case(expected_md5) {
        return None;
    }
    let payload = bytes.get(md5_end..)?;
    let needed = channels as usize * frames * 4;
    if payload.len() != needed {
        return None;
    }
    let mut data = Vec::with_capacity(channels as usize);
    let mut offset = 0;
    for _ in 0..channels {
        let mut channel = Vec::with_capacity(frames);
        for _ in 0..frames {
            let sample = f32::from_le_bytes(payload[offset..offset + 4].try_into().ok()?);
            channel.push(sample);
            offset += 4;
        }
        data.push(channel);
    }
    Some(DecodedChunk {
        sample_rate: sr,
        channels,
        start_frame,
        frames,
        data,
        packets_decoded: 0,
    })
}

pub fn atomic_write_checked(path: &Path, bytes: &[u8]) -> Result<(), AeError> {
    let tmp = path.with_extension(format!(
        "{}.tmp-{}",
        path.extension().and_then(|e| e.to_str()).unwrap_or("bin"),
        std::process::id()
    ));
    {
        let mut f = File::create(&tmp)
            .map_err(|e| AeError::new("io", format!("create cache temp file: {e}")))?;
        f.write_all(bytes)
            .map_err(|e| AeError::new("io", format!("write cache temp file: {e}")))?;
        f.sync_all()
            .map_err(|e| AeError::new("io", format!("sync cache temp file: {e}")))?;
    }
    // Verify the temp bytes before publish (guards truncated disk writes).
    if let Ok(mut check) = File::open(&tmp) {
        let mut first = Vec::new();
        let _ = check.read_to_end(&mut first);
        if first.len() != bytes.len() {
            let _ = fs::remove_file(&tmp);
            return Err(AeError::new("io", "cache temp verification failed"));
        }
    }
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| AeError::new("io", format!("publish cache file: {e}")))
}

/// Decode PCM for a frame range (used by small-zoom waveform lookups).
pub fn min_max_from_chunk(
    chunk: &DecodedChunk,
    channel: usize,
    start_frame: u64,
    end_frame: u64,
) -> (f32, f32) {
    let mut min = 0f32;
    let mut max = 0f32;
    let Some(data) = chunk.data.get(channel) else {
        return (0.0, 0.0);
    };
    let lo = start_frame.saturating_sub(chunk.start_frame) as usize;
    let hi = (end_frame.saturating_sub(chunk.start_frame) as usize).min(data.len());
    for v in &data[lo.min(data.len())..hi] {
        if *v < min {
            min = *v;
        }
        if *v > max {
            max = *v;
        }
    }
    (min, max)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay_ae_cache_{label}_{}_{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn chunk(sr: u32, channels: u32, frames: usize, start: u64, fill: f32) -> Arc<DecodedChunk> {
        Arc::new(DecodedChunk {
            sample_rate: sr,
            channels,
            start_frame: start,
            frames,
            data: vec![vec![fill; frames]; channels as usize],
            packets_decoded: 1,
        })
    }

    #[test]
    fn pcm_cache_lru_and_pinning() {
        let mut cache = PcmMemoryCache::new(2048);
        // 2ch * 100 frames *4 = 800 bytes each
        let a = chunk(48000, 2, 100, 0, 0.1);
        let b = chunk(48000, 2, 100, 100, 0.2);
        let c = chunk(48000, 2, 100, 200, 0.3);
        assert!(cache.insert("a".into(), a));
        assert!(cache.insert("b".into(), b));
        assert!(cache.get("a").is_some()); // a mru, b lru
        assert!(cache.insert("c".into(), c));
        assert!(cache.get("b").is_none());
        assert!(cache.get("a").is_some());
        assert!(cache.pin("a"));
        assert_eq!(cache.ref_count("a"), 1);
        let d = chunk(48000, 2, 100, 300, 0.4);
        assert!(cache.insert("d".into(), d));
        assert!(cache.get("a").is_some());
        assert!(cache.get("d").is_some());
        cache.unpin("a");
        assert_eq!(cache.ref_count("a"), 0);
        // Refcount reaching 0 releases the entry immediately.
        assert!(cache.get("a").is_none());
        assert_eq!(cache.used_bytes(), 800);
    }

    #[test]
    fn pcm_cache_keeps_pinned_entry_when_evicting_under_budget_pressure() {
        let mut cache = PcmMemoryCache::new(1700);
        cache.insert("a".into(), chunk(48000, 2, 100, 0, 0.1));
        cache.insert("b".into(), chunk(48000, 2, 100, 100, 0.2));
        assert!(cache.pin("a"));
        cache.insert("c".into(), chunk(48000, 2, 100, 200, 0.3));
        // b (unpinned LRU) is evicted; pinned a survives.
        assert!(cache.get("a").is_some());
        assert!(cache.get("b").is_none());
        assert!(cache.get("c").is_some());
        assert_eq!(cache.ref_count("a"), 1);
        // A second insert cannot evict pinned a, evicts c instead.
        cache.insert("d".into(), chunk(48000, 2, 100, 300, 0.4));
        assert!(cache.get("a").is_some());
        assert!(cache.get("c").is_none());
        assert!(cache.get("d").is_some());
        cache.unpin("a");
        assert!(cache.get("a").is_none());
    }

    #[test]
    fn disk_chunk_cache_round_trip_and_invalidates_on_mismatch() {
        let dir = temp_dir("disk");
        let cache = DiskCache::new(dir.clone());
        let c = chunk(44100, 2, 128, 0, 0.25);
        cache.write_chunk("src", 1000, "abc", 0, &c).unwrap();
        let loaded = cache
            .read_chunk("src", 1000, "abc", 0, 44100, 2)
            .unwrap();
        assert_eq!(loaded.frames, 128);
        assert!((loaded.data[0][0] - 0.25).abs() < 1e-6);
        // Wrong sr/channels/size/md5 -> discarded & removed.
        assert!(cache.read_chunk("src", 1000, "abc", 0, 48000, 2).is_none());
        cache.write_chunk("src", 1000, "abc", 1, &c).unwrap();
        assert!(cache.read_chunk("src", 1000, "def", 1, 44100, 2).is_none());
        assert!(!cache.chunk_path("src", 1000, "def", 1).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn peaks_binary_round_trip_and_pyramid_merge() {
        let sr = 48000;
        let mut store = PeaksStore::new(sr, 1, 1024);
        let mut data = vec![0f32; 1024];
        for (i, v) in data.iter_mut().enumerate() {
            *v = (i as f32 / 1024.0) * 0.5;
        }
        let ch = DecodedChunk {
            sample_rate: sr,
            channels: 1,
            start_frame: 0,
            frames: 1024,
            data: vec![data],
            packets_decoded: 1,
        };
        store.insert_chunk(&ch);
        assert!(store.is_fully_ready());
        let bytes = store.encode_base();
        assert_eq!(&bytes[0..4], PEAKS_MAGIC);
        let (_, fpb, channels, buckets) = decode_peaks_header(&bytes).unwrap();
        assert_eq!(fpb, 256);
        assert_eq!(channels, 1);
        assert_eq!(buckets, 4);
        let mut loaded = PeaksStore::new(sr, 1, 1024);
        assert!(loaded.load_base_peaks(&bytes));
        let (level_bytes, ready) = loaded.snapshot_range(1024, 0, 1024);
        assert_eq!(ready, vec![true]);
        let (_, fpb2, _, buckets2) = decode_peaks_header(&level_bytes).unwrap();
        assert_eq!(fpb2, 1024);
        assert_eq!(buckets2, 1);
        let min = i16::from_le_bytes([level_bytes[20], level_bytes[21]]);
        let max = i16::from_le_bytes([level_bytes[22], level_bytes[23]]);
        assert!(min <= 0);
        assert!(max > 16000);
    }

    #[test]
    fn peaks_ready_flags_reflect_missing_chunks() {
        let mut store = PeaksStore::new(48000, 1, 1024);
        let ch = DecodedChunk {
            sample_rate: 48000,
            channels: 1,
            start_frame: 512,
            frames: 512,
            data: vec![vec![0.1; 512]],
            packets_decoded: 1,
        };
        store.insert_chunk(&ch);
        let (_, ready) = store.snapshot_range(256, 0, 1024);
        assert_eq!(ready, vec![false, false, true, true]);
    }

    #[test]
    fn disk_pcm_cache_enforces_budget_lru_and_skips_pinned_entries() {
        let dir = temp_dir("disk_lru");
        // Each 100-frame stereo chunk encodes to ~840 bytes on disk.
        let cache = DiskCache::with_budgets(dir.clone(), 1800, 10_000, 10_000);
        let c = chunk(48000, 2, 100, 0, 0.1);
        cache.write_chunk("src", 1000, "md5", 0, &c).unwrap();
        cache.write_chunk("src", 1000, "md5", 1, &c).unwrap();
        let p0 = cache.chunk_path("src", 1000, "md5", 0);
        let p1 = cache.chunk_path("src", 1000, "md5", 1);
        assert!(p0.exists() && p1.exists());
        assert!(cache.pin_file(&p0));
        cache.write_chunk("src", 1000, "md5", 2, &c).unwrap();
        // Oldest unpinned chunk 1 is evicted; pinned chunk 0 stays.
        assert!(p0.exists());
        let p2 = cache.chunk_path("src", 1000, "md5", 2);
        assert!(p2.exists());
        cache.unpin_file(&p0);
        cache.write_chunk("src", 1000, "md5", 3, &c).unwrap();
        assert!(!p0.exists(), "unpinned oldest chunk should be evicted");
        assert!(cache.total_bytes("pcm") <= 1800);
        // Reopen rebuilds the index from disk.
        let reopened = DiskCache::with_budgets(dir.clone(), 1800, 10_000, 10_000);
        assert!(reopened.entry_count("pcm") >= 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_peaks_cache_enforces_budget_and_skips_pinned() {
        let dir = temp_dir("peaks_lru");
        let mut buckets = Vec::with_capacity(2000);
        let mut seed: u32 = 0x1234_5678;
        for _ in 0..2000 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let r = (seed >> 8) as i16;
            buckets.push(PeakBucket {
                min: r.min(0),
                max: r.max(0),
                rms: (seed & 0xFFFF) as u16,
            });
        }
        let peaks = encode_peaks(48000, 256, &[buckets]);
        let measure_dir = temp_dir("peaks_measure");
        let measure = DiskCache::with_budgets(measure_dir.clone(), 10_000_000, 10_000_000, 10_000);
        measure.write_peaks("a", 1000, "m1", &peaks).unwrap();
        let one = measure.total_bytes("peaks");
        assert!(one > 1000, "peaks compressed size too small for test: {one}");
        let _ = fs::remove_dir_all(&measure_dir);

        let cache = DiskCache::with_budgets(dir.clone(), 10_000_000, one * 2, 10_000);
        cache.write_peaks("a", 1000, "m1", &peaks).unwrap();
        cache.write_peaks("b", 1000, "m2", &peaks).unwrap();
        let pa = cache.peaks_path("a", 1000, "m1");
        let pb = cache.peaks_path("b", 1000, "m2");
        assert!(cache.pin_file(&pa));
        cache.write_peaks("c", 1000, "m3", &peaks).unwrap();
        assert!(pa.exists());
        assert!(!pb.exists(), "oldest unpinned peaks entry evicted");
        assert!(cache.peaks_path("c", 1000, "m3").exists());
        assert!(cache.total_bytes("peaks") <= one * 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn peaks_cache_disk_write_is_validated_by_metadata() {
        let dir = temp_dir("peaks");
        let cache = DiskCache::new(dir.clone());
        let peaks = encode_peaks(
            48000,
            256,
            &[vec![PeakBucket { min: -10, max: 20, rms: 100 }; 1024]],
        );
        cache.write_peaks("src", 1000, "md5a", &peaks).unwrap();
        assert_eq!(cache.read_peaks("src", 1000, "md5a").unwrap(), peaks);
        assert!(cache.read_peaks("src", 1000, "md5b").is_none());
        // Gzip-compressed cache stays below 1% of a same-length 16-bit mono WAV
        // payload (1024 buckets * 6 bytes = 6 KiB vs 256*1024 samples * 2 bytes).
        let compressed_len = fs::metadata(cache.peaks_path("src", 1000, "md5a"))
            .unwrap()
            .len();
        assert!(compressed_len < 256 * 1024 * 2 / 100);
        // Corrupt gzip is discarded on read.
        fs::write(cache.peaks_path("src", 1000, "md5a"), b"corrupt").unwrap();
        assert!(cache.read_peaks("src", 1000, "md5a").is_none());
        assert!(!cache.peaks_path("src", 1000, "md5a").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
