use std::path::Path;

use symphonia::core::audio::SampleBuffer;
use symphonia::core::errors::Error as SymphoniaError;

use super::super::decode::{make_decoder, open_reader, open_source_details, pick_track};
use super::super::source::AeError;
use super::options::ValidatedOptions;

pub(super) fn compute_bitrate_kbps(size_bytes: u64, sample_rate: u32, frames: u64) -> u32 {
    if frames == 0 {
        return 0;
    }
    ((size_bytes as f64 * 8.0 * f64::from(sample_rate)) / (frames as f64 * 1000.0)).round() as u32
}

#[derive(Debug)]
pub(super) struct DecodedStats {
    pub(super) sample_rate: u32,
    pub(super) channels: u32,
    pub(super) frames_presented: u64,
    pub(super) peak: f32,
}

pub(super) fn decode_media_stats(path: &Path) -> Result<DecodedStats, AeError> {
    let probe = open_reader(path)?;
    let mut format = probe.format;
    let track = pick_track(format.as_ref())?;
    let track_id = track.id;
    let sample_rate = track
        .codec_params
        .sample_rate
        .ok_or_else(|| AeError::new("verify_failed", "decoded sample rate missing"))?;
    let mut channels = track
        .codec_params
        .channels
        .map(|c| c.count() as u32)
        .unwrap_or(1);
    let mut decoder = make_decoder(&track)?;
    let mut sample_buffer: Option<SampleBuffer<f32>> = None;
    let mut cursor = 0u64;
    let mut frames_presented = 0u64;
    let mut peak = 0f32;
    let mut packets = 0u64;
    let mut decode_errors = 0u64;
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => break,
            Err(err) => {
                return Err(AeError::new(
                    "verify_failed",
                    format!("verify read packet failed: {err}"),
                ));
            }
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            Err(SymphoniaError::DecodeError(err)) => {
                decode_errors += 1;
                log::warn!("[audio_editor] verify decode error: {err}");
                continue;
            }
            Err(SymphoniaError::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder = make_decoder(&track)?;
                continue;
            }
            Err(err) => {
                return Err(AeError::new(
                    "verify_failed",
                    format!("verify decode failed: {err}"),
                ));
            }
        };
        packets += 1;
        let n_frames = decoded.frames();
        if n_frames == 0 {
            continue;
        }
        let spec = *decoded.spec();
        let actual_channels = spec.channels.count();
        channels = actual_channels as u32;
        let buffer = sample_buffer
            .get_or_insert_with(|| SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
        if buffer.capacity() < decoded.capacity() {
            *buffer = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        }
        buffer.copy_interleaved_ref(decoded);
        let samples = buffer.samples();
        // With enable_gapless the demuxer already trims decoded packet frames
        // to the gapless presentation window, so count every decoded frame.
        for frame in 0..n_frames {
            for channel in 0..actual_channels {
                let value = samples[frame * actual_channels + channel];
                let abs = value.abs();
                if abs > peak {
                    peak = abs;
                }
            }
        }
        frames_presented += n_frames as u64;
        cursor += n_frames as u64;
        let _ = cursor;
    }
    if decode_errors > 0 {
        return Err(AeError::new(
            "verify_failed",
            format!("verify decode had {decode_errors} packet errors"),
        ));
    }
    let _ = packets;
    Ok(DecodedStats {
        sample_rate,
        channels,
        frames_presented,
        peak,
    })
}

