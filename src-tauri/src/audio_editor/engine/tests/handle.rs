use crate::audio_editor::engine::{
    playback_pin_plan, EngineClip, EngineConfig, EngineTrack, StretchPreset,
};


    #[test]
    fn playback_pin_plan_pins_active_clip_chunks_and_next_prefetch() {
        let sr = 48000;
        let config = EngineConfig {
            sample_rate: sr,
            tracks: vec![EngineTrack {
                id: "t".into(),
                volume_db: 0.0,
                muted: false,
                solo: false,
                channels: 0,
            }],
            clips: vec![EngineClip {
                id: "clip-a".into(),
                track_id: "t".into(),
                source_id: "src".into(),
                start_frame: 0,
                duration_frames: sr as u64 * 4,
                offset_frames: 0,
                stretch: 1.0,
                pitch_semitones: 0.0,
                source_sample_rate: sr,
                formant_compensation: None,
            }],
            formant_compensation: false,
            stretch_preset: StretchPreset::Default,
        };
        let p0 = playback_pin_plan(&config, 0, 1024);
        let keys0 = p0.get("playback:clip-a").unwrap();
        assert!(keys0.contains(&("src".into(), 0)));
        assert!(keys0.contains(&("src".into(), 1)));
        let p1 = playback_pin_plan(&config, sr as u64, 1024);
        let keys1 = p1.get("playback:clip-a").unwrap();
        assert!(keys1.contains(&("src".into(), 1)));
        assert!(keys1.contains(&("src".into(), 2)));
        // After the clip ends no chunk is pinned.
        assert!(playback_pin_plan(&config, sr as u64 * 10, 1024).is_empty());
    }
