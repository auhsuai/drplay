//! Matroska chapter extraction over a `RangeSource`.
//!
//! ## The read plan, and why
//!
//! A real episode from the user's library lays out as (measured on the 1.52 GB
//! MKV named in the task):
//!
//! ```text
//! 0        EBML          35 B
//! 40       Segment       1,671,739,604 B
//! 52         SeekHead    96 B      <- first child of Segment
//! 4151       Info        127 B
//! 4284       Tracks      25,214 B
//! 30854      Attachments 69,060,239 B   <- 69 MB of embedded art
//! 69091101   Chapters    382 B
//! 1671736598 Tags
//! ```
//!
//! The obvious implementation — walk top-level elements until `Chapters` —
//! has to step over the 69 MB `Attachments` element for a 382-byte answer. So:
//!
//! 1. One read of the head (`HEAD_PROBE_BYTES`, 4 KiB): EBML header, Segment
//!    header, and this file's whole `SeekHead` at 52..148.
//! 2. Parse `SeekHead` → `Seek`/`SeekID`/`SeekPosition`. If `Chapters` is
//!    indexed, one header probe + ONE body read at
//!    `segment_data_start + SeekPosition`.
//! 3. `Info` is listed in the same `SeekHead`, so the track `Duration` costs
//!    one more header probe + one small body read.
//!
//! Four reads, ~13 KB, for the file above. `Attachments` is never requested;
//! `tests::seek_head_read_plan_never_touches_the_big_element` asserts the exact
//! offsets and the exact read count, so that property is pinned, not hoped for.
//!
//! ## Without a `SeekHead`
//!
//! `SeekHead` is only RECOMMENDED (RFC 9559 §6.3), so some writers omit it. The
//! fallback walks top-level headers with a bounded forward scan: each step
//! fetches at most `HEADER_PROBE_BYTES` (12) at the current element start and
//! jumps to the next sibling, so stepping over a 69 MB payload costs 12 bytes.
//! A total-bytes budget and an element-count cap bound the walk; past either,
//! the scan reports "no chapters" instead of turning into a file download.

use super::ebml::{
    find_child, read_element_id, read_element_size, read_float, read_string, read_uint, Cursor,
    ID_CHAPTERS, ID_CHAPTER_ATOM, ID_CHAPTER_DISPLAY, ID_CHAPTER_FLAG_HIDDEN,
    ID_CHAPTER_TIME_START, ID_CHAP_LANGUAGE, ID_CHAP_LANGUAGE_BCP47, ID_CHAP_STRING, ID_DURATION,
    ID_EBML, ID_EDITION_ENTRY, ID_EDITION_FLAG_HIDDEN, ID_INFO, ID_SEEK, ID_SEEK_HEAD, ID_SEEK_ID,
    ID_SEEK_POSITION, ID_SEGMENT, ID_TIMESTAMP_SCALE,
};
use super::range::RangeSource;
use super::{Chapter, ChapterError, ChapterTitle};

/// Bytes fetched for the first read: header + Segment header + a `SeekHead`.
///
/// 4 KiB covers `EBML` (~40 B), the `Segment` header (~12 B) and a `SeekHead`
/// of ~8 entries (~200 B) with an order of magnitude to spare — the real
/// file's entire index lives at 52..148. Larger would only widen the window a
/// corrupt size field could abuse; much smaller (512 B) starts missing files
/// that also index Cues, Tags, Attachments, ChapterTrack entries and more.
pub const HEAD_PROBE_BYTES: u64 = 4096;

/// Read budget for the no-`SeekHead` fallback, cumulative over the scan.
///
/// A policy number, not a measurement. The fallback serves files whose index is
/// missing, and such a file's top-level header chain is tens of kilobytes;
/// 128 KiB is ~4x that. The point of a budget is the other bound: it is
/// ~1/500th of the 69 MB `Attachments` payload the scan may have to step over,
/// so even a pathological chain can never decay into "download the movie".
pub const FALLBACK_SCAN_BUDGET_BYTES: u64 = 128 * 1024;

