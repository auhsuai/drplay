//! EBML primitives (RFC 8794 §4) needed to walk a Matroska header.
//!
//! Only what a chapter reader needs is here: element IDs, element data sizes
//! (including the "unknown size" form), unsigned integers, floats and UTF-8
//! strings. Deliberately NO recursive/generic EBML tree walker: the whole point
//! of the chapter reader is to read a few kilobytes of a 1.5 GB file, so every
//! parse below is a bounded cursor over a buffer that was already fetched.
//!
//! Why the IDs keep their marker bit: a Matroska Element ID is a VINT whose
//! marker bit stays part of the ID (`0x1043A770` is written `10 43 A7 70`, not
//! `04 3A 77 0`). The constants below are therefore the on-wire byte sequences,
//! exactly as matroska.org / RFC 9559 §5 list them, and `read_element_id`
//! returns them unmodified so `id == ID_CHAPTERS` is a byte comparison.

use super::ChapterError;

/// `EBML` header: the first element of every EBML document.
pub const ID_EBML: u64 = 0x1A45_DFA3;
/// `Segment`: the root element carrying the whole Matroska document.
pub const ID_SEGMENT: u64 = 0x1853_8067;

/// `SeekHead` (RFC 9559 §5.1.1.1): the index we use to jump to Chapters.
pub const ID_SEEK_HEAD: u64 = 0x114D_9B74;
/// `Seek`: one entry of a `SeekHead`.
pub const ID_SEEK: u64 = 0x4DBB;
/// `SeekID`: the binary Element ID the entry points at.
pub const ID_SEEK_ID: u64 = 0x53AB;
/// `SeekPosition`: the entry's target, as a Segment Position.
pub const ID_SEEK_POSITION: u64 = 0x53AC;

/// `Info` (RFC 9559 §5.1.2): carries `Duration` and `TimestampScale`.
pub const ID_INFO: u64 = 0x1549_A966;
/// `TimestampScale`: nanoseconds per Segment Tick (default 1,000,000).
///
/// Grouped as 0x002A_D7B1 rather than 0x2AD7_B1 so every hex group is the same
/// size; the value is identical.
pub const ID_TIMESTAMP_SCALE: u64 = 0x002A_D7B1;
/// `Duration`: the Segment's length in Segment Ticks (a float).
pub const ID_DURATION: u64 = 0x4489;

/// `Chapters` (RFC 9559 §5.1.7): the list we are after.
pub const ID_CHAPTERS: u64 = 0x1043_A770;
/// `EditionEntry`: one edition (a named chapter set) inside `Chapters`.
pub const ID_EDITION_ENTRY: u64 = 0x45B9;
/// `EditionFlagHidden`: editions the UI must not show.
pub const ID_EDITION_FLAG_HIDDEN: u64 = 0x45BD;
/// `ChapterAtom`: one chapter.
pub const ID_CHAPTER_ATOM: u64 = 0xB6;
/// `ChapterTimeStart`: nanoseconds from the start of the Segment.
pub const ID_CHAPTER_TIME_START: u64 = 0x91;
/// `ChapterFlagHidden`: chapters the UI must not show.
pub const ID_CHAPTER_FLAG_HIDDEN: u64 = 0x98;
/// `ChapterDisplay`: one title of a chapter, in one language.
pub const ID_CHAPTER_DISPLAY: u64 = 0x80;
/// `ChapString`: the title text of a `ChapterDisplay`.
pub const ID_CHAP_STRING: u64 = 0x85;
/// `ChapLanguage`: the ISO 639-2 language of a `ChapString` (default `eng`).
pub const ID_CHAP_LANGUAGE: u64 = 0x437C;
/// `ChapLanguageBCP47`: a BCP 47 language tag; supersedes `ChapLanguage`.
pub const ID_CHAP_LANGUAGE_BCP47: u64 = 0x437D;

