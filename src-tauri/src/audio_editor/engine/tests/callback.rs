use std::sync::atomic::Ordering;

use rtrb::RingBuffer;

use crate::audio_editor::engine::{
    fill_callback, latency_frames_from_timestamp, EngineShared,
};


    #[test]
    fn callback_underrun_outputs_silence_and_counts_without_repeating() {
        let shared = EngineShared::new();
        shared.playing.store(true, Ordering::Release);
        shared.paused.store(false, Ordering::Release);
        let (mut producer, mut consumer) = RingBuffer::<f32>::new(64);
        // Only one stereo frame queued.
        producer.push(0.5).unwrap();
        producer.push(-0.5).unwrap();
        shared.queued_frames.store(1, Ordering::Release);
        let mut out = vec![0f32; 8]; // 4 stereo frames
        fill_callback(&mut out, 2, &mut consumer, &shared);
        assert_eq!(out[0], 0.5);
        assert_eq!(out[1], -0.5);
        assert_eq!(&out[2..], &[0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(shared.underrun_count.load(Ordering::Acquire), 3);
        assert_eq!(shared.elapsed_frames.load(Ordering::Acquire), 4);
        assert_eq!(shared.queued_frames.load(Ordering::Acquire), 0);
        // Callback silence when paused.
        shared.playing.store(false, Ordering::Release);
        let mut paused = vec![1f32; 4];
        fill_callback(&mut paused, 2, &mut consumer, &shared);
        assert!(paused.iter().all(|v| *v == 0.0));
        assert_eq!(shared.elapsed_frames.load(Ordering::Acquire), 4);
    }

    #[test]
    fn callback_flush_drains_ring_and_resets_counter() {
        let shared = EngineShared::new();
        shared.playing.store(true, Ordering::Release);
        let (mut producer, mut consumer) = RingBuffer::<f32>::new(64);
        for _ in 0..8 {
            producer.push(0.25).unwrap();
        }
        shared.elapsed_frames.store(123, Ordering::Release);
        shared.flush_requested.store(1, Ordering::Release);
        let mut out = vec![1f32; 8];
        fill_callback(&mut out, 2, &mut consumer, &shared);
        assert!(out.iter().all(|v| *v == 0.0));
        assert_eq!(shared.elapsed_frames.load(Ordering::Acquire), 0);
        assert_eq!(shared.queued_frames.load(Ordering::Acquire), 0);
        assert_eq!(shared.flush_ack.load(Ordering::Acquire), 1);
        assert!(consumer.is_empty());
    }

    #[test]
    fn latency_uses_callback_timestamp_and_falls_back_on_bad_timestamps() {
        use cpal::{OutputCallbackInfo, OutputStreamTimestamp, StreamInstant};
        let info = OutputCallbackInfo::new(OutputStreamTimestamp {
            callback: StreamInstant::from_millis(1000),
            playback: StreamInstant::from_millis(1030),
        });
        // 30 ms device pipeline + 480 frame callback buffer at 48 kHz.
        assert_eq!(
            latency_frames_from_timestamp(&info, 48000, 480),
            Some(30 * 48 + 480)
        );
        let zero_buffer = OutputCallbackInfo::new(OutputStreamTimestamp {
            callback: StreamInstant::from_millis(100),
            playback: StreamInstant::from_millis(100),
        });
        // Equal instants -> None so the fixed fallback stays in place.
        assert_eq!(latency_frames_from_timestamp(&zero_buffer, 48000, 0), None);
        let backwards = OutputCallbackInfo::new(OutputStreamTimestamp {
            callback: StreamInstant::from_millis(200),
            playback: StreamInstant::from_millis(100),
        });
        assert_eq!(latency_frames_from_timestamp(&backwards, 48000, 480), None);
        let absurd = OutputCallbackInfo::new(OutputStreamTimestamp {
            callback: StreamInstant::from_millis(0),
            playback: StreamInstant::from_millis(9000),
        });
        assert_eq!(latency_frames_from_timestamp(&absurd, 48000, 480), None);
    }

    #[test]
    fn callback_converts_to_i16_without_allocating() {
        let shared = EngineShared::new();
        shared.playing.store(true, Ordering::Release);
        let (mut producer, mut consumer) = RingBuffer::<f32>::new(16);
        producer.push(1.0).unwrap();
        producer.push(-1.0).unwrap();
        shared.queued_frames.store(1, Ordering::Release);
        let mut out = vec![0i16; 2];
        fill_callback(&mut out, 2, &mut consumer, &shared);
        assert!(out[0] > 30000);
        assert!(out[1] < -30000);
    }
