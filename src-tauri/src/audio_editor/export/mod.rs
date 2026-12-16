//! Export render pipeline (Phase 4): shared EDL mixer -> high-quality
//! resample -> channel mapping -> final clamp/quantize -> streaming encoder
//! -> reopen/verify before upload.

pub mod dither;
mod encoders;
mod m4a_mux;
#[cfg(test)]
mod tests;

use std::path::Path;

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{
    Async, FixedAsync, Indexing, Resampler, SincInterpolationParameters, SincInterpolationType,
    WindowFunction,
};
use serde::{Deserialize, Serialize};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::errors::Error as SymphoniaError;

use super::decode::{
    make_decoder, open_reader, open_source_details, pick_track,
};
use super::engine::{
    clip_source_position_rel, ChunkProvider, EngineConfig, Mixer,
};
use super::source::{file_md5, AeError};

pub(crate) const EXPORT_BLOCK_FRAMES: usize = 4096;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRenderRequest {
    pub config: EngineConfig,
    pub options: ExportOptions,
}

fn default_bitrate_mode() -> String {
    "preset".to_string()
}

fn default_quality() -> u32 {
    2
}

fn default_bitrate_kbps() -> u32 {
    192
}

fn default_flac_level() -> u32 {
    5
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    pub format: String,
    pub channels: String,
    pub output_channels: u32,
    #[serde(default)]
    pub channel_matrix: Option<Vec<[f32; 2]>>,
    pub sample_rate: u32,
    pub bit_depth: u32,
    #[serde(default = "default_bitrate_mode")]
    pub bit_rate_mode: String,
    #[serde(default = "default_quality")]
    pub quality: u32,
    #[serde(default = "default_bitrate_kbps")]
    pub bitrate_kbps: u32,
    #[serde(default = "default_flac_level")]
    pub flac_level: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportArtifact {
    pub path: String,
    pub format: String,
    pub channels: u32,
    pub sample_rate: u32,
    pub bit_depth: Option<u32>,
    pub bitrate_kbps: Option<u32>,
    pub duration_frames: u64,
    pub decoded_frames: u64,
    pub peak: f32,
    pub clipped_samples: u64,
    pub size_bytes: u64,
    pub md5: String,
}

#[derive(Debug, Clone, PartialEq)]
enum OutputMode {
    Mono,
    Stereo,
    Custom(Vec<[f32; 2]>),
}

#[derive(Debug, Clone)]
struct ValidatedOptions {
    format: String,
    output_mode: OutputMode,
    output_channels: u32,
    sample_rate: u32,
    bit_depth: Option<u32>,
    bit_rate_mode: String,
    quality: u32,
    bitrate_kbps: u32,
    flac_level: u32,
}

fn invalid(message: impl Into<String>) -> AeError {
    AeError::new("invalid_options", message)
}

fn validate_options(options: &ExportOptions) -> Result<ValidatedOptions, AeError> {
    let format = options.format.trim().to_ascii_lowercase();
    if !matches!(format.as_str(), "wav" | "flac" | "mp3" | "m4a") {
        return Err(invalid(format!("unsupported export format {}", options.format)));
    }
    let sample_rate = options.sample_rate;
    match format.as_str() {
        "mp3" => {
            if !matches!(sample_rate, 32_000 | 44_100 | 48_000) {
                return Err(invalid(format!("MP3 unsupported sample rate {sample_rate}")));
            }
        }
        "m4a" => {
            if !matches!(
                sample_rate,
                8_000
                    | 11_025
                    | 12_000
                    | 16_000
                    | 22_050
                    | 24_000
                    | 32_000
                    | 44_100
                    | 48_000
                    | 64_000
                    | 88_200
                    | 96_000
            ) {
                return Err(invalid(format!("M4A unsupported sample rate {sample_rate}")));
            }
        }
        _ => {
            if !(8_000..=192_000).contains(&sample_rate) {
                return Err(invalid(format!("unsupported sample rate {sample_rate}")));
            }
        }
    }
    let channels = options.channels.trim().to_ascii_lowercase();
    let (output_mode, output_channels) = match channels.as_str() {
        "mono" => (OutputMode::Mono, 1),
        "stereo" => (OutputMode::Stereo, 2),
        "custom" => {
            let matrix = options
                .channel_matrix
                .clone()
                .ok_or_else(|| invalid("custom channel mapping needs a matrix"))?;
            let count = matrix.len() as u32;
            if count == 0 || count > 8 || count != options.output_channels {
                return Err(invalid(format!(
                    "custom channel count {} does not match matrix rows {}",
                    options.output_channels, count
                )));
            }
            if matrix
                .iter()
                .any(|row| !row[0].is_finite() || !row[1].is_finite())
            {
                return Err(invalid("channel matrix contains a non-finite gain"));
            }
            (OutputMode::Custom(matrix), count)
        }
        other => return Err(invalid(format!("unsupported channel mode {other}"))),
    };
    match format.as_str() {
        "mp3" if output_channels > 2 => {
            return Err(invalid("MP3 supports at most 2 output channels"));
        }
        "flac" | "wav" if output_channels > 8 => {
            return Err(invalid("WAV/FLAC supports at most 8 output channels"));
        }
        "m4a" if !matches!(output_channels, 1 | 2 | 3 | 4 | 5 | 6 | 8) => {
            return Err(invalid(format!("M4A unsupported channel count {output_channels}")));
        }
        _ => {}
    }
    let bit_depth = match format.as_str() {
        "wav" => {
            if !matches!(options.bit_depth, 16 | 24 | 32) {
                return Err(invalid(format!("unsupported WAV bit depth {}", options.bit_depth)));
            }
            Some(options.bit_depth)
        }
        "flac" => {
            if !matches!(options.bit_depth, 16 | 24) {
                return Err(invalid(format!("unsupported FLAC bit depth {}", options.bit_depth)));
            }
            Some(options.bit_depth)
        }
        _ => None,
    };
    let bit_rate_mode = options.bit_rate_mode.trim().to_ascii_lowercase();
    if format == "mp3" {
        if !matches!(
            bit_rate_mode.as_str(),
            "preset" | "variable" | "average" | "constant"
        ) {
            return Err(invalid(format!("unsupported MP3 bit rate mode {bit_rate_mode}")));
        }
        match bit_rate_mode.as_str() {
            "preset" if options.quality > 3 => {
                return Err(invalid("MP3 preset quality must be 0..3"));
            }
            "variable" if options.quality > 9 => {
                return Err(invalid("MP3 VBR quality must be 0..9"));
            }
            _ => {}
        }
    }
    let bitrate_kbps = options.bitrate_kbps;
    match format.as_str() {
        "mp3" => {
            if !(8..=320).contains(&bitrate_kbps)
                || !matches!(
                    bitrate_kbps,
                    8 | 16 | 24 | 32 | 40 | 48 | 64 | 80 | 96 | 112 | 128 | 160 | 192 | 224 | 256 | 320
                )
            {
                return Err(invalid(format!("unsupported MP3 bitrate {bitrate_kbps} kbps")));
            }
        }
        "m4a" => {
            let max = if output_channels == 1 { 160 } else { 320 };
            if !(98..=max).contains(&bitrate_kbps) {
                return Err(invalid(format!(
                    "M4A quality {bitrate_kbps} kbps outside 98..{max}"
                )));
            }
        }
        _ => {}
    }
    let flac_level = options.flac_level;
    if format == "flac" && flac_level > 8 {
        return Err(invalid("FLAC level must be 0..8"));
    }
    Ok(ValidatedOptions {
        format,
        output_mode,
        output_channels,
        sample_rate,
        bit_depth,
        bit_rate_mode,
        quality: options.quality,
        bitrate_kbps,
        flac_level,
    })
}

fn project_duration_frames(config: &EngineConfig) -> u64 {
    config
        .clips
        .iter()
        .map(|clip| clip.start_frame.saturating_add(clip.duration_frames))
        .max()
        .unwrap_or(0)
}

/// Refuse to start when any chunk actually required by a clip is absent;
/// otherwise a missing download would silently render as silence.
fn preflight_provider(
    provider: &dyn ChunkProvider,
    config: &EngineConfig,
) -> Result<(), AeError> {
    let project_sr = config.sample_rate.max(1);
    for clip in &config.clips {
        if clip.duration_frames == 0 || clip.stretch <= 0.0 {
            continue;
        }
        let source_sr = if clip.source_sample_rate > 0 {
            clip.source_sample_rate
        } else {
            let probe_index = (clip.offset_frames / u64::from(project_sr)).max(0);
            provider
                .chunk(&clip.source_id, probe_index)
                .or_else(|| provider.chunk(&clip.source_id, 0))
                .map(|chunk| chunk.sample_rate)
                .filter(|sr| *sr > 0)
                .ok_or_else(|| {
                    AeError::new(
                        "source_not_ready",
                        format!("source {} is not decoded for export", clip.source_id),
                    )
                })?
        };
        let start = clip_source_position_rel(clip, 0.0, project_sr, source_sr).max(0.0);
        let end =
            clip_source_position_rel(clip, clip.duration_frames as f64, project_sr, source_sr)
                .max(start);
        if end <= start {
            continue;
        }
        let sr = u64::from(source_sr.max(1));
        let first_chunk = (start.floor() as u64) / sr;
        let last_frame = ((end - 1e-6).floor().max(start.floor())) as u64;
        let last_chunk = last_frame / sr;
        for chunk_index in first_chunk..=last_chunk {
            if provider.chunk(&clip.source_id, chunk_index).is_none() {
                return Err(AeError::new(
                    "source_not_ready",
                    format!(
                        "source {} chunk {} is not decoded for export",
                        clip.source_id, chunk_index
                    ),
                ));
            }
        }
    }
    Ok(())
}

struct RenderSink {
    encoder: Box<dyn encoders::ExportEncoder>,
    mode: OutputMode,
    channels: usize,
    peak: f32,
    clipped_samples: u64,
    frames_written: u64,
    scratch: Vec<f32>,
}

impl RenderSink {
    fn new(encoder: Box<dyn encoders::ExportEncoder>, mode: OutputMode) -> Self {
        let channels = match &mode {
            OutputMode::Mono => 1,
            OutputMode::Stereo => 2,
            OutputMode::Custom(matrix) => matrix.len(),
        };
        Self {
            encoder,
            mode,
            channels,
            peak: 0.0,
            clipped_samples: 0,
            frames_written: 0,
            scratch: Vec::new(),
        }
    }

    fn write_stereo_block(&mut self, stereo: &[f32], frames: usize) -> Result<(), AeError> {
        if frames == 0 {
            return Ok(());
        }
        self.scratch.clear();
        self.scratch.reserve(frames * self.channels);
        let mode = self.mode.clone();
        for i in 0..frames {
            let left = stereo[i * 2];
            let right = stereo[i * 2 + 1];
            match &mode {
                OutputMode::Mono => {
                    let raw = (left + right) * 0.5;
                    self.push_sample(raw);
                }
                OutputMode::Stereo => {
                    self.push_sample(left);
                    self.push_sample(right);
                }
                OutputMode::Custom(matrix) => {
                    for row in matrix {
                        self.push_sample(row[0] * left + row[1] * right);
                    }
                }
            }
        }
        self.encoder.write_frames(&self.scratch, frames)?;
        self.frames_written += frames as u64;
        Ok(())
    }

    fn push_sample(&mut self, raw: f32) {
        if raw > 1.0 || raw < -1.0 {
            self.clipped_samples += 1;
        }
        let clamped = raw.clamp(-1.0, 1.0);
        self.peak = self.peak.max(clamped.abs());
        self.scratch.push(clamped);
    }

    fn finish_encoder(&mut self) -> Result<(), AeError> {
        self.encoder.finish()
    }
}

// ---------------------------------------------------------------------------
// High-quality output sample-rate conversion (rubato sinc, f64)
// ---------------------------------------------------------------------------

struct BusResampler {
    resampler: Async<f64>,
    in_buf: Vec<f64>,
    in_frames: usize,
    in_frames_next: usize,
    out_buf: Vec<f64>,
    out_frames_max: usize,
    delay_remaining: usize,
    emitted: u64,
    target_frames: u64,
    converted: Vec<f32>,
}

impl BusResampler {
    fn new(
        input_sr: u32,
        output_sr: u32,
        target_frames: u64,
    ) -> Result<Self, AeError> {
        let ratio = f64::from(output_sr) / f64::from(input_sr.max(1));
        let params = SincInterpolationParameters::new(256, WindowFunction::Blackman2)
            .oversampling_factor(256)
            .interpolation(SincInterpolationType::Cubic);
        let resampler = Async::<f64>::new_sinc(ratio, 1.1, &params, 1024, 2, FixedAsync::Input)
            .map_err(|e| AeError::new("resample_failed", format!("create resampler: {e}")))?;
        let in_frames_next = resampler.input_frames_next();
        let out_frames_max = resampler.output_frames_max();
        let delay_remaining = resampler.output_delay();
        Ok(Self {
            resampler,
            in_buf: vec![0.0; in_frames_next * 2],
            in_frames: 0,
            in_frames_next,
            out_buf: vec![0.0; out_frames_max * 2],
            out_frames_max,
            delay_remaining,
            emitted: 0,
            target_frames,
            converted: Vec::new(),
        })
    }

    fn process_chunk(
        &mut self,
        partial: Option<usize>,
        sink: &mut RenderSink,
    ) -> Result<(), AeError> {
        let Self {
            resampler,
            in_buf,
            out_buf,
            out_frames_max,
            in_frames_next,
            delay_remaining,
            emitted,
            target_frames,
            converted,
            ..
        } = self;
        let input_adapter = InterleavedSlice::new(in_buf, 2, *in_frames_next)
            .map_err(|e| AeError::new("resample_failed", format!("input adapter: {e}")))?;
        let mut output_adapter = InterleavedSlice::new_mut(out_buf, 2, *out_frames_max)
            .map_err(|e| AeError::new("resample_failed", format!("output adapter: {e}")))?;
        let indexing = partial.map(|n| Indexing::new().partial_len(n));
        let (_in_frames, out_frames) = resampler
            .process_into_buffer(&input_adapter, &mut output_adapter, indexing.as_ref())
            .map_err(|e| AeError::new("resample_failed", format!("process: {e}")))?;
        let skip = (*delay_remaining).min(out_frames);
        *delay_remaining -= skip;
        let available = out_frames - skip;
        let remaining_target = target_frames.saturating_sub(*emitted);
        let take = available.min(remaining_target as usize);
        if take > 0 {
            converted.clear();
            converted.reserve(take * 2);
            for i in 0..take {
                let base = (skip + i) * 2;
                converted.push(out_buf[base] as f32);
                converted.push(out_buf[base + 1] as f32);
            }
            sink.write_stereo_block(converted, take)?;
            *emitted += take as u64;
        }
        Ok(())
    }

    fn push(
        &mut self,
        stereo: &[f32],
        frames: usize,
        sink: &mut RenderSink,
    ) -> Result<(), AeError> {
        let mut consumed = 0usize;
        while consumed < frames {
            let capacity = self.in_frames_next - self.in_frames;
            let take = capacity.min(frames - consumed);
            for i in 0..take {
                self.in_buf[(self.in_frames + i) * 2] = f64::from(stereo[(consumed + i) * 2]);
                self.in_buf[(self.in_frames + i) * 2 + 1] =
                    f64::from(stereo[(consumed + i) * 2 + 1]);
            }
            self.in_frames += take;
            consumed += take;
            if self.in_frames == self.in_frames_next {
                self.process_chunk(None, sink)?;
                self.in_frames = 0;
            }
        }
        Ok(())
    }

    fn finish(&mut self, sink: &mut RenderSink) -> Result<(), AeError> {
        if self.in_frames > 0 {
            let partial = self.in_frames;
            self.process_chunk(Some(partial), sink)?;
            self.in_frames = 0;
        }
        for sample in &mut self.in_buf {
            *sample = 0.0;
        }
        let mut guard = 0usize;
        while self.emitted < self.target_frames {
            self.process_chunk(Some(0), sink)?;
            guard += 1;
            if guard > 1_000_000 {
                return Err(AeError::new(
                    "resample_failed",
                    "resampler did not produce the requested output length",
                ));
            }
        }
        Ok(())
    }
}

fn target_frame_count(project_frames: u64, input_sr: u32, output_sr: u32) -> u64 {
    if input_sr == output_sr || input_sr == 0 {
        project_frames
    } else {
        ((project_frames as f64 * f64::from(output_sr)) / f64::from(input_sr)).round() as u64
    }
}

fn open_encoder(
    path: &Path,
    options: &ValidatedOptions,
) -> Result<Box<dyn encoders::ExportEncoder>, AeError> {
    let encoder: Box<dyn encoders::ExportEncoder> = match options.format.as_str() {
        "wav" => Box::new(encoders::WavEncoder::new(
            path,
            options.output_channels,
            options.sample_rate,
            options.bit_depth.unwrap_or(24),
        )?),
        "flac" => Box::new(encoders::FlacEncoder::new(
            path,
            options.output_channels,
            options.sample_rate,
            options.bit_depth.unwrap_or(24),
            options.flac_level,
        )?),
        "mp3" => Box::new(encoders::Mp3Encoder::new(
            path,
            options.output_channels,
            options.sample_rate,
            &options.bit_rate_mode,
            options.quality,
            options.bitrate_kbps,
        )?),
        "m4a" => Box::new(encoders::M4aEncoder::new(
            path,
            options.output_channels,
            options.sample_rate,
            options.bitrate_kbps,
        )?),
        other => return Err(invalid(format!("unsupported format {other}"))),
    };
    Ok(encoder)
}

pub fn render_export(
    provider: &dyn ChunkProvider,
    request: &ExportRenderRequest,
    output_path: &Path,
) -> Result<ExportArtifact, AeError> {
    let options = validate_options(&request.options)?;
    let project_sr = request.config.sample_rate.max(1);
    let project_frames = project_duration_frames(&request.config);
    if project_frames == 0 {
        return Err(invalid("project is empty; add a clip before exporting"));
    }
    preflight_provider(provider, &request.config)?;
    let target_frames = target_frame_count(project_frames, project_sr, options.sample_rate);
    if target_frames == 0 {
        return Err(invalid("export would have zero frames"));
    }
    let encoder = open_encoder(output_path, &options)?;
    let mut sink = RenderSink::new(encoder, options.output_mode.clone());
    let mut mixer = Mixer::new(request.config.clone());
    if options.sample_rate == project_sr {
        let mut pos = 0u64;
        while pos < project_frames {
            let n = ((project_frames - pos) as usize).min(EXPORT_BLOCK_FRAMES);
            let block = mixer.mix_block_export(provider, pos, n);
            sink.write_stereo_block(&block, n)?;
            pos += n as u64;
        }
    } else {
        let mut resampler = BusResampler::new(project_sr, options.sample_rate, target_frames)?;
        let mut pos = 0u64;
        while pos < project_frames {
            let n = ((project_frames - pos) as usize).min(EXPORT_BLOCK_FRAMES);
            let block = mixer.mix_block_export(provider, pos, n);
            resampler.push(&block, n, &mut sink)?;
            pos += n as u64;
        }
        resampler.finish(&mut sink)?;
    }
    if sink.frames_written != target_frames {
        return Err(AeError::new(
            "render_failed",
            format!(
                "rendered {} frames, expected {target_frames}",
                sink.frames_written
            ),
        ));
    }
    let peak = sink.peak;
    let clipped_samples = sink.clipped_samples;
    sink.finish_encoder()?;
    let size_bytes = std::fs::metadata(output_path)
        .map_err(|e| AeError::new("io", format!("stat export: {e}")))?
        .len();
    let md5 = file_md5(output_path)?;
    let expected_duration_frames = target_frames;
    verify_export_file(
        output_path,
        &options,
        expected_duration_frames,
        peak,
        size_bytes,
        &md5,
    )?;
    let decoded_frames = expected_duration_frames;
    let bitrate = compute_bitrate_kbps(size_bytes, options.sample_rate, expected_duration_frames);
    Ok(ExportArtifact {
        path: output_path.to_string_lossy().to_string(),
        format: options.format,
        channels: options.output_channels,
        sample_rate: options.sample_rate,
        bit_depth: options.bit_depth,
        bitrate_kbps: Some(bitrate),
        duration_frames: expected_duration_frames,
        decoded_frames,
        peak,
        clipped_samples,
        size_bytes,
        md5,
    })
}

fn compute_bitrate_kbps(size_bytes: u64, sample_rate: u32, frames: u64) -> u32 {
    if frames == 0 {
        return 0;
    }
    ((size_bytes as f64 * 8.0 * f64::from(sample_rate)) / (frames as f64 * 1000.0)).round() as u32
}

#[derive(Debug)]
struct DecodedStats {
    sample_rate: u32,
    channels: u32,
    frames_presented: u64,
    peak: f32,
}

fn decode_media_stats(path: &Path) -> Result<DecodedStats, AeError> {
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

pub fn verify_export_file(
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
