use super::common::*;
use super::super::*;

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
