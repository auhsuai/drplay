//! Three-thread playback engine: UI commands -> render/decode thread -> audio
//! callback. The callback only pops from a lock-free rtrb SPSC ring and writes
//! atomics: no allocation, locks, I/O, IPC or logging.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample};
use rtrb::{Consumer, Producer, RingBuffer};
use serde::{Deserialize, Serialize};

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
const SINC_RADIUS: i64 = 8; // 16-tap windowed sinc
const RENDER_SLEEP_MS: u64 = 2;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EngineTrack {
    pub id: String,
    pub volume_db: f32,
    pub muted: bool,
    pub solo: bool,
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
    /// Source sample rate when known; 0 lets the first chunk probe it.
    #[serde(default)]
    pub source_sample_rate: u32,
}

fn default_stretch() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfig {
    pub sample_rate: u32,
    pub tracks: Vec<EngineTrack>,
    pub clips: Vec<EngineClip>,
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
}

impl Mixer {
    pub fn new(config: EngineConfig) -> Self {
        Self {
            config,
            gains: HashMap::new(),
        }
    }

    pub fn configure(&mut self, config: EngineConfig) {
        // Keep existing gain ramps for tracks that survive a config update so
        // mute/solo/volume changes never click; new tracks start at target.
        self.gains
            .retain(|id, _| config.tracks.iter().any(|t| &t.id == id));
        self.config = config;
    }

    pub fn update_tracks(&mut self, tracks: Vec<EngineTrack>) {
        self.config.tracks = tracks;
    }

    pub fn mix_block(
        &mut self,
        provider: &dyn ChunkProvider,
        start_frame: u64,
        frames: usize,
    ) -> Vec<f32> {
        let mut out = vec![0f32; frames * 2];
        if frames == 0 {
            return out;
        }
        let project_sr = self.config.sample_rate.max(1);
        let any_solo = self.config.tracks.iter().any(|t| t.solo);
        let ramp_frames = ((TRACK_RAMP_SECONDS * f64::from(project_sr)).round() as usize).max(1);
        let block_end = start_frame.saturating_add(frames as u64);

        for track_idx in 0..self.config.tracks.len() {
            let track = self.config.tracks[track_idx].clone();
            let target_gain = if is_audible(&track, any_solo) {
                db_to_linear(track.volume_db)
            } else {
                0.0
            };
            // Load the chunks needed by every clip of this track for this block.
            let mut clip_sources: Vec<(usize, Option<ClipSource>)> = Vec::new();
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
                let src = load_clip_chunks(provider, clip, project_sr, start_frame, block_end);
                clip_sources.push((clip_idx, src));
            }
            let gain_state = self
                .gains
                .entry(track.id.clone())
                .or_insert(TrackGain {
                    current: target_gain,
                });
            let mut gain = gain_state.current;
            let step = (target_gain - gain) / ramp_frames as f32;
            let has_step = (target_gain - gain).abs() > 1e-7;
            for i in 0..frames {
                let timeline_frame = start_frame + i as u64;
                let mut l = 0f32;
                let mut r = 0f32;
                for (clip_idx, src) in &clip_sources {
                    let Some(src) = src else { continue };
                    let clip = &self.config.clips[*clip_idx];
                    let clip_end = clip.start_frame.saturating_add(clip.duration_frames);
                    if timeline_frame < clip.start_frame || timeline_frame >= clip_end {
                        continue;
                    }
                    let src_pos =
                        clip_source_position(clip, timeline_frame, project_sr, src.sample_rate);
                    if src_pos < 0.0 {
                        continue;
                    }
                    l += src.sample(src_pos, 0);
                    r += src.sample(src_pos, 1);
                }
                out[i * 2] = flush_denormal(out[i * 2] + l * gain);
                out[i * 2 + 1] = flush_denormal(out[i * 2 + 1] + r * gain);
                if has_step {
                    if gain < target_gain {
                        gain = (gain + step).min(target_gain);
                    } else {
                        gain = (gain + step).max(target_gain);
                    }
                }
            }
            gain_state.current = if has_step { gain } else { target_gain };
        }
        out
    }
}

fn clip_source_position(
    clip: &EngineClip,
    timeline_frame: u64,
    project_sr: u32,
    source_sr: u32,
) -> f64 {
    let delta = timeline_frame as f64 - clip.start_frame as f64;
    let rate_ratio = f64::from(source_sr) / f64::from(project_sr.max(1));
    clip.offset_frames as f64 + delta * rate_ratio / clip.stretch
}

