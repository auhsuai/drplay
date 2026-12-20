//! Symphonia-backed decoding for the audio editor.
//!
//! Every source gets a fast container seek index (WAV byte math, FLAC
//! SEEKTABLE, MP3 frame scan, M4A sample table) built once on open. Decoding
//! is requested in 1-second frame-aligned chunks: seek to the nearest packet
//! at/before the chunk start, decode forward and trim to the exact frame.

use std::path::Path;

use serde::{Deserialize, Serialize};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{Decoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{
    FormatOptions, FormatReader, SeekMode, SeekTo, Track,
};
use symphonia::core::io::{MediaSourceStream, MediaSourceStreamOptions};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::{Hint, ProbeResult};
use symphonia::core::units::Time;

use super::source::AeError;
use super::workspace_cache::{WorkspaceFile, WorkspaceReader};

pub const PEAK_BASE_FRAMES: u64 = 256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SeekAnchor {
    pub frame: u64,
    pub byte_offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceFormatInfo {
    pub format: String,
    pub channels: u32,
    pub sample_rate: u32,
    pub bit_depth: Option<u32>,
    pub duration_frames: u64,
    pub size_bytes: u64,
    pub md5: String,
    pub seek_anchors: u32,
}

#[derive(Debug, Clone)]
pub struct DecodedChunk {
    pub sample_rate: u32,
    pub channels: u32,
    pub start_frame: u64,
    pub frames: usize,
    pub data: Vec<Vec<f32>>,
    pub packets_decoded: u32,
}

impl DecodedChunk {
    pub fn bytes(&self) -> usize {
        self.data.iter().map(|c| c.len() * 4).sum()
    }
}

#[derive(Debug, Clone)]
struct ParsedContainer {
    format: String,
    sample_rate: Option<u32>,
    channels: Option<u32>,
    bit_depth: Option<u32>,
    duration_frames: Option<u64>,
    anchors: Vec<SeekAnchor>,
}

pub fn format_from_extension(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default()
}

fn build_hint_name(name: &str) -> Hint {
    let mut hint = Hint::new();
    if let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    hint
}

pub(crate) fn open_reader(path: &Path) -> Result<ProbeResult, AeError> {
    let source = WorkspaceFile::from_path(path)?;
    open_reader_from_workspace(&source)
}

fn open_reader_from_workspace(source: &WorkspaceFile) -> Result<ProbeResult, AeError> {
    let reader = source.open_reader()?;
    let mss = MediaSourceStream::new(Box::new(reader), MediaSourceStreamOptions::default());
    let hint = build_hint_name(source.name());
    let options = FormatOptions {
        prebuild_seek_index: true,
        seek_index_fill_rate: 1,
        enable_gapless: true,
    };
    symphonia::default::get_probe()
        .format(&hint, mss, &options, &MetadataOptions::default())
        .map_err(|e| AeError::new("probe_failed", format!("probe audio format: {e}")))
}

pub(crate) fn pick_track(reader: &dyn FormatReader) -> Result<Track, AeError> {
    let track = reader
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .cloned()
        .ok_or_else(|| AeError::new("no_track", "no decodable audio track"))?;
    Ok(track)
}

fn channel_count(track: &Track) -> u32 {
    track
        .codec_params
        .channels
        .map(|c| c.count() as u32)
        .unwrap_or(1)
}

pub(crate) fn make_decoder(track: &Track) -> Result<Box<dyn Decoder>, AeError> {
    symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| AeError::new("decoder_failed", format!("create decoder: {e}")))
}

pub fn open_source(
    path: &Path,
    size_bytes: u64,
    md5: &str,
) -> Result<SourceFormatInfo, AeError> {
    let source = WorkspaceFile::from_path(path)?;
    open_source_details_from_workspace(&source, size_bytes, md5).map(|(info, _)| info)
}

pub fn open_source_details(
    path: &Path,
    size_bytes: u64,
    md5: &str,
) -> Result<(SourceFormatInfo, Vec<SeekAnchor>), AeError> {
    let source = WorkspaceFile::from_path(path)?;
    open_source_details_from_workspace(&source, size_bytes, md5)
}

pub fn open_source_details_from_workspace(
    source: &WorkspaceFile,
    size_bytes: u64,
    md5: &str,
) -> Result<(SourceFormatInfo, Vec<SeekAnchor>), AeError> {
    let parsed = parse_container(source);
    let probe = open_reader_from_workspace(source)?;
    let track = pick_track(probe.format.as_ref())?;
    let format = if parsed.as_ref().map(|p| !p.format.is_empty()).unwrap_or(false) {
        parsed.as_ref().unwrap().format.clone()
    } else {
        normalize_format_name("", source)
    };
    let sample_rate = track
        .codec_params
        .sample_rate
        .or_else(|| parsed.as_ref().and_then(|p| p.sample_rate))
        .ok_or_else(|| AeError::new("metadata", "sample rate missing from source"))?;
    let channels = parsed
        .as_ref()
        .and_then(|p| p.channels)
        .filter(|c| *c > 0)
        .unwrap_or_else(|| channel_count(&track));
    let bit_depth = track
        .codec_params
        .bits_per_sample
        .or_else(|| parsed.as_ref().and_then(|p| p.bit_depth));
    let duration_frames = track
        .codec_params
        .n_frames
        .or_else(|| parsed.as_ref().and_then(|p| p.duration_frames))
        .unwrap_or(0);
    let mut anchors = parsed.map(|p| p.anchors).unwrap_or_default();
    // Symphonia reports n_frames for WAV/FLAC/M4A; when missing fall back to
    // the parser duration or the seek index tail.
    let duration_frames = if duration_frames > 0 {
        duration_frames
    } else {
        let parsed_duration = parse_container(source)
            .and_then(|p| p.duration_frames)
            .unwrap_or(0);
        let top_bucket_end = anchors
            .last()
            .map(|a| a.frame + u64::from(sample_rate))
            .unwrap_or(0);
        parsed_duration.max(top_bucket_end)
    };
    anchors.sort_by_key(|a| a.frame);
    anchors.dedup_by_key(|a| a.frame);
    let info = SourceFormatInfo {
        format,
        channels,
        sample_rate,
        bit_depth,
        duration_frames,
        size_bytes,
        md5: md5.to_string(),
        seek_anchors: anchors.len() as u32,
    };
    Ok((info, anchors))
}

fn normalize_format_name(short_name: &str, source: &WorkspaceFile) -> String {
    let lower = short_name.to_ascii_lowercase();
    if lower.contains("wav") || lower.contains("riff") {
        "wav".into()
    } else if lower.contains("flac") {
        "flac".into()
    } else if lower.contains("mp3") || lower.contains("mpeg") {
        "mp3".into()
    } else if lower.contains("mp4") || lower.contains("m4a") || lower.contains("isom") {
        "m4a".into()
    } else {
        let ext = source.extension();
        if ext.is_empty() {
            lower
        } else {
            ext
        }
    }
}

/// Build the explicit seek index for a source. Returns entries sorted by frame.
pub fn build_seek_index(path: &Path) -> Vec<SeekAnchor> {
    match WorkspaceFile::from_path(path) {
        Ok(source) => parse_container(&source)
            .map(|p| p.anchors)
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn parse_container(source: &WorkspaceFile) -> Option<ParsedContainer> {
    match source.extension().as_str() {
        "wav" | "wave" => parse_wav(source),
        "flac" => parse_flac(source),
        "mp3" => parse_mp3_file(source),
        "m4a" | "mp4" | "aac" => parse_m4a(source),
        _ => {
            // Sniff magic bytes as a fallback.
            let head = source
                .read_range(0, source.len().min(64) as usize)
                .ok()?;
            if head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WAVE") {
                parse_wav(source)
            } else if head.starts_with(b"fLaC") {
                parse_flac(source)
            } else if head.len() > 8 && &head[4..8] == b"ftyp" {
                parse_m4a(source)
            } else {
                None
            }
        }
    }
}

fn read_u16_le(b: &[u8], o: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(o..o + 2)?.try_into().ok()?))
}
fn read_u32_le(b: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(o..o + 4)?.try_into().ok()?))
}
fn read_u64_be(b: &[u8], o: usize) -> Option<u64> {
    Some(u64::from_be_bytes(b.get(o..o + 8)?.try_into().ok()?))
}

