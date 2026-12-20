//! Local chunked file store for the audio editor.
//!
//! Drive media (`files.get?alt=media`) is fetched in 4-8 MB Range chunks at
//! absolute offsets into a sparse temp file. Every written chunk is recorded
//! in a sidecar bitmap written atomically (tmp + rename) so an interrupted
//! download resumes only the missing chunks.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};

pub const DEFAULT_CHUNK_SIZE: u64 = 6 * 1024 * 1024;
pub const MIN_CHUNK_SIZE: u64 = 4 * 1024 * 1024;
pub const MAX_CHUNK_SIZE: u64 = 8 * 1024 * 1024;
/// Proposed source-file cache budget (pending user approval): enough for
/// several episode source/dub pairs, LRU-evicted when unused.
pub const DEFAULT_SOURCE_DISK_BUDGET_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const MAX_RETRIES: u32 = 4;
const REQUEST_TIMEOUT_SECS: u64 = 30;
const BACKOFF_BASE_MS: u64 = 250;
const BACKOFF_CAP_MS: u64 = 8_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AeError {
    pub code: String,
    pub message: String,
}

impl AeError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for AeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AeError {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceMeta {
    pub file_id: String,
    pub name: String,
    pub size_bytes: u64,
    pub md5: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ChunkBitmap {
    version: u32,
    chunk_size: u64,
    chunk_count: u32,
    size_bytes: u64,
    md5: String,
    done: Vec<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareResult {
    pub file_id: String,
    pub path: String,
    pub chunk_size: u64,
    pub chunk_count: u32,
    pub done_chunks: Vec<u32>,
    pub complete: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkResult {
    pub chunk_index: u32,
    pub done_chunks: Vec<u32>,
    pub complete: bool,
}

#[derive(Debug, Clone)]
pub struct SourceRecord {
    pub meta: SourceMeta,
    pub path: PathBuf,
    pub chunk_size: u64,
    pub chunk_count: u32,
    pub done: Vec<u32>,
}

pub fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']).to_string();
    if trimmed.is_empty() {
        "audio.bin".to_string()
    } else {
        trimmed
    }
}

pub fn sanitize_file_id(file_id: &str) -> String {
    file_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn sidecar_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".chunks");
    PathBuf::from(os)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!(
        "{}.tmp-{}",
        path.extension().and_then(|e| e.to_str()).unwrap_or("bin"),
        std::process::id()
    ));
    {
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    if path.exists() {
        // Windows rename does not replace an existing destination.
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path)
}

fn chunk_count(size_bytes: u64, chunk_size: u64) -> u32 {
    if size_bytes == 0 {
        0
    } else {
        size_bytes.div_ceil(chunk_size) as u32
    }
}

fn read_bitmap(path: &Path) -> Option<ChunkBitmap> {
    let raw = fs::read(sidecar_path(path)).ok()?;
    serde_json::from_slice::<ChunkBitmap>(&raw).ok()
}

fn write_bitmap(path: &Path, bitmap: &ChunkBitmap) -> Result<(), AeError> {
    let raw = serde_json::to_vec(bitmap)
        .map_err(|e| AeError::new("bitmap_encode", format!("encode chunk bitmap: {e}")))?;
    atomic_write(&sidecar_path(path), &raw)
        .map_err(|e| AeError::new("bitmap_write", format!("write chunk bitmap: {e}")))
}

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

