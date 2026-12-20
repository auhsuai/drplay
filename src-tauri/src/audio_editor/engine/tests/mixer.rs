use std::sync::Arc;

use super::{constant_chunk, provider_with, sine_chunk};
use crate::audio_editor::decode::DecodedChunk;
use crate::audio_editor::engine::clip_source::clip_formant_compensation;
use crate::audio_editor::engine::mixer::db_to_linear;
use crate::audio_editor::engine::{
    EngineClip, EngineConfig, EngineTrack, Mixer, StretchPreset,
};


    #[test]
    fn mixes_two_tracks_top_source_bottom_dub_in_order() {
        let sr = 48000;
        let provider = provider_with(vec![
            ("source", 0, constant_chunk(sr, 2, 1, 0.5, 0.25)),
            ("dub", 0, constant_chunk(sr, 1, 1, 0.2, 0.2)),
        ]);
        let mut mixer = Mixer::new(EngineConfig {
            sample_rate: sr,
            tracks: vec![
                EngineTrack { id: "source".into(), volume_db: 0.0, muted: false, solo: false, channels: 0 },
                EngineTrack { id: "dub".into(), volume_db: -6.0, muted: false, solo: false, channels: 0 },
            ],
            clips: vec![
                EngineClip {
                    id: "c1".into(),
                    track_id: "source".into(),
                    source_id: "source".into(),
                    start_frame: 0,
                    duration_frames: sr as u64,
                    offset_frames: 0,
                    stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
                },
                EngineClip {
                    id: "c2".into(),
                    track_id: "dub".into(),
                    source_id: "dub".into(),
                    start_frame: 0,
                    duration_frames: sr as u64,
                    offset_frames: 0,
                    stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
                },
            ],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        });
        let block = mixer.mix_block(&provider, 0, 64);
        let gain = db_to_linear(-6.0);
        // After the ramp settles (first sample starts from target gain).
        assert!((block[0] - (0.5 + 0.2 * gain)).abs() < 1e-3);
        assert!((block[1] - (0.25 + 0.2 * gain)).abs() < 1e-3);
    }

    #[test]
    fn mute_and_solo_silence_with_smooth_ramp() {
        let sr = 48000;
        let provider = provider_with(vec![
            ("source", 0, constant_chunk(sr, 2, 1, 0.5, 0.5)),
            ("dub", 0, constant_chunk(sr, 2, 1, 0.25, 0.25)),
        ]);
        let mut cfg = EngineConfig {
            sample_rate: sr,
            tracks: vec![
                EngineTrack { id: "source".into(), volume_db: 0.0, muted: false, solo: false, channels: 0 },
                EngineTrack { id: "dub".into(), volume_db: 0.0, muted: false, solo: false, channels: 0 },
            ],
            clips: vec![
                EngineClip {
                    id: "c1".into(), track_id: "source".into(), source_id: "source".into(),
                    start_frame: 0, duration_frames: sr as u64, offset_frames: 0, stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
                },
                EngineClip {
                    id: "c2".into(), track_id: "dub".into(), source_id: "dub".into(),
                    start_frame: 0, duration_frames: sr as u64, offset_frames: 0, stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
                },
            ],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        };
        let mut mixer = Mixer::new(cfg.clone());
        let _ = mixer.mix_block(&provider, 0, 64);
        // Solo source -> dub must ramp down over ~8ms (384 frames), not click.
        cfg.tracks[0].solo = true;
        mixer.configure(cfg);
        let block = mixer.mix_block(&provider, 0, 512);
        // First sample retains some dub before ramp fully settles.
        assert!(block[0] > 0.5 && block[0] <= 0.75);
        // Later block fully silenced dub.
        let last = block.len() - 2;
        assert!((block[last] - 0.5).abs() < 1e-3);
        // Mute beats solo.
        let mut cfg2 = mixer.config.clone();
        cfg2.tracks[0].muted = true;
        mixer.update_tracks(cfg2.tracks);
        let muted = mixer.mix_block(&provider, 0, 512);
        let tail = muted[muted.len() - 2];
        assert!(tail.abs() < 1e-3);
    }

    #[test]
    fn resamples_44k1_to_48k_with_windowed_sinc() {
        // 10 kHz tone at 44.1k mapped into a 48k project.
        let source = sine_chunk(44100, 10000.0, 1);
        let provider = provider_with(vec![("src", 0, source)]);
        let mut mixer = Mixer::new(EngineConfig {
            sample_rate: 48000,
            tracks: vec![EngineTrack { id: "t".into(), volume_db: 0.0, muted: false, solo: false, channels: 0 }],
            clips: vec![EngineClip {
                id: "c".into(), track_id: "t".into(), source_id: "src".into(),
                start_frame: 0, duration_frames: 48000, offset_frames: 0, stretch: 1.0,
                    pitch_semitones: 0.0,
                    source_sample_rate: 0,
                    formant_compensation: None,
            }],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        });
        let block = mixer.mix_block(&provider, 0, 9600); // 200 ms
        // Compare against ideal 10 kHz sine at 48 kHz.
        let mut max_err = 0f32;
        let mut direct_err = 0f32;
        for i in 100..9500 {
            let expected = (2.0 * std::f32::consts::PI * 10000.0 * i as f32 / 48000.0).sin();
            max_err = max_err.max((block[i * 2] - expected).abs());
            // Linear interpolation of source for comparison:
            let pos = i as f64 * 44100.0 / 48000.0;
            let a = pos.floor();
            let b = a + 1.0;
            let fa = (2.0 * std::f64::consts::PI * 10000.0 * a / 44100.0).sin();
            let fb = (2.0 * std::f64::consts::PI * 10000.0 * b / 44100.0).sin();
            let linear = (fa + (fb - fa) * (pos - a)) as f32;
            direct_err = direct_err.max((linear - expected).abs());
        }
        assert!(max_err < 0.05, "sinc resample error too high: {max_err}");
        assert!(
            direct_err > max_err * 2.0,
            "linear interpolation unexpectedly close ({direct_err} vs {max_err})"
        );
    }

    #[test]
    fn playback_downmixes_51_clip_with_itu_coefficients_like_export() {
        let sr = 48000u32;
        let frames = sr as usize;
        let values = [0.1f32, 0.2, 0.3, 0.9, 0.1, 0.2];
        let data = values
            .iter()
            .map(|v| vec![*v; frames])
            .collect::<Vec<_>>();
        let chunk = Arc::new(DecodedChunk {
            sample_rate: sr,
            channels: 6,
            start_frame: 0,
            frames,
            data,
            packets_decoded: 1,
        });
        let provider = provider_with(vec![("surround", 0, chunk)]);
        let mut mixer = Mixer::new(EngineConfig {
            sample_rate: sr,
            tracks: vec![EngineTrack {
                id: "stereo".into(),
                volume_db: 0.0,
                muted: false,
                solo: false,
                channels: 2,
            }],
            clips: vec![EngineClip {
                id: "c".into(),
                track_id: "stereo".into(),
                source_id: "surround".into(),
                start_frame: 0,
                duration_frames: sr as u64,
                offset_frames: 0,
                stretch: 1.0,
                pitch_semitones: 0.0,
                source_sample_rate: sr,
                formant_compensation: None,
            }],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        });
        let block = mixer.mix_block(&provider, 0, 64);
        let c = std::f32::consts::FRAC_1_SQRT_2;
        assert!((block[0] - (0.1 + c * 0.3 + c * 0.1)).abs() < 1e-4);
        assert!((block[1] - (0.2 + c * 0.3 + c * 0.2)).abs() < 1e-4);
    }

    #[test]
    fn mono_target_track_downmixes_stereo_clip_to_both_channels() {
        let sr = 48000;
        let provider = provider_with(vec![("stereo", 0, constant_chunk(sr, 2, 1, 0.5, 0.25))]);
        let mut mixer = Mixer::new(EngineConfig {
            sample_rate: sr,
            tracks: vec![EngineTrack {
                id: "mono-track".into(),
                volume_db: 0.0,
                muted: false,
                solo: false,
                channels: 1,
            }],
            clips: vec![EngineClip {
                id: "c".into(),
                track_id: "mono-track".into(),
                source_id: "stereo".into(),
                start_frame: 0,
                duration_frames: sr as u64,
                offset_frames: 0,
                stretch: 1.0,
                pitch_semitones: 0.0,
                source_sample_rate: sr,
                formant_compensation: None,
            }],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        });
        let block = mixer.mix_block(&provider, 0, 64);
        let expected = (0.5 + 0.25) * 0.5;
        assert!((block[0] - expected).abs() < 1e-4);
        assert!((block[1] - expected).abs() < 1e-4);
    }

    #[test]
    fn per_clip_formant_override_precedence_and_serde_default() {
        let sr = 48000u32;
        let base_config = EngineConfig {
            sample_rate: sr,
            tracks: vec![],
            clips: vec![],
            formant_compensation: false,
            stretch_preset: StretchPreset::Speech,
        };
        let clip: EngineClip = serde_json::from_value(serde_json::json!({
            "id": "c",
            "trackId": "t",
            "sourceId": "s",
            "startFrame": 0,
            "durationFrames": 10,
            "offsetFrames": 0
        }))
        .unwrap();
        assert_eq!(clip.formant_compensation, None);
        assert!(!clip_formant_compensation(&clip, &base_config));
        let mut cfg = base_config.clone();
        cfg.formant_compensation = true;
        assert!(clip_formant_compensation(&clip, &cfg));
        let override_off = EngineClip {
            formant_compensation: Some(false),
            ..clip.clone()
        };
        assert!(!clip_formant_compensation(&override_off, &cfg));
        let override_on = EngineClip {
            formant_compensation: Some(true),
            ..clip
        };
        assert!(clip_formant_compensation(&override_on, &base_config));
    }

    #[test]
    fn mixer_reports_per_track_post_gain_peak_without_changing_mix_or_export() {
        let sr = 48000;
        let provider = provider_with(vec![
            ("source", 0, constant_chunk(sr, 2, 1, 0.5, 0.25)),
            ("dub", 0, constant_chunk(sr, 1, 1, 0.2, 0.2)),
        ]);
        let clip_for = |id: &str, track_id: &str, source_id: &str| EngineClip {
            id: id.into(),
            track_id: track_id.into(),
            source_id: source_id.into(),
            start_frame: 0,
            duration_frames: sr as u64,
            offset_frames: 0,
            stretch: 1.0,
            pitch_semitones: 0.0,
            source_sample_rate: 0,
            formant_compensation: None,
        };
        let mut cfg = EngineConfig {
            sample_rate: sr,
            tracks: vec![
                EngineTrack {
                    id: "source".into(),
                    volume_db: 0.0,
                    muted: false,
                    solo: false,
                    channels: 0,
                },
                EngineTrack {
                    id: "dub".into(),
                    volume_db: -6.0,
                    muted: false,
                    solo: false,
                    channels: 0,
                },
            ],
            clips: vec![
                clip_for("c1", "source", "source"),
                clip_for("c2", "dub", "dub"),
            ],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        };
        let mut mixer = Mixer::new(cfg.clone());
        let block = mixer.mix_block(&provider, 0, 64);
        let gain = db_to_linear(-6.0);
        assert!((block[0] - (0.5 + 0.2 * gain)).abs() < 1e-3);
        assert!((block[1] - (0.25 + 0.2 * gain)).abs() < 1e-3);
        let peaks = mixer.track_peaks();
        assert_eq!(peaks.len(), 2);
        assert_eq!(peaks[0].id, "source");
        assert!((peaks[0].peak - 0.5).abs() < 1e-3);
        assert_eq!(peaks[1].id, "dub");
        assert!((peaks[1].peak - 0.2 * gain).abs() < 1e-3);

        // Export ignores monitoring volume and does not change meter peaks.
        let export = mixer.mix_block_export(&provider, 0, 64);
        assert!((export[0] - (0.5 + 0.2)).abs() < 1e-3);
        assert!((export[1] - (0.25 + 0.2)).abs() < 1e-3);
        assert!((mixer.track_peaks()[1].peak - 0.2 * gain).abs() < 1e-3);

        // Solo dub silences the non-solo track in the meter too.
        cfg.tracks[1].solo = true;
        mixer.configure(cfg.clone());
        let _ = mixer.mix_block(&provider, 0, 1024);
        let _ = mixer.mix_block(&provider, 1024, 1024);
        assert!(mixer.track_peaks()[0].peak.abs() < 1e-6);
        assert!(
            (mixer.track_peaks()[1].peak - 0.2 * gain).abs() < 1e-3,
            "solo dub peak={} expected={}",
            mixer.track_peaks()[1].peak,
            0.2 * gain
        );

        // Mute silences the track peak once the ramp settles.
        cfg.tracks[1].solo = false;
        cfg.tracks[1].muted = true;
        mixer.configure(cfg);
        let _ = mixer.mix_block(&provider, 2048, 1024);
        let _ = mixer.mix_block(&provider, 3072, 1024);
        assert!(mixer.track_peaks()[1].peak.abs() < 1e-6);
    }