fn parse_wav(source: &WorkspaceFile) -> Option<ParsedContainer> {
    let mut file = source.open_reader().ok()?;
    let len = source.len();
    use std::io::{Read, Seek, SeekFrom};
    let mut header = vec![0u8; len.min(1024 * 1024) as usize];
    file.read_exact(&mut header).ok()?;
    if header.get(0..4) != Some(b"RIFF") || header.get(8..12) != Some(b"WAVE") {
        return None;
    }
    let mut pos = 12usize;
    let mut channels = None;
    let mut sample_rate = None;
    let mut bits = None;
    let mut block_align = None;
    let mut data_offset = None;
    let mut data_len = None;
    while pos + 8 <= header.len() {
        let id = &header[pos..pos + 4];
        let size = read_u32_le(&header, pos + 4)? as usize;
        let body = pos + 8;
        if id == b"fmt " {
            channels = read_u16_le(&header, body + 2).map(|v| v as u32);
            sample_rate = read_u32_le(&header, body + 4);
            block_align = read_u16_le(&header, body + 12).map(|v| v as u64);
            bits = read_u16_le(&header, body + 14).map(|v| v as u32);
        } else if id == b"data" {
            data_offset = Some(body as u64);
            data_len = Some(size as u64);
            break;
        }
        pos = body + size + (size & 1);
        let _ = file.seek(SeekFrom::Start(0));
    }
    let sr = sample_rate?;
    let ba = block_align.filter(|b| *b > 0)?;
    let duration = data_len? / ba;
    let second_frames = u64::from(sr);
    let mut anchors = Vec::new();
    let mut frame = 0u64;
    while frame < duration {
        let off = data_offset? + frame * ba;
        anchors.push(SeekAnchor {
            frame,
            byte_offset: off,
        });
        frame += second_frames;
    }
    Some(ParsedContainer {
        format: "wav".into(),
        sample_rate,
        channels,
        bit_depth: bits,
        duration_frames: Some(duration),
        anchors,
    })
}

