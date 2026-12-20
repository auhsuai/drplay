//! Three-thread playback engine: UI commands -> render/decode thread -> audio
//! callback. The callback only pops from a lock-free rtrb SPSC ring and writes
//! atomics: no allocation, locks, I/O, IPC or logging.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample};
use rtrb::{Consumer, Producer, RingBuffer};
use serde::{Deserialize, Serialize};

use audio_stretch::Stretch;

use super::channels::to_track_stereo;
use super::decode::DecodedChunk;
use super::source::AeError;

pub const RENDER_BLOCK_FRAMES: usize = 1024;
pub const RING_FRAMES: usize = 8 * RENDER_BLOCK_FRAMES;
pub const RING_SAMPLES: usize = RING_FRAMES * 2; // interleaved stereo
pub const COMMAND_QUEUE_CAPACITY: usize = 256;
/// Fallback latency when the backend cannot report callback/playback
/// timestamps (e.g. a host that returns equal instants).
pub const FALLBACK_DEVICE_LATENCY_MS: u64 = 20;
const MAX_PLAUSIBLE_LATENCY_SECS: u64 = 5;
const TRACK_RAMP_SECONDS: f64 = 0.008; // 8 ms linear monitoring ramp
const SINC_RADIUS: i64 = 8; // 16-tap windowed sinc (playback)
const EXPORT_SINC_RADIUS: i64 = 32; // 64-tap Blackman-Harris sinc (export)
const RENDER_SLEEP_MS: u64 = 2;
/// Meter peak decay shared with the UI (20 dB per 1.7 s, same as IEC peak).
const PEAK_RELEASE_DB_PER_SEC: f32 = 20.0 / 1.7;
const PEAK_FLOOR_DB: f32 = -60.0;

