//! Clip source loading, resampling and the stretched/pitched clip DSP path.

use std::sync::Arc;

use audio_stretch::Stretch;

use super::super::channels::to_track_stereo;
use super::super::decode::DecodedChunk;
use super::mixer::clip_source_position_rel;
use super::types::{
    ChunkProvider, EngineClip, EngineConfig, ResampleQuality, StretchPreset,
    EXPORT_SINC_RADIUS, SINC_RADIUS, STRETCH_MIN_EXTRA_INPUT_FRAMES, STRETCH_SEED,
    STRETCH_SPEECH_TONALITY_LIMIT_HZ,
};


pub(super) fn clip_source_position(
    clip: &EngineClip,
    timeline_frame: u64,
    project_sr: u32,
    source_sr: u32,
) -> f64 {
    let delta = timeline_frame as f64 - clip.start_frame as f64;
    clip_source_position_rel(clip, delta, project_sr, source_sr)
}

pub(super) struct ClipSource {
    pub(super) sample_rate: u32,
    channels: u32,
    chunks: Vec<Option<Arc<DecodedChunk>>>,
    first_chunk: u64,
}

pub(super) enum PreparedClip {
    Direct {
        clip_idx: usize,
        source: ClipSource,
    },
    Stretched {
        clip_idx: usize,
        samples: Vec<f32>,
    },
}

pub(super) fn clip_formant_compensation(clip: &EngineClip, config: &EngineConfig) -> bool {
    clip.formant_compensation
        .unwrap_or(config.formant_compensation)
}

pub(super) fn clip_needs_stretch_dsp(clip: &EngineClip) -> bool {
    let stretch_changed = clip.stretch.is_finite()
        && clip.stretch > 0.0
        && (clip.stretch - 1.0).abs() > 1e-9;
    let pitch_changed =
        clip.pitch_semitones.is_finite() && clip.pitch_semitones.abs() > 1e-9;
    stretch_changed || pitch_changed
}

fn resolve_clip_source_rate(
    provider: &dyn ChunkProvider,
    clip: &EngineClip,
    project_sr: u32,
) -> Option<u32> {
    if clip.source_sample_rate > 0 {
        return Some(clip.source_sample_rate);
    }
    let fallback_chunk = clip.offset_frames / u64::from(project_sr.max(1));
    provider
        .chunk(&clip.source_id, fallback_chunk)
        .or_else(|| provider.chunk(&clip.source_id, 0))
        .map(|chunk| chunk.sample_rate)
}

fn load_clip_source_for_positions(
    provider: &dyn ChunkProvider,
    clip: &EngineClip,
    source_sr: u32,
    first_src_pos: f64,
    last_src_pos: f64,
) -> Option<ClipSource> {
    let sr = f64::from(source_sr.max(1));
    let first = (first_src_pos.max(0.0) / sr).floor() as u64;
    let last = ((last_src_pos.max(0.0) + SINC_RADIUS as f64 + 1.0) / sr).floor() as u64;
    if last < first {
        return None;
    }
    let mut chunks = Vec::new();
    for idx in first..=last {
        chunks.push(provider.chunk(&clip.source_id, idx));
    }
    if chunks.is_empty() {
        return None;
    }
    let channels = chunks
        .iter()
        .flatten()
        .next()
        .map(|chunk| chunk.data.len().max(1) as u32)
        .unwrap_or(2);
    Some(ClipSource {
        sample_rate: source_sr,
        channels,
        chunks,
        first_chunk: first,
    })
}

