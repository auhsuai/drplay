use super::super::containers::parse_mp3;
use super::temp_file;
use crate::audio_editor::decode::{build_seek_index, open_source_details, SeekAnchor};

    #[test]
    fn mp3_header_parser_and_frame_anchors() {
        // Synthetic MP3: 90 valid MPEG1 Layer III 128kbps 44.1kHz frames
        // (90 * 1152 = 103680 frames > 2 seconds -> 3 per-second anchors).
        let mut bytes = vec![0u8; 417 * 90];
        let mut off = 0usize;
        for _ in 0..90 {
            // 0xFF FB 90 00: MPEG1 L3, 128kbps, 44.1kHz, no padding, stereo
            bytes[off] = 0xFF;
            bytes[off + 1] = 0xFB;
            bytes[off + 2] = 0x90;
            bytes[off + 3] = 0x00;
            // frame_len = floor((1152/8)*128000/44100) + padding = 417
            off += 417;
        }
        let path = temp_file("fake.mp3");
        std::fs::write(&path, &bytes).unwrap();
        let parsed = parse_mp3(&path).unwrap();
        assert_eq!(parsed.sample_rate, Some(44100));
        assert_eq!(parsed.channels, Some(2));
        assert_eq!(parsed.duration_frames, Some(90 * 1152));
        // 44.1 kHz: second anchor lands at frame 39 * 1152 = 44928.
        assert_eq!(parsed.anchors.len(), 3);
        assert_eq!(parsed.anchors[0].frame, 0);
        assert_eq!(parsed.anchors[0].byte_offset, 0);
        assert_eq!(parsed.anchors[1].frame, 39 * 1152);
        assert_eq!(parsed.anchors[1].byte_offset, 39 * 417);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn container_dispatch_handles_aliases_and_magic_sniff_fallbacks() {
        let wav = include_bytes!("../../fixtures/mismatch_source_44100_stereo.wav");
        let flac = include_bytes!("../../fixtures/tone.flac");
        let m4a = include_bytes!("../../fixtures/tone.m4a");

        let seek = |name: &str, bytes: &[u8]| {
            let path = temp_file(name);
            std::fs::write(&path, bytes).unwrap();
            let anchors = build_seek_index(&path);
            let _ = std::fs::remove_file(&path);
            anchors
        };

        let wav_anchors = seek("tone.wav", wav);
        let flac_anchors = seek("tone.flac", flac);
        let m4a_anchors = seek("tone.m4a", m4a);
        assert!(!wav_anchors.is_empty());
        assert!(!flac_anchors.is_empty());
        assert!(!m4a_anchors.is_empty());

        // Extension aliases dispatch to the same container parser.
        assert_eq!(seek("tone.wave", wav), wav_anchors);
        assert_eq!(seek("tone.mp4", m4a), m4a_anchors);
        assert_eq!(seek("tone.aac", m4a), m4a_anchors);

        // Unknown extensions fall back to magic-byte sniffing.
        assert_eq!(seek("sniffed_wav.bin", wav), wav_anchors);
        assert_eq!(seek("sniffed_flac.bin", flac), flac_anchors);
        assert_eq!(seek("sniffed_m4a.bin", m4a), m4a_anchors);

        // Invalid headers and unreadable paths yield an empty index.
        assert!(seek("garbage.wav", b"not a wave").is_empty());
        assert!(seek("garbage.flac", b"not flac").is_empty());
        assert!(seek("garbage.bin", b"not audio at all").is_empty());
        let missing = temp_file("missing.wav");
        assert!(build_seek_index(&missing).is_empty());
    }


    #[test]
    fn wav_parser_skips_odd_padded_chunk() {
        let sample_rate = 44100u32;
        let frames = 4410u32;
        let data_len = frames * 2; // 16-bit mono
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        let riff_size = 4 + (8 + 16) + (8 + 3 + 1) + (8 + data_len);
        bytes.extend_from_slice(&riff_size.to_le_bytes());
        bytes.extend_from_slice(b"WAVE");
        bytes.extend_from_slice(b"fmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&sample_rate.to_le_bytes());
        bytes.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"JUNK");
        bytes.extend_from_slice(&3u32.to_le_bytes());
        bytes.extend_from_slice(&[1, 2, 3, 0]); // odd body plus pad byte
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_len.to_le_bytes());
        bytes.resize(bytes.len() + data_len as usize, 0);

        let path = temp_file("odd_chunk.wav");
        std::fs::write(&path, &bytes).unwrap();
        let (info, anchors) =
            open_source_details(&path, bytes.len() as u64, "odd-md5").unwrap();
        assert_eq!(info.format, "wav");
        assert_eq!(info.sample_rate, sample_rate);
        assert_eq!(info.channels, 1);
        assert_eq!(info.duration_frames, u64::from(frames));
        assert_eq!(anchors.len(), 1);
        assert_eq!(anchors[0].frame, 0);
        assert_eq!(anchors[0].byte_offset, 56);
        assert_eq!(build_seek_index(&path), anchors);
        let _ = std::fs::remove_file(&path);
    }


    #[test]
    fn flac_parser_reads_seektable_and_skips_placeholder_points() {
        let sample_rate = 44100u32;
        let channels = 2u32;
        let bits = 16u32;
        let total_samples = 88200u64;
        let packed = (u64::from(sample_rate) << 44)
            | (u64::from(channels - 1) << 41)
            | (u64::from(bits - 1) << 36)
            | (total_samples & 0xFFFF_FFFFF);
        let mut streaminfo = [0u8; 34];
        streaminfo[10..18].copy_from_slice(&packed.to_be_bytes());

        let mut seektable = Vec::new();
        for (sample, offset) in [(u64::MAX, 0u64), (44100, 12345)] {
            seektable.extend_from_slice(&sample.to_be_bytes());
            seektable.extend_from_slice(&offset.to_be_bytes());
            seektable.extend_from_slice(&0u16.to_be_bytes());
        }

        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"fLaC");
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 34]);
        bytes.extend_from_slice(&streaminfo);
        bytes.extend_from_slice(&[0x83, 0x00, 0x00, 36]);
        bytes.extend_from_slice(&seektable);

        let path = temp_file("with_seektable.flac");
        std::fs::write(&path, &bytes).unwrap();
        assert_eq!(
            build_seek_index(&path),
            vec![SeekAnchor {
                frame: 44100,
                byte_offset: 12345,
            }]
        );
        let _ = std::fs::remove_file(&path);
    }


    #[test]
    fn mp3_parser_skips_id3v2_resyncs_and_handles_mpeg2_mono() {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"ID3");
        bytes.extend_from_slice(&[3, 0, 0]);
        bytes.extend_from_slice(&[0, 0, 0, 20]);
        bytes.extend_from_slice(&[0u8; 20]);
        bytes.extend_from_slice(&[0xAA, 0xBB, 0xCC]); // junk before first sync
        for _ in 0..90 {
            // 0xFF F2 80 C0: MPEG2 Layer III, 64 kbps, 22.05 kHz, mono; 208 bytes.
            let mut frame = vec![0u8; 208];
            frame[..4].copy_from_slice(&[0xFF, 0xF2, 0x80, 0xC0]);
            bytes.extend_from_slice(&frame);
        }

        let path = temp_file("mpeg2_mono.mp3");
        std::fs::write(&path, &bytes).unwrap();
        let anchors = build_seek_index(&path);
        assert_eq!(anchors.len(), 3);
        assert_eq!(anchors[0].frame, 0);
        assert_eq!(anchors[0].byte_offset, 33);
        assert_eq!(anchors[1].frame, 39 * 576);
        assert_eq!(anchors[1].byte_offset, 33 + 39 * 208);
        assert_eq!(anchors[2].frame, 78 * 576);
        assert_eq!(anchors[2].byte_offset, 33 + 78 * 208);
        let _ = std::fs::remove_file(&path);
    }


    fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + body.len());
        out.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }


    #[test]
    fn m4a_parser_handles_mdhd_v1_uniform_stsz_co64_and_stsc_transition() {
        let mut hdlr = vec![0u8; 12];
        hdlr[8..12].copy_from_slice(b"soun");

        let mut mdhd = vec![0u8; 36];
        mdhd[0] = 1; // version 1: 64-bit duration
        mdhd[20..24].copy_from_slice(&1000u32.to_be_bytes());
        mdhd[24..32].copy_from_slice(&2000u64.to_be_bytes());

        let mut stsd = vec![0u8; 44];
        stsd[32..34].copy_from_slice(&2u16.to_be_bytes());
        stsd[34..36].copy_from_slice(&16u16.to_be_bytes());
        stsd[40..44].copy_from_slice(&(1000u32 << 16).to_be_bytes());

        let mut stts = vec![0u8; 8];
        stts[4..8].copy_from_slice(&2u32.to_be_bytes());
        for (count, delta) in [(2u32, 500u32), (2, 500)] {
            stts.extend_from_slice(&count.to_be_bytes());
            stts.extend_from_slice(&delta.to_be_bytes());
        }

        let mut stsc = vec![0u8; 8];
        stsc[4..8].copy_from_slice(&2u32.to_be_bytes());
        for (first_chunk, samples_per_chunk, desc_idx) in
            [(1u32, 1u32, 1u32), (2, 2, 1)]
        {
            stsc.extend_from_slice(&first_chunk.to_be_bytes());
            stsc.extend_from_slice(&samples_per_chunk.to_be_bytes());
            stsc.extend_from_slice(&desc_idx.to_be_bytes());
        }

        let mut stsz = vec![0u8; 12];
        stsz[4..8].copy_from_slice(&4u32.to_be_bytes()); // uniform sample size
        stsz[8..12].copy_from_slice(&4u32.to_be_bytes());

        let mut co64 = vec![0u8; 8];
        co64[4..8].copy_from_slice(&3u32.to_be_bytes());
        for offset in [100u64, 200, 300] {
            co64.extend_from_slice(&offset.to_be_bytes());
        }

        let mut stbl_body = Vec::new();
        for child in [
            mp4_box(b"stsd", &stsd),
            mp4_box(b"stts", &stts),
            mp4_box(b"stsc", &stsc),
            mp4_box(b"stsz", &stsz),
            mp4_box(b"co64", &co64),
        ] {
            stbl_body.extend_from_slice(&child);
        }
        let stbl = mp4_box(b"stbl", &stbl_body);
        let minf = mp4_box(b"minf", &stbl);
        let mut mdia_body = Vec::new();
        mdia_body.extend_from_slice(&mp4_box(b"hdlr", &hdlr));
        mdia_body.extend_from_slice(&mp4_box(b"mdhd", &mdhd));
        mdia_body.extend_from_slice(&minf);
        let mdia = mp4_box(b"mdia", &mdia_body);
        let trak = mp4_box(b"trak", &mdia);
        let moov = mp4_box(b"moov", &trak);

        let path = temp_file("synthetic.m4a");
        std::fs::write(&path, &moov).unwrap();
        assert_eq!(
            build_seek_index(&path),
            vec![
                SeekAnchor {
                    frame: 0,
                    byte_offset: 100,
                },
                SeekAnchor {
                    frame: 1000,
                    byte_offset: 204,
                },
            ]
        );
        let _ = std::fs::remove_file(&path);
    }
