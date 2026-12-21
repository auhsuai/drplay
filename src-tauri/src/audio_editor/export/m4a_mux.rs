//! Minimal streaming ISOBMFF/M4A muxer for AAC-LC access units.
//!
//! Box layout follows syom 0.10.3's MIT-licensed `m4a_write.rs` (audio-only
//! `ftyp` + `mdat` + `moov` with an `elst` priming edit list). It is adapted
//! here so the render pipeline can write access units incrementally instead of
//! retaining all compressed frames in memory.

use std::io::{Seek, SeekFrom, Write};

use super::super::source::AeError;

const OBJECT_TYPE_AAC: u8 = 0x40;
const STREAM_TYPE_AUDIO: u8 = 0x15;
pub(crate) const MAX_M4A_AUS: usize = 1 << 20;
const MAX_M4A_V0_BYTES: u64 = u32::MAX as u64;

fn be16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn be32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn be64(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn start_box(out: &mut Vec<u8>, typ: &[u8; 4]) -> usize {
    let at = out.len();
    be32(out, 0);
    out.extend_from_slice(typ);
    at
}

fn end_box(out: &mut [u8], at: usize) -> Result<(), AeError> {
    let size = out
        .len()
        .checked_sub(at)
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| AeError::new("m4a_mux", "box size overflow"))?;
    out[at..at + 4].copy_from_slice(&size.to_be_bytes());
    Ok(())
}

fn u32_field(v: u64, what: &str) -> Result<u32, AeError> {
    u32::try_from(v).map_err(|_| AeError::new("m4a_mux", format!("{what} exceeds u32")))
}

fn rate_16_16(sample_rate: u32) -> Result<u32, AeError> {
    u32::try_from(u64::from(sample_rate) << 16)
        .map_err(|_| AeError::new("m4a_mux", "sample rate exceeds 16.16"))
}

fn write_matrix(out: &mut Vec<u8>) {
    for v in [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000] {
        be32(out, v);
    }
}

fn write_mvhd(out: &mut Vec<u8>, timescale: u32, duration: u32) -> Result<(), AeError> {
    let b = start_box(out, b"mvhd");
    be32(out, 0);
    be32(out, 0);
    be32(out, 0);
    be32(out, timescale);
    be32(out, duration);
    be32(out, 0x0001_0000);
    be16(out, 0x0100);
    be16(out, 0);
    be64(out, 0);
    write_matrix(out);
    for _ in 0..6 {
        be32(out, 0);
    }
    be32(out, 2);
    end_box(out, b)
}

fn write_tkhd(out: &mut Vec<u8>, duration: u32) -> Result<(), AeError> {
    let b = start_box(out, b"tkhd");
    be32(out, 0x0000_0003);
    be32(out, 0);
    be32(out, 0);
    be32(out, 1);
    be32(out, 0);
    be32(out, duration);
    be64(out, 0);
    be16(out, 0);
    be16(out, 0);
    be16(out, 0x0100);
    be16(out, 0);
    write_matrix(out);
    be32(out, 0);
    be32(out, 0);
    end_box(out, b)
}

fn write_edts(out: &mut Vec<u8>, segment_duration: u32, media_time: u32) -> Result<(), AeError> {
    let edts = start_box(out, b"edts");
    let elst = start_box(out, b"elst");
    be32(out, 0);
    be32(out, 1);
    be32(out, segment_duration);
    be32(out, media_time);
    be16(out, 1);
    be16(out, 0);
    end_box(out, elst)?;
    end_box(out, edts)
}

fn write_mdhd(out: &mut Vec<u8>, sample_rate: u32, duration: u32) -> Result<(), AeError> {
    let b = start_box(out, b"mdhd");
    be32(out, 0);
    be32(out, 0);
    be32(out, 0);
    be32(out, sample_rate);
    be32(out, duration);
    be16(out, 0x55C4);
    be16(out, 0);
    end_box(out, b)
}

fn write_hdlr(out: &mut Vec<u8>) -> Result<(), AeError> {
    let b = start_box(out, b"hdlr");
    be32(out, 0);
    be32(out, 0);
    out.extend_from_slice(b"soun");
    be32(out, 0);
    be32(out, 0);
    be32(out, 0);
    out.push(0);
    end_box(out, b)
}

fn write_dinf(out: &mut Vec<u8>) -> Result<(), AeError> {
    let dinf = start_box(out, b"dinf");
    let dref = start_box(out, b"dref");
    be32(out, 0);
    be32(out, 1);
    let url = start_box(out, b"url ");
    be32(out, 1);
    end_box(out, url)?;
    end_box(out, dref)?;
    end_box(out, dinf)
}

