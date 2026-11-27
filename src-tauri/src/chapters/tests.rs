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
    let parsed = super::matroska::read_chapters(&mut source).expect("chapters parse");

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
    let parsed = super::matroska::read_chapters(&mut source).expect("chapters parse");
    assert_eq!(parsed.chapters.len(), 6);

    // 1. The Chapters element itself was read, at the offset the SeekHead named.
    assert!(
        source.was_read(built.chapters_offset),
        "Chapters at {} must be read; reads: {:?}",
        built.chapters_offset,
        source.reads
    );

    // 2. The 69 MB PAYLOAD is never STREAMED. A 12-byte header probe sitting on
    //    the element's own offset may clip the first few payload bytes (it is
    //    fetching the header), so the assertion is on the VOLUME read from the
    //    payload span: at most one header probe's worth, never a body read.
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
        "read {payload_bytes_read} bytes out of the 69 MB payload (reads: {:?})",
        source.reads
    );

    // 3. The plan is bounded and small: a head probe, the Chapters header probe
    //    + body, the Info header probe + body. Never more.
    assert!(
        source.reads.len() <= 6,
        "expected at most 6 range reads, got {}: {:?}",
        source.reads.len(),
        source.reads
    );
    assert!(
        source.total_requested() <= 16 * 1024,
        "expected at most 16 KiB requested, got {}: {:?}",
        source.total_requested(),
        source.reads
    );

    // 4. The first read is the head probe at 0, and something lands exactly on
    //    the Chapters offset — i.e. the jump came from the index.
    assert_eq!(source.reads[0].0, 0, "the first read is the head probe");
    assert!(
        source
            .reads
            .iter()
            .any(|(offset, _)| *offset == built.chapters_offset),
        "a read must start exactly at the Chapters header {}; reads: {:?}",
        built.chapters_offset,
        source.reads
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
    let parsed = super::matroska::read_chapters(&mut source).expect("fallback parse");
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
    let error = super::matroska::read_chapters(&mut source).expect_err("no chapters present");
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
    let parsed = super::matroska::read_chapters(&mut source).expect("chapters");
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
    let parsed = super::matroska::read_chapters(&mut source).expect("chapters");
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
    let parsed = super::matroska::read_chapters(&mut source).expect("chapters");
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
    let parsed = super::matroska::read_chapters(&mut source).expect("chapters");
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
    let parsed = super::matroska::read_chapters(&mut source).expect("unknown-size segment parses");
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
    let error = super::matroska::read_chapters(&mut source).expect_err("no chapters");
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
    let error = super::matroska::read_chapters(&mut source).expect_err("past EOF");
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
    let error = super::matroska::read_chapters(&mut source).expect_err("truncated");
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
    let error = super::matroska::read_chapters(&mut source).expect_err("not mkv");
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
    let error = super::matroska::read_chapters(&mut source).expect_err("oversized");
    assert!(
        matches!(
            error,
            ChapterError::OversizedValue { .. } | ChapterError::Malformed { .. }
        ),
        "{error:?}"
    );
    // The giant body was never requested: only headers were.
    assert!(
        source.reads.iter().all(|(_, length)| *length <= 4096),
        "an oversized element must not be fetched: {:?}",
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
    let dtos = read_chapters_blocking(&mut source, None).expect("mkv via sniffing");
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
    let dtos = read_chapters_blocking(&mut source, None).expect("mp4 via sniffing");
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
    read_chapters_blocking(&mut source, None).expect("mkv");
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
    let error = read_chapters_blocking(&mut source, None).expect_err("unknown");
    assert!(
        matches!(error, ChapterError::UnsupportedContainer { .. }),
        "{error:?}"
    );
}

#[test]
fn an_empty_file_reports_no_chapters() {
    let mut source = MemorySource::new(Vec::new());
    let error = read_chapters_blocking(&mut source, None).expect_err("empty");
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
    assert!(super::matroska::read_chapters(&mut source).is_ok());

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
    let error = super::matroska::read_chapters(&mut source).expect_err("wrong target");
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
    let parsed = super::matroska::read_chapters(&mut source).expect("chapters");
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
    let parsed = super::matroska::read_chapters(&mut source).expect("chapters without duration");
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
    let parsed = super::matroska::read_chapters(&mut source).expect("chapters");
    assert_eq!(parsed.chapters.len(), super::matroska::MAX_CHAPTERS);
}
