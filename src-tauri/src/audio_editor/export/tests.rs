use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use super::*;
use crate::audio_editor::channels::ITU_SURROUND_GAIN;
use crate::audio_editor::decode::{decode_range, DecodedChunk};
use crate::audio_editor::engine::{
    EngineClip, EngineTrack, MapChunkProvider, StretchPreset,
};

static SEQ: AtomicU64 = AtomicU64::new(1);

fn temp_path(ext: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "drplay_ae_export_{}_{}.{ext}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = fs::remove_file(&path);
    path
}

fn sine_chunk(sr: u32, channels: u32, freq: f32, amp: f32) -> Arc<DecodedChunk> {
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

fn const_chunk(sr: u32, values: &[f32]) -> Arc<DecodedChunk> {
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

fn make_provider(items: Vec<(&str, Arc<DecodedChunk>)>) -> MapChunkProvider {
    let mut chunks = HashMap::new();
    for (id, chunk) in items {
        chunks.insert((id.to_string(), 0u64), chunk);
    }
    MapChunkProvider { chunks }
}

fn track(id: &str, channels: u32, volume_db: f32) -> EngineTrack {
    EngineTrack {
        id: id.to_string(),
        volume_db,
        muted: false,
        solo: false,
        channels,
    }
}

fn clip(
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

fn config(sr: u32, tracks: Vec<EngineTrack>, clips: Vec<EngineClip>) -> EngineConfig {
    EngineConfig {
        sample_rate: sr,
        tracks,
        clips,
        formant_compensation: false,
        stretch_preset: StretchPreset::Speech,
    }
}

fn options(format: &str, channels: &str, output_channels: u32, sr: u32, bits: u32) -> ExportOptions {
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

fn render(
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

fn dominant_freq(samples: &[f32], channels: usize, sr: f32, min_hz: f32, max_hz: f32) -> f32 {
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

#[test]
fn exports_wav_16_24_32float_and_verifies() {
    let sr = 48000u32;
    let source = sine_chunk(sr, 2, 440.0, 0.5);
    let provider = make_provider(vec![("src", source)]);
    for bits in [16u32, 24, 32] {
        let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 48000, sr)]);
        let (artifact, path) = render(
            &provider,
            cfg,
            options("wav", "stereo", 2, sr, bits),
        );
        assert_eq!(artifact.format, "wav");
        assert_eq!(artifact.channels, 2);
        assert_eq!(artifact.sample_rate, sr);
        assert_eq!(artifact.bit_depth, Some(bits));
        assert_eq!(artifact.duration_frames, 48000);
        assert_eq!(artifact.decoded_frames, 48000);
        assert_eq!(artifact.clipped_samples, 0);
        assert!((artifact.peak - 0.5).abs() < 0.01, "peak {} at {bits} bit", artifact.peak);
        let stats = decode_media_stats(&path).unwrap();
        assert_eq!(stats.frames_presented, 48000);
        assert_eq!(stats.channels, 2);
        assert_eq!(stats.sample_rate, sr);
        let info = crate::audio_editor::decode::open_source(
            &path,
            artifact.size_bytes,
            &artifact.md5,
        )
        .unwrap();
        assert_eq!(info.format, "wav");
        assert_eq!(info.channels, 2);
        assert_eq!(info.sample_rate, sr);
        assert_eq!(info.bit_depth, Some(bits));
        assert_eq!(info.duration_frames, 48000);
        let _ = fs::remove_file(path);
    }
}

#[test]
fn exports_flac_16_and_24_bit_losslessly_and_verifies() {
    let sr = 44100u32;
    let source = sine_chunk(sr, 2, 440.0, 0.5);
    let provider = make_provider(vec![("src", source)]);
    for bits in [16u32, 24] {
        let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 44100, sr)]);
        let mut opts = options("flac", "stereo", 2, sr, bits);
        opts.flac_level = if bits == 16 { 0 } else { 8 };
        let (artifact, path) = render(&provider, cfg, opts);
        assert_eq!(artifact.format, "flac");
        assert_eq!(artifact.bit_depth, Some(bits));
        assert_eq!(artifact.duration_frames, 44100);
        assert!((artifact.peak - 0.5).abs() < 0.01);
        let info = crate::audio_editor::decode::open_source(
            &path,
            artifact.size_bytes,
            &artifact.md5,
        )
        .unwrap();
        assert_eq!(info.format, "flac");
        assert_eq!(info.channels, 2);
        assert_eq!(info.sample_rate, sr);
        assert_eq!(info.bit_depth, Some(bits));
        assert_eq!(info.duration_frames, 44100);
        let stats = decode_media_stats(&path).unwrap();
        assert_eq!(stats.frames_presented, 44100);
        assert!(stats.peak > 0.45 && stats.peak < 0.55);
        let _ = fs::remove_file(path);
    }
}