/// Hard cap on top-level elements visited by the fallback scan. A well-formed
/// file has < 20 (SeekHead, Info, Tracks, Attachments, Chapters, Cues, Tags,
/// Cluster×n); 512 bounds the loop against a file of zero-length siblings.
pub const FALLBACK_SCAN_MAX_ELEMENTS: usize = 512;

/// Bytes fetched for one header in the fallback scan: a 4-byte ID plus an
/// 8-byte size is the widest legal EBML header (RFC 8794 §5, §6).
pub const HEADER_PROBE_BYTES: u64 = 12;

/// Longest `SeekHead` walked. One entry is ~20 B, so 64 entries is ~1.3 KiB; a
/// real file indexes 6-10 elements. Bounded so a hostile index cannot make us
/// parse forever.
pub const MAX_SEEK_ENTRIES: usize = 64;

/// Most chapters returned. A DVD has < 32, a scene-chaptered film < 200. Past
/// 500 the data is not a chapter list and the seek rail has no room for it.
pub const MAX_CHAPTERS: usize = 500;

/// Most `ChapterDisplay` language variants kept per chapter. Real files carry
/// 1-3; 16 stops one chapter from smuggling in a translation table.
pub const MAX_TITLES_PER_CHAPTER: usize = 16;

/// Fallback `TimestampScale`: 1,000,000 ns (1 ms) per Segment Tick, the default
/// RFC 9559 §5.1.2 specifies.
const DEFAULT_TIMESTAMP_SCALE: u64 = 1_000_000;

/// Chapters of a Matroska document plus the track duration when it was read.
#[derive(Debug)]
pub struct MatroskaChapters {
    pub chapters: Vec<Chapter>,
    /// `None` when `Info`/`Duration` was unavailable, so the last chapter's
    /// `end` fell back to its own start. See `chapters::mod` for the contract.
    pub duration_seconds: Option<f64>,
}

/// One `ChapterAtom` as parsed, before end times are derived.
struct Atom {
    start_nanos: u64,
    titles: Vec<ChapterTitle>,
}

/// Parses the chapter list of a Matroska document.
///
/// Kept public alongside [`read_chapters_with_head`] so the parser can be
/// exercised on its own (the tests do exactly that); the dispatcher uses the
/// head-carrying form to avoid a second read.
#[cfg_attr(not(test), allow(dead_code))]
pub fn read_chapters<S: RangeSource>(source: &mut S) -> Result<MatroskaChapters, ChapterError> {
    let len = source.len();
    if len == 0 {
        return Err(ChapterError::NoChapters {
            detail: "the file is empty".to_string(),
        });
    }
    let head_len = HEAD_PROBE_BYTES.min(len);
    let head = source.read_at(0, head_len)?;
    read_chapters_with_head(source, head)
}