/// `EBMLMaxIDLength` defaults to 4 and no Matroska writer exceeds it; a longer
/// ID therefore means the bytes are not EBML at all, not a file we should
/// chase through more reads.
pub const MAX_ID_BYTES: usize = 4;
/// `EBMLMaxSizeLength` defaults to 8; a 9-byte size VINT has no representable
/// value in `u64` and is rejected instead of being truncated.
pub const MAX_SIZE_BYTES: usize = 8;
/// Longest title we keep. Chapter titles are hand-typed labels; 1 KiB is ~10x
/// the longest real one, and it stops a hostile `ChapString` from carrying a
/// 64 KiB garbage string into the WebView.
pub const MAX_STRING_BYTES: usize = 1024;

/// True when the buffer starts with the `EBML` marker, so the caller can pick
/// a parser without spending an extra range request.
pub fn looks_like_ebml(buf: &[u8]) -> bool {
    buf.len() >= 4 && buf[0..4] == ID_EBML.to_be_bytes()[4..8]
}

fn malformed(detail: impl Into<String>) -> ChapterError {
    ChapterError::Malformed {
        detail: detail.into(),
    }
}

/// Length in bytes of a VINT starting with `first`.
///
/// `first == 0` has no marker bit within 8 bits, i.e. the VINT would be 9 bytes
/// long: that is exactly the "size longer than 8 bytes" rejection case, so it
/// returns `None` rather than a nonsense length.
fn vint_len(first: u8) -> Option<usize> {
    if first == 0 {
        return None;
    }
    Some(first.leading_zeros() as usize + 1)
}

/// Reads an Element ID at `at`, returning `(id, id_len_bytes)` with the marker
/// bit kept (see the module comment).
pub fn read_element_id(buf: &[u8], at: usize) -> Result<(u64, usize), ChapterError> {
    let first = *buf
        .get(at)
        .ok_or_else(|| malformed("element id starts past the end of the buffer"))?;
    let len = vint_len(first).ok_or_else(|| {
        malformed("element id VINT starts with 0x00 (no marker bit within 8 bytes)")
    })?;
    if len > MAX_ID_BYTES {
        return Err(malformed(format!(
            "element id VINT is {len} bytes, over the {MAX_ID_BYTES}-byte EBMLMaxIDLength"
        )));
    }
    let bytes = buf
        .get(at..at + len)
        .ok_or_else(|| malformed("element id runs past the end of the buffer"))?;
    let mut value = 0u64;
    for byte in bytes {
        value = (value << 8) | u64::from(*byte);
    }
    Ok((value, len))
}

/// Reads an Element Data Size at `at`.
///
/// `Ok(None)` is the EBML "unknown size" form (every VINT_DATA bit set), which
/// an unknown-length `Segment` legitimately uses. Callers must treat it as
/// "until the end of what we have", never as a length to allocate.
pub fn read_element_size(buf: &[u8], at: usize) -> Result<(Option<u64>, usize), ChapterError> {
    let first = *buf
        .get(at)
        .ok_or_else(|| malformed("element size starts past the end of the buffer"))?;
    if first == 0 {
        // 0x00 means the size VINT is 9 bytes long: longer than any u64 field
        // and longer than EBMLMaxSizeLength permits.
        return Err(malformed(
            "element size VINT starts with 0x00 (9-byte size, over EBMLMaxSizeLength)",
        ));
    }
    let len = vint_len(first).unwrap_or(MAX_SIZE_BYTES + 1);
    if len > MAX_SIZE_BYTES {
        return Err(malformed(format!(
            "element size VINT is {len} bytes, over the {MAX_SIZE_BYTES}-byte maximum"
        )));
    }
    let bytes = buf
        .get(at..at + len)
        .ok_or_else(|| malformed("element size runs past the end of the buffer"))?;
    // Marker bit: 0x80 for a 1-byte VINT, 0x40 for 2 bytes, ... 0x01 for 8.
    let mask = 0x80u8 >> (len - 1);
    let mut value = u64::from(first & (mask - 1));
    for byte in &bytes[1..] {
        value = (value << 8) | u64::from(*byte);
    }
    // RFC 8794 §4.3: a VINT of N octets supplies 7*N data bits, so the
    // "unknown size" form is 7*N consecutive ones. For N=8 that is 56 bits
    // (0x00FF_FFFF_FFFF_FFFF), NOT u64::MAX — the marker bit is the 57th.
    let all_ones = (1u64 << (7 * len)) - 1;
    if value == all_ones {
        Ok((None, len))
    } else {
        Ok((Some(value), len))
    }
}

