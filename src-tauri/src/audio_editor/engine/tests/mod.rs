use std::collections::HashMap;
use std::sync::Arc;

use crate::audio_editor::decode::DecodedChunk;
use crate::audio_editor::engine::{
    ChunkProvider, EngineClip, EngineConfig, EngineTrack, MapChunkProvider, Mixer, StretchPreset,
};

mod callback;
mod dsp;
mod handle;
mod mixer;
mod shared;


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
