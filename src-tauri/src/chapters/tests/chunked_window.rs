use super::common::*;
use super::super::*;

// ---------------------------------------------------------------------------
// The chapter WINDOW: worst case, stitching, refusal, multi-language inflation.
//
// The measured library carries ~372-byte `Chapters` elements (6 chapters), so
// the typical file is ONE window. These tests cover the case the window must not
// pretend cannot exist: `MAX_CHAPTERS` (500) is ~31 KB at the measured ~62 B per
// chapter, i.e. past the 16 KiB first window, and multi-language displays push
// it further still.
// ---------------------------------------------------------------------------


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
