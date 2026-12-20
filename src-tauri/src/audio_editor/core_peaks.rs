use std::sync::atomic::Ordering;

use base64::Engine as _;

use crate::audio_editor::decode::PEAK_BASE_FRAMES;
use crate::audio_editor::source::AeError;

use super::types::{
    AudioEditorCore, PeaksProgress, PeaksRangeResult, PcmWindowResult, PCM_WINDOW_MAX_FRAMES,
    SYNC_PEAK_DECODE_MAX_CHUNKS,
};

impl AudioEditorCore {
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
        self.workspace_files
            .source(&Self::workspace_key(&open.meta))?;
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
        self.workspace_files
            .source(&Self::workspace_key(&open.meta))?;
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
        self.workspace_files
            .source(&Self::workspace_key(&open.meta))?;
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
        for (ch, channel_data) in data.iter_mut().enumerate() {
            for (i, slot) in channel_data.iter_mut().enumerate() {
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
        for channel_data in &data {
            for v in channel_data {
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
