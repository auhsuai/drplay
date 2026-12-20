use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::types::{
    FileDownloadRequest, MAX_SEGMENT_CONNECTIONS, MIN_SEGMENT_BYTES,
    MIN_SEGMENT_PERSIST_BYTES, SIDECAR_PERSIST_BYTES,
};

// ---------------------------------------------------------------------------
// Resume bookkeeping
// ---------------------------------------------------------------------------

/// What a response status means for the `.part` file on disk.
///
/// The 200 case is the trap: a server that ignores `Range` answers 200 with
/// the *whole* file, so appending that body to a partial file corrupts it.
/// A 200 after a ranged request therefore always restarts from zero.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeAction {
    /// Append the body at `offset`.
    Append,
    /// Delete the `.part` file and start from zero.
    Restart,
    /// The part is already complete: verify it, then publish.
    VerifyAndPublish,
}

/// Pure resume decision, so the status table is testable without a network.
///
/// `offset` is the current `.part` length; `content_range_start` is the
/// start of the `Content-Range` header on a 206 (if any); `total` is the
/// known full size (if any).
pub fn decide_resume(
    status: u16,
    offset: u64,
    content_range_start: Option<u64>,
    total: Option<u64>,
) -> ResumeAction {
    match status {
        206 => {
            // A 206 that starts anywhere other than our offset is a different
            // byte range than the one we asked for: never append it.
            if content_range_start == Some(offset) {
                ResumeAction::Append
            } else {
                ResumeAction::Restart
            }
        }
        200 => {
            if offset == 0 {
                ResumeAction::Append
            } else {
                ResumeAction::Restart
            }
        }
        416 => {
            // Range not satisfiable: only a complete part can be salvaged.
            if offset > 0 && total == Some(offset) {
                ResumeAction::VerifyAndPublish
            } else {
                ResumeAction::Restart
            }
        }
        _ => ResumeAction::Restart,
    }
}

/// Parse a `Retry-After` header value (numeric seconds only; HTTP-dates are
/// ignored rather than misread).
pub fn parse_retry_after_secs(value: &str) -> Option<u64> {
    value.trim().parse().ok()
}

/// Exponential backoff with jitter, capped at 32 s: `min(1000 * 2^attempt,
/// 32000) + [0, 1000) ms` from the wall clock (no extra RNG dependency).
/// A server-sent `Retry-After` wins over the computed delay.
pub fn backoff_delay_ms(attempt: u32, retry_after_secs: Option<u64>) -> u64 {
    if let Some(secs) = retry_after_secs {
        return secs.saturating_mul(1000).min(32_000);
    }
    let base = 1000u64.saturating_mul(1u64 << attempt.min(15));
    let jitter = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64 % 1000)
        .unwrap_or(0);
    base.min(32_000).saturating_add(jitter)
}

/// Sidecar written next to the `.part` file (`<dest>.part.json`) so a resume
/// survives an app restart. `downloaded` is the last flushed checkpoint, not
/// necessarily the whole part: after a kill the `.part` can be longer (those
/// bytes were never recorded and are re-fetched), so the next run trims the
/// part back to this length. The ETag / Last-Modified pair is the *only*
/// validator sent back as `If-Range` (one validator, never both).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct PartSidecar {
    pub(super) file_id: String,
    pub(super) total: Option<u64>,
    pub(super) etag: Option<String>,
    pub(super) last_modified: Option<String>,
    pub(super) downloaded: u64,
}

pub(crate) fn part_path_for(dest: &Path) -> PathBuf {
    let mut s = dest.as_os_str().to_owned();
    s.push(".part");
    PathBuf::from(s)
}

pub(super) fn sidecar_path_for(part: &Path) -> PathBuf {
    let mut s = part.as_os_str().to_owned();
    s.push(".json");
    PathBuf::from(s)
}

pub(super) fn write_sidecar(path: &Path, sidecar: &PartSidecar) {
    if let Ok(json) = serde_json::to_string(sidecar) {
        let _ = std::fs::write(path, json);
    }
}

/// Reads a v1 sidecar. Production reads both versions through
/// [`read_sidecar_any`]; this stricter helper is what the v1 resume tests
/// assert against, so it stays test-only instead of claiming a production
/// caller it no longer has.
#[cfg(test)]
pub(super) fn read_sidecar(path: &Path) -> Option<PartSidecar> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

// ---------------------------------------------------------------------------
// Segmented resume bookkeeping (v2 sidecar)
// ---------------------------------------------------------------------------

/// The version tag that separates a v2 sidecar from the v1 shape. v1 has no
/// `version` field at all, so the tag is unambiguous.
pub(super) const PART_SIDECAR_VERSION_V2: u32 = 2;

