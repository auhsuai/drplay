//! Streaming encoders for the four export formats. None of them retains the
//! full PCM output in memory: blocks are quantized/encoded and written as they
//! arrive from the render pipeline.

use super::super::source::AeError;

mod flac;
mod m4a;
mod mp3;
mod wav;
pub(crate) use flac::FlacEncoder;
pub(crate) use m4a::M4aEncoder;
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
