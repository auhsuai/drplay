//! End-to-end runs through the fake transport: the paths that must work.

use std::sync::atomic::AtomicBool;

use super::*;
use crate::file_upload::{upload_file_with_tuning, UploadControl, UploadProgress, MIN_CHUNK_SIZE};

#[tokio::test]
async fn single_chunk_upload_completes_with_honest_progress() {
    let dir = temp_dir("single");
    let size = 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    let transport = FakeTransport::new(size);
    let control = Arc::new(UploadControl::new());
    let (seen, mut record) = recorder();

    let result = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a one-chunk upload must succeed");

    assert_eq!(result.file_id, "drive-file-1");
    assert_eq!(result.size, size);
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let calls = transport.put_calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0],
        PutCall {
            start: 0,
            end: size - 1,
            total: size,
            len: size as usize,
            token: "tok".to_string(),
        }
    );
    let events = seen.lock().unwrap().clone();
    assert!(
        matches!(
            events.first(),
            Some(UploadProgress::Uploading {
                uploaded: 0,
                percent: Some(0),
                ..
            })
        ),
        "an upload must report from zero: {events:?}"
    );
    let last = events
        .iter()
        .rev()
        .find_map(|event| match event {
            UploadProgress::Uploading {
                uploaded,
                total,
                percent,
                paused,
                ..
            } => Some((*uploaded, *total, *percent, *paused)),
            UploadProgress::Finalizing { .. } => None,
            // P5a added a session event; it carries no byte count.
            UploadProgress::Session { .. } => None,
        })
        .expect("a final uploading report must exist");
    assert_eq!(last, (size, size, Some(100), false));
    assert!(
        matches!(events.last(), Some(UploadProgress::Finalizing { upload_id }) if upload_id == "up-1"),
        "finalizing is the last event: {events:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn multi_chunk_upload_sends_ordered_contiguous_ranges() {
    let dir = temp_dir("multi");
    let size = 700 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    let transport = FakeTransport::new(size);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a three-chunk upload must succeed");

    let calls = transport.put_calls();
    let starts: Vec<u64> = calls.iter().map(|c| c.start).collect();
    assert_eq!(starts, vec![0, MIN_CHUNK_SIZE, 2 * MIN_CHUNK_SIZE]);
    assert_eq!(
        calls.iter().map(|c| c.end).collect::<Vec<_>>(),
        vec![MIN_CHUNK_SIZE - 1, 2 * MIN_CHUNK_SIZE - 1, size - 1]
    );
    assert!(
        calls.iter().all(|c| c.total == size),
        "every Content-Range must carry the real total"
    );
    assert_eq!(
        calls.iter().map(|c| c.len).collect::<Vec<_>>(),
        vec![
            MIN_CHUNK_SIZE as usize,
            MIN_CHUNK_SIZE as usize,
            (size - 2 * MIN_CHUNK_SIZE) as usize
        ]
    );
    assert_eq!(
        transport.violation(),
        None,
        "no chunk may start where the server is not"
    );
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn short_308_seeks_to_the_server_offset_without_losing_bytes() {
    // The regression this module exists for: the server accepts half the first
    // chunk. The engine must resume from byte 100_000, not from the end of what
    // it sent (which would drop 162_144 bytes) and not from the start (which
    // would duplicate them).
    let dir = temp_dir("short-308");
    let size = 700 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    let transport = FakeTransport::new(size).with_script(vec![Step::AcceptPartial(100_000)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a partially accepted chunk must be resumed, not failed");

    let calls = transport.put_calls();
    assert_eq!(
        calls[1].start, 100_000,
        "the next chunk must start exactly where the server stopped: {calls:?}"
    );
    assert_eq!(calls[1].end, 100_000 + MIN_CHUNK_SIZE - 1);
    assert_eq!(
        transport.violation(),
        None,
        "{}",
        transport.violation().unwrap_or_default()
    );
    assert_eq!(
        transport.received_bytes(),
        pattern(size as usize),
        "the assembled file must be byte-identical to the source"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_session_holding_every_byte_is_finished_by_a_status_query() {
    let dir = temp_dir("query-status");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    // The server takes the whole file but still answers 308: only the status
    // query can turn that into a file id.
    let transport = FakeTransport::new(size).with_script(vec![Step::AcceptAllButIncomplete]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    let result = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("the status query must finish the upload");

    assert_eq!(result.file_id, "drive-file-1");
    assert_eq!(transport.queries.load(Ordering::SeqCst), 1);
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn pause_holds_before_the_next_chunk_and_resume_continues_there() {
    let dir = temp_dir("pause");
    let size = 700 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;

    let control = Arc::new(UploadControl::new());
    let pauser = Arc::clone(&control);
    // Pause exactly once: a hook that re-armed on every chunk would pause again
    // after the resume, and nothing would ever clear the second one.
    let paused_once = Arc::new(AtomicBool::new(false));
    let pause_guard = Arc::clone(&paused_once);
    let transport = FakeTransport::new(size).with_hook(Box::new(move || {
        if !pause_guard.swap(true, Ordering::SeqCst) {
            pauser.paused.store(true, Ordering::SeqCst);
        }
    }));

    // The resume is driven from the progress stream: as soon as the worker
    // announces it is paused, clear the level. That keeps the test free of
    // arbitrary sleeps and proves the paused state is observable.
    let (progress_tx, mut progress_rx) = tokio::sync::mpsc::unbounded_channel();
    let control_for_resume = Arc::clone(&control);
    let saw_paused = Arc::new(AtomicBool::new(false));
    let saw_paused_flag = Arc::clone(&saw_paused);
    let resumer = tokio::spawn(async move {
        while let Some(progress) = progress_rx.recv().await {
            if matches!(progress, UploadProgress::Uploading { paused: true, .. }) {
                saw_paused_flag.store(true, Ordering::SeqCst);
                control_for_resume.paused.store(false, Ordering::SeqCst);
                control_for_resume.notify.notify_waiters();
                return;
            }
        }
    });

    let outcome = tokio::time::timeout(
        Duration::from_secs(10),
        upload_file_with_tuning(
            &transport,
            None,
            &req,
            &control,
            &mut |progress| {
                let _ = progress_tx.send(progress);
            },
            &fast_tuning(),
        ),
    )
    .await
    .expect("the upload must not park forever while paused")
    .expect("a resumed upload must finish");
    resumer.await.unwrap();

    assert!(
        saw_paused.load(Ordering::SeqCst),
        "a paused event must be emitted"
    );
    assert_eq!(outcome.size, size);
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let calls = transport.put_calls();
    assert_eq!(
        calls[1].start, MIN_CHUNK_SIZE,
        "resume must continue at the held offset: {calls:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cancel_stops_before_the_next_chunk() {
    let dir = temp_dir("cancel");
    let size = 512 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    let control = Arc::new(UploadControl::new());
    let canceller = Arc::clone(&control);
    let transport = FakeTransport::new(size)
        .with_hook(Box::new(move || canceller.cancelled.store(true, Ordering::SeqCst)));
    let (_seen, mut record) = recorder();

    let error = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("a cancelled upload must not report success");

    assert!(matches!(error, UploadError::Cancelled), "{error:?}");
    assert_eq!(
        transport.put_calls().len(),
        1,
        "cancel is observed before the second chunk is read or sent"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