#[test]
fn exports_mp3_all_bit_rate_modes_with_gapless_length() {
    let sr = 48000u32;
    let source = sine_chunk(sr, 2, 440.0, 0.4);
    let provider = make_provider(vec![("src", source)]);
    let cases = [
        ("preset", 2u32, 192u32),
        ("variable", 2, 192),
        ("average", 2, 160),
        ("constant", 0, 192),
    ];
    for (mode, quality, kbps) in cases {
        let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 24000, sr)]);
        let mut opts = options("mp3", "stereo", 2, sr, 24);
        opts.bit_rate_mode = mode.to_string();
        opts.quality = quality;
        opts.bitrate_kbps = kbps;
        let (artifact, path) = render(&provider, cfg, opts);
        assert_eq!(artifact.format, "mp3");
        assert_eq!(artifact.channels, 2);
        assert_eq!(artifact.sample_rate, sr);
        assert_eq!(artifact.bit_depth, None);
        assert_eq!(artifact.duration_frames, 24000);
        assert_eq!(artifact.decoded_frames, 24000);
        assert!(artifact.peak > 0.2 && artifact.peak < 0.7, "mp3 peak {}", artifact.peak);
        assert!(artifact.bitrate_kbps.unwrap_or(0) > 0);
        let stats = decode_media_stats(&path).unwrap();
        assert_eq!(stats.frames_presented, 24000, "mp3 {mode} gapless length");
        assert_eq!(stats.channels, 2);
        assert_eq!(stats.sample_rate, sr);
        let info = crate::audio_editor::decode::open_source(
            &path,
            artifact.size_bytes,
            &artifact.md5,
        )
        .unwrap();
        assert_eq!(info.format, "mp3");
        let _ = fs::remove_file(path);
    }
}

#[test]
fn exports_m4a_aac_with_gapless_elst_and_verifies() {
    let sr = 48000u32;
    let source = sine_chunk(sr, 2, 440.0, 0.4);
    let provider = make_provider(vec![("src", source)]);
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 48000, sr)]);
    let mut opts = options("m4a", "stereo", 2, sr, 24);
    opts.bitrate_kbps = 192;
    let (artifact, path) = render(&provider, cfg, opts);
    assert_eq!(artifact.format, "m4a");
    assert_eq!(artifact.channels, 2);
    assert_eq!(artifact.sample_rate, sr);
    assert_eq!(artifact.bit_depth, None);
    assert_eq!(artifact.duration_frames, 48000);
    assert_eq!(artifact.decoded_frames, 48000);
    assert!(artifact.peak > 0.2 && artifact.peak < 0.7, "m4a peak {}", artifact.peak);
    let stats = decode_media_stats(&path).unwrap();
    // Symphonia's isomp4 reader ignores elst, so its coded frame count is
    // 48*1024; gapless presentation length is verified by syom below.
    assert_eq!(stats.channels, 2);
    assert_eq!(stats.sample_rate, sr);
    let bytes = fs::read(&path).unwrap();
    let probe = syom::probe(&bytes).unwrap();
    assert_eq!(probe.duration, syom::ProbeDuration::Exact { samples: 48000 });
    let info = crate::audio_editor::decode::open_source(
        &path,
        artifact.size_bytes,
        &artifact.md5,
    )
    .unwrap();
    assert_eq!(info.format, "m4a");
    assert_eq!(info.channels, 2);
    assert_eq!(info.sample_rate, sr);
    let _ = fs::remove_file(path);
}

