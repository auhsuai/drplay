use std::path::Path;

use symphonia::core::audio::SampleBuffer;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{SeekMode, SeekTo, Track};
use symphonia::core::units::Time;

use super::probe::{channel_count, make_decoder, open_reader_from_workspace, pick_track};
use super::types::DecodedChunk;
use crate::audio_editor::source::AeError;
use crate::audio_editor::workspace_cache::WorkspaceFile;

fn time_base_to_frames(ts: u64, track: &Track, sample_rate: u32) -> u64 {
    match track.codec_params.time_base {
        Some(tb) if tb.numer > 0 && tb.denom > 0 => {
            ((ts as u128) * u128::from(tb.numer) * u128::from(sample_rate)
                / u128::from(tb.denom)) as u64
        }
        _ => ts,
    }
}

/// Decode frames `[start_frame, start_frame + frame_count)` of the source,
/// seeking to the nearest packet at/before `start_frame` first.
pub fn decode_range(
    path: &Path,
    start_frame: u64,
    frame_count: usize,
) -> Result<DecodedChunk, AeError> {
    let source = WorkspaceFile::from_path(path)?;
    decode_range_from_workspace(&source, start_frame, frame_count)
}

fn decode_range_from_workspace(
    source: &WorkspaceFile,
    start_frame: u64,
    frame_count: usize,
) -> Result<DecodedChunk, AeError> {
    let probe = open_reader_from_workspace(source)?;
    let mut format = probe.format;
    let track = pick_track(format.as_ref())?;
    let track_id = track.id;
    let sample_rate = track
        .codec_params
        .sample_rate
        .ok_or_else(|| AeError::new("metadata", "sample rate missing"))?;
    let channels = channel_count(&track);
    // Lossy codecs (AAC/MP3) need a few warm-up frames before the target so
    // MDCT overlap / bit reservoir reconstructs the first requested packet
    // correctly; skip forward by timestamp when copying, never decode from
    // frame 0.
    let lossy = matches!(
        source.extension().as_str(),
        "mp3" | "m4a" | "mp4" | "aac" | "ogg" | "opus"
    );
    let seek_target = if lossy {
        start_frame.saturating_sub(u64::from(sample_rate) / 10)
    } else {
        start_frame
    };
    // Use fractional seconds with sub-second precision for the seek target.
    let total_secs = seek_target / u64::from(sample_rate);
    let frac = (seek_target % u64::from(sample_rate)) as f64 / f64::from(sample_rate);
    let seek_time = Time::new(total_secs, frac.min(0.999_999_999));
    let start_cursor: u64;
    let seek_result = format.seek(
        SeekMode::Accurate,
        SeekTo::Time {
            time: seek_time,
            track_id: Some(track_id),
        },
    );
    match seek_result {
        Ok(seeked) => {
            let actual = time_base_to_frames(seeked.actual_ts, &track, sample_rate);
            if actual <= seek_target.saturating_add(u64::from(sample_rate)) {
                start_cursor = actual;
            } else {
                start_cursor = seek_target;
            }
        }
        Err(SymphoniaError::ResetRequired) => {
            // Re-probe after a container reset; fall back to decoding from start.
            let probe = open_reader_from_workspace(source)?;
            format = probe.format;
            start_cursor = 0;
        }
        Err(_) => {
            // Unseekable source: restart from frame 0 (bounded fallback).
            let probe = open_reader_from_workspace(source)?;
            format = probe.format;
            start_cursor = 0;
        }
    }
    let track = pick_track(format.as_ref())?;
    let mut decoder = make_decoder(&track)?;
    let mut out = vec![vec![0f32; frame_count]; channels as usize];
    let end_frame = start_frame.saturating_add(frame_count as u64);
    let mut cursor = start_cursor;
    let mut packets_decoded = 0u32;
    // SampleBuffer is created lazily from the first decoded buffer's spec.
    let mut buf_opt: Option<SampleBuffer<f32>> = None;

    loop {
        if cursor >= end_frame {
            break;
        }
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                break;
            }
            Err(e) => {
                log::warn!("[audio_editor] decode packet error: {e}");
                break;
            }
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(SymphoniaError::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder = make_decoder(&track)?;
                continue;
            }
            Err(e) => {
                log::warn!("[audio_editor] decode error: {e}");
                break;
            }
        };
        packets_decoded += 1;
        let n_frames = decoded.frames();
        if n_frames == 0 {
            continue;
        }
        let packet_start = cursor;
        let packet_end = packet_start + n_frames as u64;
        // The decoder already trims gapless delay/padding from the decoded
        // buffer when enable_gapless is on, so the packet's decoded frames
        // map directly onto the presentation timeline.
        let effective_start = packet_start;
        let effective_end = packet_end;
        if effective_end > start_frame && effective_start < end_frame {
            let spec = *decoded.spec();
            let buf = buf_opt.get_or_insert_with(|| {
                SampleBuffer::<f32>::new(decoded.capacity() as u64, spec)
            });
            if buf.capacity() < decoded.capacity() {
                *buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
            }
            buf.copy_interleaved_ref(decoded);
            let samples = buf.samples();
            let interleaved_channels = spec.channels.count();
            for f in 0..n_frames {
                let abs = effective_start + f as u64;
                if abs < start_frame || abs >= end_frame {
                    continue;
                }
                let out_idx = (abs - start_frame) as usize;
                for ch in 0..(channels as usize) {
                    let src_ch = ch.min(interleaved_channels.saturating_sub(1));
                    if let Some(v) = samples.get(f * interleaved_channels + src_ch) {
                        if let Some(dst) = out.get_mut(ch).and_then(|c| c.get_mut(out_idx)) {
                            *dst = *v;
                        }
                    }
                }
            }
        }
        cursor = packet_end;
    }
    Ok(DecodedChunk {
        sample_rate,
        channels,
        start_frame,
        frames: frame_count,
        data: out,
        packets_decoded,
    })
}

/// Decode one 1-second frame-aligned chunk of the source.
pub fn decode_one_second_chunk(
    path: &Path,
    chunk_index: u64,
    sample_rate: u32,
) -> Result<DecodedChunk, AeError> {
    let source = WorkspaceFile::from_path(path)?;
    decode_one_second_chunk_from_workspace(&source, chunk_index, sample_rate)
}

pub fn decode_one_second_chunk_from_workspace(
    source: &WorkspaceFile,
    chunk_index: u64,
    sample_rate: u32,
) -> Result<DecodedChunk, AeError> {
    let start = chunk_index.saturating_mul(u64::from(sample_rate));
    decode_range_from_workspace(source, start, sample_rate as usize)
}
