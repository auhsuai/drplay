use std::sync::{Arc, Mutex};

use crate::audio_editor::engine::shared::{
    clear_track_peaks, publish_track_peaks, publish_track_peaks_with_dt,
};
use crate::audio_editor::engine::{EngineHandle, EngineShared, EngineState, TrackPeak};


    #[test]
    fn engine_shared_publishes_track_peaks_and_preserves_serde_default() {
        let handle = EngineHandle {
            shared: Arc::new(EngineShared::new()),
            commands: Mutex::new(None),
            render_thread: Mutex::new(None),
        };
        publish_track_peaks_with_dt(
            &handle.shared,
            &[
                TrackPeak {
                    id: "t1".into(),
                    peak: 0.5,
                },
                TrackPeak {
                    id: "t2".into(),
                    peak: 0.0,
                },
            ],
            0.0,
        );
        let state = handle.state();
        assert_eq!(state.track_peaks.len(), 2);
        assert_eq!(state.track_peaks[0].id, "t1");
        assert!((state.track_peaks[0].peak - 0.5).abs() < 1e-6);

        // Same ids update values in place, keeping the larger held peak.
        publish_track_peaks_with_dt(
            &handle.shared,
            &[
                TrackPeak {
                    id: "t1".into(),
                    peak: 0.25,
                },
                TrackPeak {
                    id: "t2".into(),
                    peak: 0.125,
                },
            ],
            0.0,
        );
        let state = handle.state();
        assert!((state.track_peaks[0].peak - 0.5).abs() < 1e-6);
        assert!((state.track_peaks[1].peak - 0.125).abs() < 1e-6);
        publish_track_peaks_with_dt(
            &handle.shared,
            &[TrackPeak {
                id: "t3".into(),
                peak: 1.0,
            }],
            0.0,
        );
        let state = handle.state();
        assert_eq!(state.track_peaks.len(), 1);
        assert_eq!(state.track_peaks[0].id, "t3");
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["trackPeaks"][0]["id"], "t3");
        assert_eq!(json["trackPeaks"][0]["peak"], 1.0);

        let legacy: EngineState = serde_json::from_value(serde_json::json!({
            "playing": false,
            "positionFrame": 0,
            "underrunCount": 0,
            "deviceSampleRate": 48000,
            "deviceChannels": 2,
            "errorCount": 0,
            "configured": true,
            "latencyFrames": 0,
            "latencyFromDevice": false
        }))
        .unwrap();
        assert!(legacy.track_peaks.is_empty());
    }

    #[test]
    fn engine_shared_keeps_short_transients_and_decays_them_over_real_time() {
        let handle = EngineHandle {
            shared: Arc::new(EngineShared::new()),
            commands: Mutex::new(None),
            render_thread: Mutex::new(None),
        };
        let silent = [TrackPeak {
            id: "t1".into(),
            peak: 0.0,
        }];

        // A one-block transient is followed by a silent block 10 ms later; the
        // UI polls at 5 Hz, so the published peak must not vanish in between.
        publish_track_peaks_with_dt(
            &handle.shared,
            &[TrackPeak {
                id: "t1".into(),
                peak: 1.0,
            }],
            0.0,
        );
        publish_track_peaks_with_dt(&handle.shared, &silent, 0.01);
        let after_silent = handle.state().track_peaks[0].peak;
        assert!(
            after_silent > 0.98,
            "short transient must survive the next silent block: {after_silent}"
        );

        // 1.7 s of silence releases 20 dB (ratio 0.1 in linear amplitude).
        for _ in 0..17 {
            publish_track_peaks_with_dt(&handle.shared, &silent, 0.1);
        }
        let after_1700ms = handle.state().track_peaks[0].peak;
        assert!(
            (after_1700ms - after_silent * 0.1).abs() < 2e-3,
            "expected 20 dB decay to {}, got {}",
            after_silent * 0.1,
            after_1700ms
        );

        // Further silence floors the published peak at zero (below -60 dBFS).
        for _ in 0..60 {
            publish_track_peaks_with_dt(&handle.shared, &silent, 0.1);
        }
        assert_eq!(handle.state().track_peaks[0].peak, 0.0);

        // clear resets both peaks and the decay clock.
        clear_track_peaks(&handle.shared);
        assert!(handle.state().track_peaks.is_empty());
        publish_track_peaks(
            &handle.shared,
            &[TrackPeak {
                id: "t1".into(),
                peak: 0.5,
            }],
        );
        assert!((handle.state().track_peaks[0].peak - 0.5).abs() < 1e-6);
    }