#[test]
fn export_ignores_monitoring_volume_but_honors_mute_and_solo() {
    let sr = 48000u32;
    let source = const_chunk(sr, &[0.25, 0.25]);
    let dub = const_chunk(sr, &[0.25]);
    let provider = make_provider(vec![("src", source), ("dub", dub)]);
    let mut cfg = config(
        sr,
        vec![track("source", 2, -40.0), track("dub", 1, 12.0)],
        vec![
            clip("c1", "source", "src", sr, 48000, sr),
            clip("c2", "dub", "dub", sr, 48000, sr),
        ],
    );
    let opts = options("wav", "stereo", 2, sr, 32);
    let (artifact, path) = render(&provider, cfg.clone(), opts.clone());
    // Both audible at unity: 0.25 + 0.25 = 0.5 on both channels.
    assert!((artifact.peak - 0.5).abs() < 1e-4, "peak {}", artifact.peak);
    let decoded = decode_range(&path, 0, 64).unwrap();
    assert!((decoded.data[0][0] - 0.5).abs() < 1e-4);
    assert!((decoded.data[1][0] - 0.5).abs() < 1e-4);
    let _ = fs::remove_file(path);

    cfg.tracks[0].muted = true;
    let (artifact, path) = render(&provider, cfg.clone(), opts.clone());
    assert!((artifact.peak - 0.25).abs() < 1e-4, "mute peak {}", artifact.peak);
    let _ = fs::remove_file(path);

    cfg.tracks[0].muted = false;
    cfg.tracks[0].solo = false;
    cfg.tracks[1].solo = true;
    let (artifact, path) = render(&provider, cfg.clone(), opts.clone());
    assert!((artifact.peak - 0.25).abs() < 1e-4, "solo peak {}", artifact.peak);
    let _ = fs::remove_file(path);

    // Mute beats solo.
    cfg.tracks[1].muted = true;
    let (artifact, path) = render(&provider, cfg, opts);
    assert!(artifact.peak < 1e-5, "muted solo peak {}", artifact.peak);
    let _ = fs::remove_file(path);
}

#[test]
fn export_clips_counts_and_reports_16bit_dither_once() {
    let sr = 48000u32;
    let source = const_chunk(sr, &[0.8, 0.8]);
    let provider = make_provider(vec![("src", source)]);
    let cfg = config(
        sr,
        vec![track("a", 2, 0.0), track("b", 2, 0.0)],
        vec![
            clip("c1", "a", "src", sr, 48000, sr),
            clip("c2", "b", "src", sr, 48000, sr),
        ],
    );
    let (artifact, path) = render(
        &provider,
        cfg,
        options("wav", "stereo", 2, sr, 16),
    );
    assert_eq!(artifact.clipped_samples, 48000 * 2);
    assert!(artifact.peak <= 1.0);
    let stats = decode_media_stats(&path).unwrap();
    assert!(stats.peak <= 1.0 && stats.peak > 0.999);
    let _ = fs::remove_file(path);

    // Float32 WAV does not dither: a unique mid-scale value survives exactly
    // up to the float rounding of the mixer.
    let fine = const_chunk(sr, &[0.1234567, -0.7654321]);
    let provider = make_provider(vec![("src", fine)]);
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 48000, sr)]);
    let (artifact, path) = render(
        &provider,
        cfg,
        options("wav", "stereo", 2, sr, 32),
    );
    assert_eq!(artifact.clipped_samples, 0);
    let decoded = decode_range(&path, 0, 8).unwrap();
    assert!((decoded.data[0][0] - 0.1234567).abs() < 1e-6);
    assert!((decoded.data[1][0] + 0.7654321).abs() < 1e-6);
    let _ = fs::remove_file(path);
}

#[test]
fn export_handles_51_itu_downmix_and_custom_channel_matrix() {
    let sr = 48000u32;
    let surround = const_chunk(sr, &[0.1, 0.2, 0.3, 0.9, 0.1, 0.2]);
    let provider = make_provider(vec![("src", surround)]);
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 4800, sr)]);
    let (artifact, path) = render(
        &provider,
        cfg,
        options("wav", "stereo", 2, sr, 32),
    );
    let decoded = decode_range(&path, 0, 8).unwrap();
    let c = ITU_SURROUND_GAIN;
    assert!((decoded.data[0][0] - (0.1 + c * 0.3 + c * 0.1)).abs() < 1e-4);
    assert!((decoded.data[1][0] - (0.2 + c * 0.3 + c * 0.2)).abs() < 1e-4);
    assert!((artifact.peak - (0.2 + c * 0.3 + c * 0.2)).abs() < 0.01);
    let _ = fs::remove_file(path);

    let stereo = const_chunk(sr, &[0.4, 0.2]);
    let provider = make_provider(vec![("src", stereo)]);
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 4800, sr)]);
    let mut opts = options("wav", "custom", 3, sr, 32);
    opts.channel_matrix = Some(vec![[1.0, 0.0], [0.0, 1.0], [0.5, 0.5]]);
    let (artifact, path) = render(&provider, cfg, opts);
    assert_eq!(artifact.channels, 3);
    let info = crate::audio_editor::decode::open_source(
        &path,
        artifact.size_bytes,
        &artifact.md5,
    )
    .unwrap();
    assert_eq!(info.channels, 3);
    let decoded = decode_range(&path, 0, 8).unwrap();
    assert!((decoded.data[0][0] - 0.4).abs() < 1e-5);
    assert!((decoded.data[1][0] - 0.2).abs() < 1e-5);
    assert!((decoded.data[2][0] - 0.3).abs() < 1e-5);
    let _ = fs::remove_file(path);
}

