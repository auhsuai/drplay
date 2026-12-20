use std::sync::Arc;

use super::{dominant_frequency, dsp_mixer, mix_span, provider_with, rms, tone_chunk};
use crate::audio_editor::engine::EngineClip;


    #[test]
    fn stretch_2x_keeps_440hz_pitch_and_full_timeline_length() {
        let sr = 48000u32;
        let source = tone_chunk(sr, 440.0, 1, 0.0);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = dsp_mixer(EngineClip {
            id: "c".into(),
            track_id: "t".into(),
            source_id: "src".into(),
            start_frame: 0,
            duration_frames: 96000, // 1s source stretched to 2s
            offset_frames: 0,
            stretch: 2.0,
            pitch_semitones: 0.0,
            source_sample_rate: sr,
            formant_compensation: None,
        });
        let out = mix_span(&mut mixer, &provider, 96000, 4096);
        let freq = dominant_frequency(&out, 2, 40000, 80000, 150.0, 900.0);
        assert!(
            (freq - 440.0).abs() < 8.0,
            "stretched pitch drifted: {freq} Hz"
        );
        assert!(rms(&out, 2, 0, 4800) > 0.1, "clip start has latency/silence");
        assert!(rms(&out, 2, 91200, 96000) > 0.1, "clip tail was cut short");
        // Nothing renders past the clip end.
        let after = mixer.mix_block(&provider, 96000, 1024);
        assert!(after.iter().all(|v| v.abs() < 1e-6));
    }

    #[test]
    fn pitch_up_7_semitones_shifts_440_to_659_without_changing_length() {
        let sr = 48000u32;
        let source = tone_chunk(sr, 440.0, 1, 0.0);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = dsp_mixer(EngineClip {
            id: "c".into(),
            track_id: "t".into(),
            source_id: "src".into(),
            start_frame: 0,
            duration_frames: 48000,
            offset_frames: 0,
            stretch: 1.0,
            pitch_semitones: 7.0,
            source_sample_rate: sr,
            formant_compensation: None,
        });
        let out = mix_span(&mut mixer, &provider, 48000, 4096);
        let expected = 440.0 * 2.0f32.powf(7.0 / 12.0);
        let freq = dominant_frequency(&out, 2, 12000, 36000, 150.0, 900.0);
        assert!(
            (freq - expected).abs() < 10.0,
            "pitch shift expected {expected:.1} Hz, got {freq} Hz"
        );
        assert!(rms(&out, 2, 0, 4800) > 0.1, "clip start has latency/silence");
        assert!(rms(&out, 2, 43200, 48000) > 0.1, "clip tail was cut short");
        let after = mixer.mix_block(&provider, 48000, 1024);
        assert!(after.iter().all(|v| v.abs() < 1e-6));
    }

    #[test]
    fn stretch_preserves_onset_position_within_clip() {
        let sr = 48000u32;
        // 0.25s of silence then a tone: at stretch 2x the onset lands at 0.5s.
        let source = tone_chunk(sr, 440.0, 1, 0.25);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = dsp_mixer(EngineClip {
            id: "c".into(),
            track_id: "t".into(),
            source_id: "src".into(),
            start_frame: 0,
            duration_frames: 96000,
            offset_frames: 0,
            stretch: 2.0,
            pitch_semitones: 0.0,
            source_sample_rate: sr,
            formant_compensation: None,
        });
        let out = mix_span(&mut mixer, &provider, 96000, 4096);
        let before = rms(&out, 2, 4800, 16800); // 0.10s..0.35s timeline
        let after = rms(&out, 2, 31200, 45600); // 0.65s..0.95s timeline
        assert!(before < 0.03, "audio started too early: {before}");
        assert!(after > 0.1, "audio missing after stretched onset: {after}");
    }

    #[test]
    fn fixture_ffmpeg_tone_flac_stretches_and_pitches_correctly() {
        use crate::audio_editor::decode::decode_one_second_chunk;
        let bytes = include_bytes!("../../fixtures/tone.flac");
        let path = std::env::temp_dir().join(format!(
            "drplay_ae_dsp_fixture_{}.flac",
            std::process::id()
        ));
        std::fs::write(&path, bytes).unwrap();
        let chunk = decode_one_second_chunk(&path, 0, 44100).expect("decode tone.flac");
        let _ = std::fs::remove_file(&path);
        assert_eq!(chunk.sample_rate, 44100);
        let provider = provider_with(vec![("tone", 0, Arc::new(chunk))]);

        // Fixture is a 440 Hz mono tone at 44.1 kHz; 2x stretch in a 48 kHz
        // project must keep 440 Hz over the 2s timeline.
        let mut stretched = dsp_mixer(EngineClip {
            id: "stretch".into(),
            track_id: "t".into(),
            source_id: "tone".into(),
            start_frame: 0,
            duration_frames: 96000,
            offset_frames: 0,
            stretch: 2.0,
            pitch_semitones: 0.0,
            source_sample_rate: 44100,
            formant_compensation: None,
        });
        let out_stretch = mix_span(&mut stretched, &provider, 96000, 4096);
        let stretched_freq =
            dominant_frequency(&out_stretch, 2, 40000, 80000, 150.0, 900.0);
        assert!(
            (stretched_freq - 440.0).abs() < 8.0,
            "fixture stretch pitch drifted: {stretched_freq} Hz"
        );
        assert!(rms(&out_stretch, 2, 91200, 96000) > 0.01);

        // +7 semitones without changing the 1s timeline length (~659.3 Hz).
        let mut shifted = dsp_mixer(EngineClip {
            id: "pitch".into(),
            track_id: "t".into(),
            source_id: "tone".into(),
            start_frame: 0,
            duration_frames: 48000,
            offset_frames: 0,
            stretch: 1.0,
            pitch_semitones: 7.0,
            source_sample_rate: 44100,
            formant_compensation: None,
        });
        let out_pitch = mix_span(&mut shifted, &provider, 48000, 4096);
        let pitch_freq = dominant_frequency(&out_pitch, 2, 12000, 36000, 150.0, 1000.0);
        let expected = 440.0 * 2.0f32.powf(7.0 / 12.0);
        assert!(
            (pitch_freq - expected).abs() < 10.0,
            "fixture pitch expected {expected:.1} Hz, got {pitch_freq} Hz"
        );
    }

    #[test]
    fn fast_stretch_with_down_pitch_maps_length_and_frequency() {
        let sr = 48000u32;
        let source = tone_chunk(sr, 440.0, 1, 0.0);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = dsp_mixer(EngineClip {
            id: "c".into(),
            track_id: "t".into(),
            source_id: "src".into(),
            start_frame: 0,
            duration_frames: 24000, // 1s source squeezed into 0.5s
            offset_frames: 0,
            stretch: 0.5,
            pitch_semitones: -12.0,
            source_sample_rate: sr,
            formant_compensation: None,
        });
        let out = mix_span(&mut mixer, &provider, 24000, 4096);
        let freq = dominant_frequency(&out, 2, 6000, 18000, 120.0, 700.0);
        assert!(
            (freq - 220.0).abs() < 8.0,
            "combined stretch+pitch expected 220 Hz, got {freq} Hz"
        );
        assert!(rms(&out, 2, 0, 2400) > 0.1);
        assert!(rms(&out, 2, 21600, 24000) > 0.1, "clip tail was cut short");
        let after = mixer.mix_block(&provider, 24000, 1024);
        assert!(after.iter().all(|v| v.abs() < 1e-6));
    }