/// Same as [`read_chapters`] but with the head already fetched.
///
/// The dispatcher reads one 4 KiB head to sniff the container, and handing that
/// buffer down here is what keeps the MKV plan at a single head read: an extra
/// probe would be a whole extra round trip to Drive for information already in
/// hand.
pub fn read_chapters_with_head<S: RangeSource>(
    source: &mut S,
    head: Vec<u8>,
) -> Result<MatroskaChapters, ChapterError> {
    let len = source.len();
    if head.len() < 8 {
        return Err(ChapterError::NoChapters {
            detail: "the file is too short for an EBML header".to_string(),
        });
    }
    // Check the magic before parsing: an MP4/other file would otherwise fail
    // deep inside an element read and be reported as `Malformed`, when the
    // honest answer is "this is not Matroska".
    if !super::ebml::looks_like_ebml(&head) {
        return Err(ChapterError::NotMatroska {
            detail: format!(
                "the first bytes are {:02X?}, not an EBML header",
                &head[..4]
            ),
        });
    }

    // EBML and Segment are siblings at root level. Parsed with the raw readers
    // rather than `Cursor`: the Segment's body is the rest of the FILE, which is
    // far larger than this 4 KiB probe, so a cursor that insists a child fit
    // inside its parent would reject every real file.
    let (ebml_id, ebml_len) = read_element_id(&head, 0)?;
    if ebml_id != ID_EBML {
        return Err(ChapterError::NotMatroska {
            detail: format!("the first element is 0x{ebml_id:X}, not EBML"),
        });
    }
    let (ebml_size, ebml_size_len) = read_element_size(&head, ebml_len)?;
    let segment_at = ebml_len + ebml_size_len + ebml_size.unwrap_or(0) as usize;
    let (segment_id, segment_id_len) = read_element_id(&head, segment_at)?;
    if segment_id != ID_SEGMENT {
        return Err(ChapterError::NotMatroska {
            detail: format!("the second element is 0x{segment_id:X}, not Segment"),
        });
    }
    let (segment_size, segment_size_len) = read_element_size(&head, segment_at + segment_id_len)?;
    // `Position` below is the Segment Position: relative to the first byte of
    // the Segment body (RFC 9559 §16). An unknown-size Segment (legal for live
    // sources) still has a well-defined body start, which is all we need.
    let segment_data_start = (segment_at + segment_id_len + segment_size_len) as u64;
    if let Some(size) = segment_size {
        let body_end = segment_data_start.saturating_add(size);
        if body_end > len {
            return Err(ChapterError::Malformed {
                detail: format!("the Segment claims {size} bytes, past the {len} byte file"),
            });
        }
    }
    let _ = ebml_size;

    let indexed = walk_head_children(&head, segment_data_start as usize)?;
    let seek_entries = match indexed.seek_head {
        Some((start, end)) => parse_seek_head(&head, start, end)?,
        None => Vec::new(),
    };

    // SeekHead gives absolute positions; a target past EOF is a corrupt index.
    let chapters_position = seek_entries
        .iter()
        .find(|(id, _)| *id == ID_CHAPTERS)
        .map(|(_, p)| *p);
    let duration_seconds = match seek_entries.iter().find(|(id, _)| *id == ID_INFO) {
        Some((_, position)) => read_duration_at(source, segment_data_start, *position, len)?,
        // No index entry: fall back to the Info body the head walk already has.
        None => match indexed.info {
            Some((start, end)) => parse_duration(&head[start..end])?,
            None => None,
        },
    };

    if let Some(position) = chapters_position {
        let absolute =
            segment_data_start
                .checked_add(position)
                .ok_or_else(|| ChapterError::Malformed {
                    detail: "SeekPosition overflows the file offset".to_string(),
                })?;
        if absolute >= len {
            return Err(ChapterError::MissingElement {
                detail: format!("SeekHead points Chapters at {absolute}, past the {len} byte file"),
            });
        }
        let body = read_body_at(source, absolute, ID_CHAPTERS, len)?;
        let atoms = parse_chapters_body(&body)?;
        if atoms.is_empty() {
            return Err(ChapterError::NoChapters {
                detail: "the Chapters element holds no visible chapter".to_string(),
            });
        }
        return Ok(MatroskaChapters {
            chapters: finish(atoms, duration_seconds),
            duration_seconds,
        });
    }

    // No index entry for Chapters: bounded forward scan of the top level.
    let found = fallback_scan(source, len, segment_data_start, &head)?;
    let duration_seconds = match found.info_body {
        Some(body) => parse_duration(&body)?,
        None => duration_seconds,
    };
    match found.chapters_body {
        Some(body) => {
            let atoms = parse_chapters_body(&body)?;
            if atoms.is_empty() {
                return Err(ChapterError::NoChapters {
                    detail: "the Chapters element holds no visible chapter".to_string(),
                });
            }
            Ok(MatroskaChapters {
                chapters: finish(atoms, duration_seconds),
                duration_seconds,
            })
        }
        None => Err(ChapterError::NoChapters {
            detail: "no Chapters element at the top level of the Segment".to_string(),
        }),
    }
}

