//! Streaming encoders for the four export formats. None of them retains the
//! full PCM output in memory: blocks are quantized/encoded and written as they
//! arrive from the render pipeline.

use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::Path;

use mp3lame_encoder::{
    Builder as LameBuilder, Bitrate, DualPcm, FlushGap, MonoPcm, Quality as LameQuality,
    VbrMode,
};

use super::m4a_mux;
use super::AeError;

mod flac;
mod wav;
pub(crate) use flac::FlacEncoder;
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
// MP3 (LAME via mp3lame-encoder, LGPL-3.0)
// ---------------------------------------------------------------------------

fn lame_quality(q: u32) -> LameQuality {
    match q {
        0 => LameQuality::Best,
        1 => LameQuality::SecondBest,
        2 => LameQuality::NearBest,
        3 => LameQuality::VeryNice,
        4 => LameQuality::Nice,
        5 => LameQuality::Good,
        6 => LameQuality::Decent,
        7 => LameQuality::Ok,
        8 => LameQuality::SecondWorst,
        _ => LameQuality::Worst,
    }
}

fn lame_bitrate(kbps: u32) -> Result<Bitrate, AeError> {
    Ok(match kbps {
        8 => Bitrate::Kbps8,
        16 => Bitrate::Kbps16,
        24 => Bitrate::Kbps24,
        32 => Bitrate::Kbps32,
        40 => Bitrate::Kbps40,
        48 => Bitrate::Kbps48,
        64 => Bitrate::Kbps64,
        80 => Bitrate::Kbps80,
        96 => Bitrate::Kbps96,
        112 => Bitrate::Kbps112,
        128 => Bitrate::Kbps128,
        160 => Bitrate::Kbps160,
        192 => Bitrate::Kbps192,
        224 => Bitrate::Kbps224,
        256 => Bitrate::Kbps256,
        320 => Bitrate::Kbps320,
        other => {
            return Err(AeError::new(
                "invalid_options",
                format!("unsupported MP3 bitrate {other} kbps"),
            ))
        }
    })
}

pub(crate) struct Mp3Encoder {
    encoder: mp3lame_encoder::Encoder,
    writer: BufWriter<File>,
    channels: u32,
    left: Vec<f32>,
    right: Vec<f32>,
    out_buf: Vec<u8>,
}

impl Mp3Encoder {
    pub(crate) fn new(
        path: &Path,
        channels: u32,
        sample_rate: u32,
        mode: &str,
        quality: u32,
        bitrate_kbps: u32,
    ) -> Result<Self, AeError> {
        if !(1..=2).contains(&channels) {
            return Err(AeError::new(
                "invalid_options",
                format!("MP3 supports mono/stereo only, got {channels} channels"),
            ));
        }
        let builder = LameBuilder::new()
            .ok_or_else(|| AeError::new("encode_failed", "create LAME builder"))?
            .with_num_channels(channels as u8)
            .and_then(|b| b.with_sample_rate(sample_rate))
            .and_then(|b| b.with_to_write_vbr_tag(true))
            .map_err(|e| AeError::new("invalid_options", format!("lame option: {e}")))?;
        let bitrate_enum = lame_bitrate(bitrate_kbps)?;
        let builder = match mode {
            "preset" => match quality {
                0 => builder
                    .with_vbr_mode(VbrMode::Off)
                    .and_then(|b| b.with_brate(Bitrate::Kbps320)),
                1 => builder
                    .with_vbr_mode(VbrMode::Mtrh)
                    .and_then(|b| b.with_vbr_quality(LameQuality::Best)),
                2 => builder
                    .with_vbr_mode(VbrMode::Mtrh)
                    .and_then(|b| b.with_vbr_quality(LameQuality::NearBest)),
                _ => builder
                    .with_vbr_mode(VbrMode::Mtrh)
                    .and_then(|b| b.with_vbr_quality(LameQuality::Nice)),
            },
            "variable" => builder
                .with_vbr_mode(VbrMode::Mtrh)
                .and_then(|b| b.with_vbr_quality(lame_quality(quality.min(9)))),
            "average" => builder
                .with_vbr_mode(VbrMode::Abr)
                .and_then(|b| b.with_brate(bitrate_enum)),
            "constant" => builder
                .with_vbr_mode(VbrMode::Off)
                .and_then(|b| b.with_brate(bitrate_enum)),
            other => {
                return Err(AeError::new(
                    "invalid_options",
                    format!("unsupported MP3 bit rate mode {other}"),
                ))
            }
        };
        let encoder = builder
            .map_err(|e| AeError::new("invalid_options", format!("lame option: {e}")))?
            .with_quality(LameQuality::Good)
            .and_then(|b| b.build())
            .map_err(|e| AeError::new("encode_failed", format!("lame build: {e}")))?;
        let file = File::create(path).map_err(|e| io_err("create mp3", e))?;
        Ok(Self {
            encoder,
            writer: BufWriter::new(file),
            channels,
            left: Vec::new(),
            right: Vec::new(),
            out_buf: Vec::new(),
        })
    }
}

