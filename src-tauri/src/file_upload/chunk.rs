//! Chunk-size normalisation and the offset arithmetic a `308` answer drives.

use super::constants::{DEFAULT_CHUNK_SIZE, MAX_CHUNK_SIZE, MIN_CHUNK_SIZE};

/// Turn a requested chunk size into one the upload can actually use.
///
/// Google requires every chunk except the last to be a multiple of 256 KiB,
/// and rclone (whose defaults this module follows) requires a power of two. The
/// value comes from a Settings field, so it is normalised instead of rejected:
///
/// * `0` means "not configured" and yields [`DEFAULT_CHUNK_SIZE`];
/// * anything else is clamped into `[MIN_CHUNK_SIZE, MAX_CHUNK_SIZE]`, then
///   rounded **down** to the nearest power of two. Rounding down (never up)
///   guarantees the result can never exceed the RAM ceiling the user's choice
///   was clamped to.
pub fn normalize_chunk_size(requested: u64) -> u64 {
    if requested == 0 {
        return DEFAULT_CHUNK_SIZE;
    }
    let clamped = requested.clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
    // Largest power of two <= clamped. `clamped >= MIN_CHUNK_SIZE > 0`, so the
    // shift is always in range.
    let floor_power_of_two = 1u64 << (63 - clamped.leading_zeros());
    floor_power_of_two.max(MIN_CHUNK_SIZE)
}

/// How a `308`'s `next_offset` relates to the chunk that was just sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ChunkAdvance {
    /// The server wants a later byte than this attempt started at: seek there
    /// and carry on. It may be *before* the end of the chunk, which is exactly
    /// the case a naive implementation gets wrong.
    Forward,
    /// The server did not move at all: nothing was accepted.
    NoProgress,
    /// The server reported an offset it cannot legally be asking for (before
    /// the chunk start, or past the end of what was sent).
    Impossible,
}

/// `offset` is where the attempt started, `sent_through` is the exclusive end
/// of what it sent, and `next_offset` is the server's `Range` answer.
pub(crate) fn chunk_advance(offset: u64, sent_through: u64, next_offset: u64) -> ChunkAdvance {
    if next_offset == offset {
        ChunkAdvance::NoProgress
    } else if next_offset > offset && next_offset <= sent_through {
        ChunkAdvance::Forward
    } else {
        ChunkAdvance::Impossible
    }
}
