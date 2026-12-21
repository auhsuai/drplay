pub(super) use super::super::range::{MemorySource, RangeSource};
use super::super::*;

// ---------------------------------------------------------------------------
// A minimal EBML writer, used only by these tests.
// ---------------------------------------------------------------------------

/// Encodes an EBML Element ID. IDs are stored with their marker bit, so the
/// caller passes the on-wire value (`0x1043A770`) and the byte length follows
/// from its magnitude.
pub(super) fn encode_id(id: u64) -> Vec<u8> {
    let bytes = id.to_be_bytes();
    let first = bytes.iter().position(|byte| *byte != 0).unwrap_or(3);
    bytes[first..].to_vec()
}

/// Encodes an Element Data Size in the shortest VINT that fits.
///
/// Per RFC 8794 §4.3 the marker bit sits at bit `7*len` of the little-endian-
/// free big-endian value: `0x80` for a 1-byte VINT, `0x4000` for 2, ...,
/// `0x01_0000_0000_0000` for 8.
pub(super) fn encode_size(size: u64) -> Vec<u8> {
    for len in 1..=8usize {
        // Usable data bits in `len` bytes, minus the all-ones "unknown" form.
        let max = (1u64 << (7 * len)) - 2;
        if size <= max {
            let raw = (1u64 << (7 * len)) | size;
            let mut out = Vec::with_capacity(len);
            for index in (0..len).rev() {
                out.push(((raw >> (8 * index)) & 0xFF) as u8);
            }
            return out;
        }
    }
    // Only reachable by a deliberately absurd size in a test fixture.
    vec![0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]
}

/// `id + size + body`, the standard EBML element.
pub(super) fn element(id: u64, body: &[u8]) -> Vec<u8> {
    let mut out = encode_id(id);
    out.extend_from_slice(&encode_size(body.len() as u64));
    out.extend_from_slice(body);
    out
}

/// An element whose body is a known byte length but is filled lazily: used for
/// the 69 MB `Attachments` stand-in, where materialising the payload would make
/// the test itself the memory hazard the production code avoids.
struct Placeholder {
    id: u64,
    size: u64,
}

fn placeholder(id: u64, size: u64) -> Placeholder {
    Placeholder { id, size }
}

/// A file assembled from real bytes and padded placeholders, so a fixture can
/// be gigabytes logically while staying tiny in memory.
#[derive(Default)]
pub(super) struct FileBuilder {
    parts: Vec<Part>,
}

enum Part {
    Bytes(Vec<u8>),
    Pad(Placeholder),
}

impl FileBuilder {
    fn push_bytes(&mut self, bytes: Vec<u8>) -> &mut Self {
        self.parts.push(Part::Bytes(bytes));
        self
    }

    fn push_pad(&mut self, id: u64, size: u64) -> &mut Self {
        self.parts.push(Part::Pad(placeholder(id, size)));
        self
    }

    /// Logical length of the file (placeholders counted, not materialised).
    pub(super) fn len(&self) -> u64 {
        self.parts
            .iter()
            .map(|part| match part {
                Part::Bytes(bytes) => bytes.len() as u64,
                Part::Pad(pad) => {
                    encode_id(pad.id).len() as u64 + encode_size(pad.size).len() as u64 + pad.size
                }
            })
            .sum()
    }

    /// A `RangeSource` over the logical file that materialises only the bytes
    /// actually requested and records the read plan.
    pub(super) fn source(&self) -> FixtureSource {
        let mut segments = Vec::new();
        let mut offset = 0u64;
        for part in &self.parts {
            match part {
                Part::Bytes(bytes) => {
                    segments.push(Segment::new(offset, bytes.clone()));
                    offset += bytes.len() as u64;
                }
                Part::Pad(pad) => {
                    // The header is real; the payload is synthesised on read.
                    let mut header = encode_id(pad.id);
                    header.extend_from_slice(&encode_size(pad.size));
                    segments.push(Segment::new(offset, header));
                    offset += encode_id(pad.id).len() as u64 + encode_size(pad.size).len() as u64;
                    segments.push(Segment::pad(offset, pad.size));
                    offset += pad.size;
                }
            }
        }
        FixtureSource {
            len: offset,
            segments,
            reads: Vec::new(),
        }
    }
}

struct Segment {
    offset: u64,
    bytes: Vec<u8>,
    /// Non-zero for a placeholder: the body is this many zero bytes.
    pad_len: u64,
}

