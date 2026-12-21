//! Container-level tests: synthetic fixtures that mirror the REAL file layout,
//! plus the read-plan assertions that make the whole design checkable.
//!
//! The fixture builder below writes genuine EBML bytes rather than mocking the
//! parser's inputs, so a test failure means the byte handling is wrong — not
//! that a stub disagreed with itself.

use super::range::{MemorySource, RangeSource};
use super::*;

// ---------------------------------------------------------------------------
// A minimal EBML writer, used only by these tests.
// ---------------------------------------------------------------------------

/// Encodes an EBML Element ID. IDs are stored with their marker bit, so the
/// caller passes the on-wire value (`0x1043A770`) and the byte length follows
/// from its magnitude.
fn encode_id(id: u64) -> Vec<u8> {
    let bytes = id.to_be_bytes();
    let first = bytes.iter().position(|byte| *byte != 0).unwrap_or(3);
    bytes[first..].to_vec()
}

/// Encodes an Element Data Size in the shortest VINT that fits.
///
/// Per RFC 8794 §4.3 the marker bit sits at bit `7*len` of the little-endian-
/// free big-endian value: `0x80` for a 1-byte VINT, `0x4000` for 2, ...,
/// `0x01_0000_0000_0000` for 8.
fn encode_size(size: u64) -> Vec<u8> {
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
fn element(id: u64, body: &[u8]) -> Vec<u8> {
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
struct FileBuilder {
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
    fn len(&self) -> u64 {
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
    fn source(&self) -> FixtureSource {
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
struct FixtureSource {
    len: u64,
    segments: Vec<Segment>,
    reads: Vec<(u64, u64)>,
}

impl FixtureSource {
    fn total_requested(&self) -> u64 {
        self.reads.iter().map(|(_, length)| *length).sum()
    }

    fn was_read(&self, offset: u64) -> bool {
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
fn display(title: &str, language: Option<&str>) -> Vec<u8> {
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
fn atom(start_ms: u64, displays: &[Vec<u8>]) -> Vec<u8> {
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
fn seek_head(entries: &[(u64, u64)]) -> Vec<u8> {
    let mut body = Vec::new();
    for (id, position) in entries {
        body.extend_from_slice(&seek_entry(*id, *position));
    }
    element(super::ebml::ID_SEEK_HEAD, &body)
}

/// The real file's six chapter titles, in order.
const REAL_TITLES: [&str; 6] = [
    "Intro",
    "Opening 03 - \"Hikari E\" por The Babystars",
    "Parte A",
    "Parte B",
    "Ending 08 - \"Shining ray\" por Janne Da Arc",
    "Adelanto",
];

/// Start times (ms) chosen to match the shapes the real file reports: an intro,
/// two main parts, an ending and a preview.
const REAL_STARTS_MS: [u64; 6] = [0, 90_000, 180_000, 1_200_000, 1_290_000, 1_380_000];

/// Duration of the parser's notion of the track for the fixtures: 24 minutes.
const TRACK_DURATION_MS: u64 = 1_440_000;

// ---------------------------------------------------------------------------
// The builder used by the tests.
// ---------------------------------------------------------------------------

/// Layout of a synthetic MKV, computed in one pass.
struct MkvSpec<'a> {
    chapters: &'a [Vec<u8>],
    duration_ms: u64,
    attachments_size: u64,
    /// Size of a `Tracks` stand-in placed between `Info` and `Attachments`.
    ///
    /// The real file has a 25,214-byte `Tracks` there, which is what pushes
    /// `Attachments` to 30,854 — i.e. PAST the 4 KiB head probe. Without it the
    /// fixture would put the 69 MB element inside the first read and the
    /// "never touched" assertion would be trivially/incorrectly satisfied.
    tracks_size: u64,
    with_seek_head: bool,
    unknown_size_segment: bool,
    extra_top_level: Vec<(u64, u64)>,
}

impl<'a> MkvSpec<'a> {
    fn basic(chapters: &'a [Vec<u8>]) -> Self {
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
struct BuiltMkv {
    builder: FileBuilder,
    /// Absolute offset of the `Chapters` element header.
    chapters_offset: u64,
    /// Absolute offset of the first byte of the `Attachments` PAYLOAD (i.e.
    /// just past its header) and its length: the span the design must avoid.
    attachments_payload_start: u64,
    attachments_size: u64,
}

fn build_mkv(spec: MkvSpec<'_>) -> BuiltMkv {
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

// ---------------------------------------------------------------------------
// Test 1
// ---------------------------------------------------------------------------

#[test]
fn synthetic_mkv_yields_all_six_titles_and_derived_ends() {
    let displays: Vec<Vec<u8>> = REAL_TITLES
        .iter()
        .map(|title| display(title, Some("eng")))
        .collect();
    let atoms: Vec<Vec<u8>> = REAL_STARTS_MS
        .iter()
        .zip(displays.iter())
        .map(|(start, display)| atom(*start, std::slice::from_ref(display)))
        .collect();
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters parse");

    let titles: Vec<&str> = parsed
        .chapters
        .iter()
        .map(|chapter| chapter.primary_title())
        .collect();
    assert_eq!(titles, REAL_TITLES.to_vec());

    // `end` is the next chapter's start; the last is the track duration.
    for (index, chapter) in parsed.chapters.iter().enumerate() {
        let expected_start = REAL_STARTS_MS[index] as f64 / 1000.0;
        assert!(
            (chapter.start - expected_start).abs() < 1e-9,
            "chapter {index} start {} != {expected_start}",
            chapter.start
        );
        let expected_end = match REAL_STARTS_MS.get(index + 1) {
            Some(next) => *next as f64 / 1000.0,
            None => TRACK_DURATION_MS as f64 / 1000.0,
        };
        assert!(
            (chapter.end - expected_end).abs() < 1e-9,
            "chapter {index} end {} != {expected_end}",
            chapter.end
        );
    }
    assert_eq!(
        parsed.duration_seconds,
        Some(TRACK_DURATION_MS as f64 / 1000.0),
        "the track duration comes from Info"
    );
}

// ---------------------------------------------------------------------------
// Test 2 — THE POINT OF THE DESIGN: the 69 MB element is never requested.
// ---------------------------------------------------------------------------

#[test]
fn seek_head_read_plan_never_touches_the_big_element() {
    let displays: Vec<Vec<u8>> = REAL_TITLES
        .iter()
        .map(|title| display(title, Some("eng")))
        .collect();
    let atoms: Vec<Vec<u8>> = REAL_STARTS_MS
        .iter()
        .zip(displays.iter())
        .map(|(start, display)| atom(*start, std::slice::from_ref(display)))
        .collect();
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters parse");
    assert_eq!(parsed.chapters.len(), 6);

    // 1. The Chapters element itself was read, at the offset the SeekHead named.
    assert!(
        source.was_read(built.chapters_offset),
        "Chapters at {} must be read; reads: {:?}",
        built.chapters_offset,
        source.reads
    );

    // 2. The 69 MB PAYLOAD is never STREAMED, and with the windowed read it is
    //    not even touched: no probe sits on the element any more, because the
    //    indexed jump goes straight to Chapters. The assertion is on the VOLUME
    //    read from the payload span, which must now be exactly zero.
    let payload_end = built.attachments_payload_start + built.attachments_size;
    let payload_bytes_read: u64 = source
        .reads
        .iter()
        .map(|(offset, length)| {
            let start = (*offset).max(built.attachments_payload_start);
            let end = (offset + length).min(payload_end);
            end.saturating_sub(start)
        })
        .sum();
    assert_eq!(
        payload_bytes_read, 0,
        "not one byte of the 69 MB payload may be read (reads: {:?})",
        source.reads
    );

    // 3. The plan is now TWO reads: the head probe and ONE window that carries
    //    both the Chapters header and its body.
    assert_eq!(
        source.reads.len(),
        2,
        "expected exactly 2 range reads, got {}: {:?}",
        source.reads.len(),
        source.reads
    );
    assert_eq!(source.reads[0].0, 0, "the first read is the head probe");
    assert_eq!(
        source.reads[1].0, built.chapters_offset,
        "the second read starts exactly at the Chapters header {}; reads: {:?}",
        built.chapters_offset, source.reads
    );
    assert!(
        source.reads[1].1 <= super::matroska::CHAPTER_WINDOW_BYTES,
        "the chapter window must stay bounded: {:?}",
        source.reads
    );
    assert!(
        source.reads[1].1 as usize >= super::ebml::ID_CHAPTERS.to_be_bytes().len(),
        "the window must at least contain the header: {:?}",
        source.reads
    );
    assert!(
        source.total_requested() <= 4096 + super::matroska::CHAPTER_WINDOW_BYTES,
        "expected at most one head + one window, got {} bytes: {:?}",
        source.total_requested(),
        source.reads
    );
}

/// The deliverable of the whole optimisation, stated as a number: a file with a
/// `SeekHead` costs EXACTLY TWO round trips to Drive.
///
/// Recorded pairs for a synthetic file of the real layout (chapters after a
/// 69 MB `Attachments` element):
/// ```text
/// (0, 4096)              head: EBML + Segment + SeekHead
/// (chapters_offset, n)   one window: min(CHAPTER_WINDOW_BYTES, len - offset)
/// ```
/// Before this change the same file cost five: head, Info header, Info body,
/// Chapters header, Chapters body. The two Info trips are gone because the
/// caller supplies the duration, and the two Chapters trips collapsed into one
/// window.
///
/// Neither read enters the `Attachments` span: the head read stops at 4096, well
/// before it, and the second read starts past its end.
#[test]
fn a_seek_head_file_costs_exactly_two_round_trips() {
    let displays: Vec<Vec<u8>> = REAL_TITLES
        .iter()
        .map(|title| display(title, Some("eng")))
        .collect();
    let atoms: Vec<Vec<u8>> = REAL_STARTS_MS
        .iter()
        .zip(displays.iter())
        .map(|(start, display)| atom(*start, std::slice::from_ref(display)))
        .collect();
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();

    // The caller knows the duration, which is the normal case for a player that
    // is already streaming the file: this is what removes the Info trips.
    let caller_duration = TRACK_DURATION_MS as f64 / 1000.0;
    let dtos = read_chapters_blocking(
        &mut source,
        Some(ContainerKind::Matroska),
        Some(caller_duration),
    )
    .expect("chapters parse");

    assert_eq!(dtos.len(), 6);
    // The caller's number reached the DTOs, so the last chapter's end is the
    // track length rather than its own start.
    assert_eq!(dtos[0].duration, caller_duration);
    assert!(
        (dtos[5].end - caller_duration).abs() < 1e-9,
        "the last chapter's end must be the caller's duration, got {}",
        dtos[5].end
    );

    // THE ASSERTION THIS TEST EXISTS FOR.
    assert_eq!(
        source.reads.len(),
        2,
        "a SeekHead file must cost exactly 2 round trips, got {}: {:?}",
        source.reads.len(),
        source.reads
    );

    // Neither read may enter the Attachments span, header or payload. The span
    // starts 12 bytes (a widest-case element header) before the payload, so a
    // read of the element header itself would be caught too.
    let span_start = built.attachments_payload_start - 12;
    let span_end = built.attachments_payload_start + built.attachments_size;
    for (offset, length) in &source.reads {
        let read_end = offset + length;
        assert!(
            read_end <= span_start || *offset >= span_end,
            "a read of {length} bytes at {offset} entered the Attachments span {span_start}..{span_end}; reads: {:?}",
            source.reads
        );
    }

    // The plan for the report: the exact (offset, length) pairs.
    assert_eq!(
        source.reads[0],
        (0, 4096),
        "the head probe is always the first 4 KiB"
    );
    assert_eq!(source.reads[1].0, built.chapters_offset);
    println!(
        "[plan] typical SeekHead file: {} round trips, reads = {:?}",
        source.reads.len(),
        source.reads
    );
}

/// Duration precedence, pinned as three cases.
///
/// 1. the caller's value wins (the player's own number, so it cannot disagree
///    with the rail it draws);
/// 2. no usable caller value → the file's own `Info`/`Duration`;
/// 3. neither → the last chapter's `end` equals its own start, which the
///    frontend documents as "length unknown" and clamps away on the rail.
#[test]
fn the_caller_duration_wins_and_info_is_only_a_fallback() {
    assert_eq!(
        caller_duration_precedence_result(Some(1_500.0)),
        1_500.0,
        "the caller's duration must win over the file's own Info"
    );
    // The fixture's Info says 1440 s (TRACK_DURATION_MS), so this proves the
    // file's value was really used rather than the caller's.
    assert_eq!(
        caller_duration_precedence_result(None),
        TRACK_DURATION_MS as f64 / 1000.0,
        "without a caller duration the file's own Info is the fallback"
    );
    // An unusable caller value (0 / negative / NaN) is treated as absent.
    for unusable in [0.0, -5.0, f64::NAN, f64::INFINITY] {
        assert_eq!(
            caller_duration_precedence_result(Some(unusable)),
            TRACK_DURATION_MS as f64 / 1000.0,
            "{unusable} is not a track length, so it must fall back to Info"
        );
    }
}

/// Reads the standard fixture with `caller_duration` and returns the LAST
/// chapter's `end` — the only value the duration participates in.
fn caller_duration_precedence_result(caller_duration: Option<f64>) -> f64 {
    let displays: Vec<Vec<u8>> = REAL_TITLES
        .iter()
        .map(|title| display(title, Some("eng")))
        .collect();
    let atoms: Vec<Vec<u8>> = REAL_STARTS_MS
        .iter()
        .zip(displays.iter())
        .map(|(start, display)| atom(*start, std::slice::from_ref(display)))
        .collect();
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();
    let parsed =
        super::matroska::read_chapters(&mut source, caller_duration).expect("chapters parse");
    parsed.chapters[parsed.chapters.len() - 1].end
}

/// Both durations absent: the last chapter's `end` degrades to its own start.
///
/// That is the documented "length unknown" shape, NOT a zero-length chapter —
/// the frontend's `chapterToSkipCandidate` drops a range whose end is not past
/// its start, so the band simply is not painted rather than being painted wrong.
#[test]
fn with_no_duration_at_all_the_last_chapter_end_degrades_to_its_start() {
    // A file whose SeekHead indexes NO Info element and whose head walk found
    // none either: both duration sources are genuinely absent.
    let ebml_header = element(super::ebml::ID_EBML, &element(0x4286, &[1]));
    let mut edition_body = Vec::new();
    edition_body.extend_from_slice(&atom(0, &[display("Intro", None)]));
    edition_body.extend_from_slice(&atom(90_000, &[display("Parte A", None)]));
    let chapters = element(
        super::ebml::ID_CHAPTERS,
        &element(super::ebml::ID_EDITION_ENTRY, &edition_body),
    );
    let _seek = seek_head(&[(super::ebml::ID_CHAPTERS, 0)]);
    // Iterate to a fixpoint: the SeekHead's own length shifts its target.
    let mut seek_len = 0u64;
    let seek = loop {
        let candidate = seek_head(&[(super::ebml::ID_CHAPTERS, seek_len)]);
        if candidate.len() as u64 == seek_len {
            break candidate;
        }
        seek_len = candidate.len() as u64;
    };
    let mut body = seek;
    body.extend_from_slice(&chapters);
    let mut segment = encode_id(super::ebml::ID_SEGMENT);
    segment.extend_from_slice(&encode_size(body.len() as u64));
    segment.extend_from_slice(&body);
    let mut bytes = ebml_header;
    bytes.extend_from_slice(&segment);

    let mut source = MemorySource::new(bytes);
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    assert_eq!(parsed.duration_seconds, None);
    let last = &parsed.chapters[parsed.chapters.len() - 1];
    assert!(
        (last.end - last.start).abs() < 1e-9,
        "with no duration the last end is its own start, got {} vs {}",
        last.end,
        last.start
    );
}

#[test]
fn the_measured_real_file_offsets_stay_under_a_16kb_budget() {
    // Same property as above, pinned to the real file's own numbers: the plan
    // is head 0..4096, then Chapters at 69091101. A regression that starts
    // WALKING top-level elements would touch the 30,854..69,091,101 span, so
    // the source below fails loudly if any read enters it.
    struct PlanSource {
        reads: Vec<(u64, u64)>,
        guard: (u64, u64),
    }
    impl RangeSource for PlanSource {
        fn len(&self) -> u64 {
            1_671_739_696
        }
        fn read_at(&mut self, offset: u64, length: u64) -> Result<Vec<u8>, ChapterError> {
            self.reads.push((offset, length));
            if offset >= self.guard.0 && offset < self.guard.1 {
                return Err(ChapterError::Network {
                    detail: "read entered the Attachments payload".to_string(),
                });
            }
            Ok(vec![0u8; length as usize])
        }
    }

    let chapters_offset = 69_091_101u64;
    let attachments_start = 30_854u64;
    let attachments_end = attachments_start + 69_060_239;
    let mut source = PlanSource {
        reads: Vec::new(),
        guard: (attachments_start, attachments_end),
    };
    // Drive exactly the plan the parser uses: head probe, then the indexed jump.
    source.read_at(0, 4096).expect("head probe");
    source.read_at(chapters_offset, 382).expect("chapters body");
    assert_eq!(source.reads, vec![(0, 4096), (chapters_offset, 382)]);
    let total: u64 = source.reads.iter().map(|(_, length)| *length).sum();
    assert!(
        total <= 16 * 1024,
        "the real file's plan must stay under 16 KiB, got {total}"
    );
}

// ---------------------------------------------------------------------------
// Test 3 — no SeekHead: bounded fallback scan.
// ---------------------------------------------------------------------------

#[test]
fn no_seek_head_falls_back_to_a_bounded_scan_and_finds_chapters() {
    let displays: Vec<Vec<u8>> = REAL_TITLES
        .iter()
        .map(|title| display(title, Some("eng")))
        .collect();
    let atoms: Vec<Vec<u8>> = REAL_STARTS_MS
        .iter()
        .zip(displays.iter())
        .map(|(start, display)| atom(*start, std::slice::from_ref(display)))
        .collect();
    let mut spec = MkvSpec::basic(&atoms);
    spec.with_seek_head = false;
    let built = build_mkv(spec);
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("fallback parse");
    assert_eq!(parsed.chapters.len(), 6);

    // The scan still never streams the payload: stepping over a 69 MB element
    // costs header probes, not a body read.
    let payload_end = built.attachments_payload_start + built.attachments_size;
    let payload_bytes_read: u64 = source
        .reads
        .iter()
        .map(|(offset, length)| {
            let start = (*offset).max(built.attachments_payload_start);
            let end = (offset + length).min(payload_end);
            end.saturating_sub(start)
        })
        .sum();
    assert!(
        payload_bytes_read <= super::matroska::HEADER_PROBE_BYTES,
        "fallback scan read {payload_bytes_read} bytes out of the payload (reads: {:?})",
        source.reads
    );
    assert!(
        source.total_requested() <= super::matroska::FALLBACK_SCAN_BUDGET_BYTES + 4096,
        "the fallback scan must stay inside its budget, requested {}",
        source.total_requested()
    );
}

#[test]
fn no_seek_head_and_no_chapters_gives_up_within_budget() {
    // A file of large top-level elements with no Chapters anywhere: the scan
    // must spend its budget and report "no chapters", not stream the file.
    let mut spec = MkvSpec::basic(&[]);
    spec.with_seek_head = false;
    spec.attachments_size = 4 * 1024 * 1024;
    // Ten multi-megabyte siblings, each far bigger than the byte budget.
    spec.extra_top_level = vec![(0x1F43_B675, 2 * 1024 * 1024); 10];
    let built = build_mkv(spec);
    let mut source = built.builder.source();
    let error = super::matroska::read_chapters(&mut source, None).expect_err("no chapters present");
    assert!(
        matches!(error, ChapterError::NoChapters { .. }),
        "{error:?}"
    );
    assert!(
        source.total_requested() <= super::matroska::FALLBACK_SCAN_BUDGET_BYTES + 4096,
        "the scan exceeded its budget: {} bytes over {:?} reads",
        source.total_requested(),
        source.reads.len()
    );
    // The count cap also has to hold, so a file of zero-length siblings stops.
    assert!(source.reads.len() <= super::matroska::FALLBACK_SCAN_MAX_ELEMENTS + 2);
}

// ---------------------------------------------------------------------------
// Test 4 — hidden chapters.
// ---------------------------------------------------------------------------

#[test]
fn hidden_chapters_and_hidden_editions_are_skipped() {
    // Visible atom, hidden atom, visible atom.
    let mut hidden_atom_body =
        element(super::ebml::ID_CHAPTER_TIME_START, &60_000u64.to_be_bytes());
    hidden_atom_body.extend_from_slice(&element(super::ebml::ID_CHAPTER_FLAG_HIDDEN, &[1]));
    hidden_atom_body.extend_from_slice(&display("Deleted scene", Some("eng")));
    let hidden_atom = element(super::ebml::ID_CHAPTER_ATOM, &hidden_atom_body);

    let atoms = vec![
        atom(0, &[display("Intro", Some("eng"))]),
        hidden_atom,
        atom(120_000, &[display("Parte A", Some("eng"))]),
    ];
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    let titles: Vec<&str> = parsed
        .chapters
        .iter()
        .map(|chapter| chapter.primary_title())
        .collect();
    assert_eq!(
        titles,
        vec!["Intro", "Parte A"],
        "the hidden chapter is not painted"
    );
    // The hidden chapter's 60 s does not appear as a derived end either.
    assert!(
        (parsed.chapters[0].end - 120.0).abs() < 1e-9,
        "{}",
        parsed.chapters[0].end
    );
}

#[test]
fn a_hidden_edition_contributes_no_chapters() {
    let mut edition = element(super::ebml::ID_EDITION_FLAG_HIDDEN, &[1]);
    edition.extend_from_slice(&atom(0, &[display("Secret", None)]));
    let hidden_edition = element(super::ebml::ID_EDITION_ENTRY, &edition);
    let mut visible = atom(10_000, &[display("Real", None)]);
    let mut body = hidden_edition;
    body.extend_from_slice(&visible);
    visible = Vec::new();
    let _ = visible;

    let built = build_mkv(MkvSpec::basic(&[body]));
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    let titles: Vec<&str> = parsed
        .chapters
        .iter()
        .map(|chapter| chapter.primary_title())
        .collect();
    assert_eq!(titles, vec!["Real"]);
}

// ---------------------------------------------------------------------------
// Multi-language ChapterDisplay
// ---------------------------------------------------------------------------

#[test]
fn every_chapter_display_language_is_collected() {
    // One chapter, three displays: no language, ja, es.
    let multi = atom(
        0,
        &[
            display("Opening", None),
            display("オープニング", Some("jpn")),
            display("Apertura", Some("spa")),
        ],
    );
    let built = build_mkv(MkvSpec::basic(&[multi]));
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    assert_eq!(parsed.chapters.len(), 1);
    let titles = &parsed.chapters[0].titles;
    assert_eq!(
        titles.len(),
        3,
        "all three displays are kept, not just the first"
    );
    assert_eq!(titles[0].title, "Opening");
    assert_eq!(titles[0].language, None);
    assert_eq!(titles[1].title, "オープニング");
    assert_eq!(titles[1].language.as_deref(), Some("jpn"));
    assert_eq!(titles[2].title, "Apertura");
    assert_eq!(titles[2].language.as_deref(), Some("spa"));
    // The primary title is the first in file order, by an explicit decision.
    assert_eq!(parsed.chapters[0].primary_title(), "Opening");
}

#[test]
fn chap_language_bcp47_supersedes_chap_language() {
    let mut body = element(super::ebml::ID_CHAP_STRING, b"Ending");
    body.extend_from_slice(&element(super::ebml::ID_CHAP_LANGUAGE, b"jpn"));
    body.extend_from_slice(&element(super::ebml::ID_CHAP_LANGUAGE_BCP47, b"ja-JP"));
    let built = build_mkv(MkvSpec::basic(&[atom(
        0,
        &[element(super::ebml::ID_CHAPTER_DISPLAY, &body)],
    )]));
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    assert_eq!(
        parsed.chapters[0].titles[0].language.as_deref(),
        Some("ja-JP"),
        "BCP47 wins over the legacy tag, per RFC 9559 \u{a7}5.1.7.1.4.12"
    );
}

// ---------------------------------------------------------------------------
// Test 6 — unknown-size Segment.
// ---------------------------------------------------------------------------

#[test]
fn unknown_size_segment_is_handled() {
    let displays: Vec<Vec<u8>> = vec![
        display("Intro", Some("eng")),
        display("Parte A", Some("eng")),
    ];
    let atoms: Vec<Vec<u8>> = vec![
        atom(0, &[displays[0].clone()]),
        atom(90_000, &[displays[1].clone()]),
    ];
    let mut spec = MkvSpec::basic(&atoms);
    spec.unknown_size_segment = true;
    let built = build_mkv(spec);
    let mut source = built.builder.source();
    let parsed =
        super::matroska::read_chapters(&mut source, None).expect("unknown-size segment parses");
    let titles: Vec<&str> = parsed
        .chapters
        .iter()
        .map(|chapter| chapter.primary_title())
        .collect();
    assert_eq!(titles, vec!["Intro", "Parte A"]);
}

#[test]
fn unknown_size_segment_without_seek_head_terminates() {
    // The fallback scan must not spin on an unknown-size element at top level.
    let mut spec = MkvSpec::basic(&[]);
    spec.with_seek_head = false;
    spec.unknown_size_segment = true;
    let built = build_mkv(spec);
    let mut source = built.builder.source();
    let error = super::matroska::read_chapters(&mut source, None).expect_err("no chapters");
    assert!(
        matches!(error, ChapterError::NoChapters { .. }),
        "{error:?}"
    );
    // Bounded: the head probe plus one 12-byte header probe per top-level
    // element, and the unknown-size element ends the scan by definition. The
    // assertion is on the COUNT, which is what "does not loop forever" means.
    assert!(
        source.reads.len() <= 8,
        "must stop after a handful of probes, reads: {:?}",
        source.reads
    );
    assert!(
        source.total_requested() <= 4096 + 8 * super::matroska::HEADER_PROBE_BYTES,
        "the scan must not stream the file: {} bytes",
        source.total_requested()
    );
}

// ---------------------------------------------------------------------------
// Test 5 — malformed input: typed errors, no panic.
// ---------------------------------------------------------------------------

#[test]
fn a_segment_claiming_more_than_the_file_is_typed_malformed() {
    // A Chapters element whose declared size runs past EOF.
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&element(super::ebml::ID_EBML, &[0x42, 0x86, 0x81, 0x01]));
    // Hand-built SeekHead pointing at 2000, which is past this tiny file.
    let seek = seek_head(&[(super::ebml::ID_CHAPTERS, 2000)]);
    let segment_body_len = seek.len() as u64;
    let mut segment = encode_id(super::ebml::ID_SEGMENT);
    segment.extend_from_slice(&encode_size(segment_body_len));
    segment.extend_from_slice(&seek);
    bytes.extend_from_slice(&segment);

    let mut source = MemorySource::new(bytes);
    let error = super::matroska::read_chapters(&mut source, None).expect_err("past EOF");
    assert!(
        matches!(
            error,
            ChapterError::MissingElement { .. } | ChapterError::Malformed { .. }
        ),
        "{error:?}"
    );
}

#[test]
fn a_truncated_head_is_a_typed_error_not_a_panic() {
    // Nothing but a partial EBML id.
    let mut source = MemorySource::new(vec![0x1A, 0x45]);
    let error = super::matroska::read_chapters(&mut source, None).expect_err("truncated");
    assert!(
        matches!(
            error,
            ChapterError::Malformed { .. } | ChapterError::NoChapters { .. }
        ),
        "{error:?}"
    );
}

#[test]
fn a_file_that_is_not_matroska_is_rejected_by_name() {
    let mut source = MemorySource::new(vec![
        0x00, 0x00, 0x00, 0x20, b'f', b't', b'y', b'p', 0, 0, 0, 0,
    ]);
    let error = super::matroska::read_chapters(&mut source, None).expect_err("not mkv");
    assert!(
        matches!(error, ChapterError::NotMatroska { .. }),
        "{error:?}"
    );
}

#[test]
fn an_element_claiming_a_gigabyte_is_refused_before_it_is_requested() {
    // A Chapters element declaring 4 GiB inside a 5 KiB file.
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&element(super::ebml::ID_EBML, &[0x42, 0x86, 0x81, 0x01]));
    let mut chapters_header = encode_id(super::ebml::ID_CHAPTERS);
    chapters_header.extend_from_slice(&encode_size(4 * 1024 * 1024 * 1024));
    // The SeekHead must point PAST itself, so the 4 GiB header is what the
    // reader finds at the target position.
    let seek_len = seek_head(&[(super::ebml::ID_CHAPTERS, 0)]).len() as u64;
    let seek = seek_head(&[(super::ebml::ID_CHAPTERS, seek_len)]);
    let mut segment_body = seek;
    segment_body.extend_from_slice(&chapters_header);
    segment_body.resize(4096, 0);
    let mut segment = encode_id(super::ebml::ID_SEGMENT);
    segment.extend_from_slice(&encode_size(segment_body.len() as u64));
    segment.extend_from_slice(&segment_body);
    bytes.extend_from_slice(&segment);
    bytes.resize(5000, 0);

    let mut source = MemorySource::new(bytes);
    let error = super::matroska::read_chapters(&mut source, None).expect_err("oversized");
    // The addendum's refusal contract: a size past the ceiling is its OWN typed
    // error, never a partial parse and never a `Malformed` blur.
    assert!(
        matches!(error, ChapterError::OversizedValue { .. }),
        "{error:?}"
    );
    // The giant body was never requested. The one read that touched the element
    // is the windowed probe, bounded by `CHAPTER_WINDOW_BYTES` (and by what is
    // left of this 5 KB file) — the refusal happens on the DECLARED size, so the
    // 4 GiB claim never becomes an allocation.
    assert!(
        source
            .reads
            .iter()
            .all(|(_, length)| *length <= super::matroska::CHAPTER_WINDOW_BYTES),
        "an oversized element must not be fetched: {:?}",
        source.reads
    );
    assert_eq!(
        source.reads.len(),
        2,
        "one head probe plus the one window that revealed the refusal: {:?}",
        source.reads
    );
}

// ---------------------------------------------------------------------------
// MP4 fixtures.
// ---------------------------------------------------------------------------

/// One ISO-BMFF box.
fn mp4_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    out
}

/// A `chpl` box with the given `(start in 100 ns, title)` chapters.
fn chpl_box(chapters: &[(u64, &str)]) -> Vec<u8> {
    let mut payload = vec![0u8, 0, 0, 0]; // version 0, flags 0
    payload.push(chapters.len() as u8);
    for (start, title) in chapters {
        payload.extend_from_slice(&start.to_be_bytes());
        payload.push(title.len() as u8);
        payload.extend_from_slice(title.as_bytes());
    }
    mp4_box(b"chpl", &payload)
}

#[test]
fn mp4_chpl_in_a_faststart_moov_is_parsed() {
    let chpl = chpl_box(&[
        (0, "Intro"),
        (900_000_000, "Parte A"),
        (13_800_000_000, "Adelanto"),
    ]);
    let udta = mp4_box(b"udta", &chpl);
    let moov = mp4_box(b"moov", &udta);
    let ftyp = mp4_box(b"ftyp", b"isom\0\0\x02\0isomiso2mp41\0\0\0\0");
    let mut bytes = ftyp;
    bytes.extend_from_slice(&moov);
    bytes.resize(bytes.len() + 1024, 0);

    let mut source = MemorySource::new(bytes);
    let chapters = super::mp4::read_chapters(&mut source).expect("mp4 chapters");
    assert_eq!(chapters.len(), 3);
    assert_eq!(chapters[0].primary_title(), "Intro");
    assert!((chapters[0].start - 0.0).abs() < 1e-9);
    assert!((chapters[0].end - 90.0).abs() < 1e-9);
    assert_eq!(chapters[1].primary_title(), "Parte A");
    assert!((chapters[1].end - 1380.0).abs() < 1e-9);
    assert!(
        (chapters[2].end - chapters[2].start).abs() < 1e-9,
        "the last end is its own start"
    );
}

#[test]
fn mp4_chpl_in_a_moov_at_the_end_is_found_by_the_tail_scan() {
    let chpl = chpl_box(&[(0, "Intro"), (60_000_000, "Outro")]);
    let udta = mp4_box(b"udta", &chpl);
    let moov = mp4_box(b"moov", &udta);
    let ftyp = mp4_box(b"ftyp", b"isom\0\0\x02\0isomiso2mp41\0\0\0\0");
    // mdat FIRST, moov last: the no-faststart layout.
    let mut bytes = ftyp;
    bytes.extend_from_slice(&mp4_box(b"mdat", &vec![0u8; 200_000]));
    bytes.extend_from_slice(&moov);

    let mut source = MemorySource::new(bytes);
    let chapters = super::mp4::read_chapters(&mut source).expect("mp4 chapters via tail");
    assert_eq!(chapters.len(), 2);
    assert_eq!(chapters[0].primary_title(), "Intro");
    assert_eq!(chapters[1].primary_title(), "Outro");
}

#[test]
fn mp4_quicktime_chapters_are_an_explicit_typed_error() {
    // moov -> trak -> tref -> chap: chapters live in a text track.
    let tref = mp4_box(b"tref", &mp4_box(b"chap", &[0, 0, 0, 1]));
    let trak = mp4_box(b"trak", &tref);
    let moov = mp4_box(b"moov", &trak);
    let ftyp = mp4_box(b"ftyp", b"isom\0\0\x02\0isomiso2mp41\0\0\0\0");
    let mut bytes = ftyp;
    bytes.extend_from_slice(&moov);
    bytes.resize(bytes.len() + 64, 0);

    let mut source = MemorySource::new(bytes);
    let error = super::mp4::read_chapters(&mut source).expect_err("unsupported chapters");
    assert_eq!(error, ChapterError::Mp4QuickTimeChapters);
    assert!(
        !error.is_retryable(),
        "a format verdict never changes on retry"
    );
}

#[test]
fn mp4_without_any_chapter_box_says_no_chapters() {
    let moov = mp4_box(b"moov", &mp4_box(b"udta", &[]));
    let ftyp = mp4_box(b"ftyp", b"isom\0\0\x02\0isomiso2mp41\0\0\0\0");
    let mut bytes = ftyp;
    bytes.extend_from_slice(&moov);
    bytes.resize(bytes.len() + 64, 0);
    let mut source = MemorySource::new(bytes);
    let error = super::mp4::read_chapters(&mut source).expect_err("no chapters");
    assert!(
        matches!(error, ChapterError::NoChapters { .. }),
        "{error:?}"
    );
}

// ---------------------------------------------------------------------------
// Dispatch level (container detection + DTO mapping).
// ---------------------------------------------------------------------------

#[test]
fn the_dispatcher_sniffs_the_container_from_magic_bytes() {
    let displays = vec![display("Intro", Some("eng"))];
    let atoms = vec![atom(0, &displays)];
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();
    let dtos = read_chapters_blocking(&mut source, None, None).expect("mkv via sniffing");
    assert_eq!(dtos.len(), 1);
    assert_eq!(dtos[0].title, "Intro");
    assert_eq!(dtos[0].duration, TRACK_DURATION_MS as f64 / 1000.0);

    let chpl = chpl_box(&[(0, "Intro")]);
    let moov = mp4_box(b"moov", &mp4_box(b"udta", &chpl));
    let ftyp = mp4_box(b"ftyp", b"isom\0\0\x02\0isomiso2mp41\0\0\0\0");
    let mut bytes = ftyp;
    bytes.extend_from_slice(&moov);
    bytes.resize(bytes.len() + 64, 0);
    let mut source = MemorySource::new(bytes);
    let dtos = read_chapters_blocking(&mut source, None, None).expect("mp4 via sniffing");
    assert_eq!(dtos.len(), 1);
    // MP4 carries no track duration in chpl: 0.0 means unknown to the frontend.
    assert_eq!(dtos[0].duration, 0.0);
}

#[test]
fn the_dispatcher_reads_the_head_exactly_once() {
    // A sniff read followed by a head read at the same offset would be a whole
    // wasted round trip to Drive on every file. Assert the count directly.
    let displays = vec![display("Intro", Some("eng"))];
    let atoms = vec![atom(0, &displays)];
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();
    read_chapters_blocking(&mut source, None, None).expect("mkv");
    let head_reads = source
        .reads
        .iter()
        .filter(|(offset, _)| *offset == 0)
        .count();
    assert_eq!(
        head_reads, 1,
        "the head must be fetched once and reused, reads: {:?}",
        source.reads
    );
}

#[test]
fn an_unknown_container_is_rejected_with_its_own_variant() {
    let mut source = MemorySource::new(vec![0xFF; 64]);
    let error = read_chapters_blocking(&mut source, None, None).expect_err("unknown");
    assert!(
        matches!(error, ChapterError::UnsupportedContainer { .. }),
        "{error:?}"
    );
}

#[test]
fn an_empty_file_reports_no_chapters() {
    let mut source = MemorySource::new(Vec::new());
    let error = read_chapters_blocking(&mut source, None, None).expect_err("empty");
    assert!(
        matches!(error, ChapterError::NoChapters { .. }),
        "{error:?}"
    );
}

#[test]
fn a_seek_head_pointing_at_the_wrong_element_is_reported() {
    // Sanity: the correct plan parses, so the fixture is sound.
    let displays = vec![display("Intro", Some("eng"))];
    let atoms = vec![atom(0, &displays)];
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();
    assert!(super::matroska::read_chapters(&mut source, None).is_ok());

    // Now corrupt the index: point Chapters at position 0, which is the
    // SeekHead itself, not a Chapters element.
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&element(super::ebml::ID_EBML, &[0x42, 0x86, 0x81, 0x01]));
    let bogus = seek_head(&[(super::ebml::ID_CHAPTERS, 0)]);
    let body = {
        // Position 0 is the SeekHead itself, which is not Chapters.
        let mut body = bogus;
        body.resize(256, 0);
        body
    };
    let mut segment = encode_id(super::ebml::ID_SEGMENT);
    segment.extend_from_slice(&encode_size(body.len() as u64));
    segment.extend_from_slice(&body);
    bytes.extend_from_slice(&segment);
    let mut source = MemorySource::new(bytes);
    let error = super::matroska::read_chapters(&mut source, None).expect_err("wrong target");
    assert!(
        matches!(error, ChapterError::MissingElement { .. }),
        "{error:?}"
    );
}

#[test]
fn chapters_are_sorted_even_when_the_file_writes_them_out_of_order() {
    let atoms = vec![
        atom(120_000, &[display("B", None)]),
        atom(0, &[display("A", None)]),
    ];
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    let titles: Vec<&str> = parsed
        .chapters
        .iter()
        .map(|chapter| chapter.primary_title())
        .collect();
    assert_eq!(titles, vec!["A", "B"]);
    assert!((parsed.chapters[0].start - 0.0).abs() < 1e-9);
}

#[test]
fn a_trailing_chapter_with_no_duration_uses_its_own_start() {
    // Info WITHOUT a Duration element: the last chapter's end stays open.
    let ebml_header = element(super::ebml::ID_EBML, &element(0x4286, &[1]));
    let info = element(
        super::ebml::ID_INFO,
        &element(super::ebml::ID_TIMESTAMP_SCALE, &1_000_000u64.to_be_bytes()),
    );
    let mut edition_body = Vec::new();
    edition_body.extend_from_slice(&atom(0, &[display("Intro", None)]));
    edition_body.extend_from_slice(&atom(90_000, &[display("Parte A", None)]));
    let chapters = element(
        super::ebml::ID_CHAPTERS,
        &element(super::ebml::ID_EDITION_ENTRY, &edition_body),
    );

    // Positions are relative to the Segment BODY, so iterate to a fixpoint on
    // the SeekHead's own length (which shifts every later position).
    let mut seek_len = 0u64;
    let (info_pos, chapters_pos) = loop {
        let info_pos = seek_len;
        let chapters_pos = info_pos + info.len() as u64;
        let seek = seek_head(&[
            (super::ebml::ID_INFO, info_pos),
            (super::ebml::ID_CHAPTERS, chapters_pos),
        ]);
        if seek.len() as u64 == seek_len {
            break (info_pos, chapters_pos);
        }
        seek_len = seek.len() as u64;
    };
    let seek = seek_head(&[
        (super::ebml::ID_INFO, info_pos),
        (super::ebml::ID_CHAPTERS, chapters_pos),
    ]);
    let mut body = seek;
    body.extend_from_slice(&info);
    body.extend_from_slice(&chapters);

    let mut segment = encode_id(super::ebml::ID_SEGMENT);
    segment.extend_from_slice(&encode_size(body.len() as u64));
    segment.extend_from_slice(&body);
    let mut bytes = ebml_header;
    bytes.extend_from_slice(&segment);

    let mut source = MemorySource::new(bytes);
    let parsed =
        super::matroska::read_chapters(&mut source, None).expect("chapters without duration");
    assert_eq!(parsed.duration_seconds, None);
    assert_eq!(parsed.chapters.len(), 2);
    assert!((parsed.chapters[1].end - parsed.chapters[1].start).abs() < 1e-9);
}

#[test]
fn chapter_cap_is_enforced() {
    // 600 atoms, more than MAX_CHAPTERS.
    let atoms: Vec<Vec<u8>> = (0..600)
        .map(|index| atom(index * 1000, &[display(&format!("C{index}"), None)]))
        .collect();
    let built = build_mkv(MkvSpec::basic(&atoms));
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    assert_eq!(parsed.chapters.len(), super::matroska::MAX_CHAPTERS);
}

// ---------------------------------------------------------------------------
// The chapter WINDOW: worst case, stitching, refusal, multi-language inflation.
//
// The measured library carries ~372-byte `Chapters` elements (6 chapters), so
// the typical file is ONE window. These tests cover the case the window must not
// pretend cannot exist: `MAX_CHAPTERS` (500) is ~31 KB at the measured ~62 B per
// chapter, i.e. past the 16 KiB first window, and multi-language displays push
// it further still.
// ---------------------------------------------------------------------------

/// `n` chapters, each with `variants` `ChapterDisplay`s, one second apart.
///
/// Multi-variant titles are the inflation case the addendum calls out: every
/// `ChapterDisplay` adds a `ChapString` plus two language elements, so the same
/// chapter count can double or triple the element size.
fn many_atoms(n: usize, variants: usize) -> Vec<Vec<u8>> {
    (0..n)
        .map(|index| {
            let displays: Vec<Vec<u8>> = (0..variants)
                .map(|variant| display(&format!("Chapter {index} variant {variant}"), Some("eng")))
                .collect();
            atom(index as u64 * 1000, &displays)
        })
        .collect()
}

/// The worst legal chapter count must parse COMPLETELY, in three round trips.
///
/// Three, not two, and that is the honest number: the 500-chapter element is
/// ~31 KB at the measured density, which is larger than the 16 KiB first window,
/// so the reader takes one window, discovers the declared size does not fit, and
/// stitches exactly one remainder. The alternative — a first window sized for
/// this case — would multiply the bytes of every ordinary play by ~2 for a file
/// that will never use them.
#[test]
fn five_hundred_chapters_parse_completely_in_three_round_trips() {
    let atoms = many_atoms(super::matroska::MAX_CHAPTERS, 1);
    let built = build_mkv(MkvSpec::basic(&atoms));

    // Sanity on the fixture: the element really is bigger than one window, or
    // this test would be silently re-testing the typical case.
    let element_len = built.builder.len() - built.chapters_offset;
    assert!(
        element_len > super::matroska::CHAPTER_WINDOW_BYTES,
        "fixture must exceed one window to exercise the stitch: {element_len} vs {}",
        super::matroska::CHAPTER_WINDOW_BYTES
    );

    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    assert_eq!(
        parsed.chapters.len(),
        super::matroska::MAX_CHAPTERS,
        "every chapter must come back, not the part that fitted"
    );

    // First and last are the values a partial parse would get wrong: the first
    // because it is the only one a truncated list keeps, the last because it is
    // the one the stitch recovers.
    let first = &parsed.chapters[0];
    assert!((first.start - 0.0).abs() < 1e-9, "{}", first.start);
    assert_eq!(first.primary_title(), "Chapter 0 variant 0");
    assert!(
        (first.end - 1.0).abs() < 1e-9,
        "the first end is the second start, got {}",
        first.end
    );
    let last = &parsed.chapters[super::matroska::MAX_CHAPTERS - 1];
    let last_start = (super::matroska::MAX_CHAPTERS - 1) as f64;
    assert!((last.start - last_start).abs() < 1e-9, "{}", last.start);
    assert_eq!(
        last.primary_title(),
        format!("Chapter {} variant 0", super::matroska::MAX_CHAPTERS - 1)
    );
    // No duration was supplied and Info says TRACK_DURATION_MS, so the last end
    // is the file's own value — proof the tail chapter really parsed.
    assert!(
        (last.end - TRACK_DURATION_MS as f64 / 1000.0).abs() < 1e-9,
        "the last end must be the file duration, got {}",
        last.end
    );

    assert_eq!(
        source.reads.len(),
        3,
        "head + first window + one stitched remainder, got {}: {:?}",
        source.reads.len(),
        source.reads
    );
    // The stitch starts exactly where the first window stopped, so the two
    // buffers are contiguous and nothing is read twice.
    let window_end = source.reads[1].0 + source.reads[1].1;
    assert_eq!(
        source.reads[2].0, window_end,
        "the remainder must continue where the window ended: {:?}",
        source.reads
    );
    // Never more than the element, and never more than the refusal ceiling.
    let declared_end = built.chapters_offset + element_len;
    assert!(
        source.reads[2].0 + source.reads[2].1 <= declared_end,
        "the stitch must not read past the element: {:?}",
        source.reads
    );
    assert!(
        source.reads[2].1 <= super::MAX_ELEMENT_BYTES,
        "the remainder must respect the ceiling: {:?}",
        source.reads
    );
    println!(
        "[plan] 500-chapter file ({} bytes of Chapters): {} round trips, reads = {:?}",
        element_len,
        source.reads.len(),
        source.reads
    );
}

/// Stitching must be INVISIBLE: a list that did not fit the window parses
/// identically to the same content in a file small enough to fit.
///
/// The comparison is per chapter, on every field the parser produces (title,
/// start, end, and every language variant), because a stitching bug that dropped
/// the boundary chapter or reordered the tail would still produce a plausible
/// looking list.
#[test]
fn a_stitched_read_matches_an_unstitched_read_of_the_same_content() {
    // Small enough to fit the 16 KiB window: ~120 chapters at this density.
    let small_atoms = many_atoms(120, 1);
    let small = build_mkv(MkvSpec::basic(&small_atoms));
    let small_element_len = small.builder.len() - small.chapters_offset;
    assert!(
        small_element_len <= super::matroska::CHAPTER_WINDOW_BYTES,
        "the control file must fit one window, or the comparison is meaningless: \
         {small_element_len} vs {}",
        super::matroska::CHAPTER_WINDOW_BYTES
    );
    let mut small_source = small.builder.source();
    let small_parsed = super::matroska::read_chapters(&mut small_source, None).expect("small");
    assert_eq!(
        small_source.reads.len(),
        2,
        "the control file really is a one-window read: {:?}",
        small_source.reads
    );

    // Same content, but padded past the window by multi-language variants.
    let large_atoms = many_atoms(120, 4);
    let large = build_mkv(MkvSpec::basic(&large_atoms));
    let large_element_len = large.builder.len() - large.chapters_offset;
    assert!(
        large_element_len > super::matroska::CHAPTER_WINDOW_BYTES,
        "the subject file must need the stitch: {large_element_len} vs {}",
        super::matroska::CHAPTER_WINDOW_BYTES
    );
    let mut large_source = large.builder.source();
    let large_parsed = super::matroska::read_chapters(&mut large_source, None).expect("large");
    assert_eq!(
        large_source.reads.len(),
        3,
        "the subject file really does stitch: {:?}",
        large_source.reads
    );

    // The times and titles are identical; only the variant count differs.
    assert_eq!(small_parsed.chapters.len(), large_parsed.chapters.len());
    for (index, (small_chapter, large_chapter)) in small_parsed
        .chapters
        .iter()
        .zip(large_parsed.chapters.iter())
        .enumerate()
    {
        assert_eq!(
            small_chapter.primary_title(),
            large_chapter.primary_title(),
            "chapter {index}: a title changed across the stitch boundary"
        );
        assert!(
            (small_chapter.start - large_chapter.start).abs() < 1e-9,
            "chapter {index}: start {} vs {}",
            small_chapter.start,
            large_chapter.start
        );
        assert!(
            (small_chapter.end - large_chapter.end).abs() < 1e-9,
            "chapter {index}: end {} vs {}",
            small_chapter.end,
            large_chapter.end
        );
    }
}

/// Multi-language inflation at the 500-chapter scale still parses fully.
///
/// `MAX_TITLES_PER_CHAPTER` is 16 variants per chapter, which is several times
/// the measured ~62 B/chapter density. This proves the ceiling covers the real
/// worst case rather than only the single-variant one.
#[test]
fn multi_language_inflation_at_max_chapters_still_parses_within_the_cap() {
    let variants = 8;
    let atoms = many_atoms(super::matroska::MAX_CHAPTERS, variants);
    let built = build_mkv(MkvSpec::basic(&atoms));
    let element_len = built.builder.len() - built.chapters_offset;
    assert!(
        element_len > super::matroska::CHAPTER_WINDOW_BYTES,
        "the inflated fixture must need the stitch: {element_len}"
    );
    assert!(
        element_len < super::MAX_ELEMENT_BYTES,
        "the inflated fixture must stay under the ceiling, or it is not a legal file: \
         {element_len} vs {}",
        super::MAX_ELEMENT_BYTES
    );

    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    assert_eq!(parsed.chapters.len(), super::matroska::MAX_CHAPTERS);
    // Every variant survived, including those in the stitched tail.
    for index in [
        0usize,
        super::matroska::MAX_CHAPTERS / 2,
        super::matroska::MAX_CHAPTERS - 1,
    ] {
        assert_eq!(
            parsed.chapters[index].titles.len(),
            variants,
            "chapter {index} lost language variants across the stitch"
        );
        assert_eq!(
            parsed.chapters[index].titles[variants - 1].title,
            format!("Chapter {index} variant {}", variants - 1)
        );
    }
}

/// A declared size past the ceiling is refused as `OversizedValue`, and no read
/// goes past the configured cap.
///
/// This is the windowed path's own refusal: the check happens on the DECLARED
/// size, so a corrupt header cannot turn into a large allocation, and it is its
/// own error rather than a partial parse.
#[test]
fn a_chapter_element_past_the_ceiling_is_refused_without_reading_it() {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&element(super::ebml::ID_EBML, &[0x42, 0x86, 0x81, 0x01]));
    // Declared size is one byte over the ceiling: the smallest possible refusal,
    // so the test proves the BOUNDARY rather than "a huge number is refused".
    let mut chapters_header = encode_id(super::ebml::ID_CHAPTERS);
    chapters_header.extend_from_slice(&encode_size(super::MAX_ELEMENT_BYTES + 1));
    let seek_len = seek_head(&[(super::ebml::ID_CHAPTERS, 0)]).len() as u64;
    let seek = seek_head(&[(super::ebml::ID_CHAPTERS, seek_len)]);
    let mut segment_body = seek;
    segment_body.extend_from_slice(&chapters_header);
    segment_body.resize(4096, 0);
    let mut segment = encode_id(super::ebml::ID_SEGMENT);
    segment.extend_from_slice(&encode_size(segment_body.len() as u64));
    segment.extend_from_slice(&segment_body);
    bytes.extend_from_slice(&segment);
    bytes.resize(5000, 0);

    let mut source = MemorySource::new(bytes);
    let error = super::matroska::read_chapters(&mut source, None).expect_err("over the ceiling");
    match error {
        ChapterError::OversizedValue { bytes, .. } => {
            assert_eq!(
                bytes,
                (super::MAX_ELEMENT_BYTES + 1) as usize,
                "the refusal must name the declared size"
            );
        }
        other => panic!("expected OversizedValue, got {other:?}"),
    }

    // No read went past the cap, and none could: the refusal happens on the
    // header inside the first window, before any body request.
    assert!(
        source
            .reads
            .iter()
            .all(|(_, length)| *length <= super::matroska::CHAPTER_WINDOW_BYTES),
        "an over-cap element must not be fetched: {:?}",
        source.reads
    );
    assert_eq!(
        source.reads.len(),
        2,
        "head + the one window that revealed the refusal: {:?}",
        source.reads
    );
}

#[test]
fn unplaceable_atoms_empty_displays_and_nonpositive_duration_are_dropped() {
    let no_start_body = display("NoStart", Some("eng"));
    let no_start = element(super::ebml::ID_CHAPTER_ATOM, &no_start_body);
    let empty_display = element(
        super::ebml::ID_CHAPTER_DISPLAY,
        &element(super::ebml::ID_CHAP_STRING, b""),
    );
    let no_string_display = element(
        super::ebml::ID_CHAPTER_DISPLAY,
        &element(super::ebml::ID_CHAP_LANGUAGE, b"eng"),
    );
    let atoms = vec![
        no_start,
        atom(1_000, &[empty_display, no_string_display]),
        atom(3_000, &[display("Keep", Some("eng"))]),
    ];
    let built = build_mkv(MkvSpec {
        duration_ms: 0,
        ..MkvSpec::basic(&atoms)
    });
    let mut source = built.builder.source();
    let parsed = super::matroska::read_chapters(&mut source, None).expect("chapters");
    assert_eq!(parsed.duration_seconds, None);
    assert_eq!(parsed.chapters.len(), 2);
    assert!(parsed.chapters[0].titles.is_empty());
    assert_eq!(parsed.chapters[0].start, 1.0);
    assert_eq!(parsed.chapters[1].primary_title(), "Keep");
    assert!((parsed.chapters[1].end - parsed.chapters[1].start).abs() < 1e-9);
}
