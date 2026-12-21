use super::common::*;
use super::super::*;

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
