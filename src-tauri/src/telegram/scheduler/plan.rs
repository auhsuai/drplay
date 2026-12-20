use std::fmt;

pub const KIB: u64 = 1024;
pub const MIB: u64 = 1024 * 1024;

/// `upload.getFile` non-precise offset/limit alignment (4 KiB).
pub const FILE_OFFSET_ALIGNMENT_BYTES: u64 = 4 * KIB;
/// `upload.getFile` requests must not straddle a 1 MiB chunk boundary and
/// `limit` must divide 1 MiB.
pub const FILE_CHUNK_BOUNDARY_BYTES: u64 = MIB;
/// Interactive playback stream part size (128 KiB).
pub const STREAM_PART_SIZE_BYTES: u64 = 128 * KIB;
/// Bulk download part size (512 KiB).
pub const BULK_PART_SIZE_BYTES: u64 = 512 * KIB;
/// Files >= 20 MiB use the large queue limit; smaller files use the small one.
pub const LARGE_FILE_THRESHOLD_BYTES: u64 = 20 * MIB;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChunkRequest {
    pub offset: u64,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanError {
    InvalidPartSize(u64),
    InvalidRange { start: u64, end_exclusive: u64 },
}

impl fmt::Display for PlanError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPartSize(size) => write!(f, "invalid Telegram part size: {size}"),
            Self::InvalidRange {
                start,
                end_exclusive,
            } => write!(f, "invalid byte range: {start}..{end_exclusive}"),
        }
    }
}

impl std::error::Error for PlanError {}

/// `upload.getFile` (non-precise) accepts a part size that is divisible by
/// 4 KiB and evenly divides 1 MiB (so powers of two from 4 KiB to 1 MiB).
pub fn validate_part_size(part_size: u64) -> Result<(), PlanError> {
    if part_size == 0
        || !part_size.is_multiple_of(FILE_OFFSET_ALIGNMENT_BYTES)
        || !FILE_CHUNK_BOUNDARY_BYTES.is_multiple_of(part_size)
    {
        return Err(PlanError::InvalidPartSize(part_size));
    }
    Ok(())
}

/// Checks all Telegram non-precise `upload.getFile` range rules:
/// offset and limit divisible by 4 KiB, limit divides 1 MiB, and the request
/// never straddles a 1 MiB chunk boundary.
pub fn is_valid_file_request(offset: u64, limit: u32) -> bool {
    let limit = limit as u64;
    limit > 0
        && offset.is_multiple_of(FILE_OFFSET_ALIGNMENT_BYTES)
        && limit.is_multiple_of(FILE_OFFSET_ALIGNMENT_BYTES)
        && FILE_CHUNK_BOUNDARY_BYTES.is_multiple_of(limit)
        && (offset % FILE_CHUNK_BOUNDARY_BYTES) + limit <= FILE_CHUNK_BOUNDARY_BYTES
}

/// Plans legal `upload.getFile` requests covering `[start, end_exclusive)`
/// clamped to `file_size`.
///
/// Chunks are aligned to the `part_size` grid (a multiple of 4 KiB that
/// divides 1 MiB), so every request satisfies the 4 KiB alignment rule and
/// never straddles a 1 MiB boundary. The first request may begin up to
/// `part_size - 1` bytes before `start`; the last request stays within one
/// 1 MiB boundary and may extend past `file_size`, which Telegram answers
/// with the available bytes. No request starts at or after the clamped end.
pub fn plan_chunk_requests(
    start: u64,
    end_exclusive: u64,
    part_size: u64,
    file_size: u64,
) -> Result<Vec<ChunkRequest>, PlanError> {
    validate_part_size(part_size)?;
    if end_exclusive < start {
        return Err(PlanError::InvalidRange {
            start,
            end_exclusive,
        });
    }
    let clamp_end = end_exclusive.min(file_size);
    if clamp_end <= start {
        return Ok(Vec::new());
    }
    let part_size_u32 = part_size as u32;
    let mut offset = start - (start % part_size);
    let mut plan = Vec::new();
    while offset < clamp_end {
        plan.push(ChunkRequest {
            offset,
            limit: part_size_u32,
        });
        match offset.checked_add(part_size) {
            Some(next) => offset = next,
            None => break,
        }
    }
    Ok(plan)
}
