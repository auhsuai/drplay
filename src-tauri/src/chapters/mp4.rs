//! MP4 chapter extraction: `moov` → `udta` → `chpl` (the "Nero" chapter list),
//! plus `trak` → `tref`/`chpl`-adjacent forms when present.
//!
//! ## Why the box walk here is different from Matroska's
//!
//! Matroska has a `SeekHead` and we exploit it. ISO-BMFF has no index of
//! indices: the only way to `moov` is to walk the top-level box chain, and the
//! only way to `chpl` is to walk down `moov`. So the strategy mirrors
//! `scanTailForMoov` in `src/utils/audioFormat/mp4.ts` (the frontend already
//! solves this for audio):
//!
//! 1. Read the head (`HEAD_PROBE_BYTES`). Walk top-level box headers. If `moov`
//!    fits inside the head, parse it — the faststart case, one read.
//! 2. Otherwise `mdat` came first: read the tail (`TAIL_PROBE_BYTES`) and scan
//!    it BYTE-WISE for a `moov` header, from the end backwards. Byte-wise, not
//!    aligned: box offsets are payload-determined and need not be aligned.
//!    Backwards, so the real trailing `moov` wins over a stale `moov` byte
//!    pattern inside `mdat`.
//! 3. Read the `moov` body (bounded) and walk its children for `udta`/`chpl`.
//!
//! ## What is NOT implemented, and why it is a typed error
//!
//! QuickTime chapters (`trak` → `tref` → `chap` pointing at a text track) store
//! each chapter as a SAMPLE IN `mdat`. Reading them requires the sample tables
//! (`stbl`/`stco`/`stsc`/`stsz`), the text track's codec, and a per-sample range
//! read — a demuxer, not a chapter reader. They are reported as
//! [`ChapterError::Mp4QuickTimeChapters`] instead of silently returning an
//! empty list, so the frontend can tell "this file has chapters we cannot read"
//! from "this file has no chapters".
//!
//! `chpl` itself is documented only by reverse engineering (Nero), and FFmpeg's
//! `mov_read_chpl` is the de-facto reference: version/flags, then a 4-byte
//! reserved field ONLY when version != 0, then a 1-byte chapter count, then
//! `{u64 start in 100 ns units, u8 title length, title bytes}` per chapter. The
//! parser below follows that exactly, including the version-0 layout where the
//! reserved field is absent (writing it unconditionally would misparse every
//! version-0 file, which is most of them).

use super::ebml::MAX_STRING_BYTES;
use super::range::RangeSource;
use super::{Chapter, ChapterError, ChapterTitle};

/// Bytes fetched for the first read: enough for `ftyp` + `moov` of a faststart
/// file. 64 KiB is ~10x a typical `moov` for a 24-minute episode (which is a
/// few kilobytes once `stbl` is small) while staying cheap for the common case
/// where `moov` is NOT in the head.
pub const HEAD_PROBE_BYTES: u64 = 64 * 1024;

/// Bytes fetched from the tail when `moov` follows `mdat`.
///
/// `scanTailForMoov` in `src/utils/audioFormat/mp4.ts` caps its probe at
/// 1 MiB (`TAIL_SCAN_MAX_BYTES`); this is the same number for the same reason:
/// a `moov` for a long film stays well under it, and a larger window only makes
/// a pathological tail (pure noise) cost more to scan.
pub const TAIL_PROBE_BYTES: u64 = 1_048_576;

/// Longest `moov` we are willing to hold in memory.
///
/// A `moov` for a feature film is single-digit megabytes; 32 MiB is ~5x the
/// observed worst case and still a bounded allocation. Past it we report
/// `OversizedValue` rather than trying to read a hostile 4 GiB box.
pub const MAX_MOOV_BYTES: u64 = 32 * 1024 * 1024;

/// Most chapters accepted from one `chpl`. `chpl` counts chapters in ONE byte,
/// so 255 is the format's own ceiling; the cap is here so the number is named
/// and a future format change cannot surprise the allocator.
pub const MAX_MP4_CHAPTERS: usize = 255;

/// Convert `chpl`'s 100-nanosecond units to seconds.
const CHPL_TICKS_PER_SECOND: f64 = 10_000_000.0;