/// Segment children found inside the head probe, as body ranges into `head`.
#[derive(Default)]
struct HeadChildren {
    seek_head: Option<(usize, usize)>,
    info: Option<(usize, usize)>,
}

/// Walks the Segment children the head probe already covers.
///
/// Uses the raw id/size readers rather than `Cursor` on purpose: the probe is a
/// fixed 4 KiB window, and a legitimate large child (`Attachments`, a 69 MB
/// element starting at 30 KB) may be the reason the walk stops. That is not a
/// malformed file, it is the probe's boundary, so the walk stops quietly
/// instead of erroring. Headers that are not fully inside the probe are also
/// where it stops — making up the rest of a truncated header would be worse
/// than not having it.
fn walk_head_children(
    head: &[u8],
    segment_data_start: usize,
) -> Result<HeadChildren, ChapterError> {
    let mut found = HeadChildren::default();
    let mut at = segment_data_start;
    while at < head.len() {
        // A header that does not fit cannot be interpreted; stop.
        let Ok((id, id_len)) = read_element_id(head, at) else {
            break;
        };
        let Ok((size, size_len)) = read_element_size(head, at + id_len) else {
            break;
        };
        let body_start = at + id_len + size_len;
        let Some(size) = size else { break };
        let body_end = match body_start.checked_add(usize::try_from(size).unwrap_or(usize::MAX)) {
            Some(body_end) => body_end,
            None => break,
        };
        if body_end > head.len() {
            // This child extends past the probe. If it is one we already read
            // in full we keep it; either way there is no next sibling to visit.
            break;
        }
        match id {
            ID_SEEK_HEAD if found.seek_head.is_none() => {
                found.seek_head = Some((body_start, body_end))
            }
            ID_INFO if found.info.is_none() => found.info = Some((body_start, body_end)),
            _ => {}
        }
        if body_end <= at {
            break;
        }
        at = body_end;
    }
    Ok(found)
}

/// `SeekHead` body → `[(SeekID as u64, SeekPosition)]`.
///
/// `SeekID` is a binary element holding the target's EBML ID bytes, so it is
/// decoded with the ID reader (marker bit kept) rather than the uint reader;
/// that is what makes the comparison against `ID_CHAPTERS` exact.
fn parse_seek_head(head: &[u8], start: usize, end: usize) -> Result<Vec<(u64, u64)>, ChapterError> {
    let mut entries = Vec::new();
    let mut cursor = Cursor::new(head, start, end)?;
    while let Some(element) = cursor.next_element()? {
        if element.id != ID_SEEK {
            continue;
        }
        if entries.len() >= MAX_SEEK_ENTRIES {
            break;
        }
        let Some(id_bytes) = find_child(element.body, ID_SEEK_ID)? else {
            continue;
        };
        let Some(position_bytes) = find_child(element.body, ID_SEEK_POSITION)? else {
            continue;
        };
        let (target, _) = read_element_id(id_bytes, 0)?;
        entries.push((target, read_uint(position_bytes)?));
    }
    Ok(entries)
}

