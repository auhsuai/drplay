use super::*;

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
