//! Streaming FLAC encoder (flacenc, pure Rust Apache-2.0).

use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::Path;

use flacenc::bitsink::ByteSink;
use flacenc::component::{BitRepr, Frame, StreamInfo};
use flacenc::config;
use flacenc::error::Verify;
use flacenc::source::{Fill, FrameBuf};
use md5::{Digest, Md5};

use super::super::dither::{quantize_dithered, TpdfDither};
use crate::audio_editor::source::AeError;
use super::{io_err, ExportEncoder};

fn flac_config(level: u32) -> Result<flacenc::error::Verified<config::Encoder>, AeError> {
    let level = level.min(8);
    let mut cfg = config::Encoder::default();
    cfg.multithread = false;
    cfg.block_size = match level {
        0 | 1 => 1152,
        2 | 3 => 2048,
        4..=6 => 4096,
        _ => 8192,
    };
    cfg.subframe_coding.use_lpc = level >= 1;
    cfg.subframe_coding.qlpc.lpc_order = (6 + level as usize * 2).clamp(1, 24);
    cfg.into_verified()
        .map_err(|(_, err)| AeError::new("invalid_options", format!("flac config: {err}")))
}

pub(crate) struct FlacEncoder {
    writer: BufWriter<File>,
    config: flacenc::error::Verified<config::Encoder>,
    stream_info: StreamInfo,
    block_size: usize,
    channels: usize,
    bit_depth: u8,
    frame_number: usize,
    framebuf: FrameBuf,
    pending: Vec<i32>,
    pending_frames: usize,
    md5: Md5,
    dither: TpdfDither,
}

impl FlacEncoder {
    pub(crate) fn new(
        path: &Path,
        channels: u32,
        sample_rate: u32,
        bit_depth: u32,
        level: u32,
    ) -> Result<Self, AeError> {
        if !(1..=8).contains(&channels) || !(bit_depth == 16 || bit_depth == 24) {
            return Err(AeError::new(
                "invalid_options",
                format!("FLAC supports 1-8 channels and 16/24-bit, got {channels}ch/{bit_depth}bit"),
            ));
        }
        let config = flac_config(level)?;
        let block_size = config.block_size;
        let stream_info = StreamInfo::new(sample_rate as usize, channels as usize, bit_depth as usize)
            .map_err(|e| AeError::new("invalid_options", format!("flac stream info: {e}")))?;
        let framebuf = FrameBuf::with_size(channels as usize, block_size)
            .map_err(|e| AeError::new("invalid_options", format!("flac framebuf: {e}")))?;
        let file = File::create(path).map_err(|e| io_err("create flac", e))?;
        let mut writer = BufWriter::new(file);
        // Placeholder fLaC + STREAMINFO block (patched at finish).
        let mut header = Vec::with_capacity(42);
        header.extend_from_slice(b"fLaC");
        header.extend_from_slice(&[0x80, 0x00, 0x00, 34]);
        header.extend_from_slice(&[0u8; 34]);
        writer
            .write_all(&header)
            .map_err(|e| io_err("write flac header", e))?;
        Ok(Self {
            writer,
            config,
            stream_info,
            block_size,
            channels: channels as usize,
            bit_depth: bit_depth as u8,
            frame_number: 0,
            framebuf,
            pending: Vec::with_capacity(block_size * channels as usize),
            pending_frames: 0,
            md5: Md5::new(),
            dither: TpdfDither::new(0x464c_4143),
        })
    }

    fn encode_pending(&mut self) -> Result<(), AeError> {
        let frames = self.pending_frames;
        if frames == 0 {
            return Ok(());
        }
        self.framebuf
            .fill_interleaved(&self.pending)
            .map_err(|e| AeError::new("encode_failed", format!("flac fill: {e}")))?;
        let frame: Frame = flacenc::encode_fixed_size_frame(
            &self.config,
            &self.framebuf,
            self.frame_number,
            &self.stream_info,
        )
        .map_err(|e| AeError::new("encode_failed", format!("flac frame: {e}")))?;
        let mut sink = ByteSink::new();
        frame
            .write(&mut sink)
            .map_err(|e| AeError::new("encode_failed", format!("flac write frame: {e}")))?;
        self.writer
            .write_all(sink.as_slice())
            .map_err(|e| io_err("write flac frame", e))?;
        self.stream_info.update_frame_info(&frame);
        self.frame_number += 1;
        self.pending.clear();
        self.pending_frames = 0;
        Ok(())
    }
}

impl ExportEncoder for FlacEncoder {
    fn write_frames(
        &mut self,
        interleaved: &[f32],
        frames: usize,
    ) -> Result<(), AeError> {
        let bytes_per_sample = (self.bit_depth / 8) as usize;
        let channels = self.channels;
        for frame in 0..frames {
            for ch in 0..channels {
                let sample = interleaved[frame * channels + ch];
                let q = quantize_dithered(sample, self.bit_depth, &mut self.dither);
                let raw = q.to_le_bytes();
                self.md5.update(&raw[..bytes_per_sample]);
                self.pending.push(q);
            }
            self.pending_frames += 1;
            if self.pending_frames == self.block_size {
                self.encode_pending()?;
            }
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<(), AeError> {
        if self.pending_frames > 0 {
            self.encode_pending()?;
        }
        let digest = std::mem::replace(&mut self.md5, Md5::new()).finalize();
        let mut digest_bytes = [0u8; 16];
        digest_bytes.copy_from_slice(&digest);
        self.stream_info.set_md5_digest(&digest_bytes);
        // Fixed-block stream: the final short frame is allowed below the
        // nominal block size, but STREAMINFO must advertise the nominal size.
        self.stream_info
            .set_block_sizes(self.block_size, self.block_size)
            .map_err(|e| AeError::new("encode_failed", format!("flac block sizes: {e}")))?;
        let mut sink = ByteSink::new();
        self.stream_info
            .write(&mut sink)
            .map_err(|e| AeError::new("encode_failed", format!("flac streaminfo: {e}")))?;
        let info_bytes = sink.as_slice();
        if info_bytes.len() != 34 {
            return Err(AeError::new(
                "encode_failed",
                format!("flac streaminfo length {}", info_bytes.len()),
            ));
        }
        self.writer.flush().map_err(|e| io_err("flush flac", e))?;
        self.writer
            .seek(SeekFrom::Start(8))
            .map_err(|e| io_err("seek flac streaminfo", e))?;
        self.writer
            .write_all(info_bytes)
            .map_err(|e| io_err("patch flac streaminfo", e))?;
        self.writer
            .flush()
            .map_err(|e| io_err("flush flac end", e))?;
        Ok(())
    }
}