struct ClipSource {
    sample_rate: u32,
    chunks: Vec<Option<Arc<DecodedChunk>>>,
    first_chunk: u64,
}

impl ClipSource {
    fn sample(&self, pos: f64, channel: usize) -> f32 {
        let sr = self.sample_rate;
        if sr == 0 {
            return 0.0;
        }
        // Equal-rate integer lookup still goes through the same accessor; the
        // sinc kernel reduces to an identity at integer positions.
        let centered = pos.round();
        if (pos - centered).abs() < 1e-9 {
            return self.raw(centered as i64, channel);
        }
        self.sinc_sample(pos, channel)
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
        // Mono sources feed both stereo outputs; missing channels are silent.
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

    fn sinc_sample(&self, pos: f64, channel: usize) -> f32 {
        // ratio not needed for kernel cutoff when source/project differs only
        // slightly; use a normalized Hann-windowed sinc (16 taps).
        let center = pos.floor() as i64;
        let mut sum = 0f64;
        let mut wsum = 0f64;
        for k in (center - SINC_RADIUS + 1)..=(center + SINC_RADIUS) {
            let x = k as f64 - pos;
            let sinc = if x.abs() < 1e-9 {
                1.0
            } else {
                let px = std::f64::consts::PI * x;
                px.sin() / px
            };
            let win = if x.abs() <= SINC_RADIUS as f64 {
                0.5 * (1.0 + (std::f64::consts::PI * x / SINC_RADIUS as f64).cos())
            } else {
                0.0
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
            (clip.offset_frames / u64::from(project_sr.max(1)).max(1)).max(0);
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
    Some(ClipSource {
        sample_rate: source_sr,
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
        }
    }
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
                    release_render_pins(provider.as_ref(), &mut active_pin_owners);
                    let _ = stream.pause();
                    return Ok(());
                }
                EngineCommand::Configure(cfg) => {
                    shared.configured.store(true, Ordering::Release);
                    release_render_pins(provider.as_ref(), &mut active_pin_owners);
                    end_frame = None;
                    let m = Mixer::new(EngineConfig {
                        sample_rate: cfg.sample_rate,
                        tracks: cfg.tracks,
                        clips: cfg.clips,
                    });
                    mixer = Some(m);
                }
                EngineCommand::UpdateTracks(tracks) => {
                    if let Some(m) = mixer.as_mut() {
                        m.update_tracks(tracks);
                    }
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
                EngineTrack { id: "source".into(), volume_db: 0.0, muted: false, solo: false },
                EngineTrack { id: "dub".into(), volume_db: -6.0, muted: false, solo: false },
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
                    source_sample_rate: 0,
                },
                EngineClip {
                    id: "c2".into(),
                    track_id: "dub".into(),
                    source_id: "dub".into(),
                    start_frame: 0,
                    duration_frames: sr as u64,
                    offset_frames: 0,
                    stretch: 1.0,
                    source_sample_rate: 0,
                },
            ],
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
                EngineTrack { id: "source".into(), volume_db: 0.0, muted: false, solo: false },
                EngineTrack { id: "dub".into(), volume_db: 0.0, muted: false, solo: false },
            ],
            clips: vec![
                EngineClip {
                    id: "c1".into(), track_id: "source".into(), source_id: "source".into(),
                    start_frame: 0, duration_frames: sr as u64, offset_frames: 0, stretch: 1.0,
                    source_sample_rate: 0,
                },
                EngineClip {
                    id: "c2".into(), track_id: "dub".into(), source_id: "dub".into(),
                    start_frame: 0, duration_frames: sr as u64, offset_frames: 0, stretch: 1.0,
                    source_sample_rate: 0,
                },
            ],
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
            tracks: vec![EngineTrack { id: "t".into(), volume_db: 0.0, muted: false, solo: false }],
            clips: vec![EngineClip {
                id: "c".into(), track_id: "t".into(), source_id: "src".into(),
                start_frame: 0, duration_frames: 48000, offset_frames: 0, stretch: 1.0,
                    source_sample_rate: 0,
            }],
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
            }],
            clips: vec![EngineClip {
                id: "clip-a".into(),
                track_id: "t".into(),
                source_id: "src".into(),
                start_frame: 0,
                duration_frames: sr as u64 * 4,
                offset_frames: 0,
                stretch: 1.0,
                source_sample_rate: sr,
            }],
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
}
