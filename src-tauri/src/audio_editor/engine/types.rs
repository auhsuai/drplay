//! Engine wire/config types, shared constants and the chunk-provider trait.

use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::super::decode::DecodedChunk;


pub const RENDER_BLOCK_FRAMES: usize = 1024;
pub const RING_FRAMES: usize = 8 * RENDER_BLOCK_FRAMES;
pub const RING_SAMPLES: usize = RING_FRAMES * 2; // interleaved stereo
pub const COMMAND_QUEUE_CAPACITY: usize = 256;
/// Fallback latency when the backend cannot report callback/playback
/// timestamps (e.g. a host that returns equal instants).
pub const FALLBACK_DEVICE_LATENCY_MS: u64 = 20;
pub(super) const MAX_PLAUSIBLE_LATENCY_SECS: u64 = 5;
pub(super) const TRACK_RAMP_SECONDS: f64 = 0.008; // 8 ms linear monitoring ramp
pub(super) const SINC_RADIUS: i64 = 8; // 16-tap windowed sinc (playback)
pub(super) const EXPORT_SINC_RADIUS: i64 = 32; // 64-tap Blackman-Harris sinc (export)
pub(super) const RENDER_SLEEP_MS: u64 = 2;
/// Meter peak decay shared with the UI (20 dB per 1.7 s, same as IEC peak).
pub(super) const PEAK_RELEASE_DB_PER_SEC: f32 = 20.0 / 1.7;
pub(super) const PEAK_FLOOR_DB: f32 = -60.0;

/// Playback uses the realtime 16-tap kernel; export uses a 64-tap
/// Blackman-Harris windowed sinc with downsampling cutoff scaling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResampleQuality {
    Playback,
    Export,
}
pub(super) const STRETCH_SEED: u64 = 0x5eed_abcd;
pub(super) const STRETCH_SPEECH_TONALITY_LIMIT_HZ: f32 = 8000.0;
pub(super) const STRETCH_MIN_EXTRA_INPUT_FRAMES: usize = 256;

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