#[test]
fn export_resamples_clip_and_bus_with_exact_converted_length() {
    // Source 44.1 kHz clip in a 48 kHz project -> high-quality clip resample.
    let sr = 48000u32;
    let source = sine_chunk(44100, 1, 440.0, 0.5);
    let provider = make_provider(vec![("src", source)]);
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 48000, 44100)]);
    let (artifact, path) = render(
        &provider,
        cfg,
        options("wav", "stereo", 2, sr, 32),
    );
    assert_eq!(artifact.duration_frames, 48000);
    let decoded = decode_range(&path, 0, 48000).unwrap();
    let interleaved: Vec<f32> = (0..48000)
        .flat_map(|i| [decoded.data[0][i], decoded.data[1][i]])
        .collect();
    let freq = dominant_freq(&interleaved, 2, 48000.0, 200.0, 800.0);
    assert!((freq - 440.0).abs() < 2.0, "clip resample freq {freq}");
    let mid = 20000usize;
    let expected = (2.0 * std::f32::consts::PI * 440.0 * mid as f32 / 48000.0).sin() * 0.5;
    assert!((decoded.data[0][mid] - expected).abs() < 0.02);
    let _ = fs::remove_file(path);

    // Project 44.1 kHz -> export 48 kHz exercises the rubato bus resampler.
    let project_sr = 44100u32;
    let source = sine_chunk(project_sr, 1, 440.0, 0.5);
    let provider = make_provider(vec![("src", source)]);
    let cfg = config(
        project_sr,
        vec![track("t", 2, 0.0)],
        vec![clip("c", "t", "src", project_sr, 44100, project_sr)],
    );
    let (artifact, path) = render(
        &provider,
        cfg,
        options("wav", "stereo", 2, 48000, 32),
    );
    assert_eq!(artifact.duration_frames, 48000);
    let info = crate::audio_editor::decode::open_source(
        &path,
        artifact.size_bytes,
        &artifact.md5,
    )
    .unwrap();
    assert_eq!(info.sample_rate, 48000);
    assert_eq!(info.duration_frames, 48000);
    let decoded = decode_range(&path, 0, 48000).unwrap();
    let interleaved: Vec<f32> = (0..48000)
        .flat_map(|i| [decoded.data[0][i], decoded.data[1][i]])
        .collect();
    let freq = dominant_freq(&interleaved, 2, 48000.0, 200.0, 800.0);
    assert!((freq - 440.0).abs() < 2.0, "bus resample freq {freq}");
    let mid = 20000usize;
    let expected = (2.0 * std::f32::consts::PI * 440.0 * mid as f32 / 48000.0).sin() * 0.5;
    assert!((decoded.data[0][mid] - expected).abs() < 0.03);
    let _ = fs::remove_file(path);
}

#[test]
fn export_applies_shared_stretch_dsp() {
    let sr = 48000u32;
    let source = sine_chunk(sr, 1, 440.0, 0.5);
    let provider = make_provider(vec![("src", source)]);
    let mut clip = clip("c", "t", "src", sr, 96000, sr);
    clip.stretch = 2.0;
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip]);
    let (artifact, path) = render(
        &provider,
        cfg,
        options("wav", "stereo", 2, sr, 32),
    );
    assert_eq!(artifact.duration_frames, 96000);
    let decoded = decode_range(&path, 40000, 20000).unwrap();
    let interleaved: Vec<f32> = (0..20000)
        .flat_map(|i| [decoded.data[0][i], decoded.data[1][i]])
        .collect();
    let freq = dominant_freq(&interleaved, 2, 48000.0, 150.0, 900.0);
    assert!((freq - 440.0).abs() < 8.0, "stretched export freq {freq}");
    let _ = fs::remove_file(path);
}

