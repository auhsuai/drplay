use std::collections::HashMap;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use sha2::{Digest, Sha256};

use super::plan::STREAM_PART_SIZE_BYTES;

/// Canonical sparse cache chunk size (128 KiB), aligned with the stream part.
pub const SPARSE_CHUNK_SIZE_BYTES: u64 = STREAM_PART_SIZE_BYTES;

const BITMAP_MAGIC: &[u8; 8] = b"TGSPC01\n";
const BITMAP_HEADER_BYTES: usize = 8 + 8 + 8;
/// Bitmap sidecar is capped at 1 MiB (~8 TiB of data at 128 KiB chunks).
// shortcut: bitmap lives fully in memory + one sidecar capped at 1 MiB;
// upgrade to a paged bitmap if files larger than ~8 TiB ever matter.
pub const MAX_SPARSE_BITMAP_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end_exclusive: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SparseCacheError {
    FileTooLarge(u64),
    FileSizeMismatch {
        existing: u64,
        requested: u64,
    },
    InvalidChunkIndex {
        index: u64,
        chunk_count: u64,
    },
    InvalidChunkLength {
        index: u64,
        expected: usize,
        actual: usize,
    },
    InvalidRange {
        start: u64,
        end_exclusive: u64,
    },
    BitmapCorrupt(String),
    Io {
        op: &'static str,
        key_hash: String,
        message: String,
    },
}

impl fmt::Display for SparseCacheError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FileTooLarge(file_size) => {
                write!(f, "file size {file_size} exceeds sparse cache bitmap limit")
            }
            Self::FileSizeMismatch {
                existing,
                requested,
            } => {
                write!(
                    f,
                    "cache file size mismatch: existing {existing}, requested {requested}"
                )
            }
            Self::InvalidChunkIndex { index, chunk_count } => {
                write!(
                    f,
                    "chunk index {index} out of range (chunk_count {chunk_count})"
                )
            }
            Self::InvalidChunkLength {
                index,
                expected,
                actual,
            } => {
                write!(
                    f,
                    "chunk {index} length mismatch: expected {expected}, got {actual}"
                )
            }
            Self::InvalidRange {
                start,
                end_exclusive,
            } => {
                write!(f, "invalid byte range {start}..{end_exclusive}")
            }
            Self::BitmapCorrupt(reason) => write!(f, "corrupt chunk bitmap: {reason}"),
            Self::Io {
                op,
                key_hash,
                message,
            } => {
                write!(f, "cache io error at {op} for {key_hash}: {message}")
            }
        }
    }
}

impl std::error::Error for SparseCacheError {}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn io_error(op: &'static str, key_hash: &str, err: std::io::Error) -> SparseCacheError {
    log::error!("[telegram][cache] {op} failed for {key_hash}: {err}");
    SparseCacheError::Io {
        op,
        key_hash: key_hash.to_string(),
        message: err.to_string(),
    }
}