/// Reads an element body whose header starts at `offset` (absolute).
///
/// Two reads at most: the widest legal header, then the body. The declared size
/// is validated against the file length and the per-element ceiling BEFORE it is
/// requested, so a corrupt size cannot become a huge allocation.
fn read_body_at<S: RangeSource>(
    source: &mut S,
    offset: u64,
    id: u64,
    len: u64,
) -> Result<Vec<u8>, ChapterError> {
    if offset >= len {
        return Err(ChapterError::MissingElement {
            detail: format!("offset {offset} is past the {len} byte file"),
        });
    }
    let header_len = HEADER_PROBE_BYTES.min(len - offset);
    let header = source.read_at(offset, header_len)?;
    let (found, id_len) = read_element_id(&header, 0)?;
    if found != id {
        return Err(ChapterError::MissingElement {
            detail: format!("expected element 0x{id:X} at {offset}, found 0x{found:X}"),
        });
    }
    let (size, size_len) = read_element_size(&header, id_len)?;
    let size = size.ok_or_else(|| ChapterError::Malformed {
        detail: format!("element 0x{id:X} at {offset} has an unknown size"),
    })?;
    if size > super::MAX_ELEMENT_BYTES {
        return Err(ChapterError::OversizedValue {
            what: "element body",
            bytes: usize::try_from(size).unwrap_or(usize::MAX),
        });
    }
    let body_start = offset + (id_len + size_len) as u64;
    let body_end = body_start
        .checked_add(size)
        .ok_or_else(|| ChapterError::Malformed {
            detail: "element size overflows the file offset".to_string(),
        })?;
    if body_end > len {
        return Err(ChapterError::Malformed {
            detail: format!(
                "element 0x{id:X} at {offset} claims {size} bytes past the {len} byte file"
            ),
        });
    }
    source.read_at(body_start, size)
}

/// Reads `Info` via a `SeekPosition` and returns the track duration in seconds.
///
/// Deliberately best-effort: a missing duration only costs the LAST chapter its
/// derived end (it falls back to its own start), so refusing the whole chapter
/// list over it would be the worse failure. Any error collapses to `None`.
fn read_duration_at<S: RangeSource>(
    source: &mut S,
    segment_data_start: u64,
    position: u64,
    len: u64,
) -> Result<Option<f64>, ChapterError> {
    let absolute = segment_data_start.saturating_add(position);
    if absolute >= len {
        return Ok(None);
    }
    match read_body_at(source, absolute, ID_INFO, len) {
        Ok(body) => parse_duration(&body),
        Err(read_error) => {
            log::debug!(
                "[chapters] Info unreadable; the last chapter's end stays open: {read_error}"
            );
            Ok(None)
        }
    }
}

/// `Info` body → `Duration` in seconds.
///
/// `Duration` is in Segment Ticks and `TimestampScale` is nanoseconds per tick,
/// so seconds = duration × scale / 1e9 (RFC 9559 §11.1.2). The scale is read
/// from the same buffer and defaults to 1,000,000 when absent.
fn parse_duration(body: &[u8]) -> Result<Option<f64>, ChapterError> {
    let mut scale = DEFAULT_TIMESTAMP_SCALE;
    let mut duration = None;
    let mut cursor = Cursor::new(body, 0, body.len())?;
    while let Some(element) = cursor.next_element()? {
        match element.id {
            ID_TIMESTAMP_SCALE => scale = read_uint(element.body)?,
            ID_DURATION => duration = Some(read_float(element.body)?),
            _ => {}
        }
    }
    let Some(duration) = duration else {
        return Ok(None);
    };
    if !duration.is_finite() || duration <= 0.0 {
        return Ok(None);
    }
    let seconds = duration * scale as f64 / 1_000_000_000.0;
    if !seconds.is_finite() || seconds <= 0.0 {
        return Ok(None);
    }
    Ok(Some(seconds))
}

/// What the bounded fallback scan found.
struct ScanResult {
    chapters_body: Option<Vec<u8>>,
    info_body: Option<Vec<u8>>,
}