#[test]
fn verify_rejects_wrong_duration_peak_and_corrupt_files() {
    let sr = 48000u32;
    let source = sine_chunk(sr, 2, 440.0, 0.5);
    let provider = make_provider(vec![("src", source)]);
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 48000, sr)]);
    let opts = options("wav", "stereo", 2, sr, 16);
    let (artifact, path) = render(&provider, cfg.clone(), opts.clone());
    let validated = validate_options(&opts).unwrap();
    let err = verify_export_file(
        &path,
        &validated,
        artifact.duration_frames + 100,
        artifact.peak,
        artifact.size_bytes,
        &artifact.md5,
    )
    .unwrap_err();
    assert_eq!(err.code, "verify_failed");
    let err = verify_export_file(
        &path,
        &validated,
        artifact.duration_frames,
        0.1,
        artifact.size_bytes,
        &artifact.md5,
    )
    .unwrap_err();
    assert_eq!(err.code, "verify_failed");
    let _ = fs::remove_file(&path);

    // A missing source chunk is rejected before writing an output file.
    let empty_provider = MapChunkProvider {
        chunks: HashMap::new(),
    };
    let missing = temp_path("wav");
    let err = render_export(
        &empty_provider,
        &ExportRenderRequest {
            config: cfg,
            options: opts,
        },
        &missing,
    )
    .unwrap_err();
    assert_eq!(err.code, "source_not_ready");
}

#[test]
fn export_three_mismatch_modes_handle_different_format_channels_and_rates() {
    let source = sine_chunk(44100, 2, 440.0, 0.4);
    let dub = sine_chunk(48000, 1, 660.0, 0.3);
    let provider = make_provider(vec![("src", source), ("dub", dub)]);

    // Mode off: each track keeps its own format (stereo 44.1k + mono 48k).
    let off_cfg = config(
        48000,
        vec![track("source", 2, 12.0), track("dub", 1, -20.0)],
        vec![
            clip("c1", "source", "src", 48000, 48000, 44100),
            clip("c2", "dub", "dub", 48000, 48000, 48000),
        ],
    );
    let (off, path) = render(
        &provider,
        off_cfg,
        options("wav", "stereo", 2, 48000, 32),
    );
    assert_eq!(off.channels, 2);
    assert_eq!(off.sample_rate, 48000);
    assert_eq!(off.duration_frames, 48000);
    let _ = fs::remove_file(path);

    // Mode 1 (source matches dub): source track converted to mono 48k.
    let match_source_cfg = config(
        48000,
        vec![track("source", 1, 0.0), track("dub", 1, 0.0)],
        vec![
            clip("c1", "source", "src", 48000, 48000, 44100),
            clip("c2", "dub", "dub", 48000, 48000, 48000),
        ],
    );
    let (match_source, path) = render(
        &provider,
        match_source_cfg,
        options("wav", "mono", 1, 48000, 16),
    );
    assert_eq!(match_source.channels, 1);
    assert_eq!(match_source.sample_rate, 48000);
    assert_eq!(match_source.duration_frames, 48000);
    assert!(match_source.peak > 0.1);
    let _ = fs::remove_file(path);

    // Mode 2 (dub matches source): dub track converted to stereo 44.1k and
    // the project is exported at 44.1k.
    let match_dub_cfg = config(
        48000,
        vec![track("source", 2, 0.0), track("dub", 2, 0.0)],
        vec![
            clip("c1", "source", "src", 48000, 48000, 44100),
            clip("c2", "dub", "dub", 48000, 48000, 48000),
        ],
    );
    let (match_dub, path) = render(
        &provider,
        match_dub_cfg,
        options("wav", "stereo", 2, 44100, 24),
    );
    assert_eq!(match_dub.channels, 2);
    assert_eq!(match_dub.sample_rate, 44100);
    assert_eq!(match_dub.duration_frames, 44100);
    let info = crate::audio_editor::decode::open_source(
        &path,
        match_dub.size_bytes,
        &match_dub.md5,
    )
    .unwrap();
    assert_eq!(info.sample_rate, 44100);
    assert_eq!(info.duration_frames, 44100);
    let _ = fs::remove_file(path);
}