/// Half-open byte interval `[start, end)`.
///
/// Every range in a v2 sidecar means "these bytes are on disk and were
/// flushed by the worker that owned them", which is exactly what makes them
/// safe to trust on the next run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct ByteRange {
    pub(super) start: u64,
    pub(super) end: u64,
}

impl ByteRange {
    fn len(self) -> u64 {
        self.end.saturating_sub(self.start)
    }
}

/// Resume record for the segmented engine.
///
/// Deliberately a different JSON shape (not a widened v1): the two engines
/// checkpoint different things — a prefix versus a set of intervals — and a
/// reader that mixed them up would either trust bytes it must re-fetch or
/// throw away bytes it could keep.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct PartSidecarV2 {
    pub(super) version: u32,
    pub(super) file_id: String,
    pub(super) total: u64,
    pub(super) etag: Option<String>,
    pub(super) last_modified: Option<String>,
    pub(super) ranges: Vec<ByteRange>,
}

pub(super) fn write_sidecar_v2(path: &Path, sidecar: &PartSidecarV2) {
    if let Ok(json) = serde_json::to_string(sidecar) {
        let _ = std::fs::write(path, json);
    }
}

/// Either sidecar version, as found on disk.
pub(super) enum StoredSidecar {
    V1(PartSidecar),
    V2(PartSidecarV2),
}

/// Reads whichever sidecar version is on disk. The `version` tag is checked
/// before the v1 parse: a v2 file has no `downloaded` field, so parsing it as
/// v1 would fail and the part would be discarded for the wrong reason.
pub(super) fn read_sidecar_any(path: &Path) -> Option<StoredSidecar> {
    let raw = std::fs::read_to_string(path).ok()?;
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
        if value.get("version").and_then(|v| v.as_u64()) == Some(PART_SIDECAR_VERSION_V2 as u64) {
            return serde_json::from_value::<PartSidecarV2>(value)
                .ok()
                .map(StoredSidecar::V2);
        }
    }
    serde_json::from_str::<PartSidecar>(&raw)
        .ok()
        .map(StoredSidecar::V1)
}

/// Sorts, drops empty intervals and merges overlapping *or adjacent* ones.
///
/// Adjacent ranges are merged on purpose: `[0, 4)` and `[4, 8)` are one
/// contiguous run of trusted bytes, and keeping them apart would make the
/// coverage check report a hole that is not there.
pub(super) fn merge_ranges(mut ranges: Vec<ByteRange>) -> Vec<ByteRange> {
    ranges.retain(|r| r.end > r.start);
    ranges.sort_by_key(|r| (r.start, r.end));
    let mut merged: Vec<ByteRange> = Vec::with_capacity(ranges.len());
    for range in ranges {
        match merged.last_mut() {
            Some(last) if range.start <= last.end => {
                if range.end > last.end {
                    last.end = range.end;
                }
            }
            _ => merged.push(range),
        }
    }
    merged
}

/// The complement of `ranges` inside `[0, total)`: exactly the bytes still
/// missing, in order, with no overlap between them.
pub(super) fn missing_ranges(total: u64, ranges: &[ByteRange]) -> Vec<ByteRange> {
    let mut missing = Vec::new();
    let mut cursor = 0u64;
    for range in merge_ranges(ranges.to_vec()) {
        let start = range.start.min(total);
        let end = range.end.min(total);
        if start > cursor {
            missing.push(ByteRange {
                start: cursor,
                end: start,
            });
        }
        cursor = cursor.max(end);
    }
    if cursor < total {
        missing.push(ByteRange {
            start: cursor,
            end: total,
        });
    }
    missing
}

/// End of the contiguous trusted run that starts at byte 0 (0 when the first
/// byte is not trusted). The single-stream engine appends at the part length,
/// so only this prefix can survive a migration to it.
pub(super) fn contiguous_prefix(ranges: &[ByteRange]) -> u64 {
    match merge_ranges(ranges.to_vec()).first() {
        Some(first) if first.start == 0 => first.end,
        _ => 0,
    }
}

/// `true` when the merged ranges are one interval covering `[0, total)`.
pub(super) fn covers_whole_file(total: u64, ranges: &[ByteRange]) -> bool {
    let merged = merge_ranges(ranges.to_vec());
    merged.len() == 1 && merged[0].start == 0 && merged[0].end == total
}

pub(super) fn covered_bytes(ranges: &[ByteRange]) -> u64 {
    merge_ranges(ranges.to_vec())
        .into_iter()
        .map(ByteRange::len)
        .sum()
}