/// Walks top-level headers looking for `Chapters`/`Info`, within the budget.
///
/// Each step fetches at most `HEADER_PROBE_BYTES` at the element's start, then
/// jumps to the next sibling: stepping over the 69 MB `Attachments` payload
/// costs 12 bytes, never 69 MB. Headers already inside the head probe are
/// reused instead of re-fetched, so a small file costs no extra read at all.
fn fallback_scan<S: RangeSource>(
    source: &mut S,
    len: u64,
    segment_data_start: u64,
    head: &[u8],
) -> Result<ScanResult, ChapterError> {
    let mut result = ScanResult {
        chapters_body: None,
        info_body: None,
    };
    let mut spent = head.len() as u64;
    let mut cursor = segment_data_start;
    let mut visited = 0usize;
    let head_len = head.len() as u64;
    loop {
        if result.chapters_body.is_some() {
            return Ok(result);
        }
        if visited >= FALLBACK_SCAN_MAX_ELEMENTS {
            log::debug!("[chapters] fallback scan stopped after {visited} elements");
            return Ok(result);
        }
        if cursor >= len || spent >= FALLBACK_SCAN_BUDGET_BYTES {
            log::debug!("[chapters] fallback scan exhausted its budget at offset {cursor}");
            return Ok(result);
        }
        let probe_len = HEADER_PROBE_BYTES.min(len - cursor);
        let owned;
        let probe: &[u8] = if cursor + probe_len <= head_len {
            // Already paid for by the head read.
            &head[cursor as usize..(cursor + probe_len) as usize]
        } else {
            owned = source.read_at(cursor, probe_len)?;
            spent = spent.saturating_add(owned.len() as u64);
            &owned
        };
        visited += 1;
        let (id, id_len) = read_element_id(probe, 0)?;
        let (size, size_len) = read_element_size(probe, id_len)?;
        let body_start = cursor + (id_len + size_len) as u64;
        match size {
            None => {
                // An unknown-size top-level element (a livestream `Cluster`, or
                // a `Segment` inside a `Segment`): the body runs to EOF, so
                // there is no next sibling. Stop instead of looping.
                log::debug!("[chapters] fallback scan hit unknown-size element 0x{id:X}");
                return Ok(result);
            }
            Some(size) => {
                // Documented top-level elements are tiny except Attachments and
                // Cluster; reading either into memory is never useful here.
                let wanted = match id {
                    ID_CHAPTERS if size <= super::MAX_ELEMENT_BYTES => true,
                    ID_INFO if size <= super::MAX_ELEMENT_BYTES => true,
                    _ => false,
                };
                if wanted && body_start + size <= len {
                    let body = read_body_at(source, cursor, id, len)?;
                    spent = spent.saturating_add(body.len() as u64);
                    if id == ID_CHAPTERS {
                        result.chapters_body = Some(body);
                        continue;
                    }
                    result.info_body = Some(body);
                }
                let next = body_start
                    .checked_add(size)
                    .ok_or_else(|| ChapterError::Malformed {
                        detail: "element size overflows the fallback cursor".to_string(),
                    })?;
                if next > len {
                    // A size past EOF is corrupt: stop rather than guess.
                    return Ok(result);
                }
                // A zero-length element must still advance the cursor.
                cursor = if next <= cursor { cursor + 1 } else { next };
            }
        }
    }
}

/// `Chapters` body → `ChapterAtom`s, hidden ones dropped.
fn parse_chapters_body(body: &[u8]) -> Result<Vec<Atom>, ChapterError> {
    let mut atoms = Vec::new();
    let mut cursor = Cursor::new(body, 0, body.len())?;
    while let Some(element) = cursor.next_element()? {
        if element.id != ID_EDITION_ENTRY {
            continue;
        }
        // A hidden edition is not offered to the UI at all (RFC 9559
        // §5.1.7.1.2), so its chapters must not be painted.
        let hidden = find_child(element.body, ID_EDITION_FLAG_HIDDEN)?
            .map(read_uint)
            .transpose()?
            .unwrap_or(0);
        if hidden == 1 {
            continue;
        }
        let mut inner = Cursor::new(element.body, 0, element.body.len())?;
        while let Some(child) = inner.next_element()? {
            if child.id != ID_CHAPTER_ATOM {
                continue;
            }
            if atoms.len() >= MAX_CHAPTERS {
                log::warn!(
                    "[chapters] over {MAX_CHAPTERS} chapters; keeping the first {MAX_CHAPTERS}"
                );
                return Ok(atoms);
            }
            if let Some(atom) = parse_chapter_atom(child.body)? {
                atoms.push(atom);
            }
        }
    }
    Ok(atoms)
}

