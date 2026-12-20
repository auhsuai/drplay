use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::audio_editor::decode::{
    decode_one_second_chunk_from_workspace, open_source_details_from_workspace, DecodedChunk,
};
use crate::audio_editor::pcm_cache::{decode_peaks_header, PeaksStore};
use crate::audio_editor::source::AeError;

use super::types::{AudioEditorCore, OpenSource, OpenSourceResult, SeekCacheEntry};

impl AudioEditorCore {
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

    pub(super) fn get_open(&self, source_id: &str) -> Option<Arc<OpenSource>> {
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

    pub(super) fn ensure_peaks_for_chunk(&self, source_id: &str, chunk_index: u64) {
        let _ = self.decode_chunk(source_id, chunk_index);
    }
}
