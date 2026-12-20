use super::*;
use crate::file_download::resume::{
    read_sidecar_any, sidecar_path_for, write_sidecar, PartSidecar, StoredSidecar,
    PART_SIDECAR_VERSION_V2,
};
use crate::file_download::types::{MAX_SEGMENT_CONNECTIONS, MIN_SEGMENT_BYTES};

#[tokio::test]
async fn segmented_requests_carry_the_resource_key_header() {
    let dir = temp_dir("resource_key_segmented");
    let dest = dir.join("big.bin");
    let body = pattern_body(SEGMENTED_TOTAL);
    let stub = Arc::new(SegmentStub::new(Arc::clone(&body)));
    let transport = RecordingTransport::new(Arc::clone(&stub));
    let mut r = req(&dest);
    r.expected_size = Some(SEGMENTED_TOTAL as u64);
    r.resource_key = Some("rk-1".to_string());
    let control = Arc::new(DownloadControl::new());
    download_file(&transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("segmented download must succeed");
    let headers = transport.resource_key_headers();
    assert_eq!(headers.len(), MAX_SEGMENT_CONNECTIONS);
    assert!(
        headers.iter().all(|h| h.as_deref() == Some("file-1/rk-1")),
        "every segmented request must carry fileId/resourceKey: {headers:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn parallel_segments_join_into_the_exact_file() {
    let dir = temp_dir("segmented_join");
    let dest = dir.join("big.bin");
    let body = pattern_body(SEGMENTED_TOTAL);
    let mut r = req(&dest);
    r.expected_size = Some(SEGMENTED_TOTAL as u64);

    let stub = Arc::new(SegmentStub::new(Arc::clone(&body)));
    let control = Arc::new(DownloadControl::new());
    let out = download_file(&*stub, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("a healthy ranged server must complete");

    let expected: Vec<Option<u64>> = (0..MAX_SEGMENT_CONNECTIONS as u64)
        .map(|i| Some(i * MIN_SEGMENT_BYTES))
        .collect();
    assert_eq!(
        stub.starts(),
        expected,
        "eight segments of 4 MiB, each requested exactly once: one wave, so at most eight in flight"
    );
    assert_eq!(out.size, SEGMENTED_TOTAL as u64);
    assert!(!out.resumed, "a fresh segmented download is not a resume");
    assert_eq!(
        std::fs::read(&dest).expect("the file must be published"),
        *body,
        "the joined segments must be byte-identical to the body"
    );
    assert!(!part_path_for(&dest).exists(), "no .part may survive success");
    assert!(
        !sidecar_path_for(&part_path_for(&dest)).exists(),
        "a published file must not keep its sidecar"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_failed_segment_retries_only_that_segment() {
    let dir = temp_dir("segmented_retry");
    let dest = dir.join("big.bin");
    let body = pattern_body(SEGMENTED_TOTAL);
    let mut r = req(&dest);
    r.expected_size = Some(SEGMENTED_TOTAL as u64);

    // The third segment (8..12 MiB) is cut after its first 1 MiB chunk.
    let cut_at = 2 * MIN_SEGMENT_BYTES;
    let stub = Arc::new(
        SegmentStub::new(Arc::clone(&body)).reply(cut_at, SegmentReply::CutAfter(1)),
    );
    let control = Arc::new(DownloadControl::new());
    let out = download_file(&*stub, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("a cut segment must be retried, not fail the download");

    let starts = stub.starts();
    assert!(
        starts.contains(&Some(cut_at)),
        "the doomed segment must be requested: {starts:?}"
    );
    assert!(
        starts.contains(&Some(cut_at + SEGMENT_CHUNK as u64)),
        "the retry must resume at that segment's own flushed offset: {starts:?}"
    );
    for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
        let start = Some(i * MIN_SEGMENT_BYTES);
        if start == Some(cut_at) {
            continue;
        }
        assert_eq!(
            starts.iter().filter(|s| **s == start).count(),
            1,
            "segment {start:?} must be requested exactly once: {starts:?}"
        );
    }
    assert_eq!(
        starts.len(),
        MAX_SEGMENT_CONNECTIONS + 1,
        "exactly one retry, nothing else re-requested: {starts:?}"
    );
    assert_eq!(out.size, SEGMENTED_TOTAL as u64);
    assert_eq!(std::fs::read(&dest).unwrap(), *body);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_server_that_ignores_range_falls_back_to_one_stream() {
    let dir = temp_dir("segmented_fallback");
    let dest = dir.join("big.bin");
    let body = pattern_body(SEGMENTED_TOTAL);
    let mut r = req(&dest);
    r.expected_size = Some(SEGMENTED_TOTAL as u64);

    // Every ranged request is answered 200 with the whole file.
    let mut stub = SegmentStub::new(Arc::clone(&body));
    for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
        stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::WholeBody200);
    }
    let stub = Arc::new(stub);
    let control = Arc::new(DownloadControl::new());
    let out = download_file(&*stub, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("the fallback single stream must complete");

    let starts = stub.starts();
    assert!(
        starts.iter().any(|s| s.is_some()),
        "the segmented attempt must happen first: {starts:?}"
    );
    assert!(
        starts.contains(&None),
        "the fallback must be one clean request without Range: {starts:?}"
    );
    assert_eq!(
        std::fs::read(&dest).expect("the fallback must publish the file"),
        *body,
        "a 200 body appended to a partial file would duplicate bytes"
    );
    assert_eq!(out.size, SEGMENTED_TOTAL as u64);
    assert!(!out.resumed, "the fallback restarts from zero");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_killed_segment_transfer_resumes_from_the_flushed_ranges() {
    let dir = temp_dir("segmented_killed");
    let dest = dir.join("big.bin");
    let body = pattern_body(SEGMENTED_TOTAL);
    let mut r = req(&dest);
    r.expected_size = Some(SEGMENTED_TOTAL as u64);

    // Every segment delivers 2 MiB and then stalls, so the kill lands with
    // real flushed bytes on disk and the rest of every segment missing.
    let mut stub = SegmentStub::new(Arc::clone(&body));
    for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
        stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::StallAfter(2));
    }
    let stub = Arc::new(stub);
    let control = Arc::new(DownloadControl::new());
    let killed = tokio::time::timeout(
        Duration::from_secs(3),
        download_file(&*stub, &FixedToken, &r, &control, &mut no_progress),
    )
    .await;
    assert!(
        killed.is_err(),
        "the stalled segments must be dropped by the test timeout, like a process kill"
    );

    let part = part_path_for(&dest);
    let part_len = std::fs::metadata(&part)
        .expect("the killed run must leave the part behind")
        .len();
    assert_eq!(
        part_len, SEGMENTED_TOTAL as u64,
        "the part is sized to the whole file before the first request"
    );
    let sidecar_file = sidecar_path_for(&part);
    let StoredSidecar::V2(sidecar) =
        read_sidecar_any(&sidecar_file).expect("the killed run must leave a sidecar")
    else {
        panic!("a segmented part must checkpoint a v2 sidecar");
    };
    assert!(
        !sidecar.ranges.is_empty(),
        "every worker must have flushed its interval before stalling"
    );
    assert!(
        sidecar.ranges.iter().all(|range| range.end <= part_len),
        "a recorded range must never be past the part: {:?}",
        sidecar.ranges
    );

    // Resume: the engine may only ask for the bytes after each flushed
    // range, so every requested start is a recorded range end.
    let resuming = Arc::new(SegmentStub::new(Arc::clone(&body)));
    let out = download_file(&*resuming, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("the resumed run must finish");
    let starts = resuming.starts();
    let ends: Vec<u64> = sidecar.ranges.iter().map(|range| range.end).collect();
    assert!(out.resumed, "a part with flushed ranges must resume");
    assert!(!starts.is_empty(), "the resumed run must request the holes");
    for start in &starts {
        let start = start.unwrap_or_else(|| {
            panic!("a resumed part must never be fetched as one whole body: {starts:?}")
        });
        assert!(
            start > 0,
            "no request may start at zero on a resumed part: {starts:?}"
        );
        assert!(
            ends.contains(&start),
            "every request must start at a recorded range end: {starts:?} vs {ends:?}"
        );
    }
    assert_eq!(
        std::fs::read(&dest).expect("the resumed file must be published"),
        *body,
        "resuming the holes must reproduce the body byte for byte"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn an_old_v1_sidecar_is_migrated_instead_of_restarting() {
    let dir = temp_dir("segmented_v1_migration");
    let dest = dir.join("big.bin");
    let body = pattern_body(SEGMENTED_TOTAL);
    let part = part_path_for(&dest);
    let checkpoint: u64 = 6 * 1024 * 1024;
    // The commit-351c3652 shape: a part longer than its v1 checkpoint.
    std::fs::write(&part, &body[..7 * 1024 * 1024]).expect("the part fixture must be writable");
    write_sidecar(
        &sidecar_path_for(&part),
        &PartSidecar {
            file_id: "file-1".to_string(),
            total: Some(SEGMENTED_TOTAL as u64),
            etag: Some("\"etag-1\"".to_string()),
            last_modified: None,
            downloaded: checkpoint,
        },
    );
    let mut r = req(&dest);
    r.expected_size = Some(SEGMENTED_TOTAL as u64);

    let stub = Arc::new(SegmentStub::new(Arc::clone(&body)));
    let control = Arc::new(DownloadControl::new());
    let out = download_file(&*stub, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("a v1 checkpoint must be migrated, not restarted");

    let starts = stub.starts();
    assert!(out.resumed, "the v1 checkpoint must count as a resume");
    assert!(
        !starts.is_empty(),
        "a migrated part must still fetch the bytes after its checkpoint"
    );
    assert!(
        starts.len() > 1,
        "26 MiB left must be split across the segment planner, not fetched in one stream: {starts:?}"
    );
    for start in &starts {
        let start = start.expect("a migrated part must be resumed with Range");
        assert!(
            start >= checkpoint,
            "no request may start inside the trusted prefix: {starts:?}"
        );
    }
    assert_eq!(out.size, SEGMENTED_TOTAL as u64);
    assert_eq!(
        std::fs::read(&dest).expect("the migrated file must be published"),
        *body,
        "trimming to the checkpoint and extending to the total must not corrupt the part"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cancel_during_a_segmented_transfer_keeps_the_part_and_sidecar() {
    let dir = temp_dir("segmented_cancel");
    let dest = dir.join("big.bin");
    let body = pattern_body(SEGMENTED_TOTAL);
    let mut r = req(&dest);
    r.expected_size = Some(SEGMENTED_TOTAL as u64);

    // Each segment writes one chunk and then blocks: the cancel must
    // interrupt the blocked body read, not wait out the idle timeout.
    let mut stub = SegmentStub::new(Arc::clone(&body));
    for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
        stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::StallAfter(1));
    }
    let stub = Arc::new(stub);
    let control = Arc::new(DownloadControl::new());
    let control2 = Arc::clone(&control);
    let handle = tokio::spawn(async move {
        download_file(&*stub, &FixedToken, &r, &control2, &mut no_progress).await
    });
    tokio::time::sleep(Duration::from_millis(150)).await;
    control.cancelled.store(true, Ordering::SeqCst);
    control.notify.notify_waiters();
    let err = handle
        .await
        .expect("the task must join")
        .expect_err("cancel must fail the download");
    assert!(matches!(err, FileDownloadError::Cancelled), "{err:?}");

    let part = part_path_for(&dest);
    assert!(part.exists(), "cancel must keep the .part file");
    let sidecar_file = sidecar_path_for(&part);
    assert!(sidecar_file.exists(), "cancel must keep the sidecar");
    let StoredSidecar::V2(sidecar) =
        read_sidecar_any(&sidecar_file).expect("the kept sidecar must parse")
    else {
        panic!("a cancelled segmented run must keep a v2 sidecar");
    };
    assert_eq!(sidecar.version, PART_SIDECAR_VERSION_V2);
    assert_eq!(sidecar.total, SEGMENTED_TOTAL as u64);
    let part_len = std::fs::metadata(&part).unwrap().len();
    assert!(
        sidecar.ranges.iter().all(|range| range.end <= part_len),
        "a cancelled run must not record bytes it did not flush: {:?}",
        sidecar.ranges
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A fresh segmented run starts with no validator (nothing was resumed).
/// If it never records the server's ETag, the next run cannot send
/// `If-Range`, so a file replaced on Drive with the same size would be
/// silently spliced into the old part. The single-stream engine has always
/// recorded it; segmented must too.
#[tokio::test]
async fn a_fresh_segmented_run_records_the_validator_in_its_sidecar() {
    let dir = temp_dir("segmented_validator");
    let dest = dir.join("big.bin");
    let body = pattern_body(SEGMENTED_TOTAL);
    let mut r = req(&dest);
    r.expected_size = Some(SEGMENTED_TOTAL as u64);

    // Same stall pattern as the kill test: the run is dropped with real
    // flushed bytes and no chance to finish.
    let mut stub = SegmentStub::new(Arc::clone(&body));
    for i in 0..MAX_SEGMENT_CONNECTIONS as u64 {
        stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::StallAfter(2));
    }
    let stub = Arc::new(stub);
    let control = Arc::new(DownloadControl::new());
    let killed = tokio::time::timeout(
        Duration::from_secs(3),
        download_file(&*stub, &FixedToken, &r, &control, &mut no_progress),
    )
    .await;
    assert!(
        killed.is_err(),
        "the stalled segments must be dropped by the test timeout, like a process kill"
    );

    let part = part_path_for(&dest);
    let sidecar_file = sidecar_path_for(&part);
    let StoredSidecar::V2(sidecar) =
        read_sidecar_any(&sidecar_file).expect("the killed run must leave a sidecar")
    else {
        panic!("a segmented part must checkpoint a v2 sidecar");
    };
    assert_eq!(
        sidecar.etag,
        Some("\"etag-1\"".to_string()),
        "a fresh segmented run must record the server validator, or no resume can detect a changed file"
    );
    assert!(
        !sidecar.ranges.is_empty(),
        "the validator test needs flushed bytes to resume from"
    );

    // The resume must send that validator as `If-Range` on every request.
    let resuming = Arc::new(SegmentStub::new(Arc::clone(&body)));
    let out = download_file(&*resuming, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("the resumed run must finish");
    let if_ranges = resuming.if_ranges();
    assert!(
        !if_ranges.is_empty(),
        "the resumed run must request the holes"
    );
    for value in &if_ranges {
        assert_eq!(
            *value,
            Some("\"etag-1\"".to_string()),
            "every resumed request must carry the recorded validator: {if_ranges:?}"
        );
    }
    assert!(out.resumed, "a part with flushed ranges must resume");
    assert_eq!(
        std::fs::read(&dest).expect("the resumed file must be published"),
        *body,
        "recording the validator must not change the downloaded bytes"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A fatal error is run-level, not segment-level: the peers must stop at
/// their next chunk boundary (or their backoff wait) instead of streaming
/// a doomed file until the idle deadline.
#[tokio::test]
async fn a_fatal_segment_error_stops_the_other_workers() {
    let dir = temp_dir("segmented_fatal");
    let dest = dir.join("big.bin");
    let body = pattern_body(SEGMENTED_TOTAL);
    let mut r = req(&dest);
    r.expected_size = Some(SEGMENTED_TOTAL as u64);

    // One segment is refused outright; every peer produces one chunk and
    // then blocks. A run that does not abort its peers can only finish via
    // the 30 s idle deadline, so the 2 s budget is the real assertion.
    let mut stub = SegmentStub::new(Arc::clone(&body)).reply(0, SegmentReply::Forbidden);
    for i in 1..MAX_SEGMENT_CONNECTIONS as u64 {
        stub = stub.reply(i * MIN_SEGMENT_BYTES, SegmentReply::StallAfter(1));
    }
    let stub = Arc::new(stub);
    let control = Arc::new(DownloadControl::new());
    let err = tokio::time::timeout(
        Duration::from_secs(2),
        download_file(&*stub, &FixedToken, &r, &control, &mut no_progress),
    )
    .await
    .expect("a fatal segment error must abort its peers instead of waiting out the idle timeout")
    .expect_err("a 403 must fail the download");
    assert!(
        matches!(err, FileDownloadError::Forbidden { status: 403 }),
        "{err:?}"
    );

    let part = part_path_for(&dest);
    assert!(
        part.exists(),
        "a fatal error must keep the .part file so a later run can resume"
    );
    assert!(
        sidecar_path_for(&part).exists(),
        "a fatal error must keep the sidecar so a later run can resume"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
