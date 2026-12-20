//! Symphonia-backed decoding for the audio editor.
//!
//! Every source gets a fast container seek index (WAV byte math, FLAC
//! SEEKTABLE, MP3 frame scan, M4A sample table) built once on open. Decoding
//! is requested in 1-second frame-aligned chunks: seek to the nearest packet
//! at/before the chunk start, decode forward and trim to the exact frame.

mod containers;
mod decode_range;
mod probe;
mod types;

pub use decode_range::{
    decode_one_second_chunk, decode_one_second_chunk_from_workspace, decode_range,
};
pub(crate) use probe::{make_decoder, open_reader, pick_track};
pub use probe::{
    build_seek_index, format_from_extension, open_source, open_source_details,
    open_source_details_from_workspace,
};
pub use types::{DecodedChunk, SeekAnchor, SourceFormatInfo, PEAK_BASE_FRAMES};

#[cfg(test)]
mod tests;
