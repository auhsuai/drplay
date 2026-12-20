//! Render/decode thread: owns the cpal stream and feeds the output ring.

use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use rtrb::{Consumer, RingBuffer};

use super::handle::{release_render_pins, sync_render_pins};
use super::mixer::Mixer;
use super::shared::{
    clear_track_peaks, fill_callback, observe_callback_latency, publish_track_peaks,
    EngineShared,
};
use super::types::{
    ChunkProvider, EngineCommand, EngineConfig, FALLBACK_DEVICE_LATENCY_MS, RENDER_BLOCK_FRAMES,
    RENDER_SLEEP_MS, RING_SAMPLES,
};


pub(super) fn run_render_thread(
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