/// Reads an unsigned integer element body of `len` bytes, big-endian.
///
/// `len == 0` is the Matroska idiom for the value 0 (the writer emits a
/// zero-length body), and `len > 8` cannot fit a `u64` — that is the
/// "oversized value" rejection, not a truncation.
pub fn read_uint(bytes: &[u8]) -> Result<u64, ChapterError> {
    if bytes.len() > 8 {
        return Err(ChapterError::OversizedValue {
            what: "unsigned integer element",
            bytes: bytes.len(),
        });
    }
    let mut value = 0u64;
    for byte in bytes {
        value = (value << 8) | u64::from(*byte);
    }
    Ok(value)
}

/// Reads a float element body (4 or 8 bytes, big-endian).
///
/// Any other length is a malformed float: guessing (e.g. treating 3 bytes as
/// zero) would silently produce a wrong track duration, which the classifier
/// uses as a position signal.
pub fn read_float(bytes: &[u8]) -> Result<f64, ChapterError> {
    match bytes.len() {
        4 => {
            let mut raw = [0u8; 4];
            raw.copy_from_slice(bytes);
            Ok(f64::from(f32::from_be_bytes(raw)))
        }
        8 => {
            let mut raw = [0u8; 8];
            raw.copy_from_slice(bytes);
            Ok(f64::from_be_bytes(raw))
        }
        other => Err(ChapterError::OversizedValue {
            what: "float element",
            bytes: other,
        }),
    }
}

/// Decodes a UTF-8 string element, never failing on bad bytes.
///
/// Chapter titles are free text typed by release groups and occasionally
/// carry a stray legacy-encoding byte. Losing the whole chapter list over one
/// bad byte would be a worse outcome than showing a replacement character, so
/// decoding is lossy on purpose — every other malformed case still errors.
pub fn read_string(bytes: &[u8]) -> String {
    let clipped = &bytes[..bytes.len().min(MAX_STRING_BYTES)];
    // from_utf8_lossy cannot fail; the trim removes the NUL padding some
    // writers (and the EBML "string" type) leave at the end of the body.
    String::from_utf8_lossy(clipped)
        .trim_matches('\u{0}')
        .trim()
        .to_string()
}

/// One child element whose body is fully inside the parent buffer.
#[derive(Debug, Clone, Copy)]
pub struct Element<'a> {
    pub id: u64,
    pub body: &'a [u8],
}

/// A bounded cursor over a sequence of sibling elements.
///
/// Every `next_element` call either consumes at least one byte or stops, and a
/// child whose declared size runs past the parent is a hard error — that pair
/// is what makes "a hostile file must not loop forever" true even for the
/// recursive chapter walk.
pub struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
    end: usize,
}

impl<'a> Cursor<'a> {
    /// `start..end` must lie inside `buf`; anything else is a caller bug or a
    /// truncated buffer, both reported as malformed instead of panicking.
    pub fn new(buf: &'a [u8], start: usize, end: usize) -> Result<Self, ChapterError> {
        if start > end || end > buf.len() {
            return Err(malformed(format!(
                "element range {start}..{end} is outside the {} byte buffer",
                buf.len()
            )));
        }
        Ok(Self {
            buf,
            pos: start,
            end,
        })
    }

    /// Next sibling element, or `None` at the end of the parent.
    pub fn next_element(&mut self) -> Result<Option<Element<'a>>, ChapterError> {
        if self.pos >= self.end {
            return Ok(None);
        }
        let (id, id_len) = read_element_id(self.buf, self.pos)?;
        let size_at = self.pos + id_len;
        if size_at > self.end {
            return Err(malformed("element header runs past the end of its parent"));
        }
        let (size, size_len) = read_element_size(self.buf, size_at)?;
        let body_start = size_at + size_len;
        let (body_end, next_pos) = match size {
            // Unknown size inside a bounded parent: take the rest of the parent
            // (EBML only allows this on masters such as Segment/Cluster) and
            // stop, so the cursor can never rewind or spin.
            None => (self.end, self.end),
            Some(size) => {
                let size = usize::try_from(size)
                    .map_err(|_| malformed("element size exceeds the address space"))?;
                let body_end = body_start
                    .checked_add(size)
                    .ok_or_else(|| malformed("element size overflows the buffer offset"))?;
                if body_end > self.end {
                    return Err(malformed(format!(
                        "element 0x{id:X} claims {size} bytes at {body_start}, past the end of its parent at {}",
                        self.end
                    )));
                }
                (body_end, body_end)
            }
        };
        if body_start > body_end {
            return Err(malformed("element body starts past its own end"));
        }
        self.pos = next_pos;
        Ok(Some(Element {
            id,
            body: &self.buf[body_start..body_end],
        }))
    }
}