impl Segment {
    fn new(offset: u64, bytes: Vec<u8>) -> Self {
        Self {
            offset,
            bytes,
            pad_len: 0,
        }
    }

    /// A placeholder body: `len` zero bytes that are never materialised.
    fn pad(offset: u64, len: u64) -> Self {
        Self {
            offset,
            bytes: Vec::new(),
            pad_len: len,
        }
    }
}

/// Range source over a `FileBuilder`, recording every request.
pub(super) struct FixtureSource {
    len: u64,
    segments: Vec<Segment>,
    pub(super) reads: Vec<(u64, u64)>,
}

impl FixtureSource {
    pub(super) fn total_requested(&self) -> u64 {
        self.reads.iter().map(|(_, length)| *length).sum()
    }

    pub(super) fn was_read(&self, offset: u64) -> bool {
        self.reads
            .iter()
            .any(|(start, length)| offset >= *start && offset < start + length)
    }
}

impl RangeSource for FixtureSource {
    fn len(&self) -> u64 {
        self.len
    }

    fn read_at(&mut self, offset: u64, length: u64) -> Result<Vec<u8>, ChapterError> {
        self.reads.push((offset, length));
        if offset + length > self.len {
            return Err(ChapterError::ShortRead {
                offset,
                wanted: length,
                got: self.len.saturating_sub(offset),
            });
        }
        let mut out = vec![0u8; length as usize];
        let end = offset + length;
        for segment in &self.segments {
            let segment_end = segment.offset + segment.bytes.len() as u64 + segment.pad_len;
            if segment_end <= offset || segment.offset >= end {
                continue;
            }
            if segment.pad_len == 0 {
                let copy_start = offset.max(segment.offset);
                let copy_end = end.min(segment_end);
                let from = (copy_start - segment.offset) as usize;
                let to = (copy_end - segment.offset) as usize;
                let into = (copy_start - offset) as usize;
                out[into..into + (to - from)].copy_from_slice(&segment.bytes[from..to]);
            }
            // A placeholder body is all zeroes, which is already the case.
        }
        Ok(out)
    }
}

// ---------------------------------------------------------------------------
// Chapter fixtures
// ---------------------------------------------------------------------------

/// One `ChapterDisplay`: title + language.
pub(super) fn display(title: &str, language: Option<&str>) -> Vec<u8> {
    let mut body = element(super::ebml::ID_CHAP_STRING, title.as_bytes());
    if let Some(language) = language {
        body.extend_from_slice(&element(super::ebml::ID_CHAP_LANGUAGE, language.as_bytes()));
    }
    element(super::ebml::ID_CHAPTER_DISPLAY, &body)
}

/// One `ChapterAtom` at `start_ms` with the given displays.
///
/// `ChapterTimeStart` is in Matroska Ticks = **nanoseconds**, NOT scaled by
/// `TimestampScale` (RFC 9559 §11.1.1), so milliseconds are converted here. A
/// fixture that wrote milliseconds raw would make this suite pin the wrong
/// unit — which is exactly the bug the first run of these tests caught.
pub(super) fn atom(start_ms: u64, displays: &[Vec<u8>]) -> Vec<u8> {
    let start_nanos = start_ms * 1_000_000;
    let mut body = element(
        super::ebml::ID_CHAPTER_TIME_START,
        &start_nanos.to_be_bytes(),
    );
    // ChapterAtoms carry a mandatory ChapterUID; a reader that only cares about
    // time and titles must still accept it.
    body.extend_from_slice(&element(0x73C4, &start_nanos.to_be_bytes()));
    for display in displays {
        body.extend_from_slice(display);
    }
    element(super::ebml::ID_CHAPTER_ATOM, &body)
}

/// `Info` with `Duration` (in Segment Ticks) and the default scale.
fn info_element(duration_ticks: f64, scale: u64) -> Vec<u8> {
    let mut body = element(super::ebml::ID_TIMESTAMP_SCALE, &scale.to_be_bytes());
    body.extend_from_slice(&element(
        super::ebml::ID_DURATION,
        &duration_ticks.to_be_bytes(),
    ));
    element(super::ebml::ID_INFO, &body)
}

/// One `Seek` entry: target id + Segment Position.
fn seek_entry(target_id: u64, position: u64) -> Vec<u8> {
    let mut body = element(super::ebml::ID_SEEK_ID, &encode_id(target_id));
    body.extend_from_slice(&element(
        super::ebml::ID_SEEK_POSITION,
        &position.to_be_bytes(),
    ));
    element(super::ebml::ID_SEEK, &body)
}