/// Width of one planned segment: `max(MIN_SEGMENT_BYTES, ceil(remaining /
/// MAX_SEGMENT_CONNECTIONS))`. The ceiling keeps a fresh download at or below
/// one full wave; the floor keeps a resumed download from slicing the tail
/// into many tiny requests.
fn segment_width(remaining: u64) -> u64 {
    let wave = MAX_SEGMENT_CONNECTIONS as u64;
    let even = remaining.div_ceil(wave.max(1));
    even.max(MIN_SEGMENT_BYTES).max(1)
}

/// One contiguous piece of the file that a single worker owns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Segment {
    pub(super) start: u64,
    pub(super) end: u64,
}

/// Splits the missing bytes into worker segments. Together the segments cover
/// every missing byte exactly once and never touch a trusted interval.
pub(super) fn plan_segments(total: u64, flushed: &[ByteRange]) -> Vec<Segment> {
    let missing = missing_ranges(total, flushed);
    let remaining: u64 = missing.iter().map(|r| r.len()).sum();
    if remaining == 0 {
        return Vec::new();
    }
    let width = segment_width(remaining);
    let mut segments = Vec::new();
    for range in missing {
        let mut cursor = range.start;
        while cursor < range.end {
            let end = cursor.saturating_add(width).min(range.end);
            segments.push(Segment {
                start: cursor,
                end,
            });
            cursor = end;
        }
    }
    segments
}

/// How much new data a segment may write before it refreshes its own flushed
/// interval: `min(SIDECAR_PERSIST_BYTES, max(1 MiB, segment_len / 4))`.
pub(super) fn segment_persist_bytes(segment: Segment) -> u64 {
    let len = segment.end.saturating_sub(segment.start);
    let derived = (len / 4).max(MIN_SEGMENT_PERSIST_BYTES);
    SIDECAR_PERSIST_BYTES.min(derived).max(1)
}

/// `true` when a v2 range list is structurally trustworthy: every interval is
/// non-empty, inside the total, and no two overlap (merging must not change
/// the list, which also rejects unsorted input).
pub(super) fn ranges_are_sane(ranges: &[ByteRange], total: u64) -> bool {
    if ranges.iter().any(|r| r.start >= r.end || r.end > total) {
        return false;
    }
    merge_ranges(ranges.to_vec()).len() == ranges.len()
}

/// Clamps recorded ranges to the bytes the part can actually hold and merges
/// them. A range past the part length cannot be trusted: those bytes may
/// never have reached the disk.
pub(super) fn clamp_ranges(ranges: &[ByteRange], part_len: u64, total: u64) -> Vec<ByteRange> {
    let limit = part_len.min(total);
    let clamped: Vec<ByteRange> = ranges
        .iter()
        .map(|r| ByteRange {
            start: r.start.min(limit),
            end: r.end.min(limit),
        })
        .filter(|r| r.end > r.start)
        .collect();
    merge_ranges(clamped)
}

/// Which sidecar the resume state came from. Only the mode decision needs it:
/// a v2 total is authoritative even when the frontend could not fetch the
/// metadata, while a v1 total must not promote a run to the segmented engine
/// (a v1 checkpoint is a prefix and the single-stream path is what produced
/// it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SidecarOrigin {
    None,
    V1,
    V2,
}

/// Everything the two engines need from disk, read exactly once.
pub(super) struct ResumeState {
    /// Real length of the `.part` after any trim/truncate done while loading.
    pub(super) part_len: u64,
    pub(super) total: Option<u64>,
    /// Trusted, merged, non-overlapping intervals (empty on a fresh start).
    pub(super) ranges: Vec<ByteRange>,
    pub(super) etag: Option<String>,
    pub(super) last_modified: Option<String>,
    pub(super) origin: SidecarOrigin,
}

impl ResumeState {
    fn empty(total: Option<u64>) -> Self {
        Self {
            part_len: 0,
            total,
            ranges: Vec::new(),
            etag: None,
            last_modified: None,
            origin: SidecarOrigin::None,
        }
    }
}

