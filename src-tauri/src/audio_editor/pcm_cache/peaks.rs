//! BBC-style binary peaks builder and pyramid for one open source.

use serde::{Deserialize, Serialize};

use crate::audio_editor::decode::{DecodedChunk, PEAK_BASE_FRAMES};

pub const PEAKS_MAGIC: &[u8; 4] = b"BBCP";
pub const PEAKS_VERSION: u16 = 1;
pub const PEAKS_HEADER_BYTES: usize = 20;
pub const PEAKS_BYTES_PER_BUCKET_PER_CHANNEL: usize = 6;
pub const PEAK_LEVELS: [u32; 5] = [256, 1024, 4096, 16384, 65536];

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
            total_frames.div_ceil(PEAK_BASE_FRAMES) as usize;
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
        let end_base = end_frame.div_ceil(PEAK_BASE_FRAMES) as usize;
        let start_base = start_base.min(self.base_bucket_count);
        let end_base = end_base.min(self.base_bucket_count);
        let start_out = start_base / ratio;
        let end_out = end_base.div_ceil(ratio);
        let out_count = end_out.saturating_sub(start_out);
        let mut channels_out: Vec<Vec<PeakBucket>> =
            vec![vec![PeakBucket { min: 0, max: 0, rms: 0 }; out_count]; self.channels];
        let mut ready = vec![true; out_count];
        for (ch, channel_out) in channels_out.iter_mut().enumerate() {
            for (out_idx, out_slot) in channel_out.iter_mut().enumerate() {
                let base_start = (start_out + out_idx) * ratio;
                let base_end = (base_start + ratio).min(self.base_bucket_count);
                let mut all_ready = base_end > base_start;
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
                    *out_slot = merge_buckets(&parts);
                }
                if !all_ready {
                    ready[out_idx] = false;
                }
            }
        }
        let bytes = encode_peaks(self.sample_rate, level_frames, &channels_out);
        (bytes, ready)
    }
}
