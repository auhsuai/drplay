use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::error::AeError;

pub const DEFAULT_CHUNK_SIZE: u64 = 6 * 1024 * 1024;
pub const MIN_CHUNK_SIZE: u64 = 4 * 1024 * 1024;
pub const MAX_CHUNK_SIZE: u64 = 8 * 1024 * 1024;
/// Proposed source-file cache budget (pending user approval): enough for
/// several episode source/dub pairs, LRU-evicted when unused.
pub const DEFAULT_SOURCE_DISK_BUDGET_BYTES: u64 = 8 * 1024 * 1024 * 1024;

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
pub(super) struct ChunkBitmap {
    pub(super) version: u32,
    pub(super) chunk_size: u64,
    pub(super) chunk_count: u32,
    pub(super) size_bytes: u64,
    pub(super) md5: String,
    pub(super) done: Vec<u32>,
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

pub(super) fn sidecar_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".chunks");
    PathBuf::from(os)
}

pub(super) fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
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

pub(super) fn chunk_count(size_bytes: u64, chunk_size: u64) -> u32 {
    if size_bytes == 0 {
        0
    } else {
        size_bytes.div_ceil(chunk_size) as u32
    }
}

pub(super) fn read_bitmap(path: &Path) -> Option<ChunkBitmap> {
    let raw = fs::read(sidecar_path(path)).ok()?;
    serde_json::from_slice::<ChunkBitmap>(&raw).ok()
}

pub(super) fn write_bitmap(path: &Path, bitmap: &ChunkBitmap) -> Result<(), AeError> {
    let raw = serde_json::to_vec(bitmap)
        .map_err(|e| AeError::new("bitmap_encode", format!("encode chunk bitmap: {e}")))?;
    atomic_write(&sidecar_path(path), &raw)
        .map_err(|e| AeError::new("bitmap_write", format!("write chunk bitmap: {e}")))
}
