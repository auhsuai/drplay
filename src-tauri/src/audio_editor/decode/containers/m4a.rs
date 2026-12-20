use super::super::types::{ParsedContainer, SeekAnchor};
use crate::audio_editor::workspace_cache::{WorkspaceFile, WorkspaceReader};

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

pub(in crate::audio_editor::decode) fn parse_m4a(source: &WorkspaceFile) -> Option<ParsedContainer> {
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