#[test]
fn export_real_wav_flac_mismatch_pair_in_all_three_modes() {
    use crate::audio_editor::decode::{open_source, open_source_details};

    // Real ffmpeg-generated fixtures:
    // source: WAV PCM 16-bit, 44.1 kHz stereo, 0.1 s (4410 frames)
    // dub:    FLAC 24-bit, 48 kHz mono, 0.1 s (4800 frames)
    let source_bytes: &[u8] =
        include_bytes!("../fixtures/mismatch_source_44100_stereo.wav");
    let dub_bytes: &[u8] =
        include_bytes!("../fixtures/mismatch_dub_48000_mono.flac");
    let source_path = temp_path("wav");
    let dub_path = temp_path("flac");
    fs::write(&source_path, source_bytes).unwrap();
    fs::write(&dub_path, dub_bytes).unwrap();

    let (source_info, _) = open_source_details(
        &source_path,
        source_bytes.len() as u64,
        "source-md5",
    )
    .unwrap();
    let (dub_info, _) =
        open_source_details(&dub_path, dub_bytes.len() as u64, "dub-md5").unwrap();
    assert_eq!(source_info.format, "wav");
    assert_eq!(source_info.channels, 2);
    assert_eq!(source_info.sample_rate, 44100);
    assert_eq!(source_info.bit_depth, Some(16));
    assert_eq!(source_info.duration_frames, 4410);
    assert_eq!(dub_info.format, "flac");
    assert_eq!(dub_info.channels, 1);
    assert_eq!(dub_info.sample_rate, 48000);
    assert_eq!(dub_info.bit_depth, Some(24));
    assert_eq!(dub_info.duration_frames, 4800);

    let source_chunk =
        decode_range(&source_path, 0, source_info.duration_frames as usize).unwrap();
    let dub_chunk = decode_range(&dub_path, 0, dub_info.duration_frames as usize).unwrap();
    assert_eq!(source_chunk.channels, 2);
    assert_eq!(source_chunk.sample_rate, 44100);
    assert_eq!(source_chunk.frames, 4410);
    assert_eq!(dub_chunk.channels, 1);
    assert_eq!(dub_chunk.sample_rate, 48000);
    assert_eq!(dub_chunk.frames, 4800);
    assert!(source_chunk.data[0].iter().any(|v| v.abs() > 0.2));
    assert!(dub_chunk.data[0].iter().any(|v| v.abs() > 0.2));

    let provider = make_provider(vec![
        ("src", Arc::new(source_chunk)),
        ("dub", Arc::new(dub_chunk)),
    ]);
    let project_sr = 48000u32;
    let source_project_frames = ((source_info.duration_frames as f64
        * f64::from(project_sr))
        / f64::from(source_info.sample_rate))
        .round() as u64;
    assert_eq!(source_project_frames, 4800);
    let make_cfg = |source_ch: u32, dub_ch: u32| {
        config(
            project_sr,
            vec![track("source", source_ch, 0.0), track("dub", dub_ch, 0.0)],
            vec![
                clip(
                    "source-clip",
                    "source",
                    "src",
                    project_sr,
                    source_project_frames,
                    source_info.sample_rate,
                ),
                clip(
                    "dub-clip",
                    "dub",
                    "dub",
                    project_sr,
                    dub_info.duration_frames,
                    dub_info.sample_rate,
                ),
            ],
        )
    };

    // Mode off: each track keeps its own real file format.
    let (off_artifact, off_path) = render(
        &provider,
        make_cfg(source_info.channels, dub_info.channels),
        options("wav", "stereo", 2, 48000, 24),
    );
    assert_eq!(off_artifact.format, "wav");
    assert_eq!(off_artifact.channels, 2);
    assert_eq!(off_artifact.sample_rate, 48000);
    assert_eq!(off_artifact.bit_depth, Some(24));
    assert_eq!(off_artifact.duration_frames, 4800);
    let off_header =
        open_source(&off_path, off_artifact.size_bytes, &off_artifact.md5).unwrap();
    assert_eq!(off_header.format, "wav");
    assert_eq!(off_header.channels, 2);
    assert_eq!(off_header.sample_rate, 48000);
    assert_eq!(off_header.bit_depth, Some(24));
    assert_eq!(off_header.duration_frames, 4800);
    let off_stats = decode_media_stats(&off_path).unwrap();
    assert_eq!(off_stats.frames_presented, 4800);
    assert!(off_artifact.peak > 0.2 && off_artifact.peak <= 0.75);
    let _ = fs::remove_file(off_path);

    // Mode 1 (source matches dub): source track takes FLAC 48k mono 24-bit;
    // clip.sourceFormat still stays the real WAV 44.1k stereo source format.
    let (match_source_artifact, match_source_path) = render(
        &provider,
        make_cfg(dub_info.channels, dub_info.channels),
        options("flac", "mono", 1, 48000, 24),
    );
    assert_eq!(match_source_artifact.format, "flac");
    assert_eq!(match_source_artifact.channels, 1);
    assert_eq!(match_source_artifact.sample_rate, 48000);
    assert_eq!(match_source_artifact.bit_depth, Some(24));
    assert_eq!(match_source_artifact.duration_frames, 4800);
    let ms_header = open_source(
        &match_source_path,
        match_source_artifact.size_bytes,
        &match_source_artifact.md5,
    )
    .unwrap();
    assert_eq!(ms_header.format, "flac");
    assert_eq!(ms_header.channels, 1);
    assert_eq!(ms_header.sample_rate, 48000);
    assert_eq!(ms_header.bit_depth, Some(24));
    assert_eq!(ms_header.duration_frames, 4800);
    let ms_stats = decode_media_stats(&match_source_path).unwrap();
    assert_eq!(ms_stats.frames_presented, 4800);
    assert!(match_source_artifact.peak > 0.2);
    let _ = fs::remove_file(match_source_path);

    // Mode 2 (dub matches source): dub track takes WAV 44.1k stereo 16-bit;
    // export resamples to 44.1 kHz and converts to stereo WAV 16-bit.
    let (match_dub_artifact, match_dub_path) = render(
        &provider,
        make_cfg(source_info.channels, source_info.channels),
        options("wav", "stereo", 2, 44100, 16),
    );
    assert_eq!(match_dub_artifact.format, "wav");
    assert_eq!(match_dub_artifact.channels, 2);
    assert_eq!(match_dub_artifact.sample_rate, 44100);
    assert_eq!(match_dub_artifact.bit_depth, Some(16));
    assert_eq!(match_dub_artifact.duration_frames, 4410);
    let md_header = open_source(
        &match_dub_path,
        match_dub_artifact.size_bytes,
        &match_dub_artifact.md5,
    )
    .unwrap();
    assert_eq!(md_header.format, "wav");
    assert_eq!(md_header.channels, 2);
    assert_eq!(md_header.sample_rate, 44100);
    assert_eq!(md_header.bit_depth, Some(16));
    assert_eq!(md_header.duration_frames, 4410);
    let md_stats = decode_media_stats(&match_dub_path).unwrap();
    assert_eq!(md_stats.frames_presented, 4410);
    assert!(match_dub_artifact.peak > 0.2);
    let _ = fs::remove_file(match_dub_path);

    let _ = fs::remove_file(source_path);
    let _ = fs::remove_file(dub_path);
}

