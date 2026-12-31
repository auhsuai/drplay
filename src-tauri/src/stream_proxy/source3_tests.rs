//! Offline tests for Video source 3 stream relay (plus `#[ignore]` live smoke).

use super::source3::{extract_vm_hls_url, normalize_ts_segment, unwrap_vm_segment};

const EMBED_A: &str = include_str!("../source3/tests/fixtures/vm_embed_show_a.html");
const EMBED_B: &str = include_str!("../source3/tests/fixtures/vm_embed_show_b.html");

const TS_LEN: usize = 188 * 4;

fn make_ts(len: usize, seed: u8) -> Vec<u8> {
    let mut out = vec![0u8; len];
    for (index, byte) in out.iter_mut().enumerate() {
        *byte = (seed as usize + index * 37 % 251) as u8;
    }
    for packet in out.chunks_mut(188) {
        packet[0] = 0x47;
    }
    out
}

fn make_png_wrapper(png_body_len: usize, pad_len: usize) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    // IHDR: length 13, type IHDR, data, crc
    out.extend_from_slice(&13u32.to_be_bytes());
    out.extend_from_slice(b"IHDR");
    out.extend_from_slice(&[0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    out.extend_from_slice(&[0, 0, 0, 0]);
    // one IDAT of requested body length
    out.extend_from_slice(&(png_body_len as u32).to_be_bytes());
    out.extend_from_slice(b"IDAT");
    out.resize(out.len() + png_body_len, 0xAA);
    out.extend_from_slice(&[0, 0, 0, 0]);
    // IEND
    out.extend_from_slice(&0u32.to_be_bytes());
    out.extend_from_slice(b"IEND");
    out.extend_from_slice(&[0xAE, 0x42, 0x60, 0x82]);
    out.resize(out.len() + pad_len, 0xFF);
    out
}

#[test]
fn extract_vm_hls_url_reads_base_and_hash_from_two_embed_fixtures() {
    let a = extract_vm_hls_url(EMBED_A).expect("embed A");
    assert_eq!(
        a,
        "https://embed-a.invalid/stream/id-a-00000000000000000000000000000000/master.m3u8"
    );
    let b = extract_vm_hls_url(EMBED_B).expect("embed B");
    assert_eq!(
        b,
        "https://embed-b.invalid/stream/id-b-00000000000000000000000000000000/master.m3u8"
    );
}

#[test]
fn extract_vm_hls_url_rejects_signed_mode_missing_or_unsafe() {
    let signed = r#"<script>
      const playerOptions = { enableSignedUrl: true, signedMasterUrl: "https://signed.invalid/video/master.m3u8?token=abc" };
      const baseUrl = "https://embed.invalid";
      const videoHash = "hash-12345678";
    </script>"#;
    assert_eq!(
        extract_vm_hls_url(signed).expect_err("signed mode unsupported"),
        "vm_signed_unsupported"
    );
    let signed_empty = r#"<script>
      const playerOptions = { enableSignedUrl: true, signedMasterUrl: "" };
      const baseUrl = "https://embed.invalid";
      const videoHash = "hash-12345678";
    </script>"#;
    assert!(extract_vm_hls_url(signed_empty).is_err());
    assert!(extract_vm_hls_url("<html>no player here</html>").is_err());
    let bad_hash = r#"<script>
      const playerOptions = { enableSignedUrl: false };
      const baseUrl = "https://embed.invalid";
      const videoHash = "../bad";
    </script>"#;
    assert!(extract_vm_hls_url(bad_hash).is_err());
}

#[test]
fn unwrap_vm_segment_handles_varying_png_lengths_padding_and_raw_ts() {
    for (png_body_len, pad_len) in [(125, 135), (317, 135), (502, 135), (100, 40)] {
        let ts = make_ts(TS_LEN, 9);
        let mut wrapped = make_png_wrapper(png_body_len, pad_len);
        let ts_start = wrapped.len();
        assert_ne!(ts_start, 452, "ensure offsets vary across samples");
        wrapped.extend_from_slice(&ts);
        let unwrapped = unwrap_vm_segment(&wrapped).expect("unwrap png wrapper");
        assert_eq!(unwrapped, ts, "ts_start={ts_start}");
        assert_eq!(unwrapped[0], 0x47);
    }
    let raw = make_ts(TS_LEN, 3);
    assert_eq!(unwrap_vm_segment(&raw).expect("raw ts passthrough"), raw);
}

const TS_MASK: u64 = (1u64 << 33) - 1;

fn encode_pes_ts(prefix: u8, ticks: u64) -> [u8; 5] {
    let ticks = ticks & TS_MASK;
    [
        (prefix << 4) | ((((ticks >> 30) & 0x07) as u8) << 1) | 0x01,
        ((ticks >> 22) & 0xFF) as u8,
        ((((ticks >> 15) & 0x7F) as u8) << 1) | 0x01,
        ((ticks >> 7) & 0xFF) as u8,
        (((ticks & 0x7F) as u8) << 1) | 0x01,
    ]
}

fn decode_pes_ts(field: &[u8]) -> u64 {
    (((field[0] & 0x0E) as u64) << 29)
        | ((field[1] as u64) << 22)
        | (((field[2] & 0xFE) as u64) << 14)
        | ((field[3] as u64) << 7)
        | ((field[4] as u64) >> 1)
}

fn decode_pcr(field: &[u8]) -> u64 {
    ((field[0] as u64) << 25)
        | ((field[1] as u64) << 17)
        | ((field[2] as u64) << 9)
        | ((field[3] as u64) << 1)
        | ((field[4] as u64) >> 7)
}

fn make_pes_packet(
    pid: u16,
    stream_id: u8,
    pts: u64,
    dts: Option<u64>,
    pcr: Option<u64>,
    cc: u8,
) -> [u8; 188] {
    let mut packet = [0u8; 188];
    packet[0] = 0x47;
    packet[1] = 0x40 | (((pid >> 8) as u8) & 0x1F);
    packet[2] = pid as u8;
    packet[3] = if pcr.is_some() {
        0x30 | (cc & 0x0F)
    } else {
        0x10 | (cc & 0x0F)
    };
    let payload_start = if let Some(pcr) = pcr {
        packet[4] = 7;
        packet[5] = 0x10;
        let base = pcr & TS_MASK;
        packet[6] = (base >> 25) as u8;
        packet[7] = (base >> 17) as u8;
        packet[8] = (base >> 9) as u8;
        packet[9] = (base >> 1) as u8;
        packet[10] = (((base & 1) as u8) << 7) | 0x7E;
        packet[11] = 0;
        12
    } else {
        4
    };
    let p = &mut packet[payload_start..];
    p[0..3].copy_from_slice(&[0, 0, 1]);
    p[3] = stream_id;
    p[6] = 0x80;
    p[7] = if dts.is_some() { 0xC0 } else { 0x80 };
    p[8] = if dts.is_some() { 10 } else { 5 };
    p[9..14].copy_from_slice(&encode_pes_ts(if dts.is_some() { 0x3 } else { 0x2 }, pts));
    if let Some(dts) = dts {
        p[14..19].copy_from_slice(&encode_pes_ts(0x1, dts));
    }
    for (i, byte) in p[19..].iter_mut().enumerate() {
        *byte = (i as u8).wrapping_mul(3).wrapping_add(0x5A);
    }
    packet
}

fn make_timestamped_ts(base_ticks: u64) -> Vec<u8> {
    let video = make_pes_packet(
        0x100,
        0xE0,
        base_ticks + 5_400,
        Some(base_ticks + 1_800),
        Some(base_ticks + 900),
        0,
    );
    let audio = make_pes_packet(0x101, 0xC0, base_ticks, None, None, 0);
    let audio2 = make_pes_packet(0x101, 0xC0, base_ticks + 1_920, None, None, 1);
    let mut out = Vec::new();
    for packet in [video, audio, audio2] {
        out.extend_from_slice(&packet);
    }
    out
}

fn extract_pes_and_pcr(bytes: &[u8]) -> (Vec<u64>, Vec<u64>) {
    let mut pes = Vec::new();
    let mut pcr = Vec::new();
    for packet in bytes.chunks_exact(188) {
        assert_eq!(packet[0], 0x47);
        let afc = (packet[3] >> 4) & 3;
        let mut payload_start = 4usize;
        if afc == 2 || afc == 3 {
            let af_len = packet[4] as usize;
            if af_len >= 1 && packet[5] & 0x10 != 0 {
                pcr.push(decode_pcr(&packet[6..12]));
            }
            payload_start = 5 + af_len;
        }
        if !(afc == 1 || afc == 3) || packet[1] & 0x40 == 0 {
            continue;
        }
        let payload = &packet[payload_start..];
        if payload.len() < 9 || payload[0..3] != [0, 0, 1] || payload[6] & 0xC0 != 0x80 {
            continue;
        }
        let flags = (payload[7] >> 6) & 3;
        if flags == 2 || flags == 3 {
            pes.push(decode_pes_ts(&payload[9..14]));
            if flags == 3 {
                pes.push(decode_pes_ts(&payload[14..19]));
            }
        }
    }
    (pes, pcr)
}

#[test]
fn normalize_ts_segment_maps_pes_pts_dts_and_pcr_and_preserves_other_bytes() {
    let raw = make_timestamped_ts(10 * 90_000);
    let nominal = 173 * 90_000 + 68_400;
    let patched = normalize_ts_segment(&raw, nominal).expect("valid ts segment");
    assert_eq!(patched.len(), raw.len());
    assert!(patched.chunks_exact(188).all(|p| p[0] == 0x47));

    let (pes, pcr) = extract_pes_and_pcr(&patched);
    assert_eq!(
        pes,
        vec![nominal + 5_400, nominal + 1_800, nominal, nominal + 1_920]
    );
    assert_eq!(pcr, vec![nominal + 900]);

    // Prefix/marker bits of PES timestamps survive the rewrite.
    assert_eq!(patched[12 + 9] & 0xF0, 0x30, "PTS prefix with DTS");
    assert_eq!(patched[12 + 14] & 0xF0, 0x10, "DTS prefix");
    assert_eq!(patched[12 + 9 + 4] & 0x01, 0x01, "PTS marker last byte");
    // Bytes outside the patched timestamp fields are untouched.
    assert_eq!(&patched[0..6], &raw[0..6]);
    assert_eq!(&patched[12..21], &raw[12..21]);
    // Packet 0 has PCR at 6..12 and PES PTS/DTS at 21..31 (payload starts at 12).
    assert_eq!(&patched[31..188], &raw[31..188]);
    // Packet 1 (audio, no adaptation) has PES PTS at 13..18.
    assert_eq!(&patched[188 + 18..188 + 188], &raw[188 + 18..188 + 188]);
    assert_eq!(&patched[188..188 + 13], &raw[188..188 + 13]);
}

#[test]
fn normalize_ts_segment_handles_33bit_wrap_and_preserves_audio_video_offset() {
    let mask = TS_MASK;
    let video_dts = mask - 4_999;
    let video_pts = mask - 2_999;
    let audio_pts = 2_000;
    let pcr_base = mask - 9_999;
    let video = make_pes_packet(0x100, 0xE0, video_pts, Some(video_dts), Some(pcr_base), 0);
    let audio = make_pes_packet(0x101, 0xC0, audio_pts, None, None, 0);
    let mut raw = Vec::new();
    raw.extend_from_slice(&video);
    raw.extend_from_slice(&audio);

    let nominal = 4_000_000u64;
    let patched = normalize_ts_segment(&raw, nominal).expect("wrapped segment");
    let (pes, pcr) = extract_pes_and_pcr(&patched);
    assert_eq!(pes, vec![nominal + 2_000, nominal, nominal + 7_000]);
    assert_eq!(pcr, vec![nominal - 5_000]);
    // Offsets inside the segment are preserved modulo 2^33.
    assert_eq!(
        pes[0].wrapping_sub(pes[1]) & mask,
        video_pts.wrapping_sub(video_dts) & mask
    );
    assert_eq!(
        pes[2].wrapping_sub(pes[1]) & mask,
        audio_pts.wrapping_sub(video_dts) & mask
    );

    // Output also wraps correctly when nominal_start sits near the 33-bit end.
    let wrap_nominal = mask - 999;
    let raw_small = make_timestamped_ts(1_000);
    let wrapped = normalize_ts_segment(&raw_small, wrap_nominal).expect("wrap output");
    let (pes_w, pcr_w) = extract_pes_and_pcr(&wrapped);
    assert_eq!(
        pes_w,
        vec![
            (wrap_nominal + 5_400) & mask,
            (wrap_nominal + 1_800) & mask,
            wrap_nominal,
            (wrap_nominal + 1_920) & mask,
        ]
    );
    assert_eq!(pcr_w, vec![(wrap_nominal + 900) & mask]);
}

#[test]
fn normalize_ts_segment_rejects_invalid_and_timestampless_segments() {
    let ts = make_timestamped_ts(90_000);
    assert_eq!(
        normalize_ts_segment(&[], 0).expect_err("empty"),
        "segment_ts_invalid"
    );
    assert_eq!(
        normalize_ts_segment(&ts[..ts.len() - 1], 0).expect_err("misaligned"),
        "segment_ts_invalid"
    );
    let mut broken = ts.clone();
    broken[188 * 2] = 0x00;
    assert_eq!(
        normalize_ts_segment(&broken, 0).expect_err("sync"),
        "segment_ts_invalid"
    );
    let mut no_ts = vec![0u8; 188 * 4];
    for packet in no_ts.chunks_exact_mut(188) {
        packet[0] = 0x47;
        packet[3] = 0x10;
    }
    assert_eq!(
        normalize_ts_segment(&no_ts, 0).expect_err("no ts"),
        "segment_ts_no_timestamps"
    );
}

#[test]
fn unwrap_vm_segment_rejects_png_only_naive_sync_and_short_or_misaligned_ts() {
    let png_only = make_png_wrapper(200, 135);
    assert!(unwrap_vm_segment(&png_only).is_err(), "PNG-only must fail");
    // PNG signature contains 0x47 ('G') at byte 3; a naive scan must not accept it.
    let mut header_only = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    header_only.extend_from_slice(&make_ts(TS_LEN, 1));
    assert!(unwrap_vm_segment(&header_only).is_err());
    // TS packets must be 188-byte aligned and long enough.
    let short = make_ts(188 * 2, 1);
    assert!(unwrap_vm_segment(&short).is_err());
    let mut misaligned = make_ts(TS_LEN, 1);
    misaligned.push(0x00);
    assert!(unwrap_vm_segment(&misaligned).is_err());
    let mut broken = make_ts(TS_LEN, 1);
    broken[188 * 2] = 0x00;
    assert!(unwrap_vm_segment(&broken).is_err());
    let mut no_sync = make_png_wrapper(200, 135);
    no_sync.extend_from_slice(&vec![0x11u8; TS_LEN]);
    assert!(unwrap_vm_segment(&no_sync).is_err());
    let mut huge_wrapper = make_png_wrapper(70_000, 135);
    huge_wrapper.extend_from_slice(&make_ts(TS_LEN, 1));
    assert_eq!(
        unwrap_vm_segment(&huge_wrapper).expect_err("oversize wrapper"),
        "segment_wrapper_too_large"
    );
}