fn parse_flac(source: &WorkspaceFile) -> Option<ParsedContainer> {
    let file = source.open_reader().ok()?;
    let len = source.len();
    use std::io::Read;
    let mut file = file;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic).ok()?;
    if &magic != b"fLaC" {
        return None;
    }
    let mut pos = 4u64;
    let mut sample_rate = None;
    let mut channels = None;
    let mut bit_depth = None;
    let mut total_samples = None;
    let mut anchors: Vec<SeekAnchor> = Vec::new();
    loop {
        let mut hdr = [0u8; 4];
        file.read_exact(&mut hdr).ok()?;
        pos += 4;
        let is_last = hdr[0] & 0x80 != 0;
        let block_type = hdr[0] & 0x7f;
        let block_len = ((hdr[1] as usize) << 16) | ((hdr[2] as usize) << 8) | hdr[3] as usize;
        let mut body = vec![0u8; block_len];
        file.read_exact(&mut body).ok()?;
        let _body_start = pos;
        pos += block_len as u64;
        if block_type == 0 && block_len >= 34 {
            // STREAMINFO: sample_rate 20 bits at byte 10, channels-1 3 bits, bps-1 5 bits
            let packed = read_u64_be(&body, 10)?;
            let sr = ((packed >> 44) & 0xFFFFF) as u32;
            let ch = (((packed >> 41) & 0x7) + 1) as u32;
            let bd = (((packed >> 36) & 0x1F) + 1) as u32;
            let total = packed & 0xFFFFFFFFF;
            sample_rate = Some(sr);
            channels = Some(ch);
            bit_depth = Some(bd);
            total_samples = Some(total);
        } else if block_type == 3 && block_len >= 18 {
            // SEEKTABLE: 18-byte entries (sample_number u64, stream_offset u64, frames u16)
            let mut off = 0;
            while off + 18 <= body.len() {
                let sample = read_u64_be(&body, off)?;
                let stream_offset = read_u64_be(&body, off + 8)?;
                if sample != u64::MAX {
                    anchors.push(SeekAnchor {
                        frame: sample,
                        byte_offset: stream_offset,
                    });
                }
                off += 18;
            }
        }
        if is_last {
            break;
        }
    }
    // If a seektable was absent, synthesise coarse anchors from bitrate guess
    // only when total samples are known; real seeking still uses symphonia.
    if anchors.is_empty() {
        if let (Some(sr), Some(total)) = (sample_rate, total_samples) {
            let audio_start = pos;
            let approx_bps = if len > audio_start {
                (len - audio_start) as f64 / (total as f64 / sr as f64).max(0.001)
            } else {
                0.0
            };
            if approx_bps > 0.0 {
                let mut frame = 0u64;
                while frame < total {
                    let byte_off = audio_start + ((frame as f64 / sr as f64) * approx_bps) as u64;
                    anchors.push(SeekAnchor {
                        frame,
                        byte_offset: byte_off.min(len.saturating_sub(1)),
                    });
                    frame += u64::from(sr);
                }
            }
        }
    }
    Some(ParsedContainer {
        format: "flac".into(),
        sample_rate,
        channels,
        bit_depth,
        duration_frames: total_samples,
        anchors,
    })
}

fn mp3_header(data: &[u8], off: usize) -> Option<(u32, u32, u32, u32, usize)> {
    // Returns (sample_rate, channels, samples_per_frame, bitrate_bps, frame_len)
    let b0 = *data.get(off)?;
    let b1 = *data.get(off + 1)?;
    let b2 = *data.get(off + 2)?;
    let b3 = *data.get(off + 3)?;
    if b0 != 0xFF || b1 & 0xE0 != 0xE0 {
        return None;
    }
    let version_bits = (b1 >> 3) & 0x03;
    let layer_bits = (b1 >> 1) & 0x03;
    if version_bits == 1 || layer_bits == 0 {
        return None;
    }
    let bitrate_idx = (b2 >> 4) & 0x0F;
    let sr_idx = (b2 >> 2) & 0x03;
    let padding = ((b2 >> 1) & 0x01) as u32;
    let channels = if (b3 >> 6) == 3 { 1 } else { 2 };
    const BITRATES_V1_L3: [u32; 16] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
    ];
    const BITRATES_V2_L3: [u32; 16] = [
        0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
    ];
    let mpeg1 = version_bits == 3;
    let bitrate_kbps = if mpeg1 {
        *BITRATES_V1_L3.get(bitrate_idx as usize)?
    } else {
        *BITRATES_V2_L3.get(bitrate_idx as usize)?
    };
    if bitrate_kbps == 0 {
        return None;
    }
    let base_sr = match sr_idx {
        0 => 44100,
        1 => 48000,
        2 => 32000,
        _ => return None,
    };
    let sample_rate = match version_bits {
        3 => base_sr,
        2 => base_sr / 2,
        0 => base_sr / 4,
        _ => return None,
    };
    let samples_per_frame = if mpeg1 { 1152 } else { 576 };
    let bitrate_bps = bitrate_kbps * 1000;
    let frame_len = ((samples_per_frame / 8) * bitrate_bps / sample_rate) as usize + padding as usize;
    if frame_len < 4 {
        return None;
    }
    Some((sample_rate, channels, samples_per_frame, bitrate_bps, frame_len))
}

