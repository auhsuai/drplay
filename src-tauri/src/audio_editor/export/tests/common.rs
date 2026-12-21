use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use super::super::*;
use crate::audio_editor::decode::DecodedChunk;
use crate::audio_editor::engine::{
    EngineClip, EngineTrack, MapChunkProvider, StretchPreset,
};

static SEQ: AtomicU64 = AtomicU64::new(1);

pub(crate) fn temp_path(ext: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "drplay_ae_export_{}_{}.{ext}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = fs::remove_file(&path);
    path
}

pub(crate) fn sine_chunk(sr: u32, channels: u32, freq: f32, amp: f32) -> Arc<DecodedChunk> {
    let frames = sr as usize;
    let mut data = vec![vec![0f32; frames]; channels as usize];
    for (ch, plane) in data.iter_mut().enumerate() {
        for (i, value) in plane.iter_mut().enumerate() {
            let phase = 2.0 * std::f32::consts::PI * freq * i as f32 / sr as f32;
            *value = phase.sin() * amp * if ch == 0 { 1.0 } else { 0.8 };
        }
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

pub(crate) fn const_chunk(sr: u32, values: &[f32]) -> Arc<DecodedChunk> {
    let frames = sr as usize;
    let data = values
        .iter()
        .map(|v| vec![*v; frames])
        .collect::<Vec<_>>();
    Arc::new(DecodedChunk {
        sample_rate: sr,
        channels: values.len() as u32,
        start_frame: 0,
        frames,
        data,
        packets_decoded: 1,
    })
}

pub(crate) fn make_provider(items: Vec<(&str, Arc<DecodedChunk>)>) -> MapChunkProvider {
    let mut chunks = HashMap::new();
    for (id, chunk) in items {
        chunks.insert((id.to_string(), 0u64), chunk);
    }
    MapChunkProvider { chunks }
}

pub(crate) fn track(id: &str, channels: u32, volume_db: f32) -> EngineTrack {
    EngineTrack {
        id: id.to_string(),
        volume_db,
        muted: false,
        solo: false,
        channels,
    }
}

pub(crate) fn clip(
    id: &str,
    track_id: &str,
    source_id: &str,
    _sr: u32,
    duration_frames: u64,
    source_sr: u32,
) -> EngineClip {
    EngineClip {
        id: id.to_string(),
        track_id: track_id.to_string(),
        source_id: source_id.to_string(),
        start_frame: 0,
        duration_frames,
        offset_frames: 0,
        stretch: 1.0,
        pitch_semitones: 0.0,
        source_sample_rate: source_sr,
        formant_compensation: None,
    }
}

pub(crate) fn config(sr: u32, tracks: Vec<EngineTrack>, clips: Vec<EngineClip>) -> EngineConfig {
    EngineConfig {
        sample_rate: sr,
        tracks,
        clips,
        formant_compensation: false,
        stretch_preset: StretchPreset::Speech,
    }
}

pub(crate) fn options(format: &str, channels: &str, output_channels: u32, sr: u32, bits: u32) -> ExportOptions {
    ExportOptions {
        format: format.to_string(),
        channels: channels.to_string(),
        output_channels,
        channel_matrix: None,
        sample_rate: sr,
        bit_depth: bits,
        bit_rate_mode: "constant".to_string(),
        quality: 2,
        bitrate_kbps: 192,
        flac_level: 5,
    }
}

pub(crate) fn render(
    provider: &dyn ChunkProvider,
    config: EngineConfig,
    options: ExportOptions,
) -> (ExportArtifact, PathBuf) {
    let path = temp_path(&options.format);
    let artifact = render_export(
        provider,
        &ExportRenderRequest { config, options },
        &path,
    )
    .expect("render export");
    (artifact, path)
}

pub(crate) fn dominant_freq(samples: &[f32], channels: usize, sr: f32, min_hz: f32, max_hz: f32) -> f32 {
    let frames = samples.len() / channels;
    let win = |n: usize| 0.5 - 0.5 * (2.0 * std::f64::consts::PI * n as f64 / frames as f64).cos();
    let power = |freq: f64| -> f64 {
        let mut re = 0f64;
        let mut im = 0f64;
        for i in 0..frames {
            let v = f64::from(samples[i * channels]);
            let w = win(i);
            let phase = 2.0 * std::f64::consts::PI * freq * i as f64 / f64::from(sr);
            re += v * w * phase.cos();
            im += v * w * phase.sin();
        }
        (re * re + im * im).sqrt()
    };
    let mut best = f64::from(min_hz);
    let mut best_p = -1.0;
    let mut f = f64::from(min_hz);
    while f <= f64::from(max_hz) {
        let p = power(f);
        if p > best_p {
            best_p = p;
            best = f;
        }
        f += 2.0;
    }
    let coarse = best;
    let mut g = (coarse - 2.0).max(f64::from(min_hz));
    while g <= (coarse + 2.0).min(f64::from(max_hz)) {
        let p = power(g);
        if p > best_p {
            best_p = p;
            best = g;
        }
        g += 0.25;
    }
    best as f32
}
