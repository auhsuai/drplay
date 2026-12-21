use super::*;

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
        include_bytes!("../../fixtures/mismatch_source_44100_stereo.wav");
    let dub_bytes: &[u8] =
        include_bytes!("../../fixtures/mismatch_dub_48000_mono.flac");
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
