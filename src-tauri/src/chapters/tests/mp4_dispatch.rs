use super::common::*;
use super::super::*;

// ---------------------------------------------------------------------------
// MP4 fixtures.
// ---------------------------------------------------------------------------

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
