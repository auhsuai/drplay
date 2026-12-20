use super::types::ParsedContainer;
use crate::audio_editor::workspace_cache::WorkspaceFile;

mod m4a;
mod mp3;
mod wav_flac;

use m4a::parse_m4a;
#[cfg(test)]
pub(super) use mp3::parse_mp3;
use mp3::parse_mp3_file;
use wav_flac::{parse_flac, parse_wav};

pub(super) fn parse_container(source: &WorkspaceFile) -> Option<ParsedContainer> {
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