#[test]
fn invalid_export_options_are_rejected() {
    let sr = 48000u32;
    let source = sine_chunk(sr, 2, 440.0, 0.5);
    let provider = make_provider(vec![("src", source)]);
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 4800, sr)]);
    let mut bad = options("flac", "stereo", 2, sr, 32);
    let err = render_export(
        &provider,
        &ExportRenderRequest {
            config: cfg.clone(),
            options: bad.clone(),
        },
        &temp_path("flac"),
    )
    .unwrap_err();
    assert_eq!(err.code, "invalid_options");
    bad = options("wav", "custom", 3, sr, 16);
    let err = render_export(
        &provider,
        &ExportRenderRequest {
            config: cfg.clone(),
            options: bad,
        },
        &temp_path("wav"),
    )
    .unwrap_err();
    assert_eq!(err.code, "invalid_options");
    bad = options("mp3", "custom", 6, sr, 16);
    bad.channel_matrix = Some(vec![[1.0, 0.0]; 6]);
    let err = render_export(
        &provider,
        &ExportRenderRequest {
            config: cfg.clone(),
            options: bad,
        },
        &temp_path("mp3"),
    )
    .unwrap_err();
    assert_eq!(err.code, "invalid_options");
    bad = options("m4a", "mono", 1, sr, 16);
    bad.bitrate_kbps = 256;
    let err = render_export(
        &provider,
        &ExportRenderRequest {
            config: cfg,
            options: bad,
        },
        &temp_path("m4a"),
    )
    .unwrap_err();
    assert_eq!(err.code, "invalid_options");
}

#[test]
fn frontend_camel_case_request_deserializes() {
    let json = r#"{
        "config": {
            "sampleRate": 48000,
            "tracks": [{"id":"t","volumeDb":-10,"muted":false,"solo":true,"channels":2}],
            "clips": [{"id":"c","trackId":"t","sourceId":"src","startFrame":0,"durationFrames":48000,"offsetFrames":0,"stretch":2.0,"pitchSemitones":0.0,"sourceSampleRate":44100}],
            "formantCompensation": false,
            "stretchPreset": "speech"
        },
        "options": {
            "format": "wav",
            "channels": "custom",
            "outputChannels": 3,
            "channelMatrix": [[1,0],[0,1],[0.5,0.5]],
            "sampleRate": 48000,
            "bitDepth": 24,
            "bitRateMode": "preset",
            "quality": 2,
            "bitrateKbps": 192,
            "flacLevel": 5
        }
    }"#;
    let request: ExportRenderRequest = serde_json::from_str(json).unwrap();
    assert_eq!(request.config.sample_rate, 48000);
    assert_eq!(request.config.clips[0].source_sample_rate, 44100);
    assert_eq!(request.options.output_channels, 3);
    assert_eq!(request.options.channel_matrix.unwrap().len(), 3);
}

