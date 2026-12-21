use super::*;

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
