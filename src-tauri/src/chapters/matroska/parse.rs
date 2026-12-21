use super::super::ebml::{
    find_child, read_element_id, read_element_size, read_float, read_string, read_uint, Cursor,
    ID_CHAP_LANGUAGE,
    ID_CHAP_LANGUAGE_BCP47, ID_CHAP_STRING, ID_CHAPTER_ATOM, ID_CHAPTER_DISPLAY,
    ID_CHAPTER_FLAG_HIDDEN, ID_CHAPTER_TIME_START, ID_DURATION, ID_EDITION_ENTRY,
    ID_EDITION_FLAG_HIDDEN, ID_TIMESTAMP_SCALE,
};
use super::super::{Chapter, ChapterError, ChapterTitle};
use super::{MAX_CHAPTERS, MAX_TITLES_PER_CHAPTER};

/// Fallback `TimestampScale`: 1,000,000 ns (1 ms) per Segment Tick, the default
/// RFC 9559 §5.1.2 specifies.
const DEFAULT_TIMESTAMP_SCALE: u64 = 1_000_000;

/// One `ChapterAtom` as parsed, before end times are derived.
pub(super) struct Atom {
    start_nanos: u64,
    titles: Vec<ChapterTitle>,
}

/// The body of element `id` at `absolute`, IF the whole element is inside
/// `head` — otherwise `None`.
///
/// This is the "why pay for a round trip when the bytes are already here" rule,
/// and it exists because of a measurement: on the user's files `Info` starts at
/// ~4151 and the head probe is 4096 bytes, so whether `Info` is inside the probe
/// depends on the file. Slicing a `&[u8]` that is already on the stack is free;
/// asking Drive for those same bytes is 100+ ms. The check is deliberately
/// strict — header AND declared body must both fit, and the declared size must
/// respect the ceiling — because a half-covered element would otherwise be
/// "parsed" from a truncated buffer.
pub(super) fn element_body_inside(head: &[u8], absolute: u64, id: u64) -> Option<&[u8]> {
    let offset = usize::try_from(absolute).ok()?;
    if offset >= head.len() {
        return None;
    }
    let (found, id_len) = read_element_id(head, offset).ok()?;
    if found != id {
        return None;
    }
    let (size, size_len) = read_element_size(head, offset + id_len).ok()?;
    let size = size?;
    if size > super::super::MAX_ELEMENT_BYTES {
        return None;
    }
    let body_start = offset + id_len + size_len;
    let body_end = body_start.checked_add(usize::try_from(size).ok()?)?;
    if body_end > head.len() {
        return None;
    }
    Some(&head[body_start..body_end])
}

/// True when `value` could be a track length in seconds.
///
/// The player's `duration` property is 0 before mpv has pushed a real value, and
/// any caller could pass garbage. A "duration" that is 0, negative or not finite
/// would put the last chapter's `end` at or before its `start` (an unrenderable
/// band) so it is treated as "the caller knows nothing", which falls through to
/// the file's own `Info` and then to "unknown".
pub(super) fn sanitize_duration(value: f64) -> Option<f64> {
    if value.is_finite() && value > 0.0 {
        Some(value)
    } else {
        None
    }
}

/// `Info` body → `Duration` in seconds.
///
/// `Duration` is in Segment Ticks and `TimestampScale` is nanoseconds per tick,
/// so seconds = duration × scale / 1e9 (RFC 9559 §11.1.2). The scale is read
/// from the same buffer and defaults to 1,000,000 when absent.
pub(super) fn parse_duration(body: &[u8]) -> Result<Option<f64>, ChapterError> {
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

/// `Chapters` body → `ChapterAtom`s, hidden ones dropped.
pub(super) fn parse_chapters_body(body: &[u8]) -> Result<Vec<Atom>, ChapterError> {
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
pub(super) fn finish(mut atoms: Vec<Atom>, duration_seconds: Option<f64>) -> Vec<Chapter> {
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
