use std::collections::HashMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::download::verify_complete_source;
use super::error::AeError;
use super::types::{
    atomic_write, chunk_count, read_bitmap, sanitize_file_id, sanitize_file_name, sidecar_path,
    SourceMeta, SourceRecord, MAX_CHUNK_SIZE, MIN_CHUNK_SIZE,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SourceCacheEntry {
    file_id: String,
    name: String,
    size_bytes: u64,
    md5: String,
    bytes: u64,
    last_used: u64,
    /// Number of live clips referencing this source. Kept out of the persisted
    /// index (it resets on restart).
    #[serde(skip)]
    refs: u32,
}

#[derive(Debug, Serialize, Deserialize, Default)]
struct SourceCacheIndex {
    version: u32,
    next_tick: u64,
    entries: HashMap<String, SourceCacheEntry>,
}

struct SourceCacheInner {
    index: SourceCacheIndex,
}

/// Budgeted LRU store for downloaded source files, keyed by
/// (Drive file id, size, md5) — never by file id/name alone.
pub struct SourceCache {
    root: PathBuf,
    budget: u64,
    inner: Mutex<SourceCacheInner>,
}

impl SourceCache {
    pub fn new(root: PathBuf, budget: u64) -> Self {
        let _ = fs::create_dir_all(&root);
        let sources_root = root.join("sources");
        let _ = fs::create_dir_all(&sources_root);
        let saved: Option<SourceCacheIndex> = fs::read(sources_root.join("index.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok());
        let mut index = saved.unwrap_or_default();
        if index.version != 1 {
            index = SourceCacheIndex::default();
        }
        index.version = 1;
        // Clean orphan temp/malformed entries before rebuilding the index.
        if let Ok(read_dir) = fs::read_dir(&sources_root) {
            for entry in read_dir.flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();
                if path.is_file() && (name.contains(".tmp-") || name != "index.json") {
                    let _ = fs::remove_file(&path);
                }
            }
        }
        // Rebuild entries from disk (id/size-md5 dirs) so stale entries vanish.
        let mut entries = HashMap::new();
        if let Ok(ids) = fs::read_dir(&sources_root) {
            for id_dir in ids.flatten() {
                let id_path = id_dir.path();
                if !id_path.is_dir() {
                    continue;
                }
                let file_id = id_dir.file_name().to_string_lossy().to_string();
                if file_id.is_empty() || file_id.contains('.') {
                    let _ = fs::remove_dir_all(&id_path);
                    continue;
                }
                if let Ok(keys) = fs::read_dir(&id_path) {
                    for key_dir in keys.flatten() {
                        let key_path = key_dir.path();
                        if !key_path.is_dir() {
                            let _ = fs::remove_file(&key_path);
                            continue;
                        }
                        let key_name = key_dir.file_name().to_string_lossy().to_string();
                        let (size_bytes, md5) = match key_name.split_once('-') {
                            Some((size, md5))
                                if !md5.is_empty()
                                    && !md5.contains('.')
                                    && size.parse::<u64>().is_ok() =>
                            {
                                (
                                    size.parse::<u64>().unwrap_or(0),
                                    if md5 == "nomd5" {
                                        String::new()
                                    } else {
                                        md5.to_string()
                                    },
                                )
                            }
                            _ => {
                                let _ = fs::remove_dir_all(&key_path);
                                continue;
                            }
                        };
                        // Any leftover temp files inside the version dir are orphans.
                        if let Ok(files) = fs::read_dir(&key_path) {
                            for file in files.flatten() {
                                let name = file.file_name().to_string_lossy().to_string();
                                if name.contains(".tmp-") {
                                    let _ = fs::remove_file(file.path());
                                }
                            }
                        }
                        let bytes = dir_size(&key_path);
                        let saved_entry = index.entries.get(&key_name);
                        let (name, last_used) = match saved_entry {
                            Some(e) => (e.name.clone(), e.last_used),
                            None => {
                                index.next_tick += 1;
                                ("audio.bin".to_string(), index.next_tick)
                            }
                        };
                        index.next_tick = index.next_tick.max(last_used);
                        let key = format!("{file_id}/{key_name}");
                        entries.insert(
                            key,
                            SourceCacheEntry {
                                file_id: file_id.clone(),
                                name,
                                size_bytes,
                                md5,
                                bytes,
                                last_used,
                                refs: 0,
                            },
                        );
                    }
                }
                let _ = fs::remove_dir(&id_path);
            }
        }
        index.entries = entries;
        let cache = Self {
            root,
            budget,
            inner: Mutex::new(SourceCacheInner { index }),
        };
        if let Ok(mut guard) = cache.inner.lock() {
            cache.enforce_budget_locked(&mut guard, None);
            cache.persist_locked(&guard);
        }
        cache
    }

    pub fn entry_key(meta: &SourceMeta) -> String {
        let md5 = sanitize_file_id(if meta.md5.is_empty() { "nomd5" } else { &meta.md5 });
        format!(
            "{}/{}-{}",
            sanitize_file_id(&meta.file_id),
            meta.size_bytes,
            md5
        )
    }

    pub fn source_path(&self, meta: &SourceMeta) -> PathBuf {
        let dir = self
            .root
            .join("sources")
            .join(sanitize_file_id(&meta.file_id))
            .join(format!(
                "{}-{}",
                meta.size_bytes,
                sanitize_file_id(if meta.md5.is_empty() { "nomd5" } else { &meta.md5 })
            ));
        dir.join(sanitize_file_name(&meta.name))
    }

    fn persist_locked(&self, inner: &SourceCacheInner) {
        let Ok(raw) = serde_json::to_vec(&inner.index) else {
            return;
        };
        if let Err(err) =
            atomic_write(&self.root.join("sources").join("index.json"), &raw)
        {
            log::warn!("[audio_editor] source cache index write failed: {err}");
        }
    }

    fn register_locked(
        &self,
        inner: &mut SourceCacheInner,
        meta: &SourceMeta,
        bytes: u64,
        protect: Option<&str>,
    ) {
        let key = Self::entry_key(meta);
        inner.index.next_tick += 1;
        let tick = inner.index.next_tick;
        let refs = inner
            .index
            .entries
            .get(&key)
            .map(|e| e.refs)
            .unwrap_or(0);
        inner.index.entries.insert(
            key.clone(),
            SourceCacheEntry {
                file_id: sanitize_file_id(&meta.file_id),
                name: sanitize_file_name(&meta.name),
                size_bytes: meta.size_bytes,
                md5: meta.md5.clone(),
                bytes,
                last_used: tick,
                refs,
            },
        );
        self.enforce_budget_locked(inner, protect.or(Some(key.as_str())));
        self.persist_locked(inner);
    }

    pub(super) fn touch(&self, meta: &SourceMeta, bytes: u64) {
        if let Ok(mut inner) = self.inner.lock() {
            self.register_locked(&mut inner, meta, bytes, Some(&Self::entry_key(meta)));
        }
    }

    /// Add one clip reference to a cached source (refcount, never a bool).
    pub fn add_ref(&self, meta: &SourceMeta) -> u32 {
        let key = Self::entry_key(meta);
        let Ok(mut inner) = self.inner.lock() else {
            return 0;
        };
        let Some(entry) = inner.index.entries.get_mut(&key) else {
            return 0;
        };
        entry.refs = entry.refs.saturating_add(1);
        let refs = entry.refs;
        self.persist_locked(&inner);
        refs
    }

    /// Release one clip reference. When the count reaches 0 the entry becomes
    /// LRU-evictable and the budget is enforced immediately.
    pub fn release_ref(&self, meta: &SourceMeta) -> u32 {
        let key = Self::entry_key(meta);
        let Ok(mut inner) = self.inner.lock() else {
            return 0;
        };
        let mut refs = 0;
        if let Some(entry) = inner.index.entries.get_mut(&key) {
            entry.refs = entry.refs.saturating_sub(1);
            refs = entry.refs;
        }
        if refs == 0 {
            self.enforce_budget_locked(&mut inner, None);
        }
        self.persist_locked(&inner);
        refs
    }

    /// Set the absolute clip reference count for a cached source.
    pub fn set_ref_count(&self, meta: &SourceMeta, count: u32) -> bool {
        let key = Self::entry_key(meta);
        let Ok(mut inner) = self.inner.lock() else {
            return false;
        };
        let Some(entry) = inner.index.entries.get_mut(&key) else {
            return false;
        };
        entry.refs = count;
        if count == 0 {
            self.enforce_budget_locked(&mut inner, None);
        }
        self.persist_locked(&inner);
        true
    }

    pub fn ref_count(&self, meta: &SourceMeta) -> u32 {
        let key = Self::entry_key(meta);
        self.inner
            .lock()
            .map(|inner| inner.index.entries.get(&key).map(|e| e.refs).unwrap_or(0))
            .unwrap_or(0)
    }

    pub fn clear_refs(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            for entry in inner.index.entries.values_mut() {
                entry.refs = 0;
            }
            self.enforce_budget_locked(&mut inner, None);
            self.persist_locked(&inner);
        }
    }

    fn enforce_budget_locked(&self, inner: &mut SourceCacheInner, protect: Option<&str>) {
        loop {
            let total: u64 = inner.index.entries.values().map(|e| e.bytes).sum();
            if total <= self.budget {
                return;
            }
            let victim = inner
                .index
                .entries
                .iter()
                .filter(|(k, e)| e.refs == 0 && protect != Some(k.as_str()))
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone());
            let Some(victim) = victim else {
                return;
            };
            remove_dir_entry(&self.root.join("sources"), &victim);
            inner.index.entries.remove(&victim);
        }
    }

    pub fn discard(&self, meta: &SourceMeta) {
        let key = Self::entry_key(meta);
        remove_dir_entry(&self.root.join("sources"), &key);
        if let Ok(mut inner) = self.inner.lock() {
            inner.index.entries.remove(&key);
            self.persist_locked(&inner);
        }
    }

    pub fn total_bytes(&self) -> u64 {
        self.inner
            .lock()
            .map(|inner| inner.index.entries.values().map(|e| e.bytes).sum())
            .unwrap_or(0)
    }

    pub fn entry_count(&self) -> usize {
        self.inner
            .lock()
            .map(|inner| inner.index.entries.len())
            .unwrap_or(0)
    }

    /// A Drive file id maps to one current version: drop older (size, md5)
    /// entries for the same id so changed files do not leave stale cache dirs.
    fn purge_other_versions(&self, meta: &SourceMeta) {
        let new_key = Self::entry_key(meta);
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        let stale: Vec<String> = inner
            .index
            .entries
            .iter()
            .filter(|(k, e)| {
                k.as_str() != new_key.as_str() && e.file_id == sanitize_file_id(&meta.file_id)
            })
            .map(|(k, _)| k.clone())
            .collect();
        if !stale.is_empty() {
            for key in stale {
                inner.index.entries.remove(&key);
                remove_dir_entry(&self.root.join("sources"), &key);
            }
            self.persist_locked(&inner);
        }
    }

    pub fn prepare(
        &self,
        meta: &SourceMeta,
        chunk_size: u64,
    ) -> Result<SourceRecord, AeError> {
        if meta.file_id.trim().is_empty() {
            return Err(AeError::new("invalid_source", "file id is empty"));
        }
        if meta.size_bytes == 0 {
            return Err(AeError::new("invalid_source", "file size is zero"));
        }
        let chunk_size = chunk_size.clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
        self.purge_other_versions(meta);
        let path = self.source_path(meta);
        let dir = path
            .parent()
            .ok_or_else(|| AeError::new("io", "source path has no parent"))?;
        fs::create_dir_all(dir)
            .map_err(|e| AeError::new("io", format!("create source dir: {e}")))?;
        let count = chunk_count(meta.size_bytes, chunk_size);

        let current_len = fs::metadata(&path).ok().map(|m| m.len());
        if current_len != Some(meta.size_bytes) {
            let file = File::create(&path)
                .map_err(|e| AeError::new("io", format!("create source file: {e}")))?;
            file.set_len(meta.size_bytes)
                .map_err(|e| AeError::new("io", format!("resize source file: {e}")))?;
            let _ = fs::remove_file(sidecar_path(&path));
        }

        let mut done = read_bitmap(&path)
            .filter(|b| {
                b.version == 1
                    && b.chunk_size == chunk_size
                    && b.chunk_count == count
                    && b.size_bytes == meta.size_bytes
                    && b.md5 == meta.md5
            })
            .map(|b| b.done)
            .unwrap_or_default();
        done.sort_unstable();
        done.retain(|i| *i < count);
        done.dedup();

        // Reopening a completed cached source validates size + md5; any
        // mismatch discards the stale file so it is downloaded fresh.
        if count > 0 && done.len() as u32 == count {
            let record = SourceRecord {
                meta: meta.clone(),
                path: path.clone(),
                chunk_size,
                chunk_count: count,
                done,
            };
            if let Err(err) = verify_complete_source(&record) {
                log::warn!(
                    "[audio_editor] source cache invalid ({}); discarding {:?}",
                    err.code,
                    meta.file_id
                );
                let _ = fs::remove_file(&path);
                let _ = fs::remove_file(sidecar_path(&path));
                let file = File::create(&path)
                    .map_err(|e| AeError::new("io", format!("recreate source: {e}")))?;
                file.set_len(meta.size_bytes)
                    .map_err(|e| AeError::new("io", format!("resize source: {e}")))?;
                done = Vec::new();
            } else {
                self.touch(meta, dir_size(dir));
                return Ok(record);
            }
        }
        let dir_bytes = dir_size(dir);
        let record = SourceRecord {
            meta: meta.clone(),
            path,
            chunk_size,
            chunk_count: count,
            done,
        };
        self.touch(meta, dir_bytes);
        Ok(record)
    }

    /// Validate an existing cached source before opening it for decode.
    /// Corrupt/complete-mismatched entries are discarded, never used.
    pub fn validate_for_open(&self, record: &SourceRecord) -> Result<(), AeError> {
        let dir = record
            .path
            .parent()
            .ok_or_else(|| AeError::new("io", "source path has no parent"))?;
        let meta = &record.meta;
        if let Ok(entry) = self.inner.lock() {
            let key = Self::entry_key(meta);
            let Some(cached) = entry.index.entries.get(&key) else {
                return Err(AeError::new(
                    "cache_corrupt",
                    "source is not registered in the source cache",
                ));
            };
            if cached.size_bytes != meta.size_bytes || cached.md5 != meta.md5 {
                drop(entry);
                self.discard(meta);
                return Err(AeError::new(
                    "cache_corrupt",
                    "source cache metadata mismatch",
                ));
            }
        }
        let len = fs::metadata(&record.path)
            .map(|m| m.len())
            .map_err(|e| AeError::new("missing_file", format!("stat source: {e}")))?;
        if len != meta.size_bytes {
            self.discard(meta);
            return Err(AeError::new(
                "cache_corrupt",
                "source cache size mismatch",
            ));
        }
        if record.chunk_count > 0 && record.done.len() as u32 == record.chunk_count {
            if let Err(err) = verify_complete_source(record) {
                self.discard(meta);
                return Err(AeError::new(
                    "cache_corrupt",
                    format!("source cache md5 check failed: {}", err.code),
                ));
            }
        }
        self.touch(meta, dir_size(dir));
        Ok(())
    }
}

pub(super) fn dir_size(dir: &Path) -> u64 {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0;
    for entry in read_dir.flatten() {
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total += meta.len();
            } else if meta.is_dir() {
                total += dir_size(&entry.path());
            }
        }
    }
    total
}

fn remove_dir_entry(sources_root: &Path, key: &str) {
    let mut path = PathBuf::from(sources_root);
    for part in key.split('/') {
        path.push(part);
    }
    let _ = fs::remove_dir_all(&path);
    // Best-effort cleanup of the empty per-file-id parent.
    if let Some(id_dir) = path.parent() {
        let _ = fs::remove_dir(id_dir);
    }
}