pub(crate) fn verify_export_file(
    path: &Path,
    validated: &ValidatedOptions,
    expected_frames: u64,
    expected_peak: f32,
    size_bytes: u64,
    md5: &str,
) -> Result<(), AeError> {
    let (info, _anchors) = open_source_details(path, size_bytes, md5)?;
    if info.format != validated.format {
        return Err(AeError::new(
            "verify_failed",
            format!(
                "header format mismatch: expected {}, got {}",
                validated.format, info.format
            ),
        ));
    }
    if info.channels != validated.output_channels {
        return Err(AeError::new(
            "verify_failed",
            format!(
                "header channels mismatch: expected {}, got {}",
                validated.output_channels, info.channels
            ),
        ));
    }
    if info.sample_rate != validated.sample_rate {
        return Err(AeError::new(
            "verify_failed",
            format!(
                "header sample rate mismatch: expected {}, got {}",
                validated.sample_rate, info.sample_rate
            ),
        ));
    }
    if let Some(bits) = validated.bit_depth {
        if info.bit_depth != Some(bits) {
            return Err(AeError::new(
                "verify_failed",
                format!(
                    "header bit depth mismatch: expected {bits}, got {:?}",
                    info.bit_depth
                ),
            ));
        }
        if info.duration_frames != expected_frames {
            return Err(AeError::new(
                "verify_failed",
                format!(
                    "header duration mismatch: expected {expected_frames}, got {}",
                    info.duration_frames
                ),
            ));
        }
    }
    let lossless = validated.format == "wav" || validated.format == "flac";
    let peak_tolerance = if lossless {
        let scale = if validated.bit_depth == Some(16) {
            32768.0f32
        } else {
            8_388_608.0f32
        };
        if validated.bit_depth == Some(32) {
            1e-4
        } else {
            2.0 / scale + 1e-4
        }
    } else {
        expected_peak * 0.2 + 0.01
    };
    let (decoded_rate, decoded_channels, decoded_frames, decoded_peak) =
        if validated.format == "m4a" {
            // Symphonia's isomp4 reader ignores the edit list, so verify the
            // presentation length with syom's streaming seek decoder (bounded
            // compressed memory; trims elst priming/remainder).
            let file = std::fs::File::open(path)
                .map_err(|e| AeError::new("verify_failed", format!("open m4a: {e}")))?;
            let mut frames = 0u64;
            let mut peak = 0f32;
            let info = syom::decode_seek_streaming(
                file,
                &syom::DecodeOptions::audio(),
                |frame| {
                    frames += frame.samples as u64;
                    for plane in frame.planar {
                        for &value in *plane {
                            let abs = value.abs();
                            if abs > peak {
                                peak = abs;
                            }
                        }
                    }
                    Ok(())
                },
            )
            .map_err(|e| AeError::new("verify_failed", format!("decode m4a: {e}")))?;
            if info.samples != frames {
                return Err(AeError::new(
                    "verify_failed",
                    format!(
                        "m4a decode count mismatch: info.samples {} vs delivered {frames}",
                        info.samples
                    ),
                ));
            }
            (info.sample_rate, info.channels as u32, frames, peak)
        } else {
            let stats = decode_media_stats(path)?;
            (
                stats.sample_rate,
                stats.channels,
                stats.frames_presented,
                stats.peak,
            )
        };
    if decoded_rate != validated.sample_rate || decoded_channels != validated.output_channels {
        return Err(AeError::new(
            "verify_failed",
            format!(
                "decoded stream mismatch: {decoded_rate} Hz {decoded_channels} ch vs expected {} Hz {} ch",
                validated.sample_rate, validated.output_channels
            ),
        ));
    }
    if decoded_frames != expected_frames {
        return Err(AeError::new(
            "verify_failed",
            format!(
                "decoded duration mismatch: expected {expected_frames} frames, decoded {decoded_frames}"
            ),
        ));
    }
    if (decoded_peak - expected_peak).abs() > peak_tolerance {
        return Err(AeError::new(
            "verify_failed",
            format!(
                "decoded peak mismatch: expected {:.6}, decoded {:.6} (tolerance {:.6})",
                expected_peak, decoded_peak, peak_tolerance
            ),
        ));
    }
    if !lossless {
        let bitrate = compute_bitrate_kbps(size_bytes, validated.sample_rate, expected_frames);
        if bitrate == 0 || bitrate > 2000 {
            return Err(AeError::new(
                "verify_failed",
                format!("implausible decoded bitrate: {bitrate} kbps"),
            ));
        }
        if validated.format == "mp3" && validated.bit_rate_mode == "constant" {
            let diff = (bitrate as i64 - validated.bitrate_kbps as i64).abs();
            if diff * 100 > i64::from(validated.bitrate_kbps) * 35 {
                return Err(AeError::new(
                    "verify_failed",
                    format!(
                        "MP3 bitrate mismatch: requested {} kbps, file averages {} kbps",
                        validated.bitrate_kbps, bitrate
                    ),
                ));
            }
        }
    }
    Ok(())
}
