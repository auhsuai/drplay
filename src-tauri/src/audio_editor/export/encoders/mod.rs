//! Streaming encoders for the four export formats. None of them retains the
//! full PCM output in memory: blocks are quantized/encoded and written as they
//! arrive from the render pipeline.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;

use super::m4a_mux;
use super::AeError;

mod flac;
mod mp3;
mod wav;
pub(crate) use flac::FlacEncoder;
pub(crate) use mp3::Mp3Encoder;
pub(crate) use wav::WavEncoder;

pub(crate) trait ExportEncoder {
    fn write_frames(&mut self, interleaved_clamped: &[f32], frames: usize)
        -> Result<(), AeError>;
    fn finish(&mut self) -> Result<(), AeError>;
}

fn io_err(context: &str, err: std::io::Error) -> AeError {
    AeError::new("encode_failed", format!("{context}: {err}"))
}

// ---------------------------------------------------------------------------
// M4A (syom AAC-LC, MIT + streaming ISOBMFF muxer)
// ---------------------------------------------------------------------------

pub(crate) struct M4aEncoder {
    writer: BufWriter<File>,
    encoder: syom::Encoder,
    channels: usize,
    sample_rate: u32,
    media_offset: u32,
    mdat_at: u64,
    sizes: Vec<u32>,
    payload_bytes: u64,
    planes: Vec<Vec<f32>>,
    fed_frames: u64,
}

impl M4aEncoder {
    pub(crate) fn new(
        path: &Path,
        channels: u32,
        sample_rate: u32,
        bitrate_kbps: u32,
    ) -> Result<Self, AeError> {
        let channel_count = channels as usize;
        let opts = syom::EncodeOptions::raw().with_bitrate_bps(bitrate_kbps * 1000);
        let encoder = syom::Encoder::new(sample_rate, channel_count, &opts)
            .map_err(|e| AeError::new("invalid_options", format!("AAC encoder: {e}")))?;
        let file = File::create(path).map_err(|e| io_err("create m4a", e))?;
        let mut writer = BufWriter::new(file);
        let (media_offset, mdat_at) = m4a_mux::write_ftyp_and_mdat_header(&mut writer)?;
        Ok(Self {
            writer,
            encoder,
            channels: channel_count,
            sample_rate,
            media_offset,
            mdat_at,
            sizes: Vec::new(),
            payload_bytes: 0,
            planes: vec![Vec::new(); channel_count],
            fed_frames: 0,
        })
    }
}

impl ExportEncoder for M4aEncoder {
    fn write_frames(
        &mut self,
        interleaved: &[f32],
        frames: usize,
    ) -> Result<(), AeError> {
        for plane in &mut self.planes {
            plane.clear();
        }
        for i in 0..frames {
            for ch in 0..self.channels {
                self.planes[ch].push(interleaved[i * self.channels + ch]);
            }
        }
        let planes_ref: Vec<&[f32]> = self.planes.iter().map(|p| p.as_slice()).collect();
        let writer = &mut self.writer;
        let sizes = &mut self.sizes;
        let payload_bytes = &mut self.payload_bytes;
        let media_offset = self.media_offset;
        let mut emit = |au: &[u8]| -> syom::Result<()> {
            let n = au.len() as u64;
            m4a_mux::preflight(media_offset, *payload_bytes + n, sizes.len() + 1)
                .map_err(|e| syom::AacError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, e.message)))?;
            writer
                .write_all(au)
                .map_err(syom::AacError::Io)?;
            sizes.push(n as u32);
            *payload_bytes += n;
            Ok(())
        };
        self.encoder
            .feed(&planes_ref, |frame| emit(frame.payload))
            .map_err(|e| AeError::new("encode_failed", format!("aac feed: {e}")))?;
        self.fed_frames += frames as u64;
        Ok(())
    }

    fn finish(&mut self) -> Result<(), AeError> {
        let writer = &mut self.writer;
        let sizes = &mut self.sizes;
        let payload_bytes = &mut self.payload_bytes;
        let media_offset = self.media_offset;
        let mut emit = |au: &[u8]| -> syom::Result<()> {
            let n = au.len() as u64;
            m4a_mux::preflight(media_offset, *payload_bytes + n, sizes.len() + 1)
                .map_err(|e| syom::AacError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, e.message)))?;
            writer
                .write_all(au)
                .map_err(syom::AacError::Io)?;
            sizes.push(n as u32);
            *payload_bytes += n;
            Ok(())
        };
        let info = self
            .encoder
            .finish(|frame| emit(frame.payload))
            .map_err(|e| AeError::new("encode_failed", format!("aac finish: {e}")))?;
        if info.samples != self.fed_frames || info.samples == 0 {
            return Err(AeError::new(
                "encode_failed",
                format!(
                    "aac sample count mismatch (fed {}, info {})",
                    self.fed_frames, info.samples
                ),
            ));
        }
        self.writer.flush().map_err(|e| io_err("flush m4a", e))?;
        m4a_mux::patch_mdat_size(&mut self.writer, self.mdat_at, self.payload_bytes)?;
        let asc = self.encoder.asc().to_vec();
        let plan = m4a_mux::MoovPlan {
            asc: &asc,
            channels: self.channels,
            sample_rate: self.sample_rate,
            valid_samples: info.samples,
            priming: info.priming,
            frame_len: 1024,
        };
        let moov = m4a_mux::moov_bytes(&plan, &self.sizes, self.media_offset)?;
        let file_size = u64::from(self.media_offset) + self.payload_bytes + moov.len() as u64;
        if file_size > u64::from(u32::MAX) {
            return Err(AeError::new("encode_failed", "M4A exceeds 4 GiB"));
        }
        self.writer
            .write_all(&moov)
            .map_err(|e| io_err("write m4a moov", e))?;
        self.writer
            .flush()
            .map_err(|e| io_err("flush m4a moov", e))?;
        Ok(())
    }
}