/// A `chpl` start time is a `u64` count of 100 ns ticks; `10^7` ticks/s means
/// the representable span is ~58,000 years, so no overflow guard is needed.
#[derive(Debug)]
struct RawChapter {
    start: f64,
    title: String,
}

/// Result of the box search.
struct MoovLocation {
    /// Absolute offset of the `moov` box header.
    offset: u64,
}

/// Reads a big-endian `u32` at `at`.
fn read_u32(buf: &[u8], at: usize) -> Result<u32, ChapterError> {
    let bytes = buf.get(at..at + 4).ok_or_else(|| ChapterError::Malformed {
        detail: "u32 runs past the buffer".to_string(),
    })?;
    Ok(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// Reads a big-endian `u64` at `at`.
fn read_u64(buf: &[u8], at: usize) -> Result<u64, ChapterError> {
    let bytes = buf.get(at..at + 8).ok_or_else(|| ChapterError::Malformed {
        detail: "u64 runs past the buffer".to_string(),
    })?;
    let mut raw = [0u8; 8];
    raw.copy_from_slice(bytes);
    Ok(u64::from_be_bytes(raw))
}

/// One ISO-BMFF box header (ISO/IEC 14496-12 §4.2).
#[derive(Debug, Clone, Copy)]
struct BoxHeader {
    /// Four-character type, as a `u32`.
    kind: [u8; 4],
    /// Total size including the header, or `None` for "size 0 = to EOF".
    size: Option<u64>,
    /// Bytes the header itself occupies (8 or 16).
    header_len: usize,
}

impl BoxHeader {
    fn is(&self, name: &[u8; 4]) -> bool {
        &self.kind == name
    }
}

/// Parses a box header at `at` inside `buf`, bounded by `bound`.
///
/// Returns `None` when the header does not fit — the caller decides whether
/// that ends a walk or skips a probe offset (mirrors `readBoxHeader` in
/// `src/utils/audioFormat/mp4.ts`).
fn read_box_header(buf: &[u8], at: usize, bound: usize) -> Result<Option<BoxHeader>, ChapterError> {
    if at + 8 > bound {
        return Ok(None);
    }
    let size32 = read_u32(buf, at)?;
    let mut kind = [0u8; 4];
    kind.copy_from_slice(&buf[at + 4..at + 8]);
    match size32 {
        // ISO/IEC 14496-12 §4.2: size 0 means "extends to the end of the file",
        // size 1 means "a 64-bit size follows the type".
        0 => Ok(Some(BoxHeader {
            kind,
            size: None,
            header_len: 8,
        })),
        1 => {
            if at + 16 > bound {
                return Ok(None);
            }
            let size = read_u64(buf, at + 8)?;
            Ok(Some(BoxHeader {
                kind,
                size: Some(size),
                header_len: 16,
            }))
        }
        other => Ok(Some(BoxHeader {
            kind,
            size: Some(u64::from(other)),
            header_len: 8,
        })),
    }
}

const KIND_FTYP: [u8; 4] = *b"ftyp";
const KIND_MOOV: [u8; 4] = *b"moov";
const KIND_UDTA: [u8; 4] = *b"udta";
const KIND_CHPL: [u8; 4] = *b"chpl";
const KIND_TREF: [u8; 4] = *b"tref";
const KIND_CHAP: [u8; 4] = *b"chap";

/// True when the buffer starts with `ftyp`, so a caller can tell MP4 from MKV
/// without spending a second request.
pub fn looks_like_mp4(buf: &[u8]) -> bool {
    buf.len() >= 8 && buf[4..8] == KIND_FTYP
}

/// Reads the chapter list of an MP4/M4A file.
///
/// Kept public alongside [`read_chapters_with_head`] so the parser can be
/// exercised on its own (the tests do exactly that); the dispatcher uses the
/// head-carrying form to avoid a second read.
#[cfg_attr(not(test), allow(dead_code))]
pub fn read_chapters<S: RangeSource>(source: &mut S) -> Result<Vec<Chapter>, ChapterError> {
    let len = source.len();
    if len < 8 {
        return Err(ChapterError::NoChapters {
            detail: "the file is too short for an MP4 box".to_string(),
        });
    }
    let head_len = HEAD_PROBE_BYTES.min(len);
    let head = source.read_at(0, head_len)?;
    read_chapters_with_head(source, head)
}

/// Same as [`read_chapters`] but with the head already fetched (see the
/// Matroska equivalent for why: one head read per file).
pub fn read_chapters_with_head<S: RangeSource>(
    source: &mut S,
    head: Vec<u8>,
) -> Result<Vec<Chapter>, ChapterError> {
    let len = source.len();
    if head.len() < 8 {
        return Err(ChapterError::NoChapters {
            detail: "the file is too short for an MP4 box".to_string(),
        });
    }
    if !looks_like_mp4(&head) {
        return Err(ChapterError::NotMp4 {
            detail: "no ftyp box at offset 0".to_string(),
        });
    }

    let moov = match find_moov_in_head(&head, len)? {
        Some(found) => Some(found),
        None => find_moov_in_tail(source, len)?,
    };
    let Some(moov) = moov else {
        return Err(ChapterError::MissingElement {
            detail: "no moov box in the head or the last MiB of the file".to_string(),
        });
    };

    let body = read_moov_body(source, moov, len)?;
    extract_chapters(&body)
}

/// Walks top-level boxes inside the head probe.
///
/// Stops at a box that runs past the head instead of erroring: the head is a
/// fixed window and a large `mdat` legitimately starts inside it.
fn find_moov_in_head(head: &[u8], len: u64) -> Result<Option<MoovLocation>, ChapterError> {
    let mut at = 0usize;
    while at + 8 <= head.len() {
        let Some(header) = read_box_header(head, at, head.len())? else {
            break;
        };
        let size = match header.size {
            // Size 0 = this box runs to EOF, so it occupies everything left.
            None => len - at as u64,
            Some(size) => size,
        };
        if header.is(&KIND_MOOV) {
            return Ok(Some(MoovLocation { offset: at as u64 }));
        }
        // A box smaller than its own header, or one running past the head, ends
        // the walk: there is no reliable next offset.
        if size < header.header_len as u64 || at as u64 + size > head.len() as u64 {
            break;
        }
        at += size as usize;
    }
    Ok(None)
}

/// Scans the tail for a `moov` header, byte-wise, from the end backwards.
///
/// Mirrors `scanTailForMoov` (`src/utils/audioFormat/mp4.ts`): byte-wise
/// because a box header is preceded by a box of arbitrary size, and backwards
/// so the real trailing `moov` beats a `moov` byte pattern inside `mdat`.
fn find_moov_in_tail<S: RangeSource>(
    source: &mut S,
    len: u64,
) -> Result<Option<MoovLocation>, ChapterError> {
    let tail_len = TAIL_PROBE_BYTES.min(len);
    let tail_start = len - tail_len;
    let tail = source.read_at(tail_start, tail_len)?;
    if tail.len() < 8 {
        return Ok(None);
    }
    let last = tail.len() - 8;
    for at in (0..=last).rev() {
        if tail[at + 4..at + 8] != KIND_MOOV {
            continue;
        }
        let Some(header) = read_box_header(&tail, at, tail.len())? else {
            continue;
        };
        let absolute = tail_start + at as u64;
        // Size 0 = extends to EOF, which is valid and IS this moov. Otherwise
        // the declared size must fit inside the file, or these 4 bytes are a
        // stale pattern inside `mdat`, not a header.
        if let Some(size) = header.size {
            if size < header.header_len as u64 || absolute + size > len {
                continue;
            }
        }
        return Ok(Some(MoovLocation { offset: absolute }));
    }
    Ok(None)
}

/// Reads the `moov` body (bounded by `MAX_MOOV_BYTES`).
fn read_moov_body<S: RangeSource>(
    source: &mut S,
    moov: MoovLocation,
    len: u64,
) -> Result<Vec<u8>, ChapterError> {
    // Re-read the header at the box offset to learn its true header length (8 or
    // 16). The searches above already validated that the header fits.
    let probe_len = 16u64.min(len - moov.offset);
    let probe = source.read_at(moov.offset, probe_len)?;
    let Some(header) = read_box_header(&probe, 0, probe.len())? else {
        return Err(ChapterError::Malformed {
            detail: "moov header unreadable".to_string(),
        });
    };
    let body_start = moov.offset + header.header_len as u64;
    let body_len = match header.size {
        None => len - body_start,
        Some(size) => size.saturating_sub(header.header_len as u64),
    };
    if body_len > MAX_MOOV_BYTES {
        return Err(ChapterError::OversizedValue {
            what: "moov box",
            bytes: usize::try_from(body_len).unwrap_or(usize::MAX),
        });
    }
    source.read_at(body_start, body_len)
}

/// Walks the `moov` body for `udta`/`trak`, then their `chpl`.
fn extract_chapters(moov_body: &[u8]) -> Result<Vec<Chapter>, ChapterError> {
    let mut saw_quicktime_chapters = false;
    let mut chpl: Option<Vec<RawChapter>> = None;

    walk_boxes(moov_body, 0, moov_body.len(), &mut |kind, payload| {
        if kind == &KIND_UDTA {
            // moov -> udta -> chpl: the Nero form, what almost every encoder
            // that bothers with chapters writes.
            if chpl.is_none() {
                chpl = find_chpl(payload)?;
            }
            return Ok(());
        }
        if kind == b"trak" {
            // moov -> trak -> tref -> chap: QuickTime chapters. Detected only so
            // the caller gets an honest "unsupported" instead of "none".
            if has_chap_reference(payload)? {
                saw_quicktime_chapters = true;
            }
            // Some muxers put chpl under a trak rather than udta.
            if chpl.is_none() {
                chpl = find_chpl(payload)?;
            }
        }
        Ok(())
    })?;

    match chpl {
        Some(raw) => Ok(finish(raw)),
        None if saw_quicktime_chapters => Err(ChapterError::Mp4QuickTimeChapters),
        None => Err(ChapterError::NoChapters {
            detail: "the moov box carries no chpl chapter list".to_string(),
        }),
    }
}

/// Calls `visit(kind, payload)` for each box in `buf[start..end]`.
///
/// Stops quietly at a box that does not fit: the caller's buffer is a bounded
/// window, so a box overrunning it is the window's edge, not corruption.
fn walk_boxes<F>(buf: &[u8], start: usize, end: usize, visit: &mut F) -> Result<(), ChapterError>
where
    F: FnMut(&[u8; 4], &[u8]) -> Result<(), ChapterError>,
{
    let mut at = start;
    while at + 8 <= end {
        let Some(header) = read_box_header(buf, at, end)? else {
            break;
        };
        let body_start = at + header.header_len;
        let body_end = match header.size {
            None => end,
            Some(size) => {
                if size < header.header_len as u64 {
                    break;
                }
                let body_end = match at.checked_add(usize::try_from(size).unwrap_or(usize::MAX)) {
                    Some(body_end) => body_end,
                    None => break,
                };
                if body_end > end {
                    break;
                }
                body_end
            }
        };
        if body_start > body_end {
            break;
        }
        visit(&header.kind, &buf[body_start..body_end])?;
        if body_end <= at {
            break;
        }
        at = body_end;
    }
    Ok(())
}

/// Finds and parses a `chpl` box directly inside `parent`.
fn find_chpl(parent: &[u8]) -> Result<Option<Vec<RawChapter>>, ChapterError> {
    let mut found = None;
    walk_boxes(parent, 0, parent.len(), &mut |kind, payload| {
        if kind == &KIND_CHPL && found.is_none() {
            found = Some(parse_chpl(payload)?);
        }
        Ok(())
    })?;
    Ok(found)
}

/// True when this `trak` points at a chapter track (`tref` → `chap`).
fn has_chap_reference(trak: &[u8]) -> Result<bool, ChapterError> {
    let mut found = false;
    walk_boxes(trak, 0, trak.len(), &mut |kind, payload| {
        if kind != &KIND_TREF {
            return Ok(());
        }
        walk_boxes(payload, 0, payload.len(), &mut |inner, _| {
            if inner == &KIND_CHAP {
                found = true;
            }
            Ok(())
        })
    })?;
    Ok(found)
}

/// Parses a `chpl` payload (the box body, after version/flags are still inside).
///
/// Layout follows FFmpeg's `mov_read_chpl` (libavformat/mov.c), the de-facto
/// reference for a format with no official spec:
/// ```text
/// u8   version
/// u24  flags
/// [u32 reserved]        <- ONLY when version != 0
/// u8   chapter_count
/// per chapter:
///   u64 start           <- 100-nanosecond units
///   u8  title_length
///   ... title bytes (UTF-8, not NUL-terminated)
/// ```
fn parse_chpl(payload: &[u8]) -> Result<Vec<RawChapter>, ChapterError> {
    let Some(&version) = payload.first() else {
        return Err(ChapterError::Malformed {
            detail: "chpl box is empty".to_string(),
        });
    };
    let mut at = 4usize; // version + flags
    if version != 0 {
        at += 4;
    }
    let Some(&count) = payload.get(at) else {
        return Err(ChapterError::Malformed {
            detail: "chpl chapter count is missing".to_string(),
        });
    };
    at += 1;
    let count = usize::from(count).min(MAX_MP4_CHAPTERS);
    let mut chapters = Vec::with_capacity(count);
    for _ in 0..count {
        let start = read_u64(payload, at)?;
        let Some(&title_len) = payload.get(at + 8) else {
            return Err(ChapterError::Malformed {
                detail: "chpl chapter title length is missing".to_string(),
            });
        };
        at += 9;
        let title_len = usize::from(title_len).min(MAX_STRING_BYTES);
        let bytes = payload
            .get(at..at + title_len)
            .ok_or_else(|| ChapterError::Malformed {
                detail: "chpl chapter title runs past the box".to_string(),
            })?;
        // Titles are UTF-8 in practice; lossy decoding keeps one bad byte from
        // discarding the whole list (same reasoning as `ebml::read_string`).
        let title = String::from_utf8_lossy(bytes)
            .trim_matches('\u{0}')
            .trim()
            .to_string();
        chapters.push(RawChapter {
            start: start as f64 / CHPL_TICKS_PER_SECOND,
            title,
        });
        at += title_len;
    }
    Ok(chapters)
}

/// Derives `end` from the next chapter's start; the last chapter's end equals
/// its own start because `chpl` carries no track duration.
fn finish(mut raw: Vec<RawChapter>) -> Vec<Chapter> {
    raw.sort_by(|left, right| left.start.total_cmp(&right.start));
    let starts: Vec<f64> = raw.iter().map(|chapter| chapter.start).collect();
    raw.into_iter()
        .enumerate()
        .map(|(index, chapter)| Chapter {
            start: chapter.start,
            end: starts.get(index + 1).copied().unwrap_or(chapter.start),
            titles: vec![ChapterTitle {
                title: chapter.title,
                language: None,
            }],
        })
        .collect()
}

#[cfg(test)]
mod inline_tests {
    use super::*;

    #[test]
    fn chpl_version_0_has_no_reserved_field() {
        // version 0, flags 0, count 2, then two chapters.
        let mut payload = vec![0u8, 0, 0, 0, 2];
        payload.extend_from_slice(&10_000_000u64.to_be_bytes()); // 1.0 s
        payload.push(5);
        payload.extend_from_slice(b"Intro");
        payload.extend_from_slice(&30_000_000u64.to_be_bytes()); // 3.0 s
        payload.push(0);
        let chapters = parse_chpl(&payload).expect("chpl");
        assert_eq!(chapters.len(), 2);
        assert!(
            (chapters[0].start - 1.0).abs() < 1e-9,
            "{}",
            chapters[0].start
        );
        assert_eq!(chapters[0].title, "Intro");
        assert!((chapters[1].start - 3.0).abs() < 1e-9);
        assert_eq!(chapters[1].title, "", "an empty title stays empty");
    }

    #[test]
    fn chpl_version_1_reads_the_reserved_field() {
        // version 1, flags 0, reserved 0, count 1.
        let mut payload = vec![1u8, 0, 0, 0, 0, 0, 0, 0, 1];
        payload.extend_from_slice(&0u64.to_be_bytes());
        payload.push(4);
        payload.extend_from_slice(b"Main");
        let chapters = parse_chpl(&payload).expect("chpl");
        assert_eq!(chapters.len(), 1);
        assert_eq!(chapters[0].title, "Main");
        assert!((chapters[0].start - 0.0).abs() < 1e-9);
    }

    #[test]
    fn truncated_chpl_is_typed_malformed() {
        let payload = [0u8, 0, 0, 0, 1, 0, 0];
        let err = parse_chpl(&payload).expect_err("truncated chapter must fail");
        assert!(matches!(err, ChapterError::Malformed { .. }), "{err:?}");
    }
}
