//! Export render pipeline (Phase 4): shared EDL mixer -> high-quality
//! resample -> channel mapping -> final clamp/quantize -> streaming encoder
//! -> reopen/verify before upload.

pub mod dither;
mod encoders;
mod m4a_mux;
mod options;
mod stats;
#[cfg(test)]
mod tests;

pub use options::{ExportArtifact, ExportOptions, ExportRenderRequest};
pub(crate) use stats::verify_export_file;

use std::path::Path;

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{
    Async, FixedAsync, Indexing, Resampler, SincInterpolationParameters, SincInterpolationType,
    WindowFunction,
};

use super::engine::{
    clip_source_position_rel, ChunkProvider, EngineConfig, Mixer,
};
use super::source::{file_md5, AeError};

use options::{invalid, validate_options, OutputMode, ValidatedOptions};
use stats::compute_bitrate_kbps;
#[cfg(test)]
use stats::decode_media_stats;

pub(crate) const EXPORT_BLOCK_FRAMES: usize = 4096;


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
            let probe_index = clip.offset_frames / u64::from(project_sr);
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
        self.in_buf.fill(0.0);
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