    fn touch(&self, meta: &SourceMeta, bytes: u64) {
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

fn dir_size(dir: &Path) -> u64 {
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

pub fn retry_after_ms(header: Option<&str>) -> Option<u64> {
    let raw = header?.trim();
    let secs: f64 = raw.parse().ok()?;
    if secs.is_finite() && secs >= 0.0 {
        Some((secs * 1000.0).min(30_000.0) as u64)
    } else {
        None
    }
}

pub fn parse_content_range(value: &str) -> Option<(u64, u64, Option<u64>)> {
    // bytes <start>-<end>/<total|*>
    let rest = value.trim().strip_prefix("bytes ")?;
    let (range, total) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start: u64 = start.trim().parse().ok()?;
    let end: u64 = end.trim().parse().ok()?;
    if end < start {
        return None;
    }
    let total = if total.trim() == "*" {
        None
    } else {
        Some(total.trim().parse::<u64>().ok()?)
    };
    Some((start, end, total))
}

fn jitter_ms(base: u64, attempt: u32) -> u64 {
    let exp = BACKOFF_BASE_MS.saturating_mul(1u64 << attempt.min(8));
    let capped = exp.min(BACKOFF_CAP_MS);
    // Deterministic jitter source without pulling in another RNG dependency.
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let spread = n.wrapping_mul(6364136223846793005).rotate_left(17) % (capped / 2 + 1);
    base.max(capped / 2 + spread)
}

fn is_rate_limit_body(body: &str) -> bool {
    body.contains("rateLimitExceeded") || body.contains("userRateLimitExceeded")
}

#[allow(clippy::too_many_arguments)] // mirrors the repo's existing download helper pattern; registry/meta/cache stay explicit
pub async fn download_chunk(
    registry: &Mutex<HashMap<String, Arc<Mutex<SourceRecord>>>>,
    meta: &SourceMeta,
    cache: &SourceCache,
    chunk_size: u64,
    chunk_index: u32,
    access_token: &str,
    base_url: &str,
    client: &reqwest::Client,
) -> Result<ChunkResult, AeError> {
    let record = {
        let mut map = registry
            .lock()
            .map_err(|_| AeError::new("lock", "source registry lock poisoned"))?;
        let slot = map
            .entry(meta.file_id.clone())
            .or_insert_with(|| Arc::new(Mutex::new(SourceRecord {
                meta: meta.clone(),
                path: PathBuf::new(),
                chunk_size,
                chunk_count: 0,
                done: Vec::new(),
            })));
        let mut guard = slot
            .lock()
            .map_err(|_| AeError::new("lock", "source record lock poisoned"))?;
        let needs_prepare = guard.path.as_os_str().is_empty()
            || guard.meta != *meta
            || guard.chunk_size != chunk_size.clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
        if needs_prepare {
            *guard = cache.prepare(meta, chunk_size)?;
        }
        guard.clone()
    };

    if chunk_index >= record.chunk_count {
        return Err(AeError::new("invalid_chunk", "chunk index out of range"));
    }
    if record.done.binary_search(&chunk_index).is_ok() {
        return Ok(ChunkResult {
            chunk_index,
            done_chunks: record.done.clone(),
            complete: record.done.len() as u32 == record.chunk_count,
        });
    }

    let start = u64::from(chunk_index) * record.chunk_size;
    let end = (start + record.chunk_size - 1).min(record.meta.size_bytes - 1);
    let expected_len = (end - start + 1) as usize;
    let url = format!(
        "{}/drive/v3/files/{}?alt=media",
        base_url.trim_end_matches('/'),
        urlencoding_encode(&record.meta.file_id)
    );

    let bytes = fetch_range_with_retry(client, &url, access_token, start, end, &record.meta).await?;
    if bytes.len() != expected_len {
        return Err(AeError::new(
            "bad_length",
            format!("range body length {} != expected {}", bytes.len(), expected_len),
        ));
    }

    let slot = {
        let map = registry
            .lock()
            .map_err(|_| AeError::new("lock", "source registry lock poisoned"))?;
        map.get(&record.meta.file_id)
            .cloned()
            .ok_or_else(|| AeError::new("invalid_source", "source record disappeared"))?
    };
    let mut guard = slot
        .lock()
        .map_err(|_| AeError::new("lock", "source record lock poisoned"))?;
    {
        let mut file = OpenOptions::new()
            .write(true)
            .open(&guard.path)
            .map_err(|e| AeError::new("io", format!("open source for write: {e}")))?;
        file.seek(SeekFrom::Start(start))
            .map_err(|e| AeError::new("io", format!("seek source for write: {e}")))?;
        file.write_all(&bytes)
            .map_err(|e| AeError::new("io", format!("write source chunk: {e}")))?;
        file.flush()
            .map_err(|e| AeError::new("io", format!("flush source chunk: {e}")))?;
    }
    let mut done = guard.done.clone();
    if let Err(pos) = done.binary_search(&chunk_index) {
        done.insert(pos, chunk_index);
    }
    write_bitmap(
        &guard.path,
        &ChunkBitmap {
            version: 1,
            chunk_size: guard.chunk_size,
            chunk_count: guard.chunk_count,
            size_bytes: guard.meta.size_bytes,
            md5: guard.meta.md5.clone(),
            done: done.clone(),
        },
    )?;
    guard.done = done;
    let complete = guard.done.len() as u32 == guard.chunk_count;
    if let Some(dir) = guard.path.parent() {
        cache.touch(meta, dir_size(dir));
    }
    if complete {
        verify_complete_source(&guard)?;
    }
    Ok(ChunkResult {
        chunk_index,
        done_chunks: guard.done.clone(),
        complete,
    })
}

fn urlencoding_encode(raw: &str) -> String {
    // Drive file ids are URL-safe base64-ish; encode anything else defensively.
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn verify_complete_source(record: &SourceRecord) -> Result<(), AeError> {
    let len = fs::metadata(&record.path)
        .map_err(|e| AeError::new("io", format!("stat source file: {e}")))?
        .len();
    if len != record.meta.size_bytes {
        return Err(AeError::new(
            "size_mismatch",
            format!("source size {len} != expected {}", record.meta.size_bytes),
        ));
    }
    if record.meta.md5.trim().is_empty() {
        return Ok(());
    }
    let digest = file_md5(&record.path)?;
    if !digest.eq_ignore_ascii_case(record.meta.md5.trim()) {
        return Err(AeError::new(
            "md5_mismatch",
            "downloaded source md5 does not match Drive metadata",
        ));
    }
    Ok(())
}

pub fn file_md5(path: &Path) -> Result<String, AeError> {
    let mut file = File::open(path).map_err(|e| AeError::new("io", format!("open for md5: {e}")))?;
    let mut hasher = Md5::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| AeError::new("io", format!("read for md5: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

async fn fetch_range_with_retry(
    client: &reqwest::Client,
    url: &str,
    access_token: &str,
    start: u64,
    end: u64,
    meta: &SourceMeta,
) -> Result<Vec<u8>, AeError> {
    let range = format!("bytes={start}-{end}");
    let mut last_error: Option<AeError> = None;
    for attempt in 0..=MAX_RETRIES {
        let result = client
            .get(url)
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {access_token}"))
            .header(reqwest::header::RANGE, &range)
            .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
            .send()
            .await;
        let response = match result {
            Ok(r) => r,
            Err(err) => {
                log::warn!(
                    "[audio_editor] range request failed (chunk={start}-{end}, attempt={attempt}): {}",
                    classify_reqwest_error(&err)
                );
                last_error = Some(AeError::new(
                    "network",
                    format!("range request failed: {}", classify_reqwest_error(&err)),
                ));
                if attempt < MAX_RETRIES {
                    tokio::time::sleep(Duration::from_millis(jitter_ms(0, attempt))).await;
                    continue;
                }
                break;
            }
        };
        let status = response.status();
        if status == reqwest::StatusCode::PARTIAL_CONTENT {
            let content_range = response
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            let parsed = content_range.as_deref().and_then(parse_content_range);
            let expected_ok = matches!(parsed, Some((s, e, total))
                if s == start && e == end && total.is_none_or(|t| t == meta.size_bytes));
            if !expected_ok {
                log::warn!(
                    "[audio_editor] rejecting mismatched Content-Range (chunk={start}-{end})"
                );
                return Err(AeError::new(
                    "bad_content_range",
                    "206 response Content-Range does not match requested range",
                ));
            }
            let body = response.bytes().await.map_err(|err| {
                AeError::new(
                    "network",
                    format!("read range body failed: {}", classify_reqwest_error(&err)),
                )
            })?;
            return Ok(body.to_vec());
        }
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(AeError::new("unauthorized", "Drive access token rejected (401)"));
        }
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS
            || status == reqwest::StatusCode::FORBIDDEN
            || status.is_server_error()
        {
            let body = if status == reqwest::StatusCode::FORBIDDEN {
                response.text().await.unwrap_or_default()
            } else {
                String::new()
            };
            let throttled = status == reqwest::StatusCode::TOO_MANY_REQUESTS
                || (status == reqwest::StatusCode::FORBIDDEN && is_rate_limit_body(&body))
                || status.is_server_error();
            if throttled && attempt < MAX_RETRIES {
                let wait = retry_after_ms(retry_after.as_deref())
                    .unwrap_or_else(|| jitter_ms(0, attempt));
                tokio::time::sleep(Duration::from_millis(wait)).await;
                continue;
            }
            if status == reqwest::StatusCode::FORBIDDEN && !is_rate_limit_body(&body) {
                return Err(AeError::new("forbidden", "Drive denied access (403)"));
            }
            let code = if status == reqwest::StatusCode::TOO_MANY_REQUESTS
                || status == reqwest::StatusCode::FORBIDDEN
            {
                "rate_limited"
            } else {
                "server_error"
            };
            return Err(AeError::new(
                code,
                format!("Drive range request failed with status {}", status.as_u16()),
            ));
        }
        log::warn!(
            "[audio_editor] unexpected range status {} (chunk={start}-{end})",
            status.as_u16()
        );
        return Err(AeError::new(
            "http_error",
            format!("Drive range request returned status {}", status.as_u16()),
        ));
    }
    Err(last_error.unwrap_or_else(|| AeError::new("network", "range request failed")))
}

fn classify_reqwest_error(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "timeout"
    } else if err.is_connect() {
        "connect"
    } else if err.is_decode() {
        "decode"
    } else {
        "transport"
    }
}

/// Reopen an existing source record (validating size/md5 when complete).
pub fn load_source(
    cache: &SourceCache,
    meta: &SourceMeta,
    chunk_size: u64,
) -> Result<SourceRecord, AeError> {
    cache.prepare(meta, chunk_size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_root(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay_ae_source_{label}_{}_{}",
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn content_range_parser_validates_shapes() {
        assert_eq!(
            parse_content_range("bytes 0-99/1000"),
            Some((0, 99, Some(1000)))
        );
        assert_eq!(parse_content_range("bytes 10-9/10"), None);
        assert_eq!(parse_content_range("bytes 0-9/*"), Some((0, 9, None)));
        assert_eq!(parse_content_range("items 0-9/10"), None);
        assert_eq!(retry_after_ms(Some("2")), Some(2000));
        assert_eq!(retry_after_ms(Some("bad")), None);
    }

    #[test]
    fn prepare_source_creates_keyed_sparse_file_and_resumes_bitmap() {
        let root = temp_root("prep");
        let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
        let meta = SourceMeta {
            file_id: "file_1".into(),
            name: "271.flac".into(),
            size_bytes: 13 * 1024 * 1024,
            md5: "abc".into(),
        };
        let rec = cache.prepare(&meta, DEFAULT_CHUNK_SIZE).unwrap();
        assert_eq!(rec.chunk_size, DEFAULT_CHUNK_SIZE);
        assert_eq!(rec.chunk_count, 3);
        assert_eq!(fs::metadata(&rec.path).unwrap().len(), meta.size_bytes);
        // Cache path is keyed by (file id, size, md5), never id/name alone.
        assert!(rec
            .path
            .to_string_lossy()
            .replace('\\', "/")
            .contains("sources/file_1/13631488-abc/271.flac"));

        let bitmap = ChunkBitmap {
            version: 1,
            chunk_size: rec.chunk_size,
            chunk_count: rec.chunk_count,
            size_bytes: meta.size_bytes,
            md5: meta.md5.clone(),
            done: vec![0, 2],
        };
        write_bitmap(&rec.path, &bitmap).unwrap();
        let again = cache.prepare(&meta, DEFAULT_CHUNK_SIZE).unwrap();
        assert_eq!(again.done, vec![0, 2]);

        let other = SourceMeta {
            md5: "changed".into(),
            ..meta
        };
        let reset = cache.prepare(&other, DEFAULT_CHUNK_SIZE).unwrap();
        assert!(reset.done.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn source_cache_budget_lru_skips_pinned_and_verify_discards_bad_md5() {
        let root = temp_root("lru");
        let cache = SourceCache::new(root.clone(), 4096);
        let small = |id: &str, md5: &str| SourceMeta {
            file_id: id.into(),
            name: format!("{id}.wav"),
            size_bytes: 2048,
            md5: md5.into(),
        };
        let a = small("a", "ma");
        let b = small("b", "mb");
        let c = small("c", "mc");
        cache.prepare(&a, DEFAULT_CHUNK_SIZE).unwrap();
        cache.prepare(&b, DEFAULT_CHUNK_SIZE).unwrap();
        assert_eq!(cache.entry_count(), 2);
        assert_eq!(cache.add_ref(&a), 1);
        // Third 2 KiB source exceeds the 4 KiB budget: oldest unreferenced b
        // is evicted, referenced a stays.
        let rec_c = cache.prepare(&c, DEFAULT_CHUNK_SIZE).unwrap();
        assert!(cache.source_path(&a).exists());
        assert!(!cache.source_path(&b).exists());
        assert!(rec_c.path.exists());
        assert!(cache.total_bytes() <= 4096);

        // Complete file with wrong md5 must be discarded on reopen.
        let good = small("d", "md5ok");
        let rec_d = cache.prepare(&good, DEFAULT_CHUNK_SIZE).unwrap();
        fs::write(&rec_d.path, vec![7u8; small("d", "md5ok").size_bytes as usize]).unwrap();
        let bitmap = ChunkBitmap {
            version: 1,
            chunk_size: rec_d.chunk_size,
            chunk_count: rec_d.chunk_count,
            size_bytes: good.size_bytes,
            md5: good.md5.clone(),
            done: (0..rec_d.chunk_count).collect(),
        };
        write_bitmap(&rec_d.path, &bitmap).unwrap();
        let reopened = cache.prepare(&good, DEFAULT_CHUNK_SIZE).unwrap();
        assert!(reopened.done.is_empty());
        assert_eq!(fs::metadata(&reopened.path).unwrap().len(), good.size_bytes);
        cache.clear_refs();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn source_cache_refcounts_keep_entry_until_last_reference_released() {
        let root = temp_root("refs");
        let cache = SourceCache::new(root.clone(), 4096);
        let meta = |id: &str| SourceMeta {
            file_id: id.into(),
            name: format!("{id}.wav"),
            size_bytes: 2048,
            md5: format!("m{id}"),
        };
        let a = meta("a");
        let b = meta("b");
        cache.prepare(&a, DEFAULT_CHUNK_SIZE).unwrap();
        cache.prepare(&b, DEFAULT_CHUNK_SIZE).unwrap();
        assert_eq!(cache.add_ref(&a), 1);
        assert_eq!(cache.add_ref(&a), 2);
        assert_eq!(cache.ref_count(&a), 2);
        // Releasing one of two clip references keeps the source pinned.
        assert_eq!(cache.release_ref(&a), 1);
        let c = meta("c");
        cache.prepare(&c, DEFAULT_CHUNK_SIZE).unwrap();
        assert!(cache.source_path(&a).exists());
        assert!(!cache.source_path(&b).exists());
        assert!(cache.total_bytes() <= 4096);
        // Last reference released -> refcount 0 (evictable / deletable).
        assert_eq!(cache.release_ref(&a), 0);
        // Same semantics through absolute sync.
        cache.prepare(&a, DEFAULT_CHUNK_SIZE).unwrap();
        assert!(cache.set_ref_count(&a, 2));
        assert_eq!(cache.ref_count(&a), 2);
        cache.set_ref_count(&a, 0);
        assert_eq!(cache.ref_count(&a), 0);
        // Explicit removal deletes the cached directory.
        let a_path = cache.source_path(&a);
        let a_dir = a_path.parent().unwrap().to_path_buf();
        cache.discard(&a);
        assert!(!a_dir.exists());
        assert!(!cache.source_path(&a).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn source_cache_changed_version_removes_old_key_dir() {
        let root = temp_root("version");
        let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
        let old = SourceMeta {
            file_id: "same".into(),
            name: "a.flac".into(),
            size_bytes: 1024,
            md5: "oldmd5".into(),
        };
        let old_rec = cache.prepare(&old, DEFAULT_CHUNK_SIZE).unwrap();
        let old_dir = old_rec.path.parent().unwrap().to_path_buf();
        assert!(old_dir.exists());
        let new = SourceMeta {
            md5: "newmd5".into(),
            ..old
        };
        let _ = cache.prepare(&new, DEFAULT_CHUNK_SIZE).unwrap();
        assert!(!old_dir.exists(), "stale cache version must be purged");
        assert_eq!(cache.entry_count(), 1);
        assert!(cache.total_bytes() <= 2 * 1024);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn source_cache_startup_removes_orphans_and_temp_index_files() {
        let root = temp_root("orphans");
        let sources = root.join("sources");
        fs::create_dir_all(sources.join("id_1/1024-md5")).unwrap();
        fs::write(sources.join("id_1/1024-md5/a.wav"), b"payload").unwrap();
        fs::create_dir_all(sources.join("id_1/badkey")).unwrap();
        fs::write(sources.join("id_1/badkey/junk.wav"), b"junk").unwrap();
        fs::write(sources.join("index.json.tmp-999"), b"{}").unwrap();
        let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
        assert!(!sources.join("id_1/badkey").exists());
        assert!(!sources.join("index.json.tmp-999").exists());
        assert!(sources.join("id_1/1024-md5/a.wav").exists());
        assert_eq!(cache.entry_count(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn atomic_write_replaces_existing_sidecar() {
        let root = temp_root("atomic");
        let target = root.join("x.chunks");
        atomic_write(&target, b"first").unwrap();
        atomic_write(&target, b"second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second");
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn download_chunk_validates_206_and_resumes_and_retries() {
        use std::sync::atomic::AtomicUsize;
        let root = temp_root("dl");
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let payload: Vec<u8> = (0..(12 * 1024 * 1024u32))
            .map(|i| (i % 251) as u8)
            .collect();
        // chunk size clamped to min 4MB -> 3 chunks
        let candidate_size = MIN_CHUNK_SIZE;
        let meta = SourceMeta {
            file_id: "id_abc".into(),
            name: "audio.wav".into(),
            size_bytes: payload.len() as u64,
            md5: String::new(),
        };
        let body_clone = payload.clone();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let server_thread = std::thread::spawn(move || {
            for _ in 0..8 {
                let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) else {
                    break;
                };
                let n = hits_srv.fetch_add(1, Ordering::Relaxed);
                if n == 0 {
                    let resp = tiny_http::Response::from_string("slow down").with_status_code(429);
                    let _ = req.respond(resp);
                    continue;
                }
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
                let slice = body_clone[start..=end].to_vec();
                let len = slice.len();
                let resp = tiny_http::Response::from_data(slice)
                    .with_status_code(206)
                    .with_header(
                        tiny_http::Header::from_bytes(
                            &b"Content-Range"[..],
                            format!("bytes {start}-{end}/{}", body_clone.len()).as_bytes(),
                        )
                        .unwrap(),
                    );
                let _ = len;
                let _ = req.respond(resp);
            }
        });
        let registry = Mutex::new(HashMap::new());
        let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let res = download_chunk(
            &registry,
            &meta,
            &cache,
            candidate_size,
            0,
            "tok",
            &base_url,
            &client,
        )
        .await
        .unwrap();
        assert_eq!(res.chunk_index, 0);
        assert_eq!(res.done_chunks, vec![0]);
        assert!(!res.complete);
        // Second call is served from the bitmap without a new HTTP request.
        let before = hits.load(Ordering::Relaxed);
        let res2 = download_chunk(
            &registry,
            &meta,
            &cache,
            candidate_size,
            0,
            "tok",
            &base_url,
            &client,
        )
        .await
        .unwrap();
        assert_eq!(hits.load(Ordering::Relaxed), before);
        assert_eq!(res2.done_chunks, vec![0]);
        let rec = {
            let map = registry.lock().unwrap();
            let slot = map.get(&meta.file_id).unwrap().clone();
            let guard = slot.lock().unwrap();
            guard.clone()
        };
        let mut file = File::open(&rec.path).unwrap();
        let mut written = vec![0u8; candidate_size as usize];
        file.seek(SeekFrom::Start(0)).unwrap();
        file.read_exact(&mut written).unwrap();
        assert_eq!(written, payload[..candidate_size as usize]);
        server_thread.join().unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn download_rejects_mismatched_content_range_without_writing() {
        let root = temp_root("badrange");
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let meta = SourceMeta {
            file_id: "id_bad".into(),
            name: "a.wav".into(),
            size_bytes: 100,
            md5: String::new(),
        };
        let t = std::thread::spawn(move || {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let resp = tiny_http::Response::from_data(vec![0u8; 100])
                    .with_status_code(206)
                    .with_header(
                        tiny_http::Header::from_bytes(&b"Content-Range"[..], b"bytes 10-109/110")
                            .unwrap(),
                    );
                let _ = req.respond(resp);
            }
        });
        let registry = Mutex::new(HashMap::new());
        let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
        let client = reqwest::Client::new();
        let err = download_chunk(
            &registry,
            &meta,
            &cache,
            MIN_CHUNK_SIZE,
            0,
            "tok",
            &format!("http://127.0.0.1:{port}"),
            &client,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "bad_content_range");
        t.join().unwrap();
        let _ = fs::remove_dir_all(&root);
    }
}