#[cfg(test)]
fn parse_mp3(path: &Path) -> Option<ParsedContainer> {
    let source = WorkspaceFile::from_path(path).ok()?;
    parse_mp3_file(&source)
}

fn parse_mp3_file(source: &WorkspaceFile) -> Option<ParsedContainer> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = source.open_reader().ok()?;
    let len = source.len();
    // Skip ID3v2 if present.
    let mut pos = 0u64;
    let mut id3 = [0u8; 10];
    if file.read_exact(&mut id3).is_ok() && &id3[0..3] == b"ID3" {
        let size = ((id3[6] as u64 & 0x7F) << 21)
            | ((id3[7] as u64 & 0x7F) << 14)
            | ((id3[8] as u64 & 0x7F) << 7)
            | (id3[9] as u64 & 0x7F);
        pos = 10 + size + if id3[5] & 0x10 != 0 { 10 } else { 0 };
    }
    // Read incrementally to find the first valid frame.
    let mut sample_rate = None;
    let mut channels = None;
    let mut anchors: Vec<SeekAnchor> = Vec::new();
    let mut total_frames = 0u64;
    let mut next_anchor_frame = 0u64;
    let mut found_first = false;
    let mut buf = vec![0u8; 64 * 1024];
    let mut file_pos = pos;
    let mut available = 0usize;
    file.seek(SeekFrom::Start(pos)).ok()?;
    loop {
        let n = file.read(&mut buf[available..]).ok()?;
        if n == 0 {
            break;
        }
        available += n;
        let mut consumed = 0usize;
        while consumed + 4 <= available {
            if let Some((sr, ch, spf, _br, frame_len)) = mp3_header(&buf, consumed) {
                let abs_off = file_pos + consumed as u64;
                if !found_first {
                    // Skip Xing/Info frame as a headerless info frame: still a valid frame.
                    found_first = true;
                    sample_rate = Some(sr);
                    channels = Some(ch);
                }
                if sr != sample_rate.unwrap_or(sr) {
                    consumed += 1;
                    continue;
                }
                if total_frames >= next_anchor_frame {
                    anchors.push(SeekAnchor {
                        frame: total_frames,
                        byte_offset: abs_off,
                    });
                    next_anchor_frame = total_frames + u64::from(sr);
                }
                total_frames += u64::from(spf);
                consumed += frame_len;
            } else {
                consumed += 1;
            }
        }
        // Shift remaining bytes.
        if consumed > 0 {
            let remaining = available - consumed;
            buf.copy_within(consumed..available, 0);
            available = remaining;
            file_pos += consumed as u64;
        }
        if file_pos + available as u64 >= len {
            break;
        }
    }
    Some(ParsedContainer {
        format: "mp3".into(),
        sample_rate,
        channels,
        bit_depth: None,
        duration_frames: if total_frames > 0 {
            Some(total_frames)
        } else {
            None
        },
        anchors,
    })
}

#[derive(Debug, Clone, Copy)]
struct Mp4Box {
    kind: [u8; 4],
    body_start: u64,
    end: u64,
    body_len: u64,
}

fn read_at(file: &mut WorkspaceReader, offset: u64, len: usize) -> Option<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf).ok()?;
    Some(buf)
}

fn read_mp4_box(file: &mut WorkspaceReader, offset: u64, parent_end: u64) -> Option<Mp4Box> {
    if offset.checked_add(8)? > parent_end {
        return None;
    }
    let header = read_at(file, offset, 8)?;
    let size32 = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as u64;
    let kind = [header[4], header[5], header[6], header[7]];
    let (header_len, size) = if size32 == 1 {
        let ext = read_at(file, offset.checked_add(8)?, 8)?;
        (
            16u64,
            u64::from_be_bytes(ext.as_slice().try_into().ok()?),
        )
    } else if size32 == 0 {
        (8u64, parent_end.checked_sub(offset)?)
    } else {
        (8u64, size32)
    };
    if size < header_len || offset.checked_add(size)? > parent_end {
        return None;
    }
    Some(Mp4Box {
        kind,
        body_start: offset + header_len,
        end: offset + size,
        body_len: size - header_len,
    })
}

