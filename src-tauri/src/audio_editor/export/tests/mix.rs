use super::*;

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