/// `SeekHead` from `(target id, position)` pairs.
pub(super) fn seek_head(entries: &[(u64, u64)]) -> Vec<u8> {
    let mut body = Vec::new();
    for (id, position) in entries {
        body.extend_from_slice(&seek_entry(*id, *position));
    }
    element(super::ebml::ID_SEEK_HEAD, &body)
}

/// The real file's six chapter titles, in order.
pub(super) const REAL_TITLES: [&str; 6] = [
    "Intro",
    "Opening 03 - \"Hikari E\" por The Babystars",
    "Parte A",
    "Parte B",
    "Ending 08 - \"Shining ray\" por Janne Da Arc",
    "Adelanto",
];

/// Start times (ms) chosen to match the shapes the real file reports: an intro,
/// two main parts, an ending and a preview.
pub(super) const REAL_STARTS_MS: [u64; 6] = [0, 90_000, 180_000, 1_200_000, 1_290_000, 1_380_000];

/// Duration of the parser's notion of the track for the fixtures: 24 minutes.
pub(super) const TRACK_DURATION_MS: u64 = 1_440_000;

// ---------------------------------------------------------------------------
// The builder used by the tests.
// ---------------------------------------------------------------------------

/// Layout of a synthetic MKV, computed in one pass.
pub(super) struct MkvSpec<'a> {
    pub(super) chapters: &'a [Vec<u8>],
    pub(super) duration_ms: u64,
    pub(super) attachments_size: u64,
    /// Size of a `Tracks` stand-in placed between `Info` and `Attachments`.
    ///
    /// The real file has a 25,214-byte `Tracks` there, which is what pushes
    /// `Attachments` to 30,854 — i.e. PAST the 4 KiB head probe. Without it the
    /// fixture would put the 69 MB element inside the first read and the
    /// "never touched" assertion would be trivially/incorrectly satisfied.
    pub(super) tracks_size: u64,
    pub(super) with_seek_head: bool,
    pub(super) unknown_size_segment: bool,
    pub(super) extra_top_level: Vec<(u64, u64)>,
}

impl<'a> MkvSpec<'a> {
    pub(super) fn basic(chapters: &'a [Vec<u8>]) -> Self {
        Self {
            chapters,
            duration_ms: TRACK_DURATION_MS,
            attachments_size: 69_060_239,
            tracks_size: 25_214,
            with_seek_head: true,
            unknown_size_segment: false,
            extra_top_level: Vec::new(),
        }
    }
}

/// Builds the file, returning it and the offsets a test wants to assert on.
pub(super) struct BuiltMkv {
    pub(super) builder: FileBuilder,
    /// Absolute offset of the `Chapters` element header.
    pub(super) chapters_offset: u64,
    /// Absolute offset of the first byte of the `Attachments` PAYLOAD (i.e.
    /// just past its header) and its length: the span the design must avoid.
    pub(super) attachments_payload_start: u64,
    pub(super) attachments_size: u64,
}