fn write_stsd(
    out: &mut Vec<u8>,
    asc: &[u8],
    channels: u16,
    rate_fixed: u32,
    bitrate: u32,
) -> Result<(), AeError> {
    let stsd = start_box(out, b"stsd");
    be32(out, 0);
    be32(out, 1);
    let mp4a = start_box(out, b"mp4a");
    for _ in 0..6 {
        out.push(0);
    }
    be16(out, 1);
    be16(out, 0);
    be16(out, 0);
    be32(out, 0);
    be16(out, channels);
    be16(out, 16);
    be16(out, 0);
    be16(out, 0);
    be32(out, rate_fixed);
    write_esds(out, asc, bitrate)?;
    end_box(out, mp4a)?;
    end_box(out, stsd)
}

fn write_esds(out: &mut Vec<u8>, asc: &[u8], bitrate: u32) -> Result<(), AeError> {
    let esds = start_box(out, b"esds");
    be32(out, 0);
    // ES_Descriptor = ES_ID/flags + DecoderConfig + SLConfigDescriptor.
    let dc_len = 13 + 2 + asc.len();
    let es_len = 3 + 2 + dc_len + 3;
    let u8_desc = |v: usize, what: &str| -> Result<u8, AeError> {
        if v >= 128 {
            return Err(AeError::new("m4a_mux", format!("{what} needs multi-byte length")));
        }
        Ok(v as u8)
    };
    let dc_len = u8_desc(dc_len, "decoder config")?;
    let es_len = u8_desc(es_len, "ES descriptor")?;
    let asc_len = u8_desc(asc.len(), "ASC")?;
    out.push(0x03);
    out.push(es_len);
    be16(out, 1);
    out.push(0);
    out.push(0x04);
    out.push(dc_len);
    out.push(OBJECT_TYPE_AAC);
    out.push(STREAM_TYPE_AUDIO);
    out.push(0);
    out.push(0);
    out.push(0);
    be32(out, bitrate);
    be32(out, bitrate);
    out.push(0x05);
    out.push(asc_len);
    out.extend_from_slice(asc);
    out.push(0x06);
    out.push(1);
    out.push(2);
    end_box(out, esds)
}

fn write_stts(out: &mut Vec<u8>, n_frames: u32, frame_len: u32) -> Result<(), AeError> {
    let b = start_box(out, b"stts");
    be32(out, 0);
    be32(out, 1);
    be32(out, n_frames);
    be32(out, frame_len);
    end_box(out, b)
}

fn write_stsc(out: &mut Vec<u8>, n_frames: u32) -> Result<(), AeError> {
    let b = start_box(out, b"stsc");
    be32(out, 0);
    be32(out, 1);
    be32(out, 1);
    be32(out, n_frames);
    be32(out, 1);
    end_box(out, b)
}

fn write_stsz(out: &mut Vec<u8>, n_frames: u32, sizes: &[u32]) -> Result<(), AeError> {
    let b = start_box(out, b"stsz");
    be32(out, 0);
    be32(out, 0);
    be32(out, n_frames);
    for &n in sizes {
        be32(out, n);
    }
    end_box(out, b)
}

pub(crate) fn ftyp_bytes() -> Vec<u8> {
    let mut out = Vec::with_capacity(28);
    let ftyp = start_box(&mut out, b"ftyp");
    out.extend_from_slice(b"M4A ");
    be32(&mut out, 0);
    out.extend_from_slice(b"M4A mp42isom");
    end_box(&mut out, ftyp).expect("ftyp fits");
    out
}

pub(crate) fn preflight(media_offset: u32, payload_bytes: u64, n_aus: usize) -> Result<(), AeError> {
    if n_aus > MAX_M4A_AUS {
        return Err(AeError::new("m4a_mux", "access units exceed 2^20 index budget"));
    }
    let planned = u64::from(media_offset)
        .checked_add(payload_bytes)
        .and_then(|v| v.checked_add(n_aus as u64 * 4))
        .and_then(|v| v.checked_add(1024))
        .ok_or_else(|| AeError::new("m4a_mux", "file size overflow"))?;
    if planned > MAX_M4A_V0_BYTES {
        return Err(AeError::new("m4a_mux", "file exceeds 32-bit box ceiling"));
    }
    Ok(())
}

pub(crate) struct MoovPlan<'a> {
    pub asc: &'a [u8],
    pub channels: usize,
    pub sample_rate: u32,
    pub valid_samples: u64,
    pub priming: u64,
    pub frame_len: u32,
}

