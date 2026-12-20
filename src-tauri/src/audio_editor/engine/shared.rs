//! Shared engine atomics, meter peaks and the realtime audio callback.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use cpal::{FromSample, Sample};
use rtrb::Consumer;

use super::types::{
    TrackPeak, MAX_PLAUSIBLE_LATENCY_SECS, PEAK_FLOOR_DB, PEAK_RELEASE_DB_PER_SEC,
};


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

pub(super) fn lock_track_peaks(shared: &EngineShared) -> std::sync::MutexGuard<'_, Vec<TrackPeak>> {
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
pub(super) fn publish_track_peaks_with_dt(shared: &EngineShared, peaks: &[TrackPeak], elapsed_secs: f32) {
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

pub(super) fn publish_track_peaks(shared: &EngineShared, peaks: &[TrackPeak]) {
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

pub(super) fn clear_track_peaks(shared: &EngineShared) {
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

pub(super) fn observe_callback_latency(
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
