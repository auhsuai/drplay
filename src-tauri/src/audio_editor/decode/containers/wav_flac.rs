use super::super::types::{ParsedContainer, SeekAnchor};
use super::{read_u16_le, read_u32_le, read_u64_be};
use crate::audio_editor::workspace_cache::WorkspaceFile;

pub(in crate::audio_editor::decode) fn parse_wav(
    source: &WorkspaceFile,
) -> Option<ParsedContainer> {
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

pub(in crate::audio_editor::decode) fn parse_flac(
    source: &WorkspaceFile,
) -> Option<ParsedContainer> {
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