pub(crate) fn moov_bytes(
    plan: &MoovPlan<'_>,
    sizes: &[u32],
    media_offset: u32,
) -> Result<Vec<u8>, AeError> {
    if sizes.is_empty() {
        return Err(AeError::new("m4a_mux", "no access units"));
    }
    if plan.sample_rate == 0 {
        return Err(AeError::new("m4a_mux", "sample rate is 0"));
    }
    let n_frames = u32_field(sizes.len() as u64, "frame count")?;
    let coded = u64::from(n_frames)
        .checked_mul(u64::from(plan.frame_len))
        .ok_or_else(|| AeError::new("m4a_mux", "coded duration overflow"))?;
    let play_end = plan
        .priming
        .checked_add(plan.valid_samples)
        .ok_or_else(|| AeError::new("m4a_mux", "priming + valid overflow"))?;
    if play_end > coded {
        return Err(AeError::new("m4a_mux", "valid samples exceed coded duration after priming"));
    }
    let presentation = u32_field(plan.valid_samples, "presentation duration")?;
    let media_duration = u32_field(coded, "media duration")?;
    let media_time = u32_field(plan.priming, "priming")?;
    let payload_bytes: u64 = sizes.iter().map(|&n| u64::from(n)).sum();
    let bitrate = payload_bytes
        .checked_mul(8)
        .and_then(|b| b.checked_mul(u64::from(plan.sample_rate)))
        .and_then(|b| b.checked_div(coded))
        .and_then(|b| u32::try_from(b).ok())
        .unwrap_or(u32::MAX);
    let ch8 = u8::try_from(plan.channels)
        .map_err(|_| AeError::new("m4a_mux", "channel count exceeds u8"))?;
    let rate_fixed = rate_16_16(plan.sample_rate)?;
    let mut out = Vec::new();
    let moov = start_box(&mut out, b"moov");
    write_mvhd(&mut out, plan.sample_rate, presentation)?;
    let trak = start_box(&mut out, b"trak");
    write_tkhd(&mut out, presentation)?;
    write_edts(&mut out, presentation, media_time)?;
    let mdia = start_box(&mut out, b"mdia");
    write_mdhd(&mut out, plan.sample_rate, media_duration)?;
    write_hdlr(&mut out)?;
    let minf = start_box(&mut out, b"minf");
    let smhd = start_box(&mut out, b"smhd");
    be32(&mut out, 0);
    be16(&mut out, 0);
    be16(&mut out, 0);
    end_box(&mut out, smhd)?;
    write_dinf(&mut out)?;
    let stbl = start_box(&mut out, b"stbl");
    write_stsd(&mut out, plan.asc, u16::from(ch8), rate_fixed, bitrate)?;
    write_stts(&mut out, n_frames, plan.frame_len)?;
    write_stsc(&mut out, n_frames)?;
    write_stsz(&mut out, n_frames, sizes)?;
    let stco = start_box(&mut out, b"stco");
    be32(&mut out, 0);
    be32(&mut out, 1);
    be32(&mut out, media_offset);
    end_box(&mut out, stco)?;
    end_box(&mut out, stbl)?;
    end_box(&mut out, minf)?;
    end_box(&mut out, mdia)?;
    end_box(&mut out, trak)?;
    end_box(&mut out, moov)?;
    Ok(out)
}

/// Write ftyp + placeholder mdat header, returning the mdat size field offset.
pub(crate) fn write_ftyp_and_mdat_header<W: Write>(
    sink: &mut W,
) -> Result<(u32, u64), AeError> {
    let ftyp = ftyp_bytes();
    sink.write_all(&ftyp)
        .map_err(|e| AeError::new("io", format!("write m4a ftyp: {e}")))?;
    let mdat_at = ftyp.len() as u64;
    sink.write_all(&[0, 0, 0, 0, b'm', b'd', b'a', b't'])
        .map_err(|e| AeError::new("io", format!("write m4a mdat header: {e}")))?;
    let media_offset = u32_field(ftyp.len() as u64 + 8, "mdat offset")?;
    Ok((media_offset, mdat_at))
}

pub(crate) fn patch_mdat_size<W: Write + Seek>(
    sink: &mut W,
    mdat_at: u64,
    payload_bytes: u64,
) -> Result<u64, AeError> {
    let mdat_size = u32_field(payload_bytes + 8, "mdat size")?;
    sink.seek(SeekFrom::Start(mdat_at))
        .map_err(|e| AeError::new("io", format!("seek mdat: {e}")))?;
    sink.write_all(&mdat_size.to_be_bytes())
        .map_err(|e| AeError::new("io", format!("patch mdat size: {e}")))?;
    let end = mdat_at + u64::from(mdat_size);
    sink.seek(SeekFrom::Start(end))
        .map_err(|e| AeError::new("io", format!("seek mdat end: {e}")))?;
    Ok(end)
}