/// Render one block of a stretched/pitched clip with the Signalsmith Stretch
/// port. Output frames are aligned to the clip's timeline mapping (latency
/// compensated by `exact`), and the pre-roll tail is flushed so the clip end
/// is not cut short.
#[allow(clippy::too_many_arguments)]
pub(super) fn render_stretched_block(
    provider: &dyn ChunkProvider,
    clip: &EngineClip,
    project_sr: u32,
    block_start: u64,
    frames: usize,
    formant_compensation: bool,
    stretch_preset: StretchPreset,
    track_channels: u32,
    quality: ResampleQuality,
) -> Vec<f32> {
    let mut out = vec![0f32; frames * 2];
    if frames == 0 || clip.duration_frames == 0 {
        return out;
    }
    let stretch = if clip.stretch.is_finite() && clip.stretch > 0.0 {
        clip.stretch
    } else {
        1.0
    };
    let pitch = if clip.pitch_semitones.is_finite() {
        clip.pitch_semitones
    } else {
        0.0
    };
    let clip_end = clip.start_frame.saturating_add(clip.duration_frames);
    let block_end = block_start.saturating_add(frames as u64);
    let overlap_start = block_start.max(clip.start_frame);
    let overlap_end = block_end.min(clip_end);
    if overlap_end <= overlap_start {
        return out;
    }
    let project_sr = project_sr.max(1);
    let Some(source_sr) = resolve_clip_source_rate(provider, clip, project_sr) else {
        return out;
    };
    if source_sr == 0 {
        return out;
    }

    let mut dsp = Stretch::with_seed(STRETCH_SEED);
    dsp.preset_default(2, project_sr as f32, false);
    if formant_compensation {
        dsp.set_formant_semitones(0.0, true);
    }
    if pitch.abs() > 1e-9 {
        let tonality = match stretch_preset {
            StretchPreset::Speech => {
                (STRETCH_SPEECH_TONALITY_LIMIT_HZ / project_sr as f32).min(0.5)
            }
            StretchPreset::Default => 0.0,
        };
        dsp.set_transpose_semitones(pitch as f32, tonality);
    }

    let playback_rate = 1.0 / stretch;
    let seek_len = dsp.output_seek_length(playback_rate as f32);
    let wanted_out =
        (((seek_len + STRETCH_MIN_EXTRA_INPUT_FRAMES) as f64) * stretch).ceil() as usize;
    let m = (overlap_end - overlap_start) as usize;
    let m_out = wanted_out.max(m);
    let n_in = (((m_out as f64) / stretch).ceil() as usize).max(1);
    let actual_rate = n_in as f64 / m_out as f64;
    let pre_roll = m_out - m;
    let t0 = (overlap_start - clip.start_frame) as f64;
    let duration = clip.duration_frames as f64;

    let tau_start = t0 - pre_roll as f64;
    let tau_end = tau_start + (n_in.saturating_sub(1) as f64) / actual_rate;
    let clamped_start = tau_start.max(0.0).min(duration);
    let clamped_end = tau_end.max(0.0).min(duration);
    let src_start = clip_source_position_rel(clip, clamped_start, project_sr, source_sr);
    let src_end = clip_source_position_rel(clip, clamped_end, project_sr, source_sr);
    let Some(source) =
        load_clip_source_for_positions(provider, clip, source_sr, src_start, src_end)
    else {
        return out;
    };

    let mut input_ch0 = vec![0f32; n_in];
    let mut input_ch1 = vec![0f32; n_in];
    for k in 0..n_in {
        let tau = tau_start + k as f64 / actual_rate;
        if tau < 0.0 || tau >= duration {
            continue;
        }
        let src_pos = clip_source_position_rel(clip, tau, project_sr, source_sr);
        let (l, r) = source.frame_at(
            src_pos,
            track_channels,
            quality,
            source_sr,
            project_sr,
        );
        input_ch0[k] = l;
        input_ch1[k] = r;
    }
    let input = vec![input_ch0, input_ch1];
    let mut output = vec![vec![0f32; m_out]; 2];
    if !dsp.exact(&input, n_in, &mut output, m_out) {
        log::warn!(
            "[audio_editor] stretch exact failed (clip={}, n_in={}, m_out={})",
            clip.id,
            n_in,
            m_out
        );
        return out;
    }
    let base = (overlap_start - block_start) as usize;
    for i in 0..m {
        let idx = base + i;
        if idx >= frames {
            break;
        }
        out[idx * 2] = output[0][pre_roll + i];
        out[idx * 2 + 1] = output[1][pre_roll + i];
    }
    out
}

impl ClipSource {
    /// Sample all source channels at `pos`, convert to the target track's
    /// channel layout and return the stereo bus pair.
    pub(super) fn frame_at(
        &self,
        pos: f64,
        target_channels: u32,
        quality: ResampleQuality,
        source_sr: u32,
        project_sr: u32,
    ) -> (f32, f32) {
        let sr = self.sample_rate;
        if sr == 0 {
            return (0.0, 0.0);
        }
        let centered = pos.round();
        let is_integer = (pos - centered).abs() < 1e-9;
        let cutoff = (f64::from(project_sr.max(1)) / f64::from(source_sr.max(1))).min(1.0);
        let radius = match quality {
            ResampleQuality::Playback => SINC_RADIUS,
            ResampleQuality::Export => EXPORT_SINC_RADIUS,
        };
        let sample = |channel: usize| -> f32 {
            if is_integer {
                self.raw(centered as i64, channel)
            } else {
                self.sinc_sample(pos, channel, quality, cutoff, radius)
            }
        };
        to_track_stereo(self.channels, target_channels, sample)
    }

