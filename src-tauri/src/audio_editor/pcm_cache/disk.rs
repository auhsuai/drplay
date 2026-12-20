//! Atomic disk cache for decoded PCM chunks, peaks and seek indexes.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::audio_editor::source::{sanitize_file_id, AeError};

use self::maintenance::{clean_and_collect_kind, prune_empty_dirs};
use super::chunk_file::atomic_write_checked;

mod io;
mod maintenance;

/// Proposed disk budgets (pending user approval): decoded PCM disk cache
/// ~2 GiB, peaks disk cache ~128 MiB (~0.5-1% of source), seek index ~16 MiB.
pub const DEFAULT_PCM_DISK_BUDGET_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const DEFAULT_PEAKS_DISK_BUDGET_BYTES: u64 = 128 * 1024 * 1024;
pub const DEFAULT_SEEK_DISK_BUDGET_BYTES: u64 = 16 * 1024 * 1024;

/// Upper bound for a single cached 1-second PCM chunk file (guards corrupt
/// headers from triggering an unbounded read/alloc).
const MAX_PCM_CHUNK_FILE_BYTES: u64 = 32 * 1024 * 1024;
/// Upper bound for a decompressed BBC peaks blob (~64 MiB, far above a 24h
/// stereo 48 kHz file) so a corrupt gzip stream cannot exhaust memory.
const MAX_PEAKS_DECOMPRESSED_BYTES: u64 = 64 * 1024 * 1024;
const CACHE_KINDS: [&str; 3] = ["pcm", "peaks", "seek"];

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
        // Orphan/tmp cleanup: only the index itself lives at root.
        if let Ok(read_dir) = fs::read_dir(&root) {
            for entry in read_dir.flatten() {
                let path = entry.path();
                if path.is_file() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name.contains(".tmp-") {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
        }
        let saved: Option<DiskCacheIndex> = fs::read(root.join("cache_index.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok());
        let mut index = saved.unwrap_or_default();
        if index.version != 1 {
            index = DiskCacheIndex::default();
        }
        // Rebuild from disk so missing/stale entries cannot pin budget; delete
        // malformed keys/temp files so corrupt cache never leaks disk space.
        let mut found: Vec<(String, String, u64, std::time::SystemTime)> = Vec::new();
        for kind in CACHE_KINDS {
            let kind_dir = root.join(kind);
            clean_and_collect_kind(&kind_dir, &root, kind, &mut found);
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
            for kind in CACHE_KINDS {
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
        if let Some(budget) = self.budgets.get(kind).copied() {
            if bytes > budget {
                let _ = fs::remove_file(path);
                if let Some(old) = inner.index.entries.remove(&key) {
                    let _ = old;
                }
                log::warn!(
                    "[audio_editor] cache entry larger than budget skipped (kind={}, bytes={}, budget={})",
                    kind,
                    bytes,
                    budget
                );
                self.persist_locked(inner);
                return;
            }
        }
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
        // Protect the freshly written/touched entry while evicting older
        // unpinned entries. Entries larger than the budget were rejected above;
        // any remaining temporary overshoot is due to pinned entries and is
        // resolved when they are unpinned/released.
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
            if path.exists() {
                if let Err(err) = fs::remove_file(&path) {
                    log::warn!(
                        "[audio_editor] cache eviction failed (kind={}, key={}): {}",
                        kind,
                        victim,
                        err
                    );
                    return;
                }
            }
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

    pub fn remove_entry(&self, path: &Path) {
        self.remove_path(path);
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
            } else {
                return;
            }
        } else {
            return;
        }
        if let Some(kind) = inner.index.entries.get(&key).map(|e| e.kind.clone()) {
            self.enforce_budget_locked(&mut inner, &kind, None);
            self.persist_locked(&inner);
        }
    }

    pub fn clear_pins(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.pins.clear();
            for kind in CACHE_KINDS {
                self.enforce_budget_locked(&mut inner, kind, None);
            }
            self.persist_locked(&inner);
        }
    }

    fn remove_source_kinds(&self, source_id: &str, kinds: &[&str]) {
        let sid = sanitize_file_id(source_id);
        let mut inner = match self.inner.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        for kind in kinds {
            let dir = self.root.join(kind).join(&sid);
            if dir.exists() {
                if let Err(err) = fs::remove_dir_all(&dir) {
                    log::warn!(
                        "[audio_editor] failed to delete {} cache dir for source: {}",
                        kind,
                        err
                    );
                }
            }
            let prefix = format!("{kind}/{sid}/");
            let keys: Vec<String> = inner
                .index
                .entries
                .keys()
                .filter(|k| k.starts_with(&prefix))
                .cloned()
                .collect();
            for key in keys {
                inner.index.entries.remove(&key);
                inner.pins.remove(&key);
            }
        }
        self.persist_locked(&inner);
    }

    /// Delete every cached artifact (PCM chunks, peaks, seek index) for a
    /// source id. Used when the last clip referencing the source is removed.
    pub fn remove_source(&self, source_id: &str) {
        self.remove_source_kinds(source_id, &CACHE_KINDS);
    }

    /// Delete PCM + seek caches for a source while keeping its peaks file
    /// (peaks survive editor close within the disk budget).
    pub fn remove_source_pcm_and_seek(&self, source_id: &str) {
        self.remove_source_kinds(source_id, &["pcm", "seek"]);
    }

    /// When a Drive file changes (new size/md5), drop cached artifacts for
    /// every other version of the same source id so stale keys never linger.
    pub fn purge_other_versions(&self, source_id: &str, keep_size: u64, keep_md5: &str) {
        let sid = sanitize_file_id(source_id);
        let keep_md5 = sanitize_file_id(if keep_md5.is_empty() {
            "nomd5"
        } else {
            keep_md5
        });
        let keep_version = format!("{keep_size}-{keep_md5}");
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        for kind in CACHE_KINDS {
            let source_dir = self.root.join(kind).join(&sid);
            let Ok(read_dir) = fs::read_dir(&source_dir) else {
                continue;
            };
            for entry in read_dir.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name == keep_version {
                    continue;
                }
                let path = entry.path();
                if path.is_dir() {
                    if let Err(err) = fs::remove_dir_all(&path) {
                        log::warn!(
                            "[audio_editor] failed to purge stale {} cache version: {}",
                            kind,
                            err
                        );
                    }
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
        }
        let keep_prefixes: Vec<String> = CACHE_KINDS
            .iter()
            .map(|kind| format!("{kind}/{sid}/{keep_version}/"))
            .collect();
        let source_prefixes: Vec<String> = CACHE_KINDS
            .iter()
            .map(|kind| format!("{kind}/{sid}/"))
            .collect();
        let stale: Vec<String> = inner
            .index
            .entries
            .keys()
            .filter(|key| {
                source_prefixes.iter().any(|p| key.starts_with(p))
                    && !keep_prefixes.iter().any(|p| key.starts_with(p))
            })
            .cloned()
            .collect();
        for key in stale {
            inner.index.entries.remove(&key);
            inner.pins.remove(&key);
        }
        self.persist_locked(&inner);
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
}