fn mp4_child_boxes(file: &mut WorkspaceReader, start: u64, end: u64) -> Vec<Mp4Box> {
    let mut out = Vec::new();
    let mut offset = start;
    while let Some(info) = read_mp4_box(file, offset, end) {
        out.push(info);
        if info.end <= offset {
            break;
        }
        offset = info.end;
    }
    out
}

enum Mp4SampleSizes {
    Uniform(u32, usize),
    Table(Vec<u32>),
}

impl Mp4SampleSizes {
    fn count(&self) -> usize {
        match self {
            Mp4SampleSizes::Uniform(_, count) => *count,
            Mp4SampleSizes::Table(table) => table.len(),
        }
    }

    fn get(&self, index: usize) -> Option<u32> {
        match self {
            Mp4SampleSizes::Uniform(size, count) => {
                if index < *count {
                    Some(*size)
                } else {
                    None
                }
            }
            Mp4SampleSizes::Table(table) => table.get(index).copied(),
        }
    }
}

fn parse_m4a(source: &WorkspaceFile) -> Option<ParsedContainer> {
    let mut file = source.open_reader().ok()?;
    let file_len = source.len();

    // Only box headers are read until the moov box is located; mdat payload
    // is never loaded into RAM.
    let mut offset = 0u64;
    let mut moov: Option<Mp4Box> = None;
    while let Some(info) = read_mp4_box(&mut file, offset, file_len) {
        if &info.kind == b"moov" {
            moov = Some(info);
            break;
        }
        if info.end <= offset {
            break;
        }
        offset = info.end;
    }
    let moov = moov?;
    let moov_children = mp4_child_boxes(&mut file, moov.body_start, moov.end);

    let mut stbl_range: Option<(u64, u64)> = None;
    let mut sample_rate = None;
    let mut channels = None;
    let mut bit_depth = None;
    let mut timescale = 0u32;
    let mut mdhd_duration_ts = 0u64;

    for trak in moov_children.iter().filter(|b| &b.kind == b"trak") {
        let trak_children = mp4_child_boxes(&mut file, trak.body_start, trak.end);
        let mut is_sound = false;
        let mut local_timescale = 0u32;
        let local_duration_ts = 0u64;
        let mut local_stbl: Option<(u64, u64)> = None;
        for mdia in trak_children.iter().filter(|b| &b.kind == b"mdia") {
            let mdia_children = mp4_child_boxes(&mut file, mdia.body_start, mdia.end);
            for child in &mdia_children {
                match &child.kind {
                    b"hdlr" => {
                        if child.body_len >= 12 {
                            if let Some(body) = read_at(&mut file, child.body_start, 12) {
                                if &body[8..12] == b"soun" {
                                    is_sound = true;
                                }
                            }
                        }
                    }
                    b"mdhd" => {
                        if let Some(body) = read_at(
                            &mut file,
                            child.body_start,
                            40.min(child.body_len as usize),
                        ) {
                            if body.first().copied()? == 1 && body.len() >= 32 {
                                local_timescale = u32::from_be_bytes(
                                    body[20..24].try_into().ok()?,
                                );
                                mdhd_duration_ts = u64::from_be_bytes(
                                    body[24..32].try_into().ok()?,
                                );
                            } else if body.len() >= 20 {
                                local_timescale = u32::from_be_bytes(
                                    body[12..16].try_into().ok()?,
                                );
                                mdhd_duration_ts = u64::from(
                                    u32::from_be_bytes(body[16..20].try_into().ok()?),
                                );
                            }
                        }
                    }
                    b"minf" => {
                        let minf_children =
                            mp4_child_boxes(&mut file, child.body_start, child.end);
                        for sub in &minf_children {
                            if &sub.kind == b"stbl" {
                                local_stbl = Some((sub.body_start, sub.end));
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        if is_sound {
            timescale = local_timescale;
            let _ = local_duration_ts;
            stbl_range = local_stbl;
            if let Some((sb, se)) = stbl_range {
                let stbl_children = mp4_child_boxes(&mut file, sb, se);
                for child in &stbl_children {
                    if &child.kind == b"stsd" {
                        if let Some(body) =
                            read_at(&mut file, child.body_start, 44.min(child.body_len as usize))
                        {
                            // stsd fullbox(4) + entry_count(4); audio sample
                            // entry starts at offset 8 within the body.
                            if body.len() >= 44 {
                                let entry = &body[8..];
                                channels = Some(u16::from_be_bytes(
                                    entry[24..26].try_into().ok()?,
                                ) as u32);
                                bit_depth = Some(u16::from_be_bytes(
                                    entry[26..28].try_into().ok()?,
                                ) as u32);
                                sample_rate = Some(
                                    u32::from_be_bytes(entry[32..36].try_into().ok()?) >> 16,
                                );
                            }
                        }
                    }
                }
            }
            break;
        }
    }
    let (stbl_start, stbl_end) = stbl_range?;
    let stbl_children = mp4_child_boxes(&mut file, stbl_start, stbl_end);
    let mut stts: Vec<(u32, u32)> = Vec::new();
    let mut stsc: Vec<(u32, u32, u32)> = Vec::new();
    let mut sample_sizes = Mp4SampleSizes::Table(Vec::new());
    let mut chunk_offsets: Vec<u64> = Vec::new();
    for child in &stbl_children {
        match &child.kind {
            b"stts" => {
                if let Some(body) = read_at(&mut file, child.body_start, child.body_len as usize) {
                    if body.len() >= 8 {
                        let n = u32::from_be_bytes(body[4..8].try_into().ok()?) as usize;
                        for i in 0..n {
                            let off = 8 + i * 8;
                            if off + 8 > body.len() {
                                break;
                            }
                            let count = u32::from_be_bytes(body[off..off + 4].try_into().ok()?);
                            let delta =
                                u32::from_be_bytes(body[off + 4..off + 8].try_into().ok()?);
                            stts.push((count, delta));
                        }
                    }
                }
            }
            b"stsc" => {
                if let Some(body) = read_at(&mut file, child.body_start, child.body_len as usize) {
                    if body.len() >= 8 {
                        let n = u32::from_be_bytes(body[4..8].try_into().ok()?) as usize;
                        for i in 0..n {
                            let off = 8 + i * 12;
                            if off + 12 > body.len() {
                                break;
                            }
                            let first_chunk =
                                u32::from_be_bytes(body[off..off + 4].try_into().ok()?);
                            let samples_per_chunk =
                                u32::from_be_bytes(body[off + 4..off + 8].try_into().ok()?);
                            let desc_idx =
                                u32::from_be_bytes(body[off + 8..off + 12].try_into().ok()?);
                            stsc.push((first_chunk, samples_per_chunk, desc_idx));
                        }
                    }
                }
            }
            b"stsz" => {
                let header = read_at(&mut file, child.body_start, 12.min(child.body_len as usize))?;
                if header.len() >= 12 {
                    let uniform = u32::from_be_bytes(header[4..8].try_into().ok()?);
                    let count = u32::from_be_bytes(header[8..12].try_into().ok()?) as usize;
                    if uniform > 0 {
                        sample_sizes = Mp4SampleSizes::Uniform(uniform, count);
                    } else {
                        let bytes_len = count.checked_mul(4)?;
                        let raw = read_at(&mut file, child.body_start + 12, bytes_len)?;
                        let mut table = Vec::with_capacity(count);
                        for i in 0..count {
                            table.push(u32::from_be_bytes(
                                raw[i * 4..i * 4 + 4].try_into().ok()?,
                            ));
                        }
                        sample_sizes = Mp4SampleSizes::Table(table);
                    }
                }
            }
            b"stco" => {
                if let Some(body) = read_at(&mut file, child.body_start, child.body_len as usize) {
                    if body.len() >= 8 {
                        let n = u32::from_be_bytes(body[4..8].try_into().ok()?) as usize;
                        for i in 0..n {
                            let off = 8 + i * 4;
                            if off + 4 > body.len() {
                                break;
                            }
                            chunk_offsets.push(u64::from(u32::from_be_bytes(
                                body[off..off + 4].try_into().ok()?,
                            )));
                        }
                    }
                }
            }
            b"co64" => {
                if let Some(body) = read_at(&mut file, child.body_start, child.body_len as usize) {
                    if body.len() >= 8 {
                        let n = u32::from_be_bytes(body[4..8].try_into().ok()?) as usize;
                        for i in 0..n {
                            let off = 8 + i * 8;
                            if off + 8 > body.len() {
                                break;
                            }
                            chunk_offsets.push(u64::from_be_bytes(
                                body[off..off + 8].try_into().ok()?,
                            ));
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let sr = sample_rate?;
    let total_samples = sample_sizes.count();
    let mut anchors: Vec<SeekAnchor> = Vec::new();
    let mut sample_index = 0usize;
    let mut next_anchor_frame = 0u64;
    let mut frame_cursor = 0u64;
    let mut tts_idx = 0usize;
    let mut tts_remaining = stts.first().map(|e| e.0).unwrap_or(0);
    let mut tts_delta = stts.first().map(|e| e.1).unwrap_or(1);
    let mut stsc_idx = 0usize;
    for (chunk_pos, chunk_offset) in chunk_offsets.iter().enumerate() {
        let chunk_idx = (chunk_pos + 1) as u32;
        while stsc_idx + 1 < stsc.len() && stsc[stsc_idx + 1].0 <= chunk_idx {
            stsc_idx += 1;
        }
        let samples_in_chunk = stsc.get(stsc_idx).map(|e| e.1).unwrap_or(0) as usize;
        let mut byte_off = *chunk_offset;
        for _ in 0..samples_in_chunk {
            let Some(sample_size) = sample_sizes.get(sample_index) else {
                break;
            };
            while tts_remaining == 0 && tts_idx + 1 < stts.len() {
                tts_idx += 1;
                tts_remaining = stts[tts_idx].0;
                tts_delta = stts[tts_idx].1;
            }
            if frame_cursor >= next_anchor_frame {
                anchors.push(SeekAnchor {
                    frame: frame_cursor,
                    byte_offset: byte_off,
                });
                next_anchor_frame = frame_cursor + u64::from(sr);
            }
            frame_cursor += u64::from(tts_delta);
            tts_remaining = tts_remaining.saturating_sub(1);
            byte_off += u64::from(sample_size);
            sample_index += 1;
        }
        if sample_index >= total_samples {
            break;
        }
    }
    let mdhd_frames = if timescale > 0 && mdhd_duration_ts > 0 {
        mdhd_duration_ts.saturating_mul(u64::from(sr)) / u64::from(timescale)
    } else {
        0
    };
    let duration_frames = mdhd_frames.max(frame_cursor).max(total_samples as u64);
    Some(ParsedContainer {
        format: "m4a".into(),
        sample_rate: Some(sr),
        channels,
        bit_depth,
        duration_frames: Some(duration_frames),
        anchors,
    })
}

fn time_base_to_frames(ts: u64, track: &Track, sample_rate: u32) -> u64 {
    match track.codec_params.time_base {
        Some(tb) if tb.numer > 0 && tb.denom > 0 => {
            ((ts as u128) * u128::from(tb.numer) * u128::from(sample_rate)
                / u128::from(tb.denom)) as u64
        }
        _ => ts,
    }
}

/// Decode frames `[start_frame, start_frame + frame_count)` of the source,
/// seeking to the nearest packet at/before `start_frame` first.
pub fn decode_range(
    path: &Path,
    start_frame: u64,
    frame_count: usize,
) -> Result<DecodedChunk, AeError> {
    let source = WorkspaceFile::from_path(path)?;
    decode_range_from_workspace(&source, start_frame, frame_count)
}

fn decode_range_from_workspace(
    source: &WorkspaceFile,
    start_frame: u64,
    frame_count: usize,
) -> Result<DecodedChunk, AeError> {
    let probe = open_reader_from_workspace(source)?;
    let mut format = probe.format;
    let track = pick_track(format.as_ref())?;
    let track_id = track.id;
    let sample_rate = track
        .codec_params
        .sample_rate
        .ok_or_else(|| AeError::new("metadata", "sample rate missing"))?;
    let channels = channel_count(&track);
    // Lossy codecs (AAC/MP3) need a few warm-up frames before the target so
    // MDCT overlap / bit reservoir reconstructs the first requested packet
    // correctly; skip forward by timestamp when copying, never decode from
    // frame 0.
    let lossy = matches!(
        source.extension().as_str(),
        "mp3" | "m4a" | "mp4" | "aac" | "ogg" | "opus"
    );
    let seek_target = if lossy {
        start_frame.saturating_sub(u64::from(sample_rate) / 10)
    } else {
        start_frame
    };
    // Use fractional seconds with sub-second precision for the seek target.
    let total_secs = seek_target / u64::from(sample_rate);
    let frac = (seek_target % u64::from(sample_rate)) as f64 / f64::from(sample_rate);
    let seek_time = Time::new(total_secs, frac.min(0.999_999_999));
    let start_cursor: u64;
    let seek_result = format.seek(
        SeekMode::Accurate,
        SeekTo::Time {
            time: seek_time,
            track_id: Some(track_id),
        },
    );
    match seek_result {
        Ok(seeked) => {
            let actual = time_base_to_frames(seeked.actual_ts, &track, sample_rate);
            if actual <= seek_target.saturating_add(u64::from(sample_rate)) {
                start_cursor = actual;
            } else {
                start_cursor = seek_target;
            }
        }
        Err(SymphoniaError::ResetRequired) => {
            // Re-probe after a container reset; fall back to decoding from start.
            let probe = open_reader_from_workspace(source)?;
            format = probe.format;
            start_cursor = 0;
        }
        Err(_) => {
            // Unseekable source: restart from frame 0 (bounded fallback).
            let probe = open_reader_from_workspace(source)?;
            format = probe.format;
            start_cursor = 0;
        }
    }
    let track = pick_track(format.as_ref())?;
    let mut decoder = make_decoder(&track)?;
    let mut out = vec![vec![0f32; frame_count]; channels as usize];
    let end_frame = start_frame.saturating_add(frame_count as u64);
    let mut cursor = start_cursor;
    let mut packets_decoded = 0u32;
    // SampleBuffer is created lazily from the first decoded buffer's spec.
    let mut buf_opt: Option<SampleBuffer<f32>> = None;

    loop {
        if cursor >= end_frame {
            break;
        }
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                break;
            }
            Err(e) => {
                log::warn!("[audio_editor] decode packet error: {e}");
                break;
            }
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(SymphoniaError::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder = make_decoder(&track)?;
                continue;
            }
            Err(e) => {
                log::warn!("[audio_editor] decode error: {e}");
                break;
            }
        };
        packets_decoded += 1;
        let n_frames = decoded.frames();
        if n_frames == 0 {
            continue;
        }
        let packet_start = cursor;
        let packet_end = packet_start + n_frames as u64;
        // The decoder already trims gapless delay/padding from the decoded
        // buffer when enable_gapless is on, so the packet's decoded frames
        // map directly onto the presentation timeline.
        let effective_start = packet_start;
        let effective_end = packet_end;
        if effective_end > start_frame && effective_start < end_frame {
            let spec = *decoded.spec();
            let buf = buf_opt.get_or_insert_with(|| {
                SampleBuffer::<f32>::new(decoded.capacity() as u64, spec)
            });
            if buf.capacity() < decoded.capacity() {
                *buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
            }
            buf.copy_interleaved_ref(decoded);
            let samples = buf.samples();
            let interleaved_channels = spec.channels.count();
            for f in 0..n_frames {
                let abs = effective_start + f as u64;
                if abs < start_frame || abs >= end_frame {
                    continue;
                }
                let out_idx = (abs - start_frame) as usize;
                for ch in 0..(channels as usize) {
                    let src_ch = ch.min(interleaved_channels.saturating_sub(1));
                    if let Some(v) = samples.get(f * interleaved_channels + src_ch) {
                        if let Some(dst) = out.get_mut(ch).and_then(|c| c.get_mut(out_idx)) {
                            *dst = *v;
                        }
                    }
                }
            }
        }
        cursor = packet_end;
    }
    Ok(DecodedChunk {
        sample_rate,
        channels,
        start_frame,
        frames: frame_count,
        data: out,
        packets_decoded,
    })
}

/// Decode one 1-second frame-aligned chunk of the source.
pub fn decode_one_second_chunk(
    path: &Path,
    chunk_index: u64,
    sample_rate: u32,
) -> Result<DecodedChunk, AeError> {
    let source = WorkspaceFile::from_path(path)?;
    decode_one_second_chunk_from_workspace(&source, chunk_index, sample_rate)
}

pub fn decode_one_second_chunk_from_workspace(
    source: &WorkspaceFile,
    chunk_index: u64,
    sample_rate: u32,
) -> Result<DecodedChunk, AeError> {
    let start = chunk_index.saturating_mul(u64::from(sample_rate));
    decode_range_from_workspace(source, start, sample_rate as usize)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay_ae_decode_{}_{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    pub fn write_wav(path: &Path, sample_rate: u32, channels: u16, seconds: f32, freq: f32) {
        let frames = (sample_rate as f32 * seconds) as u32;
        let bits = 16u16;
        let block_align = channels * bits / 8;
        let data_len = frames * u32::from(block_align);
        let mut f = std::fs::File::create(path).unwrap();
        f.write_all(b"RIFF").unwrap();
        f.write_all(&(36 + data_len).to_le_bytes()).unwrap();
        f.write_all(b"WAVE").unwrap();
        f.write_all(b"fmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap();
        f.write_all(&channels.to_le_bytes()).unwrap();
        f.write_all(&sample_rate.to_le_bytes()).unwrap();
        f.write_all(&(sample_rate * u32::from(block_align)).to_le_bytes()).unwrap();
        f.write_all(&block_align.to_le_bytes()).unwrap();
        f.write_all(&bits.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_len.to_le_bytes()).unwrap();
        for i in 0..frames {
            let t = i as f32 / sample_rate as f32;
            let v = (2.0 * std::f32::consts::PI * freq * t).sin() * 0.5;
            let s = (v * 32767.0) as i16;
            for c in 0..channels {
                let sample = if c == 0 { s } else { s / 2 };
                f.write_all(&sample.to_le_bytes()).unwrap();
            }
        }
    }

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
            include_bytes!("../fixtures/tone.flac"),
            "flac",
            true,
        );
        verify_real_fixture(
            "tone.mp3",
            include_bytes!("../fixtures/tone.mp3"),
            "mp3",
            false,
        );
        verify_real_fixture(
            "tone.m4a",
            include_bytes!("../fixtures/tone.m4a"),
            "m4a",
            false,
        );
        verify_real_fixture(
            "tone_tail.m4a",
            include_bytes!("../fixtures/tone_tail.m4a"),
            "m4a",
            false,
        );
    }

    #[test]
    fn container_dispatch_handles_aliases_and_magic_sniff_fallbacks() {
        let wav = include_bytes!("../fixtures/mismatch_source_44100_stereo.wav");
        let flac = include_bytes!("../fixtures/tone.flac");
        let m4a = include_bytes!("../fixtures/tone.m4a");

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
}
