use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;

use crate::audio_editor::decode::DecodedChunk;
use crate::audio_editor::source::{file_md5, AeError};

use super::super::chunk_file::{decode_chunk_file, encode_chunk_file};
use super::super::peaks::decode_peaks_header;
use super::{DiskCache, MAX_PCM_CHUNK_FILE_BYTES, MAX_PEAKS_DECOMPRESSED_BYTES};

impl DiskCache {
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
        let too_big = fs::metadata(&path)
            .map(|m| m.len() > MAX_PCM_CHUNK_FILE_BYTES)
            .unwrap_or(false);
        if too_big {
            log::warn!(
                "[audio_editor] discarding oversized PCM cache chunk {}",
                path.display()
            );
            self.remove_path(&path);
            return None;
        }
        let bytes = fs::read(&path).ok()?;
        let expected_start = chunk_index.saturating_mul(u64::from(sample_rate));
        match decode_chunk_file(&bytes, size, md5, sample_rate, channels, expected_start) {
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
        let read = decoder
            .by_ref()
            .take(MAX_PEAKS_DECOMPRESSED_BYTES + 1)
            .read_to_end(&mut out);
        let valid = read.is_ok()
            && out.len() as u64 <= MAX_PEAKS_DECOMPRESSED_BYTES
            && decode_peaks_header(&out).is_some();
        if valid {
            self.touch_path("peaks", &path, raw.len() as u64);
            Some(out)
        } else {
            log::warn!(
                "[audio_editor] discarding invalid peaks cache {}",
                path.display()
            );
            self.remove_path(&path);
            None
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
            log::warn!(
                "[audio_editor] discarding invalid seek cache {}",
                path.display()
            );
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
