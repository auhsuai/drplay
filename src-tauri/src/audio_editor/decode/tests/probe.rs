use super::{temp_file, write_wav};
use crate::audio_editor::decode::{build_seek_index, open_source};

    #[test]
    fn wav_metadata_and_direct_seek_index() {
        let path = temp_file("tone.wav");
        write_wav(&path, 48000, 2, 3.0, 440.0);
        let info = open_source(&path, std::fs::metadata(&path).unwrap().len(), "md5").unwrap();
        assert_eq!(info.format, "wav");
        assert_eq!(info.sample_rate, 48000);
        assert_eq!(info.channels, 2);
        assert_eq!(info.bit_depth, Some(16));
        assert_eq!(info.duration_frames, 144000);
        let anchors = build_seek_index(&path);
        assert_eq!(anchors.len(), 3);
        assert_eq!(anchors[0].frame, 0);
        assert_eq!(anchors[2].frame, 96000);
        // data header is 44 bytes; frame 96000 * 4 bytes = 384000
        assert_eq!(anchors[1].byte_offset, 44 + 48000 * 4);
        let _ = std::fs::remove_file(&path);
    }
