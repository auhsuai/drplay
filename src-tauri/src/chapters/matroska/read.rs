use super::super::ebml::{
    find_child, read_element_id, read_element_size, read_uint, Cursor, ID_CHAPTERS, ID_EBML,
    ID_INFO, ID_SEEK, ID_SEEK_HEAD, ID_SEEK_ID, ID_SEEK_POSITION, ID_SEGMENT,
};
use super::super::range::RangeSource;
use super::super::ChapterError;
use super::parse::{
    element_body_inside, finish, parse_chapters_body, parse_duration, sanitize_duration,
};
use super::{
    MatroskaChapters, CHAPTER_WINDOW_BYTES, FALLBACK_SCAN_BUDGET_BYTES, FALLBACK_SCAN_MAX_ELEMENTS,
    HEADER_PROBE_BYTES, HEAD_PROBE_BYTES, MAX_SEEK_ENTRIES,
};

/// Parses the chapter list of a Matroska document.
///
/// Kept public alongside [`read_chapters_with_head`] so the parser can be
/// exercised on its own (the tests do exactly that); the dispatcher uses the
/// head-carrying form to avoid a second read.
#[cfg_attr(not(test), allow(dead_code))]
pub fn read_chapters<S: RangeSource>(
    source: &mut S,
    caller_duration: Option<f64>,
) -> Result<MatroskaChapters, ChapterError> {
    let len = source.len();
    if len == 0 {
        return Err(ChapterError::NoChapters {
            detail: "the file is empty".to_string(),
        });
    }
    let head_len = HEAD_PROBE_BYTES.min(len);
    let head = source.read_at(0, head_len)?;
    read_chapters_with_head(source, head, caller_duration)
}

