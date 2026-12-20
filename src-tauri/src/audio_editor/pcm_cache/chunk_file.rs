//! PCM chunk file encoding/decoding and checked atomic writes.

use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::audio_editor::decode::DecodedChunk;
use crate::audio_editor::source::AeError;

pub(super) const PCM_CHUNK_MAGIC: &[u8; 4] = b"AEPC";
pub(super) const PCM_CHUNK_VERSION: u16 = 1;
static CACHE_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

pub(super) fn encode_chunk_file(chunk: &DecodedChunk, source_size: u64, md5: &str) -> Result<Vec<u8>, AeError> {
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

pub(super) fn decode_chunk_file(
    bytes: &[u8],
    expected_size: u64,
    expected_md5: &str,
    expected_sr: u32,
    expected_channels: u32,
    expected_start_frame: u64,
) -> Option<DecodedChunk> {
    if bytes.len() < 34 || &bytes[0..4] != PCM_CHUNK_MAGIC {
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
    if channels != expected_channels
        || sr != expected_sr
        || size != expected_size
        || start_frame != expected_start_frame
    {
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
    let seq = CACHE_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!(
        "{}.tmp-{}-{}",
        path.extension().and_then(|e| e.to_str()).unwrap_or("bin"),
        std::process::id(),
        seq
    ));
    let write_result = (|| -> Result<(), AeError> {
        let mut f = File::create(&tmp)
            .map_err(|e| AeError::new("io", format!("create cache temp file: {e}")))?;
        f.write_all(bytes)
            .map_err(|e| AeError::new("io", format!("write cache temp file: {e}")))?;
        f.sync_all()
            .map_err(|e| AeError::new("io", format!("sync cache temp file: {e}")))?;
        Ok(())
    })();
    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    // Verify the temp bytes before publish (guards truncated disk writes).
    let verified = fs::metadata(&tmp)
        .map(|m| m.len() == bytes.len() as u64)
        .unwrap_or(false);
    if !verified {
        let _ = fs::remove_file(&tmp);
        return Err(AeError::new("io", "cache temp verification failed"));
    }
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(AeError::new("io", format!("publish cache file: {err}")));
    }
    Ok(())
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
