//! Streaming MP3 encoder (LAME via mp3lame-encoder, LGPL-3.0).

use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::Path;

use mp3lame_encoder::{
    Builder as LameBuilder, Bitrate, DualPcm, FlushGap, MonoPcm, Quality as LameQuality,
    VbrMode,
};

use crate::audio_editor::source::AeError;
use super::{io_err, ExportEncoder};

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
