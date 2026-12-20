use super::{temp_file, write_wav};
use crate::audio_editor::decode::{
    build_seek_index, decode_one_second_chunk, decode_range, open_source_details,
};

    #[test]
    fn decodes_exact_second_chunk_without_decoding_from_start() {
        let path = temp_file("tone.wav");
        write_wav(&path, 48000, 2, 6.0, 440.0);
        let chunk = decode_one_second_chunk(&path, 4, 48000).unwrap();
        assert_eq!(chunk.start_frame, 192000);
        assert_eq!(chunk.frames, 48000);
        assert_eq!(chunk.channels, 2);
        assert!(chunk.packets_decoded > 0);
        // One second at 48 kHz is ~42 WAV packets (~1152 frames each); seeking
        // to 4s must not walk the preceding ~170 packets from the file start.
        assert!(
            chunk.packets_decoded <= 60,
            "seek decoded too many packets: {}",
            chunk.packets_decoded
        );
        // Verify first frame matches expected sine at t=4.0s (phase 0).
        let first = chunk.data[0][0];
        assert!(first.abs() < 0.05, "unexpected start sample {first}");
        // Peak around quarter period.
        let peak = chunk.data[0].iter().fold(0f32, |m, v| m.max(v.abs()));
        assert!(peak > 0.4 && peak < 0.6, "unexpected peak {peak}");
        // Right channel is half amplitude.
        let peak_r = chunk.data[1].iter().fold(0f32, |m, v| m.max(v.abs()));
        assert!((peak_r - peak / 2.0).abs() < 0.05);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn decodes_directly_by_atomic_frame_range() {
        let path = temp_file("tone.wav");
        write_wav(&path, 44100, 1, 2.0, 1000.0);
        let chunk = decode_range(&path, 500, 300).unwrap();
        assert_eq!(chunk.frames, 300);
        assert_eq!(chunk.data.len(), 1);
        // Compare with decoding at frame 0.
        let whole = decode_range(&path, 0, 1500).unwrap();
        for i in 0..300 {
            assert!((chunk.data[0][i] - whole.data[0][500 + i]).abs() < 1e-6);
        }
        let _ = std::fs::remove_file(&path);
    }

    fn verify_real_fixture(
        name: &str,
        bytes: &[u8],
        expected_format: &str,
        lossless: bool,
    ) {
        let path = temp_file(name);
        std::fs::write(&path, bytes).unwrap();
        let (info, anchors) = open_source_details(&path, bytes.len() as u64, "fixture-md5")
            .unwrap_or_else(|e| panic!("open {name}: {e}"));
        assert_eq!(info.format, expected_format, "{name} format");
        assert_eq!(info.sample_rate, 44100, "{name} sample rate");
        assert_eq!(info.channels, 1, "{name} channels");
        assert!(
            info.duration_frames >= 44100 * 2 && info.duration_frames <= 44100 * 3,
            "{name} duration {}",
            info.duration_frames
        );
        let parsed_anchors = build_seek_index(&path);
        assert!(
            parsed_anchors.len() >= 2,
            "{name} seek anchors: {}",
            parsed_anchors.len()
        );
        assert_eq!(parsed_anchors[0].frame, 0, "{name} first anchor");
        assert_eq!(anchors.len(), parsed_anchors.len());

        // Seek into the second second and decode exactly 1 second.
        let chunk = decode_one_second_chunk(&path, 1, 44100)
            .unwrap_or_else(|e| panic!("decode chunk {name}: {e}"));
        assert_eq!(chunk.frames, 44100);
        assert_eq!(chunk.start_frame, 44100);
        assert_eq!(chunk.channels, 1);
        assert!(
            chunk.packets_decoded > 0 && chunk.packets_decoded <= 300,
            "{name} decoded {} packets for chunk 1 (should seek, not walk from start)",
            chunk.packets_decoded
        );
        let peak = chunk.data[0]
            .iter()
            .fold(0f32, |m, v| m.max(v.abs()));
        assert!(
            peak > 0.03 && peak < 1.0,
            "{name} decoded peak {peak} not plausible for 440 Hz fixture"
        );
        // Mid-chunk atomic range must match the full chunk samples. Lossy
        // codecs can differ slightly when seeking mid-frame (bit reservoir /
        // priming context), so require exactness for lossless and a small
        // tolerance for MP3/AAC.
        let mid = decode_range(&path, 44100 + 1000, 200).unwrap();
        let mut sum_diff = 0f32;
        let mut max_diff = 0f32;
        for i in 0..200 {
            let diff = (mid.data[0][i] - chunk.data[0][1000 + i]).abs();
            sum_diff += diff;
            max_diff = max_diff.max(diff);
        }
        let mean_diff = sum_diff / 200.0;
        if lossless {
            assert!(max_diff < 1e-4, "{name} atomic range mismatch: {max_diff}");
        } else {
            let mid_peak = mid.data[0]
                .iter()
                .fold(0f32, |m, v| m.max(v.abs()));
            assert!(mid_peak > 0.03, "{name} lossy mid-range silent");
            assert!(
                mean_diff < 0.08 && max_diff < 0.2,
                "{name} lossy seek mismatch mean={mean_diff} max={max_diff}"
            );
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn decodes_real_flac_mp3_m4a_fixtures_with_seek_index() {
        verify_real_fixture(
            "tone.flac",
            include_bytes!("../../fixtures/tone.flac"),
            "flac",
            true,
        );
        verify_real_fixture(
            "tone.mp3",
            include_bytes!("../../fixtures/tone.mp3"),
            "mp3",
            false,
        );
        verify_real_fixture(
            "tone.m4a",
            include_bytes!("../../fixtures/tone.m4a"),
            "m4a",
            false,
        );
        verify_real_fixture(
            "tone_tail.m4a",
            include_bytes!("../../fixtures/tone_tail.m4a"),
            "m4a",
            false,
        );
    }