pub(super) fn build_mkv(spec: MkvSpec<'_>) -> BuiltMkv {
    let ebml_header = element(super::ebml::ID_EBML, &element(0x4286, &[1]));
    let info = info_element(spec.duration_ms as f64, 1_000_000);
    // Atoms live inside an `EditionEntry`, never directly under `Chapters`
    // (RFC 9559 §5.1.7.1: `Chapters` MUST contain at least one edition).
    let mut edition_body = Vec::new();
    for atom in spec.chapters {
        edition_body.extend_from_slice(atom);
    }
    let chapters = element(
        super::ebml::ID_CHAPTERS,
        &element(super::ebml::ID_EDITION_ENTRY, &edition_body),
    );
    let attachments_header = {
        let mut header = encode_id(0x1941_A469);
        header.extend_from_slice(&encode_size(spec.attachments_size));
        header
    };
    let tracks_header = {
        let mut header = encode_id(0x1654_AE6B);
        header.extend_from_slice(&encode_size(spec.tracks_size));
        header
    };

    // Physical order, mirroring the real file: SeekHead, Info, Tracks,
    // Attachments, Chapters. Positions are measured from the Segment BODY.
    // The SeekHead's own length shifts every later position, so iterate to a
    // fixpoint (two passes always suffice; the loop bound is belt and braces).
    let mut seek_len = 0u64;
    let mut info_pos;
    let mut tracks_pos;
    let mut attachments_pos;
    let mut chapters_pos;
    loop {
        info_pos = if spec.with_seek_head { seek_len } else { 0 };
        tracks_pos = info_pos + info.len() as u64;
        attachments_pos = tracks_pos + tracks_header.len() as u64 + spec.tracks_size;
        chapters_pos = attachments_pos + attachments_header.len() as u64 + spec.attachments_size;
        if !spec.with_seek_head {
            break;
        }
        let mut entries = vec![
            (super::ebml::ID_INFO, info_pos),
            (0x1654_AE6B, tracks_pos),
            (0x1941_A469, attachments_pos),
            (super::ebml::ID_CHAPTERS, chapters_pos),
        ];
        let mut position = chapters_pos + chapters.len() as u64;
        for (id, size) in &spec.extra_top_level {
            entries.push((*id, position));
            position += size;
        }
        let next = seek_head(&entries).len() as u64;
        if next == seek_len {
            break;
        }
        seek_len = next;
    }

    let seek = if spec.with_seek_head {
        let mut entries = vec![
            (super::ebml::ID_INFO, info_pos),
            (0x1654_AE6B, tracks_pos),
            (0x1941_A469, attachments_pos),
            (super::ebml::ID_CHAPTERS, chapters_pos),
        ];
        let mut position = chapters_pos + chapters.len() as u64;
        for (id, size) in &spec.extra_top_level {
            entries.push((*id, position));
            position += size;
        }
        seek_head(&entries)
    } else {
        Vec::new()
    };

    let segment_body_len = seek.len() as u64
        + info.len() as u64
        + tracks_header.len() as u64
        + spec.tracks_size
        + attachments_header.len() as u64
        + spec.attachments_size
        + chapters.len() as u64
        + spec
            .extra_top_level
            .iter()
            .map(|(_, size)| *size)
            .sum::<u64>();

    let mut segment_header = encode_id(super::ebml::ID_SEGMENT);
    if spec.unknown_size_segment {
        // All VINT_DATA bits set: the EBML unknown-size form.
        segment_header.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
    } else {
        segment_header.extend_from_slice(&encode_size(segment_body_len));
    }

    let mut builder = FileBuilder::default();
    builder.push_bytes(ebml_header);
    let segment_data_start = builder.len() + segment_header.len() as u64;
    builder.push_bytes(segment_header);
    if spec.with_seek_head {
        builder.push_bytes(seek);
    }
    builder.push_bytes(info);
    builder.push_pad(0x1654_AE6B, spec.tracks_size);
    let attachments_offset = segment_data_start + attachments_pos;
    builder.push_pad(0x1941_A469, spec.attachments_size);
    let chapters_offset = segment_data_start + chapters_pos;
    builder.push_bytes(chapters);
    for (id, size) in &spec.extra_top_level {
        // A real header + a placeholder payload, so the walk sees a genuine size.
        builder.push_pad(*id, *size);
    }
    let attachments_payload_start = attachments_offset + attachments_header.len() as u64;

    BuiltMkv {
        builder,
        chapters_offset,
        attachments_payload_start,
        attachments_size: spec.attachments_size,
    }
}

/// One ISO-BMFF box.
pub(super) fn mp4_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    out
}

/// A `chpl` box with the given `(start in 100 ns, title)` chapters.
pub(super) fn chpl_box(chapters: &[(u64, &str)]) -> Vec<u8> {
    let mut payload = vec![0u8, 0, 0, 0]; // version 0, flags 0
    payload.push(chapters.len() as u8);
    for (start, title) in chapters {
        payload.extend_from_slice(&start.to_be_bytes());
        payload.push(title.len() as u8);
        payload.extend_from_slice(title.as_bytes());
    }
    mp4_box(b"chpl", &payload)
}


/// `n` chapters, each with `variants` `ChapterDisplay`s, one second apart.
///
/// Multi-variant titles are the inflation case the addendum calls out: every
/// `ChapterDisplay` adds a `ChapString` plus two language elements, so the same
/// chapter count can double or triple the element size.
pub(super) fn many_atoms(n: usize, variants: usize) -> Vec<Vec<u8>> {
    (0..n)
        .map(|index| {
            let displays: Vec<Vec<u8>> = (0..variants)
                .map(|variant| display(&format!("Chapter {index} variant {variant}"), Some("eng")))
                .collect();
            atom(index as u64 * 1000, &displays)
        })
        .collect()
}
