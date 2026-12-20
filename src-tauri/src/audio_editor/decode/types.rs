use serde::{Deserialize, Serialize};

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
pub(super) struct ParsedContainer {
    pub(super) format: String,
    pub(super) sample_rate: Option<u32>,
    pub(super) channels: Option<u32>,
    pub(super) bit_depth: Option<u32>,
    pub(super) duration_frames: Option<u64>,
    pub(super) anchors: Vec<SeekAnchor>,
}