#[test]
fn invalid_export_options_cover_each_validation_guard() {
    let sr = 48000u32;
    let source = sine_chunk(sr, 2, 440.0, 0.5);
    let provider = make_provider(vec![("src", source)]);
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 4800, sr)]);
    let valid = options("wav", "stereo", 2, sr, 16);
    let mut cases: Vec<(&str, ExportOptions)> = Vec::new();
    let mut opt = valid.clone();
    opt.format = "ogg".into();
    cases.push(("unsupported export format ogg", opt));
    let mut opt = options("mp3", "stereo", 2, 96_000, 16);
    cases.push(("MP3 unsupported sample rate 96000", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("m4a", "stereo", 2, 12_345, 16);
    opt.format = "m4a".into();
    cases.push(("M4A unsupported sample rate 12345", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("wav", "stereo", 2, 4_000, 16);
    cases.push(("unsupported sample rate 4000", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("wav", "custom", 3, sr, 16);
    cases.push(("custom channel mapping needs a matrix", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("wav", "custom", 3, sr, 16);
    opt.channel_matrix = Some(vec![[1.0, 0.0]; 2]);
    cases.push(("custom channel count 3 does not match matrix rows 2", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("wav", "custom", 2, sr, 16);
    opt.channel_matrix = Some(vec![[1.0, 0.0], [f32::NAN, 0.0]]);
    cases.push(("channel matrix contains a non-finite gain", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("wav", "quad", 4, sr, 16);
    cases.push(("unsupported channel mode quad", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("mp3", "custom", 3, sr, 16);
    opt.channel_matrix = Some(vec![[1.0, 0.0]; 3]);
    cases.push(("MP3 supports at most 2 output channels", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("m4a", "custom", 7, sr, 16);
    opt.channel_matrix = Some(vec![[1.0, 0.0]; 7]);
    cases.push(("M4A unsupported channel count 7", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("wav", "stereo", 2, sr, 8);
    cases.push(("unsupported WAV bit depth 8", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("flac", "stereo", 2, sr, 32);
    cases.push(("unsupported FLAC bit depth 32", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("mp3", "stereo", 2, sr, 16);
    opt.bit_rate_mode = "weird".into();
    cases.push(("unsupported MP3 bit rate mode weird", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("mp3", "stereo", 2, sr, 16);
    opt.bit_rate_mode = "preset".into();
    opt.quality = 4;
    cases.push(("MP3 preset quality must be 0..3", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("mp3", "stereo", 2, sr, 16);
    opt.bit_rate_mode = "variable".into();
    opt.quality = 10;
    cases.push(("MP3 VBR quality must be 0..9", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("mp3", "stereo", 2, sr, 16);
    opt.bitrate_kbps = 100;
    cases.push(("unsupported MP3 bitrate 100 kbps", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("m4a", "mono", 1, sr, 16);
    opt.bitrate_kbps = 256;
    cases.push(("M4A quality 256 kbps outside 98..160", std::mem::replace(&mut opt, valid.clone())));
    let mut opt = options("flac", "stereo", 2, sr, 16);
    opt.flac_level = 9;
    cases.push(("FLAC level must be 0..8", opt));
    for (expected_message, bad) in cases {
        let path = temp_path(&bad.format);
        let err = render_export(
            &provider,
            &ExportRenderRequest {
                config: cfg.clone(),
                options: bad,
            },
            &path,
        )
        .unwrap_err();
        assert_eq!(err.code, "invalid_options");
        assert_eq!(err.message, expected_message);
        assert!(!path.exists(), "invalid options must not create {path:?}");
    }

    let empty = config(sr, vec![track("t", 2, 0.0)], Vec::new());
    let err = render_export(
        &provider,
        &ExportRenderRequest {
            config: empty,
            options: valid.clone(),
        },
        &temp_path("wav"),
    )
    .unwrap_err();
    assert_eq!(err.code, "invalid_options");
    assert_eq!(err.message, "project is empty; add a clip before exporting");

    let tiny = config(192_000, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", 192_000, 1, 192_000)]);
    let err = render_export(
        &provider,
        &ExportRenderRequest {
            config: tiny,
            options: options("wav", "stereo", 2, 8_000, 16),
        },
        &temp_path("wav"),
    )
    .unwrap_err();
    assert_eq!(err.code, "invalid_options");
    assert_eq!(err.message, "export would have zero frames");
}