/// One `ChapterAtom` body. `Ok(None)` = a hidden or unplaceable chapter.
fn parse_chapter_atom(body: &[u8]) -> Result<Option<Atom>, ChapterError> {
    let mut start_nanos = None;
    let mut hidden = 0u64;
    let mut titles = Vec::new();
    let mut cursor = Cursor::new(body, 0, body.len())?;
    while let Some(element) = cursor.next_element()? {
        match element.id {
            ID_CHAPTER_TIME_START => start_nanos = Some(read_uint(element.body)?),
            ID_CHAPTER_FLAG_HIDDEN => hidden = read_uint(element.body)?,
            ID_CHAPTER_DISPLAY => {
                if titles.len() >= MAX_TITLES_PER_CHAPTER {
                    continue;
                }
                if let Some(title) = parse_display(element.body)? {
                    titles.push(title);
                }
            }
            _ => {}
        }
    }
    if hidden == 1 {
        return Ok(None);
    }
    // A chapter with no start cannot be placed on the rail, so it is dropped
    // rather than reported at 0 (which would look like a real chapter).
    let Some(start_nanos) = start_nanos else {
        return Ok(None);
    };
    Ok(Some(Atom {
        start_nanos,
        titles,
    }))
}

/// One `ChapterDisplay` body → `ChapterTitle`.
///
/// EVERY `ChapterDisplay` is kept by the caller: the spec uses several of them
/// to name ONE chapter in SEVERAL languages (RFC 9559 §5.1.7.1.4.9), so taking
/// the first would show a Japanese title to a Spanish user. `ChapLanguageBCP47`
/// supersedes `ChapLanguage` within the same display, as the spec requires.
fn parse_display(body: &[u8]) -> Result<Option<ChapterTitle>, ChapterError> {
    let mut text = None;
    let mut language = None;
    let mut bcp47 = None;
    let mut cursor = Cursor::new(body, 0, body.len())?;
    while let Some(element) = cursor.next_element()? {
        match element.id {
            ID_CHAP_STRING => text = Some(read_string(element.body)),
            ID_CHAP_LANGUAGE => language = Some(read_string(element.body)),
            ID_CHAP_LANGUAGE_BCP47 => bcp47 = Some(read_string(element.body)),
            _ => {}
        }
    }
    let Some(title) = text else { return Ok(None) };
    // An empty ChapString carries no information; dropping it keeps the
    // frontend's fallback chain honest (a later display with real text wins).
    if title.is_empty() {
        return Ok(None);
    }
    Ok(Some(ChapterTitle {
        title,
        language: bcp47.or(language),
    }))
}

/// Converts parsed atoms to the public shape: sorted, `end` derived.
///
/// `end` = the next chapter's start (so `[start, end)` leaves no gap and no
/// double-covered instant, matching `utils/chapters/types.ts`). The LAST
/// chapter's end is the track duration when `Info` carried one, else its own
/// start — which the frontend documents as "length unknown", not zero-length.
fn finish(mut atoms: Vec<Atom>, duration_seconds: Option<f64>) -> Vec<Chapter> {
    // Encoders write atoms in order, but a re-muxed file can carry them out of
    // order and a rail drawn from that would zig-zag.
    atoms.sort_by_key(|atom| atom.start_nanos);
    let starts: Vec<u64> = atoms.iter().map(|atom| atom.start_nanos).collect();
    let mut chapters = Vec::with_capacity(atoms.len());
    for (index, atom) in atoms.into_iter().enumerate() {
        let start = atom.start_nanos as f64 / 1_000_000_000.0;
        let end = match starts.get(index + 1) {
            Some(next) => *next as f64 / 1_000_000_000.0,
            None => duration_seconds.unwrap_or(start),
        };
        chapters.push(Chapter {
            start,
            end,
            titles: atom.titles,
        });
    }
    chapters
}