/// Same as [`read_chapters`] but with the head already fetched.
///
/// The dispatcher reads one 4 KiB head to sniff the container, and handing that
/// buffer down here is what keeps the MKV plan at a single head read: an extra
/// probe would be a whole extra round trip to Drive for information already in
/// hand.
///
/// `caller_duration` is the player's own track length in seconds (see the module
/// comment for the precedence). `None` means "the caller has nothing usable",
/// which sends the last chapter's end to the file's `Info`, and then to
/// "unknown".
pub fn read_chapters_with_head<S: RangeSource>(
    source: &mut S,
    head: Vec<u8>,
    caller_duration: Option<f64>,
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
    if !super::super::ebml::looks_like_ebml(&head) {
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

    // Duration precedence (see the module comment): the caller's number is the
    // one the player's own rail uses, so it wins. `sanitize_duration` rejects a
    // value that cannot be a track length (0, negative, NaN, infinity) — a load
    // whose duration property has not been pushed yet reports 0.
    let caller_duration = caller_duration.and_then(sanitize_duration);

    // SeekHead gives absolute positions; a target past EOF is a corrupt index.
    let chapters_position = seek_entries
        .iter()
        .find(|(id, _)| *id == ID_CHAPTERS)
        .map(|(_, p)| *p);
    // The file's own `Duration` is read lazily, and ONLY when the caller had
    // nothing usable. That is what removes the two `Info` round trips from the
    // common path: a player that already knows the length never asks the file.
    let duration_seconds = match caller_duration {
        Some(duration) => Some(duration),
        None => match seek_entries.iter().find(|(id, _)| *id == ID_INFO) {
            Some((_, position)) => {
                let absolute = segment_data_start.saturating_add(*position);
                // Measured on 119 files, `Info` sits at ~4151 — i.e. it can be
                // inside the 4 KiB head (and is, whenever the SeekHead is small
                // enough). Slicing the buffer already in hand costs nothing;
                // re-requesting those same bytes would be a whole round trip to
                // Drive for data that is on the stack.
                match element_body_inside(&head, absolute, ID_INFO) {
                    Some(body) => parse_duration(body)?,
                    None => read_duration_at(source, absolute, len)?,
                }
            }
            // No index entry: fall back to the Info body the head walk already
            // has (free — it was inside the 4 KiB head).
            None => match indexed.info {
                Some((start, end)) => parse_duration(&head[start..end])?,
                None => None,
            },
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
        // ONE request for header + body in the normal case (see
        // `CHAPTER_WINDOW_BYTES`); a large element stitches a second one.
        let body = read_element_windowed(source, absolute, ID_CHAPTERS, len)?;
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
///
/// Used by the no-`SeekHead` scan (where the header was already probed) and by
/// the `Info` FALLBACK read; the indexed `Chapters` read uses
/// [`read_element_windowed`] instead, which cannot afford a second round trip.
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
    if size > super::super::MAX_ELEMENT_BYTES {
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

/// Reads element `id`'s body at `offset`, taking header and body from ONE
/// window when the element fits — and stitching a second request when it does
/// not.
///
/// ## Why a window and not "header, then body"
///
/// The previous shape read a 12-byte header, parsed the declared size, then read
/// the body: two round trips through the local proxy to Google Drive, i.e.
/// ~200-400 ms of pure latency for a 372-byte answer. The header window below
/// contains the header anyway, so the body is already in hand on arrival.
///
/// ## Why 16 KiB and not 4 KiB or 1 MiB
///
/// See [`CHAPTER_WINDOW_BYTES`]: ~264 chapters at the measured ~62 B/chapter
/// density covers every normal file in one request, while the worst legal case
/// (`MAX_CHAPTERS` = 500 with multi-language displays) is handled by the stitch
/// rather than by paying ~40x the bytes on every play.
///
/// ## The stitch, and its bound
///
/// The first window is `min(CHAPTER_WINDOW_BYTES, len - offset)`. If the
/// element's declared `body_end` is past what the window returned, the remainder
/// is read in exactly ONE more request and appended. The declared size is
/// validated against [`MAX_ELEMENT_BYTES`] BEFORE that request, so a corrupt
/// size field is a typed `OversizedValue` rather than a large allocation — the
/// same refusal the old two-read path performed, just enforced earlier.
///
/// Returns the COMPLETE body or a typed error: a truncated list is never
/// returned, because a partial chapter set would paint bands that do not match
/// the file.
fn read_element_windowed<S: RangeSource>(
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
    // One request: enough for the header AND, for every realistic file, the
    // whole body.
    let window_len = CHAPTER_WINDOW_BYTES.min(len - offset);
    let mut window = source.read_at(offset, window_len)?;

    let (found, id_len) = read_element_id(&window, 0)?;
    if found != id {
        return Err(ChapterError::MissingElement {
            detail: format!("expected element 0x{id:X} at {offset}, found 0x{found:X}"),
        });
    }
    let (size, size_len) = read_element_size(&window, id_len)?;
    let size = size.ok_or_else(|| ChapterError::Malformed {
        detail: format!("element 0x{id:X} at {offset} has an unknown size"),
    })?;
    // The ceiling is checked on the DECLARED size, before any further read: this
    // is the one place a corrupt header could ask for gigabytes.
    if size > super::super::MAX_ELEMENT_BYTES {
        return Err(ChapterError::OversizedValue {
            what: "element body",
            bytes: usize::try_from(size).unwrap_or(usize::MAX),
        });
    }
    let header_len = (id_len + size_len) as u64;
    let body_start = offset
        .checked_add(header_len)
        .ok_or_else(|| ChapterError::Malformed {
            detail: "element size overflows the file offset".to_string(),
        })?;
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

    let body_len = usize::try_from(size).unwrap_or(usize::MAX);
    let have_body_len = window.len().saturating_sub(header_len as usize);
    if have_body_len >= body_len {
        // The window covered the element: the body is already in hand. Trimming
        // to the declared end is not a truncation of the chapter list — it drops
        // the sibling bytes the window happened to include past this element.
        window.truncate(header_len as usize + body_len);
        return Ok(stitch_body(window, header_len as usize));
    }

    // The element is bigger than the window: read exactly the remainder in ONE
    // more request and stitch. Bounded by MAX_ELEMENT_BYTES above, so this can
    // never become an unbounded read.
    let remaining = size - have_body_len as u64;
    let tail = source.read_at(body_start + have_body_len as u64, remaining)?;
    // `read_at` promises exactly `remaining` bytes (a short body is a typed
    // `ShortRead`), but the buffer is checked anyway: a future `RangeSource`
    // that relaxed that promise would otherwise yield a silently partial list.
    if (tail.len() as u64) < remaining {
        return Err(ChapterError::ShortRead {
            offset: body_start + have_body_len as u64,
            wanted: remaining,
            got: tail.len() as u64,
        });
    }
    window.extend_from_slice(&tail);
    Ok(stitch_body(window, header_len as usize))
}

/// Drops `header_len` leading bytes, returning the body.
///
/// Split out so the "everything fit" and "the tail was stitched" paths share
/// one definition of "the body starts after the header" — the two offsets are
/// the kind of thing that drifts when copied.
fn stitch_body(mut buffer: Vec<u8>, header_len: usize) -> Vec<u8> {
    buffer.drain(..header_len);
    buffer
}

/// Reads `Info` at an absolute offset and returns the track duration in seconds.
///
/// Deliberately best-effort: a missing duration only costs the LAST chapter its
/// derived end (it falls back to its own start), so refusing the whole chapter
/// list over it would be the worse failure. Any error collapses to `None`.
///
/// Reached ONLY when the caller had no usable duration AND `Info` was not
/// already inside the head probe (see the caller), and windowed like the chapter
/// read so that rare path costs one request instead of two.
fn read_duration_at<S: RangeSource>(
    source: &mut S,
    absolute: u64,
    len: u64,
) -> Result<Option<f64>, ChapterError> {
    match read_element_windowed(source, absolute, ID_INFO, len) {
        Ok(body) => parse_duration(&body),
        Err(read_error) => {
            log::debug!(
                "[chapters] Info unreadable; the last chapter's end stays open: {read_error}"
            );
            Ok(None)
        }
    }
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
                    ID_CHAPTERS if size <= super::super::MAX_ELEMENT_BYTES => true,
                    ID_INFO if size <= super::super::MAX_ELEMENT_BYTES => true,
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
