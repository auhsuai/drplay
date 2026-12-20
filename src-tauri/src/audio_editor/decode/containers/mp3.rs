#[cfg(test)]
use std::path::Path;

use super::super::types::{ParsedContainer, SeekAnchor};
use crate::audio_editor::workspace_cache::WorkspaceFile;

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
pub(in crate::audio_editor::decode) fn parse_mp3(path: &Path) -> Option<ParsedContainer> {
    let source = WorkspaceFile::from_path(path).ok()?;
    parse_mp3_file(&source)
}

pub(in crate::audio_editor::decode) fn parse_mp3_file(
    source: &WorkspaceFile,
) -> Option<ParsedContainer> {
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
