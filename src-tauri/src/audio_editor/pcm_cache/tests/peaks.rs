use crate::audio_editor::decode::DecodedChunk;
use crate::audio_editor::pcm_cache::{decode_peaks_header, PeaksStore, PEAKS_MAGIC};

    #[test]
    fn peaks_binary_round_trip_and_pyramid_merge() {
        let sr = 48000;
        let mut store = PeaksStore::new(sr, 1, 1024);
        let mut data = vec![0f32; 1024];
        for (i, v) in data.iter_mut().enumerate() {
            *v = (i as f32 / 1024.0) * 0.5;
        }
        let ch = DecodedChunk {
            sample_rate: sr,
            channels: 1,
            start_frame: 0,
            frames: 1024,
            data: vec![data],
            packets_decoded: 1,
        };
        store.insert_chunk(&ch);
        assert!(store.is_fully_ready());
        let bytes = store.encode_base();
        assert_eq!(&bytes[0..4], PEAKS_MAGIC);
        let (_, fpb, channels, buckets) = decode_peaks_header(&bytes).unwrap();
        assert_eq!(fpb, 256);
        assert_eq!(channels, 1);
        assert_eq!(buckets, 4);
        let mut loaded = PeaksStore::new(sr, 1, 1024);
        assert!(loaded.load_base_peaks(&bytes));
        let (level_bytes, ready) = loaded.snapshot_range(1024, 0, 1024);
        assert_eq!(ready, vec![true]);
        let (_, fpb2, _, buckets2) = decode_peaks_header(&level_bytes).unwrap();
        assert_eq!(fpb2, 1024);
        assert_eq!(buckets2, 1);
        let min = i16::from_le_bytes([level_bytes[20], level_bytes[21]]);
        let max = i16::from_le_bytes([level_bytes[22], level_bytes[23]]);
        assert!(min <= 0);
        assert!(max > 16000);
    }

    #[test]
    fn peaks_ready_flags_reflect_missing_chunks() {
        let mut store = PeaksStore::new(48000, 1, 1024);
        let ch = DecodedChunk {
            sample_rate: 48000,
            channels: 1,
            start_frame: 512,
            frames: 512,
            data: vec![vec![0.1; 512]],
            packets_decoded: 1,
        };
        store.insert_chunk(&ch);
        let (_, ready) = store.snapshot_range(256, 0, 1024);
        assert_eq!(ready, vec![false, false, true, true]);
    }