/// Walks the direct children of `body` looking for `wanted`, returning the
/// first match. Used for the small fixed-shape nodes (Seek, ChapterAtom, ...).
pub fn find_child(body: &[u8], wanted: u64) -> Result<Option<&[u8]>, ChapterError> {
    let mut cursor = Cursor::new(body, 0, body.len())?;
    while let Some(element) = cursor.next_element()? {
        if element.id == wanted {
            return Ok(Some(element.body));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod inline_tests {
    //! The malformed-input cases live next to the primitives they pin; the
    //! container-level tests are in `chapters::tests`.
    use super::*;

    #[test]
    fn element_id_keeps_its_marker_bit() {
        // 0x1043A770 = Chapters, written as four bytes.
        let bytes = [0x10u8, 0x43, 0xA7, 0x70];
        let (id, len) = read_element_id(&bytes, 0).expect("id");
        assert_eq!((id, len), (ID_CHAPTERS, 4));
        // One-byte id (ChapterFlagHidden 0x98).
        let (id, len) = read_element_id(&[0x98], 0).expect("id");
        assert_eq!((id, len), (ID_CHAPTER_FLAG_HIDDEN, 1));
    }

    #[test]
    fn truncated_id_is_malformed() {
        // 0x10 announces 4 bytes; only 2 are present.
        let err = read_element_id(&[0x10, 0x43], 0).expect_err("truncated id must fail");
        assert!(matches!(err, ChapterError::Malformed { .. }), "{err:?}");
    }

    #[test]
    fn size_vint_longer_than_eight_bytes_is_rejected() {
        // 0x00 has no marker bit within 8 bits => the size would be 9 bytes.
        let err = read_element_size(&[0x00; 9], 0).expect_err("9-byte size must fail");
        assert!(matches!(err, ChapterError::Malformed { .. }), "{err:?}");
    }

    #[test]
    fn unknown_size_is_none_not_a_number() {
        // 0xFF = 1-byte VINT with every data bit set.
        let (size, len) = read_element_size(&[0xFF], 0).expect("size");
        assert_eq!((size, len), (None, 1));
        // 0x01FFFFFFFFFFFFFF = 8-byte unknown size.
        let (size, len) =
            read_element_size(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF], 0).expect("size");
        assert_eq!((size, len), (None, 8));
    }

    #[test]
    fn oversized_uint_is_a_typed_error() {
        let err = read_uint(&[0u8; 9]).expect_err("9-byte uint must fail");
        assert!(
            matches!(err, ChapterError::OversizedValue { bytes: 9, .. }),
            "{err:?}"
        );
    }

    #[test]
    fn element_claiming_more_than_its_parent_is_malformed() {
        // ChapterAtom declaring 1000 bytes inside a 4-byte parent.
        let buf = [0xB6u8, 0x88, 0x03, 0xE8];
        let mut cursor = Cursor::new(&buf, 0, buf.len()).expect("cursor");
        let err = cursor
            .next_element()
            .expect_err("oversized child must fail");
        assert!(matches!(err, ChapterError::Malformed { .. }), "{err:?}");
    }

    #[test]
    fn unknown_size_child_consumes_the_rest_and_stops() {
        let buf = [0xB6u8, 0xFF, 0x91, 0x00];
        let mut cursor = Cursor::new(&buf, 0, buf.len()).expect("cursor");
        let element = cursor.next_element().expect("element").expect("some");
        assert_eq!(element.id, ID_CHAPTER_ATOM);
        assert_eq!(element.body.len(), 2);
        assert!(cursor.next_element().expect("end").is_none());
    }
}
