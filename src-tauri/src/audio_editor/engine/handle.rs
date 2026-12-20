//! Engine handle (render thread + cpal stream), device info and pin planning.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait};
use rtrb::{Producer, RingBuffer};

use super::render_thread::run_render_thread;
use super::shared::{lock_track_peaks, EngineShared};
use super::super::source::AeError;
use super::types::{
    ChunkProvider, EngineCommand, EngineConfig, EngineState, COMMAND_QUEUE_CAPACITY,
};


pub struct EngineHandle {
    pub shared: Arc<EngineShared>,
    pub(super) commands: Mutex<Option<Producer<EngineCommand>>>,
    pub(super) render_thread: Mutex<Option<std::thread::JoinHandle<()>>>,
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

pub(super) fn sync_render_pins(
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

pub(super) fn release_render_pins(provider: &dyn ChunkProvider, active_owners: &mut HashSet<String>) {
    for owner in active_owners.drain() {
        provider.release_owner(&owner);
    }
}
