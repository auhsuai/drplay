//! Virtual byte-range mapping shared by the multi-part stream proxy and the
//! manifest copy/download paths. Pure arithmetic only.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ManifestPart {
    pub message_id: i32,
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PartSegment {
    pub message_id: i32,
    /// Offset inside the part (inclusive).
    pub offset: u64,
    /// Offset inside the part (exclusive).
    pub end: u64,
}

pub fn part_at(parts: &[ManifestPart], offset: u64) -> Option<(ManifestPart, u64)> {
    let mut cursor = 0u64;
    for &part in parts {
        let end = cursor.checked_add(part.size)?;
        if offset < end {
            return Some((part, cursor));
        }
        cursor = end;
    }
    None
}

/// Splits virtual byte range `[start, end)` into part-local ranges in
/// concatenation order.
pub fn map_range(parts: &[ManifestPart], start: u64, end: u64) -> Vec<PartSegment> {
    let mut segments = Vec::new();
    if end <= start {
        return segments;
    }
    let mut cursor = 0u64;
    for part in parts {
        let part_end = cursor.saturating_add(part.size);
        if part_end > start && cursor < end {
            let overlap_start = start.max(cursor);
            let overlap_end = end.min(part_end);
            if overlap_start < overlap_end {
                segments.push(PartSegment {
                    message_id: part.message_id,
                    offset: overlap_start - cursor,
                    end: overlap_end - cursor,
                });
            }
        }
        cursor = part_end;
        if cursor >= end {
            break;
        }
    }
    segments
}
