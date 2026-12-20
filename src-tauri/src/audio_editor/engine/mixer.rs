//! Block mixer: per-track gain ramps, clip scheduling and timeline mapping.

use std::collections::HashMap;

use super::clip_source::{
    clip_formant_compensation, clip_needs_stretch_dsp, clip_source_position, load_clip_chunks,
    render_stretched_block, PreparedClip,
};
use super::types::{
    ChunkProvider, EngineClip, EngineConfig, EngineTrack, ResampleQuality, TrackPeak,
    TRACK_RAMP_SECONDS,
};


pub(super) fn db_to_linear(db: f32) -> f32 {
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