fn hash_file_key(file_key: &str) -> String {
    use std::fmt::Write as _;

    let digest = Sha256::digest(file_key.as_bytes());
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn chunk_count_for(file_size: u64) -> Result<u64, SparseCacheError> {
    let chunk_count = if file_size == 0 {
        0
    } else {
        (file_size - 1) / SPARSE_CHUNK_SIZE_BYTES + 1
    };
    let bitmap_bytes = chunk_count.div_ceil(8);
    if chunk_count > usize::MAX as u64 || bitmap_bytes > MAX_SPARSE_BITMAP_BYTES as u64 {
        return Err(SparseCacheError::FileTooLarge(file_size));
    }
    Ok(chunk_count)
}

fn load_bitmap(
    bitmap_path: &Path,
    file_size: u64,
    chunk_count: u64,
    key_hash: &str,
) -> Result<Vec<bool>, SparseCacheError> {
    let present = vec![false; chunk_count as usize];
    let metadata = match fs::metadata(bitmap_path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(present),
        Err(err) => return Err(io_error("read_bitmap_meta", key_hash, err)),
    };
    let max_len = (BITMAP_HEADER_BYTES + MAX_SPARSE_BITMAP_BYTES + 1) as u64;
    if metadata.len() > max_len {
        return Err(SparseCacheError::BitmapCorrupt(format!(
            "sidecar too large: {} bytes",
            metadata.len()
        )));
    }
    let raw = match fs::read(bitmap_path) {
        Ok(raw) => raw,
        Err(err) => return Err(io_error("read_bitmap", key_hash, err)),
    };
    if raw.len() < BITMAP_HEADER_BYTES {
        return Err(SparseCacheError::BitmapCorrupt(format!(
            "sidecar too short: {} bytes",
            raw.len()
        )));
    }
    if &raw[..8] != BITMAP_MAGIC {
        return Err(SparseCacheError::BitmapCorrupt("bad magic".to_string()));
    }
    let stored_size = u64::from_le_bytes(raw[8..16].try_into().expect("header size"));
    let stored_chunks = u64::from_le_bytes(raw[16..24].try_into().expect("header chunks"));
    if stored_size != file_size {
        return Err(SparseCacheError::FileSizeMismatch {
            existing: stored_size,
            requested: file_size,
        });
    }
    if stored_chunks != chunk_count {
        return Err(SparseCacheError::BitmapCorrupt(format!(
            "chunk count {stored_chunks} != expected {chunk_count}"
        )));
    }
    let expected_bitmap_len = (chunk_count as usize).div_ceil(8);
    if raw.len() != BITMAP_HEADER_BYTES + expected_bitmap_len {
        return Err(SparseCacheError::BitmapCorrupt(format!(
            "bitmap length {} != expected {}",
            raw.len() - BITMAP_HEADER_BYTES,
            expected_bitmap_len
        )));
    }
    let bytes = &raw[BITMAP_HEADER_BYTES..];
    let used_bits = chunk_count as usize % 8;
    if used_bits != 0 && expected_bitmap_len > 0 {
        let unused_mask = !((1u8 << used_bits) - 1);
        if bytes[expected_bitmap_len - 1] & unused_mask != 0 {
            return Err(SparseCacheError::BitmapCorrupt(
                "unused bitmap bits set".to_string(),
            ));
        }
    }
    let mut present = vec![false; chunk_count as usize];
    for (index, slot) in present.iter_mut().enumerate() {
        *slot = bytes[index / 8] & (1 << (index % 8)) != 0;
    }
    Ok(present)
}

fn persist_bitmap(
    bitmap_path: &Path,
    file_size: u64,
    chunk_count: u64,
    present: &[bool],
    key_hash: &str,
) -> Result<(), SparseCacheError> {
    if let Some(parent) = bitmap_path.parent() {
        fs::create_dir_all(parent).map_err(|err| io_error("create_cache_dir", key_hash, err))?;
    }
    let bitmap_len = (chunk_count as usize).div_ceil(8);
    let mut raw = Vec::with_capacity(BITMAP_HEADER_BYTES + bitmap_len);
    raw.extend_from_slice(BITMAP_MAGIC);
    raw.extend_from_slice(&file_size.to_le_bytes());
    raw.extend_from_slice(&chunk_count.to_le_bytes());
    let mut bitmap = vec![0u8; bitmap_len];
    for (index, bit) in present.iter().enumerate() {
        if *bit {
            bitmap[index / 8] |= 1 << (index % 8);
        }
    }
    raw.extend_from_slice(&bitmap);

    let mut tmp_path = bitmap_path.as_os_str().to_owned();
    tmp_path.push(".tmp");
    let tmp_path = PathBuf::from(tmp_path);
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp_path)
        .map_err(|err| io_error("open_bitmap_tmp", key_hash, err))?;
    file.write_all(&raw)
        .map_err(|err| io_error("write_bitmap_tmp", key_hash, err))?;
    file.sync_all()
        .map_err(|err| io_error("sync_bitmap_tmp", key_hash, err))?;
    drop(file);
    fs::rename(&tmp_path, bitmap_path).map_err(|err| io_error("rename_bitmap", key_hash, err))?;
    Ok(())
}

// shortcut: synchronization is per `SparseChunkCache` instance (per process);
// two processes opening the same directory concurrently are not file-locked.
struct SparseChunkCacheInner {
    root: PathBuf,
    files: Mutex<HashMap<String, CachedFile>>,
}

#[derive(Clone)]
pub struct SparseChunkCache {
    inner: Arc<SparseChunkCacheInner>,
}

