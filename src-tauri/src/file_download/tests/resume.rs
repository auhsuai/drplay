use super::*;
use crate::file_download::resume::{
    clamp_ranges, contiguous_prefix, covers_whole_file, covered_bytes, load_resume_state,
    merge_ranges, missing_ranges, plan_segments, ranges_are_sane, read_sidecar,
    sidecar_path_for, write_sidecar, write_sidecar_v2, ByteRange, PartSidecar, PartSidecarV2,
    SidecarOrigin, PART_SIDECAR_VERSION_V2,
};
use crate::file_download::types::{
    MAX_SEGMENT_CONNECTIONS, MIN_PARALLEL_TOTAL, MIN_SEGMENT_BYTES, SIDECAR_PERSIST_BYTES,
};

// --- decide_resume ------------------------------------------------------

#[test]
fn resume_table_206_200_416() {
    // 206 starting exactly at our offset appends.
    assert_eq!(
        decide_resume(206, 100, Some(100), Some(1000)),
        ResumeAction::Append
    );
    // 206 starting anywhere else restarts — appending it would corrupt.
    assert_eq!(
        decide_resume(206, 100, Some(0), Some(1000)),
        ResumeAction::Restart
    );
    assert_eq!(
        decide_resume(206, 100, None, Some(1000)),
        ResumeAction::Restart
    );
    // 200 with an empty part is a normal fresh download.
    assert_eq!(
        decide_resume(200, 0, None, Some(1000)),
        ResumeAction::Append
    );
    // 200 after a Range request means the server ignored the range:
    // appending the whole body to a partial file would corrupt it.
    assert_eq!(
        decide_resume(200, 100, None, Some(1000)),
        ResumeAction::Restart
    );
    // 416 with a complete part goes straight to verification.
    assert_eq!(
        decide_resume(416, 1000, None, Some(1000)),
        ResumeAction::VerifyAndPublish
    );
    // 416 with an incomplete part restarts.
    assert_eq!(
        decide_resume(416, 100, None, Some(1000)),
        ResumeAction::Restart
    );
    assert_eq!(
        decide_resume(416, 0, None, Some(1000)),
        ResumeAction::Restart
    );
}

// NOTE: the old `content_range_parsing` test covered the standalone
// `parse_content_range_start` helper, which was dead code (nothing called
// it — the real parse runs inline in `response_to_fetched`). The helper is
// gone, so the parse itself is no longer unit-tested; only
// `decide_resume` (its only consumer) is. Re-extracting the inline parse
// is a separate task.

#[test]
fn backoff_is_bounded_and_retry_after_wins() {
    assert_eq!(backoff_delay_ms(0, Some(5)), 5_000);
    assert_eq!(
        backoff_delay_ms(0, Some(99)),
        32_000,
        "Retry-After is capped at 32 s"
    );
    let first = backoff_delay_ms(0, None);
    assert!(
        (1_000..=2_000).contains(&first),
        "attempt 0 is ~1 s + jitter: {first}"
    );
    let late = backoff_delay_ms(10, None);
    assert!(
        (32_000..=33_000).contains(&late),
        "backoff caps at 32 s + jitter: {late}"
    );
}

