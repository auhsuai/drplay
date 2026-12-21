//! Streaming WAV encoder (16/24-bit PCM and 32-bit float).

use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::Path;

use super::super::dither::{quantize_dithered, TpdfDither};
use crate::audio_editor::source::AeError;
use super::{io_err, ExportEncoder};

pub(crate) struct WavEncoder {
    writer: BufWriter<File>,
    channels: u32,
    bit_depth: u32,
    frames: u64,
    data_bytes: u64,
    data_size_pos: u64,
    fact_samples_pos: Option<u64>,
    dither: TpdfDither,
}

impl WavEncoder {
    pub(crate) fn new(
        path: &Path,
        channels: u32,
        sample_rate: u32,
        bit_depth: u32,
    ) -> Result<Self, AeError> {
        let file = File::create(path).map_err(|e| io_err("create wav", e))?;
        let mut writer = BufWriter::new(file);
        let bytes_per_sample = bit_depth / 8;
        let block_align = channels * bytes_per_sample;
        let byte_rate = sample_rate * block_align;
        let mut header = Vec::with_capacity(80);
        header.extend_from_slice(b"RIFF");
        header.extend_from_slice(&0u32.to_le_bytes());
        header.extend_from_slice(b"WAVE");
        header.extend_from_slice(b"fmt ");
        let is_float = bit_depth == 32;
        let fmt_size: u32 = if is_float { 18 } else { 16 };
        header.extend_from_slice(&fmt_size.to_le_bytes());
        header.extend_from_slice(&(if is_float { 3u16 } else { 1u16 }).to_le_bytes());
        header.extend_from_slice(&(channels as u16).to_le_bytes());
        header.extend_from_slice(&sample_rate.to_le_bytes());
        header.extend_from_slice(&byte_rate.to_le_bytes());
        header.extend_from_slice(&(block_align as u16).to_le_bytes());
        header.extend_from_slice(&(bit_depth as u16).to_le_bytes());
        if is_float {
            header.extend_from_slice(&0u16.to_le_bytes());
        }
        let mut fact_samples_pos = None;
        if is_float {
            header.extend_from_slice(b"fact");
            header.extend_from_slice(&4u32.to_le_bytes());
            fact_samples_pos = Some(header.len() as u64);
            header.extend_from_slice(&0u32.to_le_bytes());
        }
        header.extend_from_slice(b"data");
        let data_size_pos = header.len() as u64;
        header.extend_from_slice(&0u32.to_le_bytes());
        writer
            .write_all(&header)
            .map_err(|e| io_err("write wav header", e))?;
        Ok(Self {
            writer,
            channels,
            bit_depth,
            frames: 0,
            data_bytes: 0,
            data_size_pos,
            fact_samples_pos,
            dither: TpdfDither::new(0x5741_5631),
        })
    }
}

impl ExportEncoder for WavEncoder {
    fn write_frames(
        &mut self,
        interleaved: &[f32],
        frames: usize,
    ) -> Result<(), AeError> {
        let samples = &interleaved[..frames * self.channels as usize];
        match self.bit_depth {
            32 => {
                let mut bytes = Vec::with_capacity(samples.len() * 4);
                for &sample in samples {
                    bytes.extend_from_slice(&sample.to_le_bytes());
                }
                self.writer
                    .write_all(&bytes)
                    .map_err(|e| io_err("write wav float data", e))?;
                self.data_bytes += bytes.len() as u64;
            }
            16 | 24 => {
                let bytes_per_sample = (self.bit_depth / 8) as usize;
                let mut bytes = Vec::with_capacity(samples.len() * bytes_per_sample);
                let bits = self.bit_depth as u8;
                for &sample in samples {
                    let q = quantize_dithered(sample, bits, &mut self.dither);
                    let raw = q.to_le_bytes();
                    bytes.extend_from_slice(&raw[..bytes_per_sample]);
                }
                self.writer
                    .write_all(&bytes)
                    .map_err(|e| io_err("write wav pcm data", e))?;
                self.data_bytes += bytes.len() as u64;
            }
            other => {
                return Err(AeError::new(
                    "invalid_options",
                    format!("unsupported WAV bit depth {other}"),
                ))
            }
        }
        self.frames += frames as u64;
        Ok(())
    }

    fn finish(&mut self) -> Result<(), AeError> {
        self.writer
            .flush()
            .map_err(|e| io_err("flush wav", e))?;
        let final_len = self
            .writer
            .seek(SeekFrom::End(0))
            .map_err(|e| io_err("wav end", e))?;
        let riff_size = u32::try_from(final_len.saturating_sub(8))
            .map_err(|_| AeError::new("encode_failed", "WAV exceeds 4 GiB"))?;
        let data_size = u32::try_from(self.data_bytes)
            .map_err(|_| AeError::new("encode_failed", "WAV data exceeds 4 GiB"))?;
        self.writer
            .seek(SeekFrom::Start(4))
            .map_err(|e| io_err("seek wav riff", e))?;
        self.writer
            .write_all(&riff_size.to_le_bytes())
            .map_err(|e| io_err("patch wav riff", e))?;
        if let Some(pos) = self.fact_samples_pos {
            let samples = u32::try_from(self.frames)
                .map_err(|_| AeError::new("encode_failed", "WAV fact count overflow"))?;
            self.writer
                .seek(SeekFrom::Start(pos))
                .map_err(|e| io_err("seek wav fact", e))?;
            self.writer
                .write_all(&samples.to_le_bytes())
                .map_err(|e| io_err("patch wav fact", e))?;
        }
        self.writer
            .seek(SeekFrom::Start(self.data_size_pos))
            .map_err(|e| io_err("seek wav data size", e))?;
        self.writer
            .write_all(&data_size.to_le_bytes())
            .map_err(|e| io_err("patch wav data size", e))?;
        self.writer
            .flush()
            .map_err(|e| io_err("flush wav end", e))?;
        Ok(())
    }
}