impl SparseChunkCache {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            inner: Arc::new(SparseChunkCacheInner {
                root: root.into(),
                files: Mutex::new(HashMap::new()),
            }),
        }
    }

    pub fn root(&self) -> &Path {
        &self.inner.root
    }

    pub(crate) fn file_dir(&self, file_key: &str) -> PathBuf {
        self.inner.root.join(hash_file_key(file_key))
    }

    pub fn open_file(
        &self,
        file_key: &str,
        file_size: u64,
    ) -> Result<CachedFile, SparseCacheError> {
        let key_hash = hash_file_key(file_key);
        let chunk_count = chunk_count_for(file_size)?;
        let mut files = lock(&self.inner.files);
        if let Some(existing) = files.get(&key_hash) {
            if existing.file_size() != file_size {
                return Err(SparseCacheError::FileSizeMismatch {
                    existing: existing.file_size(),
                    requested: file_size,
                });
            }
            return Ok(existing.clone());
        }
        let dir = self.inner.root.join(&key_hash);
        let data_path = dir.join("data.bin");
        let bitmap_path = dir.join("bitmap.bin");
        let present = load_bitmap(&bitmap_path, file_size, chunk_count, &key_hash)?;
        let handle = CachedFile {
            inner: Arc::new(CachedFileInner {
                key_hash,
                file_size,
                chunk_count,
                backend: CacheBackend::Disk {
                    data_path,
                    bitmap_path,
                },
                state: Mutex::new(BitmapState {
                    present,
                    memory_chunks: None,
                    memory_released: false,
                }),
            }),
        };
        files.insert(handle.inner.key_hash.clone(), handle.clone());
        Ok(handle)
    }
}

enum CacheBackend {
    Disk { data_path: PathBuf, bitmap_path: PathBuf },
    Memory,
}

struct BitmapState {
    present: Vec<bool>,
    memory_chunks: Option<Vec<Option<Vec<u8>>>>,
    memory_released: bool,
}

struct CachedFileInner {
    key_hash: String,
    file_size: u64,
    chunk_count: u64,
    backend: CacheBackend,
    state: Mutex<BitmapState>,
}

#[derive(Clone)]
pub struct CachedFile {
    inner: Arc<CachedFileInner>,
}

impl CachedFile {
    /// An in-memory chunk cache for one copy operation. It never touches disk
    /// and is dropped/released when the copy ends.
    pub(crate) fn new_memory(
        file_key: &str,
        file_size: u64,
    ) -> Result<Self, SparseCacheError> {
        let key_hash = hash_file_key(file_key);
        let chunk_count = chunk_count_for(file_size)?;
        let present = vec![false; chunk_count as usize];
        let memory_chunks = vec![None; chunk_count as usize];
        Ok(Self {
            inner: Arc::new(CachedFileInner {
                key_hash,
                file_size,
                chunk_count,
                backend: CacheBackend::Memory,
                state: Mutex::new(BitmapState {
                    present,
                    memory_chunks: Some(memory_chunks),
                    memory_released: false,
                }),
            }),
        })
    }

    pub(crate) fn is_memory(&self) -> bool {
        matches!(self.inner.backend, CacheBackend::Memory)
    }