/// Playback uses the realtime 16-tap kernel; export uses a 64-tap
/// Blackman-Harris windowed sinc with downsampling cutoff scaling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResampleQuality {
    Playback,
    Export,
}
const STRETCH_SEED: u64 = 0x5eed_abcd;
const STRETCH_SPEECH_TONALITY_LIMIT_HZ: f32 = 8000.0;
const STRETCH_MIN_EXTRA_INPUT_FRAMES: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EngineTrack {
    pub id: String,
    pub volume_db: f32,
    pub muted: bool,
    pub solo: bool,
    /// Destination track channel count from its format (1 = mono downmix;
    /// 0/2 = stereo passthrough).
    #[serde(default)]
    pub channels: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EngineClip {
    pub id: String,
    pub track_id: String,
    pub source_id: String,
    pub start_frame: u64,
    pub duration_frames: u64,
    pub offset_frames: u64,
    #[serde(default = "default_stretch")]
    pub stretch: f64,
    /// Pitch shift in semitones; duration is unaffected.
    #[serde(default)]
    pub pitch_semitones: f64,
    /// Source sample rate when known; 0 lets the first chunk probe it.
    #[serde(default)]
    pub source_sample_rate: u32,
    /// Per-clip Optimize for voice override; None falls back to the config.
    #[serde(default)]
    pub formant_compensation: Option<bool>,
}

fn default_stretch() -> f64 {
    1.0
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum StretchPreset {
    #[default]
    Default,
    Speech,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfig {
    pub sample_rate: u32,
    pub tracks: Vec<EngineTrack>,
    pub clips: Vec<EngineClip>,
    /// Voice-optimised formant compensation; dialog toggle lands in phase 6.
    #[serde(default)]
    pub formant_compensation: bool,
    /// Speech preset keeps a tonality limit for voice material.
    #[serde(default)]
    pub stretch_preset: StretchPreset,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackPeak {
    pub id: String,
    /// Linear peak amplitude (post volume/mute/solo gain) of the last block.
    pub peak: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineState {
    pub playing: bool,
    pub position_frame: u64,
    pub underrun_count: u64,
    pub device_sample_rate: u32,
    pub device_channels: u32,
    pub error_count: u64,
    pub configured: bool,
    pub latency_frames: u64,
    pub latency_from_device: bool,
    #[serde(default)]
    pub track_peaks: Vec<TrackPeak>,
}

#[derive(Debug)]
pub enum EngineCommand {
    Configure(EngineConfig),
    Play { start_frame: u64, end_frame: Option<u64> },
    Pause,
    Seek(u64),
    UpdateTracks(Vec<EngineTrack>),
    Shutdown,
}

/// Source PCM lookup used by the mixer. Real engine wraps the state cache;
/// tests inject an in-memory map.
pub trait ChunkProvider {
    fn chunk(&self, source_id: &str, chunk_index: u64) -> Option<Arc<DecodedChunk>>;
    /// Pin the chunks an owner (clip playback / waveform view) currently uses.
    fn sync_owner_pins(&self, _owner: &str, _keys: &[(String, u64)]) {}
    fn release_owner(&self, _owner: &str) {}
}

pub struct MapChunkProvider {
    pub chunks: HashMap<(String, u64), Arc<DecodedChunk>>,
}

impl ChunkProvider for MapChunkProvider {
    fn chunk(&self, source_id: &str, chunk_index: u64) -> Option<Arc<DecodedChunk>> {
        self.chunks
            .get(&(source_id.to_string(), chunk_index))
            .cloned()
    }
}

fn db_to_linear(db: f32) -> f32 {
    if db <= -120.0 {
        0.0
    } else {
        10f32.powf(db / 20.0)
    }
}

/// Flush denormal DSP values to zero (CPU-friendly tail decay).
fn flush_denormal(value: f32) -> f32 {
    if value.abs() < 1e-30 {
        0.0
    } else {
        value
    }
}

fn is_audible(track: &EngineTrack, any_solo: bool) -> bool {
    if track.muted {
        return false;
    }
    if any_solo && !track.solo {
        return false;
    }
    true
}

struct TrackGain {
    current: f32,
}

/// Basin mixer for one block of timeline frames at the project sample rate.
pub struct Mixer {
    pub config: EngineConfig,
    gains: HashMap<String, TrackGain>,
    peaks: Vec<TrackPeak>,
}

impl Mixer {
    pub fn new(config: EngineConfig) -> Self {
        let peaks = config
            .tracks
            .iter()
            .map(|track| TrackPeak {
                id: track.id.clone(),
                peak: 0.0,
            })
            .collect();
        Self {
            config,
            gains: HashMap::new(),
            peaks,
        }
    }

    pub fn configure(&mut self, config: EngineConfig) {
        // Keep existing gain ramps for tracks that survive a config update so
        // mute/solo/volume changes never click; new tracks start at target.
        self.gains
            .retain(|id, _| config.tracks.iter().any(|t| &t.id == id));
        self.config = config;
        self.sync_peak_slots();
    }

    pub fn update_tracks(&mut self, tracks: Vec<EngineTrack>) {
        self.config.tracks = tracks;
        self.sync_peak_slots();
    }

    pub fn track_peaks(&self) -> &[TrackPeak] {
        &self.peaks
    }

    fn sync_peak_slots(&mut self) {
        self.peaks = self
            .config
            .tracks
            .iter()
            .map(|track| TrackPeak {
                id: track.id.clone(),
                peak: 0.0,
            })
            .collect();
    }

    pub fn mix_block(
        &mut self,
        provider: &dyn ChunkProvider,
        start_frame: u64,
        frames: usize,
    ) -> Vec<f32> {
        self.mix_block_inner(
            provider,
            start_frame,
            frames,
            true,
            ResampleQuality::Playback,
        )
    }

    /// Export mixdown: same clip mapping/stretch/channel/resample graph as
    /// playback, but monitoring volume (volumeDb) is NOT applied. Mute/solo
    /// decide which tracks are audible; audible tracks contribute at unity.
    pub fn mix_block_export(
        &mut self,
        provider: &dyn ChunkProvider,
        start_frame: u64,
        frames: usize,
    ) -> Vec<f32> {
        self.mix_block_inner(
            provider,
            start_frame,
            frames,
            false,
            ResampleQuality::Export,
        )
    }

    fn mix_block_inner(
        &mut self,
        provider: &dyn ChunkProvider,
        start_frame: u64,
        frames: usize,
        monitor_volume: bool,
        quality: ResampleQuality,
    ) -> Vec<f32> {
        let mut out = vec![0f32; frames * 2];
        if frames == 0 {
            return out;
        }
        let project_sr = self.config.sample_rate.max(1);
        let any_solo = self.config.tracks.iter().any(|t| t.solo);
        let ramp_frames = ((TRACK_RAMP_SECONDS * f64::from(project_sr)).round() as usize).max(1);
        let block_end = start_frame.saturating_add(frames as u64);
        if monitor_volume && self.peaks.len() != self.config.tracks.len() {
            self.sync_peak_slots();
        }

        for track_idx in 0..self.config.tracks.len() {
            let track = self.config.tracks[track_idx].clone();
            let audible = is_audible(&track, any_solo);
            let mut track_peak = 0f32;
            let target_gain = if audible {
                if monitor_volume {
                    db_to_linear(track.volume_db)
                } else {
                    1.0
                }
            } else {
                0.0
            };
            let track_channels = track.channels;
            // Load the chunks needed by every clip of this track for this block.
            let mut clip_sources: Vec<PreparedClip> = Vec::new();
            for (clip_idx, clip) in self.config.clips.iter().enumerate() {
                if clip.track_id != track.id
                    || clip.duration_frames == 0
                    || clip.stretch <= 0.0
                {
                    continue;
                }
                let clip_end = clip.start_frame.saturating_add(clip.duration_frames);
                if clip_end <= start_frame || clip.start_frame >= block_end {
                    continue;
                }
                if clip_needs_stretch_dsp(clip) {
                    let samples = render_stretched_block(
                        provider,
                        clip,
                        project_sr,
                        start_frame,
                        frames,
                        clip_formant_compensation(clip, &self.config),
                        self.config.stretch_preset,
                        track_channels,
                        quality,
                    );
                    clip_sources.push(PreparedClip::Stretched { clip_idx, samples });
                } else if let Some(src) =
                    load_clip_chunks(provider, clip, project_sr, start_frame, block_end)
                {
                    clip_sources.push(PreparedClip::Direct {
                        clip_idx,
                        source: src,
                    });
                }
            }
            let mut gain = target_gain;
            let mut step = 0f32;
            let mut has_step = false;
            if monitor_volume {
                let gain_state = self
                    .gains
                    .entry(track.id.clone())
                    .or_insert(TrackGain {
                        current: target_gain,
                    });
                gain = gain_state.current;
                step = (target_gain - gain) / ramp_frames as f32;
                has_step = (target_gain - gain).abs() > 1e-7;
            }
            for i in 0..frames {
                let timeline_frame = start_frame + i as u64;
                let mut l = 0f32;
                let mut r = 0f32;
                for prepared in &clip_sources {
                    match prepared {
                        PreparedClip::Direct { clip_idx, source } => {
                            let clip = &self.config.clips[*clip_idx];
                            let clip_end =
                                clip.start_frame.saturating_add(clip.duration_frames);
                            if timeline_frame < clip.start_frame || timeline_frame >= clip_end {
                                continue;
                            }
                            let src_pos = clip_source_position(
                                clip,
                                timeline_frame,
                                project_sr,
                                source.sample_rate,
                            );
                            if src_pos < 0.0 {
                                continue;
                            }
                            let (sl, sr) = source.frame_at(
                                src_pos,
                                track_channels,
                                quality,
                                source.sample_rate,
                                project_sr,
                            );
                            l += sl;
                            r += sr;
                        }
                        PreparedClip::Stretched { clip_idx, samples } => {
                            let clip = &self.config.clips[*clip_idx];
                            let clip_end =
                                clip.start_frame.saturating_add(clip.duration_frames);
                            if timeline_frame < clip.start_frame || timeline_frame >= clip_end {
                                continue;
                            }
                            l += samples[i * 2];
                            r += samples[i * 2 + 1];
                        }
                    }
                }
                if track_channels == 1 {
                    let mono = (l + r) * 0.5;
                    l = mono;
                    r = mono;
                }
                let gained_l = l * gain;
                let gained_r = r * gain;
                track_peak = track_peak.max(gained_l.abs()).max(gained_r.abs());
                out[i * 2] = flush_denormal(out[i * 2] + gained_l);
                out[i * 2 + 1] = flush_denormal(out[i * 2 + 1] + gained_r);
                if has_step {
                    if gain < target_gain {
                        gain = (gain + step).min(target_gain);
                    } else {
                        gain = (gain + step).max(target_gain);
                    }
                }
            }
            if monitor_volume {
                if let Some(gain_state) = self.gains.get_mut(&track.id) {
                    gain_state.current = if has_step { gain } else { target_gain };
                }
                if let Some(slot) = self.peaks.get_mut(track_idx) {
                    if slot.id == track.id {
                        slot.peak = track_peak;
                    }
                }
            }
        }
        out
    }
}

/// Single timeline-relative -> source-frame conversion shared by direct
/// playback, stretched playback and (phase 4) export rendering.
pub(crate) fn clip_source_position_rel(
    clip: &EngineClip,
    delta_frames: f64,
    project_sr: u32,
    source_sr: u32,
) -> f64 {
    let rate_ratio = f64::from(source_sr) / f64::from(project_sr.max(1));
    let stretch = if clip.stretch.is_finite() && clip.stretch > 0.0 {
        clip.stretch
    } else {
        1.0
    };
    clip.offset_frames as f64 + delta_frames * rate_ratio / stretch
}

fn clip_source_position(
    clip: &EngineClip,
    timeline_frame: u64,
    project_sr: u32,
    source_sr: u32,
) -> f64 {
    let delta = timeline_frame as f64 - clip.start_frame as f64;
    clip_source_position_rel(clip, delta, project_sr, source_sr)
}

struct ClipSource {
    sample_rate: u32,
    channels: u32,
    chunks: Vec<Option<Arc<DecodedChunk>>>,
    first_chunk: u64,
}

enum PreparedClip {
    Direct {
        clip_idx: usize,
        source: ClipSource,
    },
    Stretched {
        clip_idx: usize,
        samples: Vec<f32>,
    },
}

fn clip_formant_compensation(clip: &EngineClip, config: &EngineConfig) -> bool {
    clip.formant_compensation
        .unwrap_or(config.formant_compensation)
}

fn clip_needs_stretch_dsp(clip: &EngineClip) -> bool {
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
fn render_stretched_block(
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
    fn frame_at(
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

fn load_clip_chunks(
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

// ---------------------------------------------------------------------------
// Shared engine atomics and realtime callback
// ---------------------------------------------------------------------------

pub struct EngineShared {
    pub playing: AtomicBool,
    pub paused: AtomicBool,
    pub position_frame: AtomicU64,
    pub underrun_count: AtomicU64,
    pub error_count: AtomicU64,
    pub elapsed_frames: AtomicU64,
    pub queued_frames: AtomicU64,
    pub gen_start_frame: AtomicU64,
    pub flush_requested: AtomicU64,
    pub flush_ack: AtomicU64,
    pub device_sample_rate: AtomicU32,
    pub device_channels: AtomicU32,
    pub latency_frames: AtomicU64,
    pub latency_from_device: AtomicBool,
    pub configured: AtomicBool,
    pub initialized: AtomicBool,
    pub init_failed: AtomicBool,
    /// Last rendered playback block peak per track; render thread publishes,
    /// state() snapshots. Never touched by the audio callback.
    pub track_peaks: Mutex<Vec<TrackPeak>>,
    /// Timestamp of the last peak publish, used by the render thread to decay
    /// held peaks in real time so short transients survive UI polling.
    track_peak_clock: Mutex<Option<Instant>>,
}

impl EngineShared {
    pub fn new() -> Self {
        Self {
            playing: AtomicBool::new(false),
            paused: AtomicBool::new(true),
            position_frame: AtomicU64::new(0),
            underrun_count: AtomicU64::new(0),
            error_count: AtomicU64::new(0),
            elapsed_frames: AtomicU64::new(0),
            queued_frames: AtomicU64::new(0),
            gen_start_frame: AtomicU64::new(0),
            flush_requested: AtomicU64::new(0),
            flush_ack: AtomicU64::new(0),
            device_sample_rate: AtomicU32::new(0),
            device_channels: AtomicU32::new(0),
            latency_frames: AtomicU64::new(0),
            latency_from_device: AtomicBool::new(false),
            configured: AtomicBool::new(false),
            initialized: AtomicBool::new(false),
            init_failed: AtomicBool::new(false),
            track_peaks: Mutex::new(Vec::new()),
            track_peak_clock: Mutex::new(None),
        }
    }
}

impl Default for EngineShared {
    fn default() -> Self {
        Self::new()
    }
}

fn lock_track_peaks(shared: &EngineShared) -> std::sync::MutexGuard<'_, Vec<TrackPeak>> {
    match shared.track_peaks.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn lock_track_peak_clock(
    shared: &EngineShared,
) -> std::sync::MutexGuard<'_, Option<Instant>> {
    match shared.track_peak_clock.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn decay_peak_linear(peak: f32, elapsed_secs: f32) -> f32 {
    if !peak.is_finite() || peak <= 0.0 {
        return 0.0;
    }
    if !elapsed_secs.is_finite() || elapsed_secs <= 0.0 {
        return peak;
    }
    let decayed_db = 20.0 * peak.log10() - PEAK_RELEASE_DB_PER_SEC * elapsed_secs;
    if decayed_db <= PEAK_FLOOR_DB {
        0.0
    } else {
        10f32.powf(decayed_db / 20.0)
    }
}

/// Update shared meter peaks. Reuses the existing allocation when the track
/// layout is unchanged so the render thread does not allocate every block.
/// Held peaks decay in real time and take the max with the newest block, so
/// a short transient between 5 Hz UI polls is never lost.
fn publish_track_peaks_with_dt(shared: &EngineShared, peaks: &[TrackPeak], elapsed_secs: f32) {
    let mut guard = lock_track_peaks(shared);
    let same_layout = guard.len() == peaks.len()
        && guard
            .iter()
            .zip(peaks.iter())
            .all(|(existing, next)| existing.id == next.id);
    if same_layout {
        for (existing, next) in guard.iter_mut().zip(peaks.iter()) {
            let incoming = if next.peak.is_finite() {
                next.peak.max(0.0)
            } else {
                0.0
            };
            existing.peak = decay_peak_linear(existing.peak, elapsed_secs).max(incoming);
        }
    } else {
        guard.clear();
        guard.extend(peaks.iter().cloned());
    }
}

fn publish_track_peaks(shared: &EngineShared, peaks: &[TrackPeak]) {
    let now = Instant::now();
    let elapsed_secs = {
        let mut last = lock_track_peak_clock(shared);
        let elapsed = last
            .map(|previous| now.saturating_duration_since(previous).as_secs_f32())
            .unwrap_or(0.0);
        *last = Some(now);
        elapsed
    };
    publish_track_peaks_with_dt(shared, peaks, elapsed_secs);
}

fn clear_track_peaks(shared: &EngineShared) {
    lock_track_peaks(shared).clear();
    *lock_track_peak_clock(shared) = None;
}

/// Derive output latency from CPAL callback timestamps: the predicted
/// playback instant of the newly written buffer minus the callback instant
/// (= device pipeline ahead), plus the current callback buffer frames (this
/// buffer is counted as elapsed but only starts playing at `playback`).
/// Returns None when timestamps are unusable so the fixed fallback stays.
pub fn latency_frames_from_timestamp(
    info: &cpal::OutputCallbackInfo,
    sample_rate: u32,
    callback_buffer_frames: u32,
) -> Option<u64> {
    let timestamp = info.timestamp();
    let diff = timestamp
        .playback
        .checked_duration_since(timestamp.callback)?;
    let diff_frames =
        (diff.as_secs_f64() * f64::from(sample_rate)).round().max(0.0) as u64;
    let total = diff_frames.saturating_add(u64::from(callback_buffer_frames));
    if sample_rate == 0 || total == 0 {
        return None;
    }
    if total > u64::from(sample_rate) * MAX_PLAUSIBLE_LATENCY_SECS {
        return None;
    }
    Some(total)
}

fn observe_callback_latency(
    info: &cpal::OutputCallbackInfo,
    shared: &EngineShared,
    sample_rate: u32,
    callback_buffer_frames: u32,
) {
    if let Some(frames) =
        latency_frames_from_timestamp(info, sample_rate, callback_buffer_frames)
    {
        shared.latency_frames.store(frames, Ordering::Relaxed);
        shared.latency_from_device.store(true, Ordering::Release);
    }
}

/// Fill the device buffer from the SPSC ring. REAL-TIME SAFE: only atomics
/// and ring pops; no allocation, locks, logging, file/network/IPC access.
pub fn fill_callback<T: Sample + FromSample<f32>>(
    data: &mut [T],
    channels: usize,
    consumer: &mut Consumer<f32>,
    shared: &EngineShared,
) {
    let channels = channels.max(1);
    let requested_gen = shared.flush_requested.load(Ordering::Acquire);
    if requested_gen != shared.flush_ack.load(Ordering::Acquire) {
        while consumer.pop().is_ok() {}
        let silence = T::from_sample(0.0f32);
        for s in data.iter_mut() {
            *s = silence;
        }
        shared.elapsed_frames.store(0, Ordering::Release);
        shared.queued_frames.store(0, Ordering::Release);
        shared.flush_ack.store(requested_gen, Ordering::Release);
        return;
    }
    if !shared.playing.load(Ordering::Acquire) {
        let silence = T::from_sample(0.0f32);
        for s in data.iter_mut() {
            *s = silence;
        }
        return;
    }
    let frames = data.len() / channels;
    let mut elapsed = shared.elapsed_frames.load(Ordering::Relaxed);
    let mut queued = shared.queued_frames.load(Ordering::Relaxed);
    let mut underruns = 0u64;
    for f in 0..frames {
        let left = consumer.pop();
        let (l, r) = match left {
            Ok(l) => {
                let r = consumer.pop().unwrap_or(0.0);
                queued = queued.saturating_sub(1);
                (l, r)
            }
            Err(_) => {
                underruns += 1;
                (0.0, 0.0)
            }
        };
        elapsed += 1;
        for ch in 0..channels {
            let value = match ch {
                0 => l,
                1 => r,
                _ => 0.0,
            };
            data[f * channels + ch] = T::from_sample(value);
        }
    }
    if underruns > 0 {
        shared
            .underrun_count
            .fetch_add(underruns, Ordering::Relaxed);
    }
    shared.elapsed_frames.store(elapsed, Ordering::Release);
    shared.queued_frames.store(queued, Ordering::Release);
}

// ---------------------------------------------------------------------------
// Engine handle (render thread + cpal stream)
// ---------------------------------------------------------------------------

pub struct EngineHandle {
    pub shared: Arc<EngineShared>,
    commands: Mutex<Option<Producer<EngineCommand>>>,
    render_thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl EngineHandle {
    pub fn send(&self, command: EngineCommand) {
        if let Ok(mut guard) = self.commands.lock() {
            if let Some(producer) = guard.as_mut() {
                let _ = producer.push(command);
            }
        }
    }

    pub fn state(&self) -> EngineState {
        let shared = &self.shared;
        let mut position = shared.position_frame.load(Ordering::Acquire);
        if shared.playing.load(Ordering::Acquire) {
            let gen_start = shared.gen_start_frame.load(Ordering::Acquire);
            let elapsed = shared.elapsed_frames.load(Ordering::Acquire);
            let latency = shared.latency_frames.load(Ordering::Acquire);
            position = gen_start.saturating_add(elapsed.saturating_sub(latency));
        }
        EngineState {
            playing: shared.playing.load(Ordering::Acquire),
            position_frame: position,
            underrun_count: shared.underrun_count.load(Ordering::Acquire),
            device_sample_rate: shared.device_sample_rate.load(Ordering::Acquire),
            device_channels: shared.device_channels.load(Ordering::Acquire),
            error_count: shared.error_count.load(Ordering::Acquire),
            configured: shared.configured.load(Ordering::Acquire),
            latency_frames: shared.latency_frames.load(Ordering::Acquire),
            latency_from_device: shared.latency_from_device.load(Ordering::Acquire),
            track_peaks: lock_track_peaks(shared).clone(),
        }
    }

    pub fn shutdown(&self) {
        self.send(EngineCommand::Shutdown);
        if let Ok(mut guard) = self.render_thread.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
        if let Ok(mut guard) = self.commands.lock() {
            guard.take();
        }
    }
}

impl Drop for EngineHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn start_engine(
    provider: Box<dyn ChunkProvider + Send>,
) -> Result<EngineHandle, AeError> {
    let (mut producer, consumer) = RingBuffer::<EngineCommand>::new(COMMAND_QUEUE_CAPACITY);
    let shared = Arc::new(EngineShared::new());
    let shared_render = shared.clone();
    let shared_fail = shared.clone();
    let render_thread = std::thread::Builder::new()
        .name("drplay-audio-editor-render".into())
        .spawn(move || {
            if let Err(err) = run_render_thread(&shared_render, consumer, provider) {
                shared_fail.init_failed.store(true, Ordering::Release);
                log::warn!("[audio_editor] render thread stopped: {err}");
            }
        })
        .map_err(|e| AeError::new("engine_thread", format!("spawn render thread: {e}")))?;
    // Wait for the output stream to be built so a missing device surfaces as
    // a typed error instead of a silent no-op engine.
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while !shared.initialized.load(Ordering::Acquire)
        && !shared.init_failed.load(Ordering::Acquire)
    {
        if std::time::Instant::now() >= deadline {
            let _ = producer.push(EngineCommand::Shutdown);
            drop(render_thread);
            return Err(AeError::new("engine_timeout", "audio output initialization timed out"));
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    if shared.init_failed.load(Ordering::Acquire) {
        let _ = render_thread.join();
        return Err(AeError::new(
            "no_audio_device",
            "could not initialize the default audio output stream",
        ));
    }
    Ok(EngineHandle {
        shared,
        commands: Mutex::new(Some(producer)),
        render_thread: Mutex::new(Some(render_thread)),
    })
}

pub struct DeviceStreamInfo {
    pub sample_rate: u32,
    pub channels: u32,
}

pub fn default_device_info() -> Result<DeviceStreamInfo, AeError> {
    let host = cpal::default_host();
    let device = host
        .default_output_device()
        .ok_or_else(|| AeError::new("no_device", "no default audio output device"))?;
    let supported = device
        .default_output_config()
        .map_err(|e| AeError::new("device_config", format!("default output config: {e}")))?;
    Ok(DeviceStreamInfo {
        sample_rate: supported.sample_rate(),
        channels: supported.channels() as u32,
    })
}

/// Compute the source chunks each playback clip needs around a render block
/// (current chunk + next chunk prefetch), keyed by clip pin owner.
pub fn playback_pin_plan(
    config: &EngineConfig,
    start_frame: u64,
    frames: usize,
) -> HashMap<String, Vec<(String, u64)>> {
    let mut plan = HashMap::new();
    let project_sr = f64::from(config.sample_rate.max(1));
    let block_end = start_frame.saturating_add(frames as u64);
    for clip in &config.clips {
        let clip_end = clip.start_frame.saturating_add(clip.duration_frames);
        let overlap_start = start_frame.max(clip.start_frame);
        let overlap_end = block_end.min(clip_end);
        if overlap_end <= overlap_start {
            continue;
        }
        let stretch = if clip.stretch > 0.0 { clip.stretch } else { 1.0 };
        let source_sr = if clip.source_sample_rate > 0 {
            f64::from(clip.source_sample_rate)
        } else {
            project_sr
        };
        let rate = source_sr / project_sr / stretch;
        let chunk_sr = source_sr.max(1.0);
        let src_at = |timeline: u64| -> f64 {
            clip.offset_frames as f64
                + (timeline.saturating_sub(clip.start_frame)) as f64 * rate
        };
        let src_start = src_at(overlap_start).max(0.0);
        let src_end = src_at(overlap_end).max(0.0);
        let first_chunk = (src_start / chunk_sr).floor() as u64;
        let last_chunk = (src_end / chunk_sr).ceil() as u64;
        let clip_last_chunk = ((clip.offset_frames as f64
            + clip.duration_frames as f64 * rate)
            / chunk_sr)
            .ceil()
            .max(1.0) as u64;
        let mut keys: Vec<(String, u64)> = (first_chunk
            ..=last_chunk.min(clip_last_chunk))
            .map(|idx| (clip.source_id.clone(), idx))
            .collect();
        // Prefetch the next compressed second while the clip continues.
        if last_chunk < clip_last_chunk {
            keys.push((clip.source_id.clone(), last_chunk + 1));
        }
        if !keys.is_empty() {
            plan.insert(format!("playback:{}", clip.id), keys);
        }
    }
    plan
}

fn sync_render_pins(
    provider: &dyn ChunkProvider,
    config: &EngineConfig,
    start_frame: u64,
    frames: usize,
    active_owners: &mut HashSet<String>,
) {
    let plan = playback_pin_plan(config, start_frame, frames);
    for (owner, keys) in &plan {
        provider.sync_owner_pins(owner, keys);
        active_owners.insert(owner.clone());
    }
    let stale: Vec<String> = active_owners
        .iter()
        .filter(|owner| !plan.contains_key(*owner))
        .cloned()
        .collect();
    for owner in stale {
        provider.release_owner(&owner);
        active_owners.remove(&owner);
    }
}

fn release_render_pins(provider: &dyn ChunkProvider, active_owners: &mut HashSet<String>) {
    for owner in active_owners.drain() {
        provider.release_owner(&owner);
    }
}

fn run_render_thread(
    shared: &Arc<EngineShared>,
    mut command_consumer: Consumer<EngineCommand>,
    provider: Box<dyn ChunkProvider + Send>,
) -> Result<(), String> {
    let host = cpal::default_host();
    let device = host
        .default_output_device()
        .ok_or_else(|| "no default output device".to_string())?;
    let supported = device
        .default_output_config()
        .map_err(|e| format!("default output config: {e}"))?;
    let device_sr = supported.sample_rate();
    let device_channels = supported.channels() as usize;
    let sample_format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();
    shared.device_sample_rate.store(device_sr, Ordering::Release);
    shared
        .device_channels
        .store(device_channels as u32, Ordering::Release);
    let (mut ring_producer, mut ring_consumer) = RingBuffer::<f32>::new(RING_SAMPLES);
    let callback_shared = shared.clone();
    let err_shared = shared.clone();
    let fallback_buffer_frames = (device_sr / 50).max(1);
    let stream = match sample_format {
        cpal::SampleFormat::F32 => device.build_output_stream::<f32, _, _>(
            config,
            move |data: &mut [f32], info: &cpal::OutputCallbackInfo| {
                let cb_frames = (data.len() / device_channels.max(1)) as u32;
                observe_callback_latency(info, &callback_shared, device_sr, cb_frames);
                fill_callback(data, device_channels, &mut ring_consumer, &callback_shared);
            },
            move |_err| {
                err_shared.error_count.fetch_add(1, Ordering::Relaxed);
            },
            None,
        ),
        cpal::SampleFormat::I16 => device.build_output_stream::<i16, _, _>(
            config,
            move |data: &mut [i16], info: &cpal::OutputCallbackInfo| {
                let cb_frames = (data.len() / device_channels.max(1)) as u32;
                observe_callback_latency(info, &callback_shared, device_sr, cb_frames);
                fill_callback(data, device_channels, &mut ring_consumer, &callback_shared);
            },
            move |_err| {
                err_shared.error_count.fetch_add(1, Ordering::Relaxed);
            },
            None,
        ),
        cpal::SampleFormat::U16 => device.build_output_stream::<u16, _, _>(
            config,
            move |data: &mut [u16], info: &cpal::OutputCallbackInfo| {
                let cb_frames = (data.len() / device_channels.max(1)) as u32;
                observe_callback_latency(info, &callback_shared, device_sr, cb_frames);
                fill_callback(data, device_channels, &mut ring_consumer, &callback_shared);
            },
            move |_err| {
                err_shared.error_count.fetch_add(1, Ordering::Relaxed);
            },
            None,
        ),
        cpal::SampleFormat::I32 => device.build_output_stream::<i32, _, _>(
            config,
            move |data: &mut [i32], info: &cpal::OutputCallbackInfo| {
                let cb_frames = (data.len() / device_channels.max(1)) as u32;
                observe_callback_latency(info, &callback_shared, device_sr, cb_frames);
                fill_callback(data, device_channels, &mut ring_consumer, &callback_shared);
            },
            move |_err| {
                err_shared.error_count.fetch_add(1, Ordering::Relaxed);
            },
            None,
        ),
        other => return Err(format!("unsupported output sample format {other:?}")),
    }
    .map_err(|e| format!("build output stream: {e}"))?;
    // Initial fallback before the first callback timestamp arrives: one
    // callback buffer plus the conservative fixed fallback.
    let buffer_frames = stream.buffer_size().unwrap_or(fallback_buffer_frames);
    let fallback_latency = u64::from(buffer_frames)
        .saturating_mul(2)
        .max(u64::from(device_sr) * FALLBACK_DEVICE_LATENCY_MS / 1000)
        .max(1);
    shared
        .latency_frames
        .store(fallback_latency, Ordering::Release);
    shared.latency_from_device.store(false, Ordering::Release);
    stream
        .play()
        .map_err(|e| format!("start output stream: {e}"))?;
    shared.initialized.store(true, Ordering::Release);

    // Render loop owns the stream (and therefore its callback thread) alive.
    let mut mixer: Option<Mixer> = None;
    let mut end_frame: Option<u64> = None;
    let mut playing = false;
    let mut active_pin_owners: HashSet<String> = HashSet::new();

    loop {
        while let Ok(cmd) = command_consumer.pop() {
            match cmd {
                EngineCommand::Shutdown => {
                    shared.playing.store(false, Ordering::Release);
                    clear_track_peaks(shared);
                    release_render_pins(provider.as_ref(), &mut active_pin_owners);
                    let _ = stream.pause();
                    return Ok(());
                }
                EngineCommand::Configure(cfg) => {
                    shared.configured.store(true, Ordering::Release);
                    clear_track_peaks(shared);
                    release_render_pins(provider.as_ref(), &mut active_pin_owners);
                    end_frame = None;
                    let m = Mixer::new(EngineConfig {
                        sample_rate: cfg.sample_rate,
                        tracks: cfg.tracks,
                        clips: cfg.clips,
                        formant_compensation: cfg.formant_compensation,
                        stretch_preset: cfg.stretch_preset,
                    });
                    mixer = Some(m);
                }
                EngineCommand::UpdateTracks(tracks) => {
                    if let Some(m) = mixer.as_mut() {
                        m.update_tracks(tracks);
                    }
                    clear_track_peaks(shared);
                }
                EngineCommand::Play {
                    start_frame,
                    end_frame: stop,
                } => {
                    end_frame = stop;
                    let gen = flush_ring(shared);
                    let _ = gen;
                    shared.gen_start_frame.store(start_frame, Ordering::Release);
                    shared.position_frame.store(start_frame, Ordering::Release);
                    shared.paused.store(false, Ordering::Release);
                    clear_track_peaks(shared);
                    playing = true;
                    shared.playing.store(true, Ordering::Release);
                }
                EngineCommand::Pause => {
                    let gen_start = shared.gen_start_frame.load(Ordering::Acquire);
                    let elapsed = shared.elapsed_frames.load(Ordering::Acquire);
                    let latency = shared.latency_frames.load(Ordering::Acquire);
                    let pos = gen_start.saturating_add(elapsed.saturating_sub(latency));
                    shared.position_frame.store(pos, Ordering::Release);
                    shared.playing.store(false, Ordering::Release);
                    shared.paused.store(true, Ordering::Release);
                    clear_track_peaks(shared);
                    release_render_pins(provider.as_ref(), &mut active_pin_owners);
                    playing = false;
                }
                EngineCommand::Seek(frame) => {
                    let was_playing = playing;
                    flush_ring(shared);
                    shared.gen_start_frame.store(frame, Ordering::Release);
                    shared.position_frame.store(frame, Ordering::Release);
                    if was_playing {
                        shared.playing.store(true, Ordering::Release);
                    }
                }
            }
        }
        if playing {
            if let Some(m) = mixer.as_mut() {
                let prov: &dyn ChunkProvider = provider.as_ref();
                let slots = ring_producer.slots();
                if slots >= RENDER_BLOCK_FRAMES * 2 {
                    let gen_start = shared.gen_start_frame.load(Ordering::Acquire);
                    let elapsed = shared.elapsed_frames.load(Ordering::Acquire);
                    let queued = shared.queued_frames.load(Ordering::Acquire);
                    let next_frame = gen_start.saturating_add(elapsed).saturating_add(queued);
                    if let Some(stop) = end_frame {
                        if next_frame >= stop {
                            // Let remaining queued audio drain, then pause.
                            let latency = shared.latency_frames.load(Ordering::Acquire);
                            let heard = gen_start.saturating_add(elapsed.saturating_sub(latency));
                            if heard >= stop || queued == 0 && elapsed == 0 {
                                shared.position_frame.store(stop, Ordering::Release);
                                shared.playing.store(false, Ordering::Release);
                                shared.paused.store(true, Ordering::Release);
                                clear_track_peaks(shared);
                                release_render_pins(prov, &mut active_pin_owners);
                                playing = false;
                            }
                            std::thread::sleep(Duration::from_millis(RENDER_SLEEP_MS));
                            continue;
                        }
                    }
                    sync_render_pins(
                        prov,
                        &m.config,
                        next_frame,
                        RENDER_BLOCK_FRAMES,
                        &mut active_pin_owners,
                    );
                    let block = m.mix_block(prov, next_frame, RENDER_BLOCK_FRAMES);
                    publish_track_peaks(shared, m.track_peaks());
                    for sample in &block {
                        if ring_producer.push(*sample).is_err() {
                            break;
                        }
                    }
                    shared
                        .queued_frames
                        .fetch_add(RENDER_BLOCK_FRAMES as u64, Ordering::Release);
                    let elapsed_now = shared.elapsed_frames.load(Ordering::Acquire);
                    let latency = shared.latency_frames.load(Ordering::Acquire);
                    let pos = gen_start.saturating_add(elapsed_now.saturating_sub(latency));
                    shared.position_frame.store(pos, Ordering::Release);
                }
            }
            std::thread::sleep(Duration::from_millis(RENDER_SLEEP_MS));
        } else {
            std::thread::sleep(Duration::from_millis(RENDER_SLEEP_MS));
        }
    }
}

fn flush_ring(shared: &EngineShared) -> u64 {
    let gen = shared.flush_requested.fetch_add(1, Ordering::AcqRel) + 1;
    let deadline = std::time::Instant::now() + Duration::from_millis(200);
    while shared.flush_ack.load(Ordering::Acquire) < gen {
        if std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_micros(200));
    }
    shared.queued_frames.store(0, Ordering::Release);
    // Reset elapsed here for paused pauses (callback resets on flush ack).
    gen
}

#[cfg(test)]
mod tests {
    use super::*;

    fn constant_chunk(sr: u32, channels: u32, seconds: usize, left: f32, right: f32) -> Arc<DecodedChunk> {
        let frames = sr as usize * seconds;
        let mut data = vec![vec![0f32; frames]; channels as usize];
        if channels >= 1 {
            data[0] = vec![left; frames];
        }
        if channels >= 2 {
            data[1] = vec![right; frames];
        }
        Arc::new(DecodedChunk {
            sample_rate: sr,
            channels,
            start_frame: 0,
            frames,
            data,
            packets_decoded: 1,
        })
    }

    fn sine_chunk(sr: u32, freq: f32, seconds: usize) -> Arc<DecodedChunk> {
        let frames = sr as usize * seconds;
        let data: Vec<f32> = (0..frames)
            .map(|i| (2.0 * std::f32::consts::PI * freq * i as f32 / sr as f32).sin())
            .collect();
        Arc::new(DecodedChunk {
            sample_rate: sr,
            channels: 1,
            start_frame: 0,
            frames,
            data: vec![data],
            packets_decoded: 1,
        })
    }

    fn provider_with(chunks: Vec<(&str, u64, Arc<DecodedChunk>)>) -> MapChunkProvider {
        let mut map = HashMap::new();
        for (id, idx, chunk) in chunks {
            map.insert((id.to_string(), idx), chunk);
        }
        MapChunkProvider { chunks: map }
    }

    #[test]
    fn mixes_two_tracks_top_source_bottom_dub_in_order() {
        let sr = 48000;
        let provider = provider_with(vec![
            ("source", 0, constant_chunk(sr, 2, 1, 0.5, 0.25)),
            ("dub", 0, constant_chunk(sr, 1, 1, 0.2, 0.2)),
        ]);
        let mut mixer = Mixer::new(EngineConfig {
            sample_rate: sr,
            tracks: vec![
                EngineTrack { id: "source".into(), volume_db: 0.0, muted: false, solo: false, channels: 0 },
                EngineTrack { id: "dub".into(), volume_db: -6.0, muted: false, solo: false, channels: 0 },
            ],
            clips: vec![
                EngineClip {
                    id: "c1".into(),
                    track_id: "source".into(),
                    source_id: "source".into(),
                    start_frame: 0,
                    duration_frames: sr as u64,
                    offset_frames: 0,
                    stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
                },
                EngineClip {
                    id: "c2".into(),
                    track_id: "dub".into(),
                    source_id: "dub".into(),
                    start_frame: 0,
                    duration_frames: sr as u64,
                    offset_frames: 0,
                    stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
                },
            ],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        });
        let block = mixer.mix_block(&provider, 0, 64);
        let gain = db_to_linear(-6.0);
        // After the ramp settles (first sample starts from target gain).
        assert!((block[0] - (0.5 + 0.2 * gain)).abs() < 1e-3);
        assert!((block[1] - (0.25 + 0.2 * gain)).abs() < 1e-3);
    }

    #[test]
    fn mute_and_solo_silence_with_smooth_ramp() {
        let sr = 48000;
        let provider = provider_with(vec![
            ("source", 0, constant_chunk(sr, 2, 1, 0.5, 0.5)),
            ("dub", 0, constant_chunk(sr, 2, 1, 0.25, 0.25)),
        ]);
        let mut cfg = EngineConfig {
            sample_rate: sr,
            tracks: vec![
                EngineTrack { id: "source".into(), volume_db: 0.0, muted: false, solo: false, channels: 0 },
                EngineTrack { id: "dub".into(), volume_db: 0.0, muted: false, solo: false, channels: 0 },
            ],
            clips: vec![
                EngineClip {
                    id: "c1".into(), track_id: "source".into(), source_id: "source".into(),
                    start_frame: 0, duration_frames: sr as u64, offset_frames: 0, stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
                },
                EngineClip {
                    id: "c2".into(), track_id: "dub".into(), source_id: "dub".into(),
                    start_frame: 0, duration_frames: sr as u64, offset_frames: 0, stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
                },
            ],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        };
        let mut mixer = Mixer::new(cfg.clone());
        let _ = mixer.mix_block(&provider, 0, 64);
        // Solo source -> dub must ramp down over ~8ms (384 frames), not click.
        cfg.tracks[0].solo = true;
        mixer.configure(cfg);
        let block = mixer.mix_block(&provider, 0, 512);
        // First sample retains some dub before ramp fully settles.
        assert!(block[0] > 0.5 && block[0] <= 0.75);
        // Later block fully silenced dub.
        let last = block.len() - 2;
        assert!((block[last] - 0.5).abs() < 1e-3);
        // Mute beats solo.
        let mut cfg2 = mixer.config.clone();
        cfg2.tracks[0].muted = true;
        mixer.update_tracks(cfg2.tracks);
        let muted = mixer.mix_block(&provider, 0, 512);
        let tail = muted[muted.len() - 2];
        assert!(tail.abs() < 1e-3);
    }

    #[test]
    fn resamples_44k1_to_48k_with_windowed_sinc() {
        // 10 kHz tone at 44.1k mapped into a 48k project.
        let source = sine_chunk(44100, 10000.0, 1);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = Mixer::new(EngineConfig {
            sample_rate: 48000,
            tracks: vec![EngineTrack { id: "t".into(), volume_db: 0.0, muted: false, solo: false, channels: 0 }],
            clips: vec![EngineClip {
                id: "c".into(), track_id: "t".into(), source_id: "src".into(),
                start_frame: 0, duration_frames: 48000, offset_frames: 0, stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
            }],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        });
        let block = mixer.mix_block(&provider, 0, 9600); // 200 ms
        // Compare against ideal 10 kHz sine at 48 kHz.
        let mut max_err = 0f32;
        let mut direct_err = 0f32;
        for i in 100..9500 {
            let expected = (2.0 * std::f32::consts::PI * 10000.0 * i as f32 / 48000.0).sin();
            max_err = max_err.max((block[i * 2] - expected).abs());
            // Linear interpolation of source for comparison:
            let pos = i as f64 * 44100.0 / 48000.0;
            let a = pos.floor();
            let b = a + 1.0;
            let fa = (2.0 * std::f64::consts::PI * 10000.0 * a / 44100.0).sin();
            let fb = (2.0 * std::f64::consts::PI * 10000.0 * b / 44100.0).sin();
            let linear = (fa + (fb - fa) * (pos - a)) as f32;
            direct_err = direct_err.max((linear - expected).abs());
        }
        assert!(max_err < 0.05, "sinc resample error too high: {max_err}");
        assert!(
            direct_err > max_err * 2.0,
            "linear interpolation unexpectedly close ({direct_err} vs {max_err})"
        );
    }

    #[test]
    fn playback_downmixes_51_clip_with_itu_coefficients_like_export() {
        let sr = 48000u32;
        let frames = sr as usize;
        let values = [0.1f32, 0.2, 0.3, 0.9, 0.1, 0.2];
        let data = values
            .iter()
            .map(|v| vec![*v; frames])
            .collect::<Vec<_>>();
        let chunk = Arc::new(DecodedChunk {
            sample_rate: sr,
            channels: 6,
            start_frame: 0,
            frames,
            data,
            packets_decoded: 1,
        });
        let provider = provider_with(vec![("surround", 0, chunk)]);
        let mut mixer = Mixer::new(EngineConfig {
            sample_rate: sr,
            tracks: vec![EngineTrack {
                id: "stereo".into(),
                volume_db: 0.0,
                muted: false,
                solo: false,
                channels: 2,
            }],
            clips: vec![EngineClip {
                id: "c".into(),
                track_id: "stereo".into(),
                source_id: "surround".into(),
                start_frame: 0,
                duration_frames: sr as u64,
                offset_frames: 0,
                stretch: 1.0,
                pitch_semitones: 0.0,
                source_sample_rate: sr,
                formant_compensation: None,
            }],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        });
        let block = mixer.mix_block(&provider, 0, 64);
        let c = std::f32::consts::FRAC_1_SQRT_2;
        assert!((block[0] - (0.1 + c * 0.3 + c * 0.1)).abs() < 1e-4);
        assert!((block[1] - (0.2 + c * 0.3 + c * 0.2)).abs() < 1e-4);
    }

    #[test]
    fn callback_underrun_outputs_silence_and_counts_without_repeating() {
        let shared = EngineShared::new();
        shared.playing.store(true, Ordering::Release);
        shared.paused.store(false, Ordering::Release);
        let (mut producer, mut consumer) = RingBuffer::<f32>::new(64);
        // Only one stereo frame queued.
        producer.push(0.5).unwrap();
        producer.push(-0.5).unwrap();
        shared.queued_frames.store(1, Ordering::Release);
        let mut out = vec![0f32; 8]; // 4 stereo frames
        fill_callback(&mut out, 2, &mut consumer, &shared);
        assert_eq!(out[0], 0.5);
        assert_eq!(out[1], -0.5);
        assert_eq!(&out[2..], &[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(shared.underrun_count.load(Ordering::Acquire), 3);
        assert_eq!(shared.elapsed_frames.load(Ordering::Acquire), 4);
        assert_eq!(shared.queued_frames.load(Ordering::Acquire), 0);
        // Callback silence when paused.
        shared.playing.store(false, Ordering::Release);
        let mut paused = vec![1f32; 4];
        fill_callback(&mut paused, 2, &mut consumer, &shared);
        assert!(paused.iter().all(|v| *v == 0.0));
        assert_eq!(shared.elapsed_frames.load(Ordering::Acquire), 4);
    }

    #[test]
    fn callback_flush_drains_ring_and_resets_counter() {
        let shared = EngineShared::new();
        shared.playing.store(true, Ordering::Release);
        let (mut producer, mut consumer) = RingBuffer::<f32>::new(64);
        for _ in 0..8 {
            producer.push(0.25).unwrap();
        }
        shared.elapsed_frames.store(123, Ordering::Release);
        shared.flush_requested.store(1, Ordering::Release);
        let mut out = vec![1f32; 8];
        fill_callback(&mut out, 2, &mut consumer, &shared);
        assert!(out.iter().all(|v| *v == 0.0));
        assert_eq!(shared.elapsed_frames.load(Ordering::Acquire), 0);
        assert_eq!(shared.queued_frames.load(Ordering::Acquire), 0);
        assert_eq!(shared.flush_ack.load(Ordering::Acquire), 1);
        assert!(consumer.is_empty());
    }

    #[test]
    fn latency_uses_callback_timestamp_and_falls_back_on_bad_timestamps() {
        use cpal::{OutputCallbackInfo, OutputStreamTimestamp, StreamInstant};
        let info = OutputCallbackInfo::new(OutputStreamTimestamp {
            callback: StreamInstant::from_millis(1000),
            playback: StreamInstant::from_millis(1030),
        });
        // 30 ms device pipeline + 480 frame callback buffer at 48 kHz.
        assert_eq!(
            latency_frames_from_timestamp(&info, 48000, 480),
            Some(30 * 48 + 480)
        );
        let zero_buffer = OutputCallbackInfo::new(OutputStreamTimestamp {
            callback: StreamInstant::from_millis(100),
            playback: StreamInstant::from_millis(100),
        });
        // Equal instants -> None so the fixed fallback stays in place.
        assert_eq!(latency_frames_from_timestamp(&zero_buffer, 48000, 0), None);
        let backwards = OutputCallbackInfo::new(OutputStreamTimestamp {
            callback: StreamInstant::from_millis(200),
            playback: StreamInstant::from_millis(100),
        });
        assert_eq!(latency_frames_from_timestamp(&backwards, 48000, 480), None);
        let absurd = OutputCallbackInfo::new(OutputStreamTimestamp {
            callback: StreamInstant::from_millis(0),
            playback: StreamInstant::from_millis(9000),
        });
        assert_eq!(latency_frames_from_timestamp(&absurd, 48000, 480), None);
    }

    #[test]
    fn playback_pin_plan_pins_active_clip_chunks_and_next_prefetch() {
        let sr = 48000;
        let config = EngineConfig {
            sample_rate: sr,
            tracks: vec![EngineTrack {
                id: "t".into(),
                volume_db: 0.0,
                muted: false,
                solo: false,
                channels: 0,
            }],
            clips: vec![EngineClip {
                id: "clip-a".into(),
                track_id: "t".into(),
                source_id: "src".into(),
                start_frame: 0,
                duration_frames: sr as u64 * 4,
                offset_frames: 0,
                stretch: 1.0,
                pitch_semitones: 0.0,
                source_sample_rate: sr,
                formant_compensation: None,
            }],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        };
        let p0 = playback_pin_plan(&config, 0, 1024);
        let keys0 = p0.get("playback:clip-a").unwrap();
        assert!(keys0.contains(&("src".into(), 0)));
        assert!(keys0.contains(&("src".into(), 1)));
        let p1 = playback_pin_plan(&config, sr as u64, 1024);
        let keys1 = p1.get("playback:clip-a").unwrap();
        assert!(keys1.contains(&("src".into(), 1)));
        assert!(keys1.contains(&("src".into(), 2)));
        // After the clip ends no chunk is pinned.
        assert!(playback_pin_plan(&config, sr as u64 * 10, 1024).is_empty());
    }

    #[test]
    fn callback_converts_to_i16_without_allocating() {
        let shared = EngineShared::new();
        shared.playing.store(true, Ordering::Release);
        let (mut producer, mut consumer) = RingBuffer::<f32>::new(16);
        producer.push(1.0).unwrap();
        producer.push(-1.0).unwrap();
        shared.queued_frames.store(1, Ordering::Release);
        let mut out = vec![0i16; 2];
        fill_callback(&mut out, 2, &mut consumer, &shared);
        assert!(out[0] > 30000);
        assert!(out[1] < -30000);
    }

    // ---- Phase 3: stretch / pitch DSP (Signalsmith Stretch port) ----

    fn tone_chunk(sr: u32, freq: f32, seconds: usize, onset_seconds: f32) -> Arc<DecodedChunk> {
        let frames = sr as usize * seconds;
        let onset = (onset_seconds * sr as f32).round() as usize;
        let data: Vec<f32> = (0..frames)
            .map(|i| {
                if i < onset {
                    0.0
                } else {
                    (2.0 * std::f32::consts::PI * freq * i as f32 / sr as f32).sin() * 0.5
                }
            })
            .collect();
        Arc::new(DecodedChunk {
            sample_rate: sr,
            channels: 1,
            start_frame: 0,
            frames,
            data: vec![data],
            packets_decoded: 1,
        })
    }

    fn dsp_mixer(
        clip: EngineClip,
    ) -> Mixer {
        Mixer::new(EngineConfig {
            sample_rate: 48000,
            tracks: vec![EngineTrack {
                id: "t".into(),
                volume_db: 0.0,
                muted: false,
                solo: false,
                channels: 0,
            }],
            clips: vec![clip],
            formant_compensation: false,
            stretch_preset: StretchPreset::Speech,
        })
    }

    fn mix_span(
        mixer: &mut Mixer,
        provider: &dyn ChunkProvider,
        total_frames: usize,
        block: usize,
    ) -> Vec<f32> {
        let mut out = Vec::with_capacity(total_frames * 2);
        let mut pos = 0u64;
        while out.len() < total_frames * 2 {
            let remaining = total_frames - out.len() / 2;
            let n = block.min(remaining);
            let block_out = mixer.mix_block(provider, pos, n);
            out.extend_from_slice(&block_out);
            pos += n as u64;
        }
        out
    }

    fn rms(left: &[f32], channels: usize, start: usize, end: usize) -> f32 {
        let mut sum = 0f64;
        let mut count = 0usize;
        for i in start..end.min(left.len() / channels) {
            let v = f64::from(left[i * channels]);
            sum += v * v;
            count += 1;
        }
        if count == 0 {
            0.0
        } else {
            (sum / count as f64).sqrt() as f32
        }
    }

    fn dominant_frequency(
        samples: &[f32],
        channels: usize,
        start: usize,
        end: usize,
        min_hz: f32,
        max_hz: f32,
    ) -> f32 {
        let sr = 48000.0f64;
        let win_len = (end - start).max(1) as f64;
        let power_at = |freq: f64| -> f64 {
            let mut re = 0f64;
            let mut im = 0f64;
            for i in start..end.min(samples.len() / channels) {
                let v = f64::from(samples[i * channels]);
                let n = (i - start) as f64;
                let w = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * n / win_len).cos();
                let phase = 2.0 * std::f64::consts::PI * freq * i as f64 / sr;
                re += v * w * phase.cos();
                im += v * w * phase.sin();
            }
            (re * re + im * im).sqrt()
        };
        let mut best_f = f64::from(min_hz);
        let mut best_p = -1.0;
        let mut f = f64::from(min_hz);
        while f <= f64::from(max_hz) {
            let p = power_at(f);
            if p > best_p {
                best_p = p;
                best_f = f;
            }
            f += 2.0;
        }
        let coarse = best_f;
        let mut g = (coarse - 2.0).max(f64::from(min_hz));
        while g <= (coarse + 2.0).min(f64::from(max_hz)) {
            let p = power_at(g);
            if p > best_p {
                best_p = p;
                best_f = g;
            }
            g += 0.25;
        }
        best_f as f32
    }

    #[test]
    fn stretch_2x_keeps_440hz_pitch_and_full_timeline_length() {
        let sr = 48000u32;
        let source = tone_chunk(sr, 440.0, 1, 0.0);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = dsp_mixer(EngineClip {
            id: "c".into(),
            track_id: "t".into(),
            source_id: "src".into(),
            start_frame: 0,
            duration_frames: 96000, // 1s source stretched to 2s
            offset_frames: 0,
            stretch: 2.0,
            pitch_semitones: 0.0,
            source_sample_rate: sr,
            formant_compensation: None,
        });
        let out = mix_span(&mut mixer, &provider, 96000, 4096);
        let freq = dominant_frequency(&out, 2, 40000, 80000, 150.0, 900.0);
        assert!(
            (freq - 440.0).abs() < 8.0,
            "stretched pitch drifted: {freq} Hz"
        );
        assert!(rms(&out, 2, 0, 4800) > 0.1, "clip start has latency/silence");
        assert!(rms(&out, 2, 91200, 96000) > 0.1, "clip tail was cut short");
        // Nothing renders past the clip end.
        let after = mixer.mix_block(&provider, 96000, 1024);
        assert!(after.iter().all(|v| v.abs() < 1e-6));
    }

    #[test]
    fn pitch_up_7_semitones_shifts_440_to_659_without_changing_length() {
        let sr = 48000u32;
        let source = tone_chunk(sr, 440.0, 1, 0.0);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = dsp_mixer(EngineClip {
            id: "c".into(),
            track_id: "t".into(),
            source_id: "src".into(),
            start_frame: 0,
            duration_frames: 48000,
            offset_frames: 0,
            stretch: 1.0,
            pitch_semitones: 7.0,
            source_sample_rate: sr,
            formant_compensation: None,
        });
        let out = mix_span(&mut mixer, &provider, 48000, 4096);
        let expected = 440.0 * 2.0f32.powf(7.0 / 12.0);
        let freq = dominant_frequency(&out, 2, 12000, 36000, 150.0, 900.0);
        assert!(
            (freq - expected).abs() < 10.0,
            "pitch shift expected {expected:.1} Hz, got {freq} Hz"
        );
        assert!(rms(&out, 2, 0, 4800) > 0.1, "clip start has latency/silence");
        assert!(rms(&out, 2, 43200, 48000) > 0.1, "clip tail was cut short");
        let after = mixer.mix_block(&provider, 48000, 1024);
        assert!(after.iter().all(|v| v.abs() < 1e-6));
    }

    #[test]
    fn stretch_preserves_onset_position_within_clip() {
        let sr = 48000u32;
        // 0.25s of silence then a tone: at stretch 2x the onset lands at 0.5s.
        let source = tone_chunk(sr, 440.0, 1, 0.25);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = dsp_mixer(EngineClip {
            id: "c".into(),
            track_id: "t".into(),
            source_id: "src".into(),
            start_frame: 0,
            duration_frames: 96000,
            offset_frames: 0,
            stretch: 2.0,
            pitch_semitones: 0.0,
            source_sample_rate: sr,
            formant_compensation: None,
        });
        let out = mix_span(&mut mixer, &provider, 96000, 4096);
        let before = rms(&out, 2, 4800, 16800); // 0.10s..0.35s timeline
        let after = rms(&out, 2, 31200, 45600); // 0.65s..0.95s timeline
        assert!(before < 0.03, "audio started too early: {before}");
        assert!(after > 0.1, "audio missing after stretched onset: {after}");
    }

    #[test]
    fn fixture_ffmpeg_tone_flac_stretches_and_pitches_correctly() {
        use crate::audio_editor::decode::decode_one_second_chunk;
        let bytes = include_bytes!("fixtures/tone.flac");
        let path = std::env::temp_dir().join(format!(
            "drplay_ae_dsp_fixture_{}.flac",
            std::process::id()
        ));
        std::fs::write(&path, bytes).unwrap();
        let chunk = decode_one_second_chunk(&path, 0, 44100).expect("decode tone.flac");
        let _ = std::fs::remove_file(&path);
        assert_eq!(chunk.sample_rate, 44100);
        let provider = provider_with(vec![("tone", 0, Arc::new(chunk))]);

        // Fixture is a 440 Hz mono tone at 44.1 kHz; 2x stretch in a 48 kHz
        // project must keep 440 Hz over the 2s timeline.
        let mut stretched = dsp_mixer(EngineClip {
            id: "stretch".into(),
            track_id: "t".into(),
            source_id: "tone".into(),
            start_frame: 0,
            duration_frames: 96000,
            offset_frames: 0,
            stretch: 2.0,
            pitch_semitones: 0.0,
            source_sample_rate: 44100,
            formant_compensation: None,
        });
        let out_stretch = mix_span(&mut stretched, &provider, 96000, 4096);
        let stretched_freq =
            dominant_frequency(&out_stretch, 2, 40000, 80000, 150.0, 900.0);
        assert!(
            (stretched_freq - 440.0).abs() < 8.0,
            "fixture stretch pitch drifted: {stretched_freq} Hz"
        );
        assert!(rms(&out_stretch, 2, 91200, 96000) > 0.01);

        // +7 semitones without changing the 1s timeline length (~659.3 Hz).
        let mut shifted = dsp_mixer(EngineClip {
            id: "pitch".into(),
            track_id: "t".into(),
            source_id: "tone".into(),
            start_frame: 0,
            duration_frames: 48000,
            offset_frames: 0,
            stretch: 1.0,
            pitch_semitones: 7.0,
            source_sample_rate: 44100,
            formant_compensation: None,
        });
        let out_pitch = mix_span(&mut shifted, &provider, 48000, 4096);
        let pitch_freq = dominant_frequency(&out_pitch, 2, 12000, 36000, 150.0, 1000.0);
        let expected = 440.0 * 2.0f32.powf(7.0 / 12.0);
        assert!(
            (pitch_freq - expected).abs() < 10.0,
            "fixture pitch expected {expected:.1} Hz, got {pitch_freq} Hz"
        );
    }

    #[test]
    fn mono_target_track_downmixes_stereo_clip_to_both_channels() {
        let sr = 48000;
        let provider = provider_with(vec![("stereo", 0, constant_chunk(sr, 2, 1, 0.5, 0.25))]);
        let mut mixer = Mixer::new(EngineConfig {
            sample_rate: sr,
            tracks: vec![EngineTrack {
                id: "mono-track".into(),
                volume_db: 0.0,
                muted: false,
                solo: false,
                channels: 1,
            }],
            clips: vec![EngineClip {
                id: "c".into(),
                track_id: "mono-track".into(),
                source_id: "stereo".into(),
                start_frame: 0,
                duration_frames: sr as u64,
                offset_frames: 0,
                stretch: 1.0,
                pitch_semitones: 0.0,
                source_sample_rate: sr,
                formant_compensation: None,
            }],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        });
        let block = mixer.mix_block(&provider, 0, 64);
        let expected = (0.5 + 0.25) * 0.5;
        assert!((block[0] - expected).abs() < 1e-4);
        assert!((block[1] - expected).abs() < 1e-4);
    }

    #[test]
    fn fast_stretch_with_down_pitch_maps_length_and_frequency() {
        let sr = 48000u32;
        let source = tone_chunk(sr, 440.0, 1, 0.0);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = dsp_mixer(EngineClip {
            id: "c".into(),
            track_id: "t".into(),
            source_id: "src".into(),
            start_frame: 0,
            duration_frames: 24000, // 1s source squeezed into 0.5s
            offset_frames: 0,
            stretch: 0.5,
            pitch_semitones: -12.0,
            source_sample_rate: sr,
            formant_compensation: None,
        });
        let out = mix_span(&mut mixer, &provider, 24000, 4096);
        let freq = dominant_frequency(&out, 2, 6000, 18000, 120.0, 700.0);
        assert!(
            (freq - 220.0).abs() < 8.0,
            "combined stretch+pitch expected 220 Hz, got {freq} Hz"
        );
        assert!(rms(&out, 2, 0, 2400) > 0.1);
        assert!(rms(&out, 2, 21600, 24000) > 0.1, "clip tail was cut short");
        let after = mixer.mix_block(&provider, 24000, 1024);
        assert!(after.iter().all(|v| v.abs() < 1e-6));
    }

    #[test]
    fn per_clip_formant_override_precedence_and_serde_default() {
        let sr = 48000u32;
        let base_config = EngineConfig {
            sample_rate: sr,
            tracks: vec![],
            clips: vec![],
            formant_compensation: false,
            stretch_preset: StretchPreset::Speech,
        };
        let clip: EngineClip = serde_json::from_value(serde_json::json!({
            "id": "c",
            "trackId": "t",
            "sourceId": "s",
            "startFrame": 0,
            "durationFrames": 10,
            "offsetFrames": 0
        }))
        .unwrap();
        assert_eq!(clip.formant_compensation, None);
        assert!(!clip_formant_compensation(&clip, &base_config));
        let mut cfg = base_config.clone();
        cfg.formant_compensation = true;
        assert!(clip_formant_compensation(&clip, &cfg));
        let override_off = EngineClip {
            formant_compensation: Some(false),
            ..clip.clone()
        };
        assert!(!clip_formant_compensation(&override_off, &cfg));
        let override_on = EngineClip {
            formant_compensation: Some(true),
            ..clip
        };
        assert!(clip_formant_compensation(&override_on, &base_config));
    }

    #[test]
    fn mixer_reports_per_track_post_gain_peak_without_changing_mix_or_export() {
        let sr = 48000;
        let provider = provider_with(vec![
            ("source", 0, constant_chunk(sr, 2, 1, 0.5, 0.25)),
            ("dub", 0, constant_chunk(sr, 1, 1, 0.2, 0.2)),
        ]);
        let clip_for = |id: &str, track_id: &str, source_id: &str| EngineClip {
            id: id.into(),
            track_id: track_id.into(),
            source_id: source_id.into(),
            start_frame: 0,
            duration_frames: sr as u64,
            offset_frames: 0,
            stretch: 1.0,
            pitch_semitones: 0.0,
            source_sample_rate: 0,
            formant_compensation: None,
        };
        let mut cfg = EngineConfig {
            sample_rate: sr,
            tracks: vec![
                EngineTrack {
                    id: "source".into(),
                    volume_db: 0.0,
                    muted: false,
                    solo: false,
                    channels: 0,
                },
                EngineTrack {
                    id: "dub".into(),
                    volume_db: -6.0,
                    muted: false,
                    solo: false,
                    channels: 0,
                },
            ],
            clips: vec![
                clip_for("c1", "source", "source"),
                clip_for("c2", "dub", "dub"),
            ],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        };
        let mut mixer = Mixer::new(cfg.clone());
        let block = mixer.mix_block(&provider, 0, 64);
        let gain = db_to_linear(-6.0);
        assert!((block[0] - (0.5 + 0.2 * gain)).abs() < 1e-3);
        assert!((block[1] - (0.25 + 0.2 * gain)).abs() < 1e-3);
        let peaks = mixer.track_peaks();
        assert_eq!(peaks.len(), 2);
        assert_eq!(peaks[0].id, "source");
        assert!((peaks[0].peak - 0.5).abs() < 1e-3);
        assert_eq!(peaks[1].id, "dub");
        assert!((peaks[1].peak - 0.2 * gain).abs() < 1e-3);

        // Export ignores monitoring volume and does not change meter peaks.
        let export = mixer.mix_block_export(&provider, 0, 64);
        assert!((export[0] - (0.5 + 0.2)).abs() < 1e-3);
        assert!((export[1] - (0.25 + 0.2)).abs() < 1e-3);
        assert!((mixer.track_peaks()[1].peak - 0.2 * gain).abs() < 1e-3);

        // Solo dub silences the non-solo track in the meter too.
        cfg.tracks[1].solo = true;
        mixer.configure(cfg.clone());
        let _ = mixer.mix_block(&provider, 0, 1024);
        let _ = mixer.mix_block(&provider, 1024, 1024);
        assert!(mixer.track_peaks()[0].peak.abs() < 1e-6);
        assert!(
            (mixer.track_peaks()[1].peak - 0.2 * gain).abs() < 1e-3,
            "solo dub peak={} expected={}",
            mixer.track_peaks()[1].peak,
            0.2 * gain
        );

        // Mute silences the track peak once the ramp settles.
        cfg.tracks[1].solo = false;
        cfg.tracks[1].muted = true;
        mixer.configure(cfg);
        let _ = mixer.mix_block(&provider, 2048, 1024);
        let _ = mixer.mix_block(&provider, 3072, 1024);
        assert!(mixer.track_peaks()[1].peak.abs() < 1e-6);
    }

    #[test]
    fn engine_shared_publishes_track_peaks_and_preserves_serde_default() {
        let handle = EngineHandle {
            shared: Arc::new(EngineShared::new()),
            commands: Mutex::new(None),
            render_thread: Mutex::new(None),
        };
        publish_track_peaks_with_dt(
            &handle.shared,
            &[
                TrackPeak {
                    id: "t1".into(),
                    peak: 0.5,
                },
                TrackPeak {
                    id: "t2".into(),
                    peak: 0.0,
                },
            ],
            0.0,
        );
        let state = handle.state();
        assert_eq!(state.track_peaks.len(), 2);
        assert_eq!(state.track_peaks[0].id, "t1");
        assert!((state.track_peaks[0].peak - 0.5).abs() < 1e-6);

        // Same ids update values in place, keeping the larger held peak.
        publish_track_peaks_with_dt(
            &handle.shared,
            &[
                TrackPeak {
                    id: "t1".into(),
                    peak: 0.25,
                },
                TrackPeak {
                    id: "t2".into(),
                    peak: 0.125,
                },
            ],
            0.0,
        );
        let state = handle.state();
        assert!((state.track_peaks[0].peak - 0.5).abs() < 1e-6);
        assert!((state.track_peaks[1].peak - 0.125).abs() < 1e-6);
        publish_track_peaks_with_dt(
            &handle.shared,
            &[TrackPeak {
                id: "t3".into(),
                peak: 1.0,
            }],
            0.0,
        );
        let state = handle.state();
        assert_eq!(state.track_peaks.len(), 1);
        assert_eq!(state.track_peaks[0].id, "t3");
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["trackPeaks"][0]["id"], "t3");
        assert_eq!(json["trackPeaks"][0]["peak"], 1.0);

        let legacy: EngineState = serde_json::from_value(serde_json::json!({
            "playing": false,
            "positionFrame": 0,
            "underrunCount": 0,
            "deviceSampleRate": 48000,
            "deviceChannels": 2,
            "errorCount": 0,
            "configured": true,
            "latencyFrames": 0,
            "latencyFromDevice": false
        }))
        .unwrap();
        assert!(legacy.track_peaks.is_empty());
    }

    #[test]
    fn engine_shared_keeps_short_transients_and_decays_them_over_real_time() {
        let handle = EngineHandle {
            shared: Arc::new(EngineShared::new()),
            commands: Mutex::new(None),
            render_thread: Mutex::new(None),
        };
        let silent = [TrackPeak {
            id: "t1".into(),
            peak: 0.0,
        }];

        // A one-block transient is followed by a silent block 10 ms later; the
        // UI polls at 5 Hz, so the published peak must not vanish in between.
        publish_track_peaks_with_dt(
            &handle.shared,
            &[TrackPeak {
                id: "t1".into(),
                peak: 1.0,
            }],
            0.0,
        );
        publish_track_peaks_with_dt(&handle.shared, &silent, 0.01);
        let after_silent = handle.state().track_peaks[0].peak;
        assert!(
            after_silent > 0.98,
            "short transient must survive the next silent block: {after_silent}"
        );

        // 1.7 s of silence releases 20 dB (ratio 0.1 in linear amplitude).
        for _ in 0..17 {
            publish_track_peaks_with_dt(&handle.shared, &silent, 0.1);
        }
        let after_1700ms = handle.state().track_peaks[0].peak;
        assert!(
            (after_1700ms - after_silent * 0.1).abs() < 2e-3,
            "expected 20 dB decay to {}, got {}",
            after_silent * 0.1,
            after_1700ms
        );

        // Further silence floors the published peak at zero (below -60 dBFS).
        for _ in 0..60 {
            publish_track_peaks_with_dt(&handle.shared, &silent, 0.1);
        }
        assert_eq!(handle.state().track_peaks[0].peak, 0.0);

        // clear resets both peaks and the decay clock.
        clear_track_peaks(&handle.shared);
        assert!(handle.state().track_peaks.is_empty());
        publish_track_peaks(
            &handle.shared,
            &[TrackPeak {
                id: "t1".into(),
                peak: 0.5,
            }],
        );
        assert!((handle.state().track_peaks[0].peak - 0.5).abs() < 1e-6);
    }
}