    fn raw(&self, frame: i64, channel: usize) -> f32 {
        if frame < 0 {
            return 0.0;
        }
        let sr = u64::from(self.sample_rate);
        let chunk_index = frame as u64 / sr;
        let local = (frame as u64 % sr) as usize;
        let Some(rel) = chunk_index.checked_sub(self.first_chunk) else {
            return 0.0;
        };
        let Some(Some(chunk)) = self.chunks.get(rel as usize) else {
            return 0.0;
        };
        let channel = if channel >= chunk.data.len() {
            if chunk.data.len() == 1 {
                0
            } else {
                return 0.0;
            }
        } else {
            channel
        };
        let data = chunk.data.get(channel);
        data.and_then(|c| c.get(local)).copied().unwrap_or(0.0)
    }

    fn sinc_sample(
        &self,
        pos: f64,
        channel: usize,
        quality: ResampleQuality,
        cutoff: f64,
        radius: i64,
    ) -> f32 {
        let center = pos.floor() as i64;
        let mut sum = 0f64;
        let mut wsum = 0f64;
        for k in (center - radius + 1)..=(center + radius) {
            let distance = k as f64 - pos;
            let x = distance * cutoff;
            let sinc = if x.abs() < 1e-9 {
                1.0
            } else {
                let px = std::f64::consts::PI * x;
                px.sin() / px
            };
            let win = match quality {
                ResampleQuality::Playback => {
                    if distance.abs() <= radius as f64 {
                        0.5 * (1.0 + (std::f64::consts::PI * distance / radius as f64).cos())
                    } else {
                        0.0
                    }
                }
                ResampleQuality::Export => {
                    // Blackman-Harris over the symmetric window |u| <= 1.
                    let u = (distance / radius as f64).clamp(-1.0, 1.0);
                    let pi_u = std::f64::consts::PI * u;
                    0.35875 + 0.48829 * pi_u.cos() + 0.14128 * (2.0 * pi_u).cos()
                        + 0.01168 * (3.0 * pi_u).cos()
                }
            };
            let w = sinc * win;
            sum += f64::from(self.raw(k, channel)) * w;
            wsum += w;
        }
        if wsum.abs() < 1e-9 {
            0.0
        } else {
            (sum / wsum) as f32
        }
    }
}

pub(super) fn load_clip_chunks(
    provider: &dyn ChunkProvider,
    clip: &EngineClip,
    project_sr: u32,
    block_start: u64,
    block_end: u64,
) -> Option<ClipSource> {
    let overlap_start = block_start.max(clip.start_frame);
    let clip_end = clip.start_frame.saturating_add(clip.duration_frames);
    let overlap_end = block_end.min(clip_end);
    if overlap_end <= overlap_start {
        return None;
    }
    let source_sr = if clip.source_sample_rate > 0 {
        clip.source_sample_rate
    } else {
        let fallback_chunk =
            clip.offset_frames / u64::from(project_sr.max(1)).max(1);
        let probe = provider
            .chunk(&clip.source_id, fallback_chunk)
            .or_else(|| provider.chunk(&clip.source_id, 0))?;
        probe.sample_rate
    };
    let first_src_pos = clip_source_position(clip, overlap_start, project_sr, source_sr);
    // The windowed sinc reads SINC_RADIUS samples around each position.
    let last_src_pos =
        clip_source_position(clip, overlap_end.saturating_sub(1), project_sr, source_sr)
            + SINC_RADIUS as f64;
    let first_chunk = (first_src_pos.max(0.0) as u64) / u64::from(source_sr.max(1));
    let last_chunk = (last_src_pos.max(0.0) as u64) / u64::from(source_sr.max(1));
    let mut chunks = Vec::new();
    for idx in first_chunk..=last_chunk {
        chunks.push(provider.chunk(&clip.source_id, idx));
    }
    if chunks.is_empty() {
        return None;
    }
    let channels = chunks
        .iter()
        .flatten()
        .next()
        .map(|chunk| chunk.data.len().max(1) as u32)
        .unwrap_or(2);
    Some(ClipSource {
        sample_rate: source_sr,
        channels,
        chunks,
        first_chunk,
    })
}