#[test]
fn free_space_answers_for_a_real_directory() {
    let dir = temp_dir("free_space");
    let free = free_space_available(&dir);
    assert!(free.is_some(), "a real temp dir must report free space");
    assert!(free.unwrap() > 0, "free space must be positive");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Chunk size and full size for the kill-resume test. Three 4 MiB chunks
/// are streamed before the body stalls, so the part holds 12 MiB while the
/// last checkpoint is at 8 MiB: the kill lands *between* checkpoints,
/// which is the only case that matters (a kill on the exact boundary is
/// already handled by writing the sidecar at the same instant).
const KILL_CHUNK: usize = 4 * 1024 * 1024;
const KILL_TOTAL: usize = 12 * 1024 * 1024;

/// A process kill (app closed, crash, OS kill) drops the download future
/// with no chance to run the cancel / pause / retry branches. The resume
/// sidecar therefore has to be refreshed while the stream advances, or the
/// `.part` bytes are orphaned and the next run silently restarts the whole
/// file from zero.
///
/// The recorded checkpoint is necessarily *behind* the part after a kill
/// (the bytes written after the last checkpoint were never recorded, and
/// the last chunk may be half written), so the next run must resume from
/// the checkpoint and re-fetch the tail instead of demanding an exact
/// length match.
#[tokio::test]
async fn a_killed_stream_is_resumable_from_the_persisted_sidecar() {
    let dir = temp_dir("killed_resume");
    let dest = dir.join("song.bin");
    let body: Vec<u8> = (0..KILL_TOTAL).map(|i| (i % 251) as u8).collect();
    let mut r = req(&dest);
    r.expected_size = Some(KILL_TOTAL as u64);

    // First run: three 4 MiB chunks arrive, then the body stops arriving
    // while the stream stays open. The server already declared the full
    // 12 MiB total, so this is an in-flight download, not a short one.
    struct KilledTransport {
        body: Vec<u8>,
    }
    impl FileTransport for KilledTransport {
        fn fetch<'a>(
            &'a self,
            _req: &'a FetchRequest,
        ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
            let chunks: Vec<Result<Bytes, FileDownloadError>> = self
                .body
                .chunks(KILL_CHUNK)
                .map(|c| Ok(Bytes::copy_from_slice(c)))
                .collect();
            let stream: BoxByteStream = Box::pin(stream::iter(chunks).chain(stream::pending()));
            let total = self.body.len() as u64;
            Box::pin(async move {
                Ok(FetchedFile {
                    status: 200,
                    total: Some(total),
                    etag: Some("\"etag-1\"".to_string()),
                    last_modified: None,
                    content_range_start: None,
                    rate_limited: false,
                    retry_after_secs: None,
                    error_detail: None,
                    stream: Some(stream),
                })
            })
        }
    }

    let killing = Arc::new(KilledTransport { body: body.clone() });
    let control = Arc::new(DownloadControl::new());
    let killed = tokio::time::timeout(
        Duration::from_secs(3),
        download_file(&*killing, &FixedToken, &r, &control, &mut no_progress),
    )
    .await;
    assert!(
        killed.is_err(),
        "the stalled stream must be dropped by the test timeout, like a process kill"
    );

    let part = part_path_for(&dest);
    let part_len = std::fs::metadata(&part)
        .expect("the killed stream must leave the .part file behind")
        .len();
    assert!(
        part_len >= SIDECAR_PERSIST_BYTES,
        "at least one persist window must be on disk, got {part_len} bytes"
    );
    let sidecar_file = sidecar_path_for(&part);
    assert!(
        sidecar_file.exists(),
        "a killed stream must leave a resume sidecar behind, or the next run restarts from zero"
    );
    let sidecar = read_sidecar(&sidecar_file).expect("the persisted sidecar must parse");
    assert!(
        sidecar.downloaded <= part_len,
        "the checkpoint must never be ahead of the part ({} > {part_len})",
        sidecar.downloaded
    );
    assert!(
        sidecar.downloaded >= SIDECAR_PERSIST_BYTES,
        "the periodic checkpoint must have recorded a real persist window, got {}",
        sidecar.downloaded
    );
    assert!(
        part_len > sidecar.downloaded,
        "the kill must land between checkpoints: part {part_len} vs checkpoint {}",
        sidecar.downloaded
    );
    assert_eq!(sidecar.file_id, r.file_id, "the sidecar must name the file");
    assert_eq!(
        sidecar.total,
        Some(KILL_TOTAL as u64),
        "the sidecar must keep the declared total"
    );

    // Second run: the server records the Range start it is asked for and
    // serves only the bytes after the recorded checkpoint. Nothing may be
    // fetched from zero, and the unrecorded tail must be re-fetched rather
    // than left in place and appended to.
    struct RangeRecordingTransport {
        body: Vec<u8>,
        seen: Arc<Mutex<Vec<Option<u64>>>>,
    }
    impl FileTransport for RangeRecordingTransport {
        fn fetch<'a>(
            &'a self,
            req: &'a FetchRequest,
        ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
            self.seen
                .lock()
                .expect("the range log is not poisoned")
                .push(req.range_start);
            let start = req.range_start.unwrap_or(0) as usize;
            let tail = self.body[start..].to_vec();
            let chunks: Vec<Result<Bytes, FileDownloadError>> = tail
                .chunks(KILL_CHUNK)
                .map(|c| Ok(Bytes::copy_from_slice(c)))
                .collect();
            let stream: BoxByteStream = Box::pin(stream::iter(chunks));
            let total = self.body.len() as u64;
            let content_range_start = Some(start as u64);
            Box::pin(async move {
                Ok(FetchedFile {
                    status: 206,
                    total: Some(total),
                    etag: Some("\"etag-1\"".to_string()),
                    last_modified: None,
                    content_range_start,
                    rate_limited: false,
                    retry_after_secs: None,
                    error_detail: None,
                    stream: Some(stream),
                })
            })
        }
    }

    let seen = Arc::new(Mutex::new(Vec::new()));
    let resuming = Arc::new(RangeRecordingTransport {
        body: body.clone(),
        seen: seen.clone(),
    });
    let out = download_file(&*resuming, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("the resumed run must finish");
    assert_eq!(
        *seen.lock().unwrap(),
        vec![Some(sidecar.downloaded)],
        "the resume must ask the server for exactly the bytes after the checkpoint"
    );
    assert!(out.resumed, "the second run must resume, not restart");
    assert_eq!(
        std::fs::read(&dest).expect("the finished download must be published"),
        body,
        "the published bytes must be the full 12 MiB pattern: appending after the 12 MiB \
         part instead of trimming it back to the checkpoint would leave a duplicated tail"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// --- interval / planning helpers ----------------------------------------

#[test]
fn interval_helpers_merge_cover_and_find_the_prefix() {
    // Overlapping and adjacent intervals collapse into one run.
    assert_eq!(
        merge_ranges(vec![
            ByteRange { start: 8, end: 12 },
            ByteRange { start: 0, end: 4 },
            ByteRange { start: 4, end: 8 },
        ]),
        vec![ByteRange { start: 0, end: 12 }]
    );
    // Empty intervals are dropped, a disjoint interval survives.
    assert_eq!(
        merge_ranges(vec![
            ByteRange { start: 3, end: 3 },
            ByteRange { start: 10, end: 14 },
            ByteRange { start: 0, end: 4 },
        ]),
        vec![
            ByteRange { start: 0, end: 4 },
            ByteRange { start: 10, end: 14 }
        ]
    );
    // The complement is exactly the holes, in order.
    assert_eq!(
        missing_ranges(
            20,
            &[
                ByteRange { start: 0, end: 4 },
                ByteRange { start: 10, end: 14 },
            ]
        ),
        vec![
            ByteRange { start: 4, end: 10 },
            ByteRange {
                start: 14,
                end: 20
            },
        ]
    );
    assert!(missing_ranges(10, &[ByteRange { start: 0, end: 10 }]).is_empty());
    // Only a run that starts at byte 0 is a usable append prefix.
    assert_eq!(contiguous_prefix(&[ByteRange { start: 0, end: 6 }]), 6);
    assert_eq!(contiguous_prefix(&[ByteRange { start: 2, end: 6 }]), 0);
    assert!(covers_whole_file(
        10,
        &[
            ByteRange { start: 0, end: 6 },
            ByteRange { start: 6, end: 10 },
        ]
    ));
    assert!(!covers_whole_file(10, &[ByteRange { start: 0, end: 9 }]));
    assert_eq!(
        covered_bytes(&[
            ByteRange { start: 7, end: 9 },
            ByteRange { start: 0, end: 3 },
        ]),
        5
    );
}

#[test]
fn segment_plan_covers_the_gap_exactly_once() {
    let total = MIN_PARALLEL_TOTAL;
    let segments = plan_segments(total, &[]);
    assert_eq!(
        segments.len(),
        MAX_SEGMENT_CONNECTIONS,
        "a fresh 32 MiB file is one full wave: {segments:?}"
    );
    assert_eq!(segments.first().unwrap().start, 0);
    assert_eq!(segments.last().unwrap().end, total);
    for pair in segments.windows(2) {
        assert_eq!(
            pair[0].end, pair[1].start,
            "segments must be contiguous: {segments:?}"
        );
    }
    for segment in &segments {
        assert!(
            segment.end - segment.start >= MIN_SEGMENT_BYTES,
            "a full wave never slices below MIN_SEGMENT_BYTES: {segment:?}"
        );
    }

    // A resumed plan starts exactly at the flushed range's end and still
    // covers the rest with no hole and no overlap.
    let flushed = 6 * 1024 * 1024;
    let resumed = plan_segments(total, &[ByteRange { start: 0, end: flushed }]);
    assert_eq!(resumed.first().unwrap().start, flushed);
    assert_eq!(resumed.last().unwrap().end, total);
    for pair in resumed.windows(2) {
        assert_eq!(pair[0].end, pair[1].start, "{resumed:?}");
    }
    for segment in &resumed {
        let len = segment.end - segment.start;
        assert!(
            len >= MIN_SEGMENT_BYTES || segment.end == total,
            "only a short tail may be under the minimum: {segment:?}"
        );
    }
    assert!(
        resumed.len() <= MAX_SEGMENT_CONNECTIONS,
        "the remainder still fits one wave: {resumed:?}"
    );
}

#[test]
fn v2_ranges_are_validated_and_clamped() {
    let total = 100u64;
    assert!(ranges_are_sane(&[], total));
    assert!(ranges_are_sane(&[ByteRange { start: 0, end: 10 }], total));
    assert!(
        !ranges_are_sane(&[ByteRange { start: 5, end: 5 }], total),
        "an empty range is not sane"
    );
    assert!(
        !ranges_are_sane(&[ByteRange { start: 95, end: 101 }], total),
        "a range past the total is not sane"
    );
    assert!(
        !ranges_are_sane(
            &[
                ByteRange { start: 10, end: 20 },
                ByteRange { start: 5, end: 12 },
            ],
            total
        ),
        "overlapping ranges are not sane"
    );
    assert!(
        ranges_are_sane(
            &[
                ByteRange { start: 30, end: 40 },
                ByteRange { start: 10, end: 20 },
            ],
            total
        ),
        "ordering is not required: the list is merged before it is used"
    );

    // A recorded range past the part length cannot be trusted: clamp it,
    // and drop what collapses to nothing.
    assert_eq!(
        clamp_ranges(
            &[
                ByteRange { start: 0, end: 50 },
                ByteRange { start: 80, end: 90 },
            ],
            60,
            total
        ),
        vec![ByteRange { start: 0, end: 50 }]
    );
    assert_eq!(
        clamp_ranges(&[ByteRange { start: 0, end: 50 }], 20, total),
        vec![ByteRange { start: 0, end: 20 }]
    );
}

#[tokio::test]
async fn load_resume_state_migrates_a_v1_checkpoint_into_one_range() {
    let dir = temp_dir("v1_migration_state");
    let dest = dir.join("song.bin");
    let part = part_path_for(&dest);
    std::fs::write(&part, vec![7u8; 4096]).expect("the part fixture must be writable");
    let sidecar_file = sidecar_path_for(&part);
    write_sidecar(
        &sidecar_file,
        &PartSidecar {
            file_id: "file-1".to_string(),
            total: Some(8192),
            etag: Some("\"etag-1\"".to_string()),
            last_modified: None,
            downloaded: 1024,
        },
    );

    let state = load_resume_state(&part, &sidecar_file, &req(&dest)).await;
    assert_eq!(state.origin, SidecarOrigin::V1);
    assert_eq!(state.ranges, vec![ByteRange { start: 0, end: 1024 }]);
    assert_eq!(
        state.part_len, 1024,
        "a v1 sidecar trims the part back to its checkpoint"
    );
    assert_eq!(std::fs::metadata(&part).unwrap().len(), 1024);
    assert_eq!(state.total, Some(8192));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn load_resume_state_keeps_a_v2_part_and_clamps_its_ranges() {
    let dir = temp_dir("v2_state");
    let dest = dir.join("song.bin");
    let part = part_path_for(&dest);
    std::fs::write(&part, vec![9u8; 2048]).expect("the part fixture must be writable");
    let sidecar_file = sidecar_path_for(&part);
    write_sidecar_v2(
        &sidecar_file,
        &PartSidecarV2 {
            version: PART_SIDECAR_VERSION_V2,
            file_id: "file-1".to_string(),
            total: 8192,
            etag: None,
            last_modified: None,
            ranges: vec![
                ByteRange { start: 0, end: 1024 },
                // Past the part length: cannot be trusted, so it is clamped
                // away instead of being believed.
                ByteRange {
                    start: 3000,
                    end: 4000,
                },
            ],
        },
    );

    let state = load_resume_state(&part, &sidecar_file, &req(&dest)).await;
    assert_eq!(state.origin, SidecarOrigin::V2);
    assert_eq!(state.ranges, vec![ByteRange { start: 0, end: 1024 }]);
    assert_eq!(state.total, Some(8192));
    assert_eq!(
        state.part_len, 2048,
        "a part shorter than the total is left for the engine to extend"
    );
    assert!(
        part.exists(),
        "a sidecar of a different version must never delete the part"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