impl ExportEncoder for Mp3Encoder {
    fn write_frames(
        &mut self,
        interleaved: &[f32],
        frames: usize,
    ) -> Result<(), AeError> {
        self.left.clear();
        self.right.clear();
        if self.channels == 1 {
            self.left.extend_from_slice(&interleaved[..frames]);
        } else {
            for i in 0..frames {
                self.left.push(interleaved[i * 2]);
                self.right.push(interleaved[i * 2 + 1]);
            }
        }
        self.out_buf.clear();
        let needed = mp3lame_encoder::max_required_buffer_size(frames);
        if self.out_buf.capacity() < needed {
            self.out_buf.reserve(needed - self.out_buf.capacity());
        }
        let result = if self.channels == 1 {
            self.encoder
                .encode_to_vec(MonoPcm(&self.left), &mut self.out_buf)
        } else {
            self.encoder.encode_to_vec(
                DualPcm {
                    left: &self.left,
                    right: &self.right,
                },
                &mut self.out_buf,
            )
        };
        result.map_err(|e| AeError::new("encode_failed", format!("mp3 encode: {e}")))?;
        self.writer
            .write_all(&self.out_buf)
            .map_err(|e| io_err("write mp3", e))?;
        Ok(())
    }

    fn finish(&mut self) -> Result<(), AeError> {
        self.out_buf.clear();
        self.out_buf.reserve(8192);
        self.encoder
            .flush_to_vec::<FlushGap>(&mut self.out_buf)
            .map_err(|e| AeError::new("encode_failed", format!("mp3 flush: {e}")))?;
        self.writer
            .write_all(&self.out_buf)
            .map_err(|e| io_err("write mp3 flush", e))?;
        self.writer.flush().map_err(|e| io_err("flush mp3", e))?;
        let tag_size = self.encoder.lame_tag_size();
        if tag_size > 0 {
            let mut tag = Vec::with_capacity(tag_size);
            if self.encoder.lame_tag_encode_to_vec(&mut tag).is_some() {
                // LAME's InitVbrTag reserved the first frame as an all-zero
                // Xing/LAME placeholder; patch it in place (do not prepend a
                // second frame, and do not overwrite audio data).
                let tag_offset = self.encoder.id3v2_tag_size() as u64;
                self.writer
                    .seek(SeekFrom::Start(tag_offset))
                    .map_err(|e| io_err("seek mp3 tag", e))?;
                self.writer
                    .write_all(&tag)
                    .map_err(|e| io_err("write mp3 tag", e))?;
                self.writer
                    .seek(SeekFrom::End(0))
                    .map_err(|e| io_err("seek mp3 end", e))?;
            }
            self.writer
                .flush()
                .map_err(|e| io_err("flush mp3 tag", e))?;
        }
        Ok(())
    }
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