/// Reads the resume state for `part`, repairing what it can and dropping what
/// it cannot trust.
///
/// A part whose sidecar is merely the *other version* is migrated, never
/// deleted — that is the whole point of keeping both formats. A part with no
/// sidecar, the wrong `file_id`, or ranges that cannot be repaired is deleted
/// together with its sidecar, exactly like the v1 rules always did: appending
/// to bytes that belong to something else would corrupt the file.
pub(super) async fn load_resume_state(
    part: &Path,
    sidecar_path: &Path,
    req: &FileDownloadRequest,
) -> ResumeState {
    let part_len = tokio::fs::metadata(part)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    if part_len == 0 {
        // Nothing on disk to trust. A sidecar left over from an already
        // published/removed part is simply overwritten by the next run.
        return ResumeState::empty(req.expected_size);
    }

    let Some(stored) = read_sidecar_any(sidecar_path) else {
        discard_part(part, sidecar_path).await;
        return ResumeState::empty(req.expected_size);
    };

    match stored {
        StoredSidecar::V1(sidecar) => {
            // The v1 validity rules are unchanged from the single-stream era.
            let total_ok = sidecar.total.is_none_or(|t| sidecar.downloaded <= t);
            let size_ok = req
                .expected_size
                .is_none_or(|e| sidecar.total.is_none_or(|t| t == e));
            let usable = sidecar.file_id == req.file_id
                && sidecar.downloaded > 0
                && sidecar.downloaded <= part_len
                && total_ok
                && size_ok;
            if !usable {
                discard_part(part, sidecar_path).await;
                return ResumeState::empty(req.expected_size);
            }
            // A part longer than the checkpoint is normal after a kill or a
            // lost flush: trim back to the checkpoint and re-fetch that tail.
            let trimmed = sidecar.downloaded == part_len
                || truncate_part_to(part, sidecar.downloaded).await;
            if !trimmed {
                discard_part(part, sidecar_path).await;
                return ResumeState::empty(req.expected_size);
            }
            ResumeState {
                part_len: sidecar.downloaded,
                total: sidecar.total.or(req.expected_size),
                ranges: vec![ByteRange {
                    start: 0,
                    end: sidecar.downloaded,
                }],
                etag: sidecar.etag,
                last_modified: sidecar.last_modified,
                origin: SidecarOrigin::V1,
            }
        }
        StoredSidecar::V2(sidecar) => {
            let size_ok = req.expected_size.is_none_or(|e| e == sidecar.total);
            if sidecar.file_id != req.file_id
                || !size_ok
                || !ranges_are_sane(&sidecar.ranges, sidecar.total)
            {
                discard_part(part, sidecar_path).await;
                return ResumeState::empty(req.expected_size);
            }
            // A part past the declared total is a leftover from a run that
            // never finished sizing it: cut it to the total so no worker can
            // write at an offset the plan does not know about.
            let mut len = part_len;
            if len > sidecar.total {
                if !truncate_part_to(part, sidecar.total).await {
                    discard_part(part, sidecar_path).await;
                    return ResumeState::empty(req.expected_size);
                }
                len = sidecar.total;
            }
            // A part shorter than the total is left alone: the segmented
            // engine extends it (`set_len`) before the first worker starts.
            ResumeState {
                part_len: len,
                total: Some(sidecar.total),
                ranges: clamp_ranges(&sidecar.ranges, len, sidecar.total),
                etag: sidecar.etag,
                last_modified: sidecar.last_modified,
                origin: SidecarOrigin::V2,
            }
        }
    }
}

/// Drops a part whose bytes cannot be trusted together with its sidecar.
pub(super) async fn discard_part(part: &Path, sidecar_path: &Path) {
    let _ = tokio::fs::remove_file(part).await;
    let _ = tokio::fs::remove_file(sidecar_path).await;
}


/// Cuts a `.part` file back to `len` bytes before a resume appends to it.
///
/// Used when the last recorded checkpoint is behind the part: the bytes past
/// the checkpoint were never persisted (a kill, or a flush that did not reach
/// the disk) and the final chunk may be half written, so they are re-fetched
/// instead of trusted. Returns `false` when the file cannot be opened for
/// writing or trimmed — appending over bytes that could not be removed would
/// splice unknown data into the middle of the file, so the caller then treats
/// the part as unusable and restarts from zero.
pub(super) async fn truncate_part_to(part: &Path, len: u64) -> bool {
    let Ok(file) = tokio::fs::OpenOptions::new().write(true).open(part).await else {
        return false;
    };
    file.set_len(len).await.is_ok()
}

/// Free bytes available on the volume holding `path`, or `None` when the
/// platform cannot answer (the caller then skips the pre-flight check
/// instead of blocking the download on an unknown).
pub fn free_space_available(path: &Path) -> Option<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide.push(0);
        let mut free: u64 = 0;
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut free,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            Some(free)
        } else {
            None
        }
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        let cpath = CString::new(path.as_os_str().as_encoded_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) };
        if rc == 0 {
            Some(stat.f_bavail * stat.f_frsize)
        } else {
            None
        }
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = path;
        None
    }
}