    pub(crate) fn ptr_eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }

    /// Drop the in-memory bytes now; idempotent for disk-backed files (which
    /// keep their persistent sparse cache untouched).
    pub(crate) fn release_memory(&self) {
        if !matches!(self.inner.backend, CacheBackend::Memory) {
            return;
        }
        let mut state = lock(&self.inner.state);
        state.memory_released = true;
        state.memory_chunks = None;
        state.present.fill(false);
    }

    #[cfg(test)]
    pub(crate) fn memory_bytes(&self) -> usize {
        let state = lock(&self.inner.state);
        state
            .memory_chunks
            .as_ref()
            .map(|chunks| {
                chunks
                    .iter()
                    .filter_map(|chunk| chunk.as_ref().map(Vec::len))
                    .sum()
            })
            .unwrap_or(0)
    }

    pub fn file_size(&self) -> u64 {
        self.inner.file_size
    }

    pub fn chunk_count(&self) -> u64 {
        self.inner.chunk_count
    }

    pub fn chunk_len(&self, index: u64) -> Option<usize> {
        if index >= self.inner.chunk_count {
            return None;
        }
        let start = index.saturating_mul(SPARSE_CHUNK_SIZE_BYTES);
        let remaining = self.inner.file_size.saturating_sub(start);
        Some(remaining.min(SPARSE_CHUNK_SIZE_BYTES) as usize)
    }

    pub fn bitmap(&self) -> Vec<bool> {
        lock(&self.inner.state).present.clone()
    }

    pub fn is_chunk_cached(&self, index: u64) -> bool {
        if index >= self.inner.chunk_count {
            return false;
        }
        lock(&self.inner.state)
            .present
            .get(index as usize)
            .copied()
            .unwrap_or(false)
    }

    pub fn read_chunk(&self, index: u64) -> Result<Option<Vec<u8>>, SparseCacheError> {
        let expected = self
            .chunk_len(index)
            .ok_or(SparseCacheError::InvalidChunkIndex {
                index,
                chunk_count: self.inner.chunk_count,
            })?;
        let state = lock(&self.inner.state);
        if !state.present[index as usize] {
            return Ok(None);
        }
        match &self.inner.backend {
            CacheBackend::Memory => {
                let chunk = state
                    .memory_chunks
                    .as_ref()
                    .and_then(|chunks| chunks.get(index as usize))
                    .and_then(|chunk| chunk.clone());
                Ok(chunk)
            }
            CacheBackend::Disk { data_path, .. } => {
                let mut file = fs::File::open(data_path)
                    .map_err(|err| io_error("open_data_read", &self.inner.key_hash, err))?;
                file.seek(SeekFrom::Start(
                    index.saturating_mul(SPARSE_CHUNK_SIZE_BYTES),
                ))
                .map_err(|err| io_error("seek_data_read", &self.inner.key_hash, err))?;
                let mut buffer = vec![0u8; expected];
                file.read_exact(&mut buffer)
                    .map_err(|err| io_error("read_chunk", &self.inner.key_hash, err))?;
                Ok(Some(buffer))
            }
        }
    }

    pub fn write_chunk(&self, index: u64, data: &[u8]) -> Result<(), SparseCacheError> {
        let expected = self
            .chunk_len(index)
            .ok_or(SparseCacheError::InvalidChunkIndex {
                index,
                chunk_count: self.inner.chunk_count,
            })?;
        if data.len() != expected {
            return Err(SparseCacheError::InvalidChunkLength {
                index,
                expected,
                actual: data.len(),
            });
        }
        match &self.inner.backend {
            CacheBackend::Memory => {
                let mut state = lock(&self.inner.state);
                if state.memory_released {
                    return Err(SparseCacheError::Io {
                        op: "write_chunk",
                        key_hash: self.inner.key_hash.clone(),
                        message: "in-memory cache was released".to_string(),
                    });
                }
                if let Some(chunks) = state.memory_chunks.as_mut() {
                    chunks[index as usize] = Some(data.to_vec());
                    state.present[index as usize] = true;
                }
                Ok(())
            }
            CacheBackend::Disk {
                data_path,
                bitmap_path,
            } => {
                let mut state = lock(&self.inner.state);
                if let Some(parent) = data_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|err| io_error("create_cache_dir", &self.inner.key_hash, err))?;
                }
                let mut file = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create(true)
                    .truncate(false)
                    .open(data_path)
                    .map_err(|err| io_error("open_data_write", &self.inner.key_hash, err))?;
                file.seek(SeekFrom::Start(
                    index.saturating_mul(SPARSE_CHUNK_SIZE_BYTES),
                ))
                .map_err(|err| io_error("seek_data_write", &self.inner.key_hash, err))?;
                file.write_all(data)
                    .map_err(|err| io_error("write_chunk", &self.inner.key_hash, err))?;
                file.sync_data()
                    .map_err(|err| io_error("sync_chunk", &self.inner.key_hash, err))?;
                drop(file);

                let mut next_present = state.present.clone();
                next_present[index as usize] = true;
                persist_bitmap(
                    bitmap_path,
                    self.inner.file_size,
                    self.inner.chunk_count,
                    &next_present,
                    &self.inner.key_hash,
                )?;
                state.present = next_present;
                Ok(())
            }
        }
    }

    /// Returns chunk-aligned byte spans of all missing chunks intersecting
    /// `[start, end_exclusive)`, clamped to file size and coalesced.
    pub fn missing_ranges(
        &self,
        start: u64,
        end_exclusive: u64,
    ) -> Result<Vec<ByteRange>, SparseCacheError> {
        if end_exclusive < start {
            return Err(SparseCacheError::InvalidRange {
                start,
                end_exclusive,
            });
        }
        let clamp_end = end_exclusive.min(self.inner.file_size);
        if start >= clamp_end {
            return Ok(Vec::new());
        }
        let first_chunk = start / SPARSE_CHUNK_SIZE_BYTES;
        let last_chunk_exclusive = (clamp_end - 1) / SPARSE_CHUNK_SIZE_BYTES + 1;
        let state = lock(&self.inner.state);
        let mut ranges: Vec<ByteRange> = Vec::new();
        for index in first_chunk..last_chunk_exclusive {
            if state.present[index as usize] {
                continue;
            }
            let chunk_start = index * SPARSE_CHUNK_SIZE_BYTES;
            let chunk_end = ((index + 1) * SPARSE_CHUNK_SIZE_BYTES).min(self.inner.file_size);
            match ranges.last_mut() {
                Some(last) if last.end_exclusive == chunk_start => {
                    last.end_exclusive = chunk_end;
                }
                _ => ranges.push(ByteRange {
                    start: chunk_start,
                    end_exclusive: chunk_end,
                }),
            }
        }
        Ok(ranges)
    }
}
