use super::common::*;
use super::super::*;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use crate::file_upload::tests::{fast_tuning, FakeTransport};
use crate::file_upload::MIN_CHUNK_SIZE;
use crate::telegram::scheduler::RequestKind;
use crate::telegram::transfer::tests::temp_dir;

// ---------------------------------------------------------------------------
// Pause / resume / cancel
// ---------------------------------------------------------------------------

#[tokio::test]
async fn copy_pause_holds_before_next_chunk_and_resume_continues() {
    let size = 700_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let fixture = Fixture::new(&data, "copy_pause_cache").await;
    let drive = Arc::new(FakeTransport::new(size as u64).with_completion_md5(&expected_md5));
    drive.hold_puts();
    let store = Arc::new(CopySessionStore::new(temp_dir("copy_store_pause")));
    let events = Arc::new(Mutex::new(Vec::<UploadProgress>::new()));
    let events_sink = Arc::clone(&events);
    let service = Arc::clone(&fixture.service);
    let clock = Arc::clone(&fixture.clock);
    let drive_task = Arc::clone(&drive);
    let store_task = Arc::clone(&store);
    let request = copy_request("copy-pause");
    let task = tokio::spawn(async move {
        let mut sink = |event: UploadProgress| {
            events_sink.lock().unwrap().push(event);
        };
        run_copy_with_tuning(
            service,
            drive_task.as_ref(),
            None,
            store_task.as_ref(),
            request,
            &mut sink,
            &fast_tuning(),
            &clock,
        )
        .await
    });

    wait_for(|| drive.put_calls().len() == 1).await;
    assert!(signal_upload("copy-pause", UploadAction::Pause));
    drive.release_puts();
    wait_for(|| {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, UploadProgress::Uploading { paused: true, .. }))
    })
    .await;
    assert_eq!(drive.put_calls().len(), 1, "paused before the next chunk");
    assert!(!task.is_finished());

    assert!(signal_upload("copy-pause", UploadAction::Resume));
    let outcome = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("resumed copy returned in time")
        .expect("copy task")
        .expect("copy result");
    assert!(matches!(outcome, TelegramCopyOutcome::Uploaded { .. }));
    assert_eq!(drive.put_calls().len(), 3);
    assert_eq!(drive.received_bytes(), data);
    assert_eq!(
        store.load_resume(&song_key(), fixture.clock_slot.load(Ordering::SeqCst)),
        None
    );
    fixture.shutdown();
}

#[tokio::test]
async fn copy_cancel_during_download_wait_deletes_session_and_clears_state() {
    let size = 600_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let fixture = Fixture::new(&data, "copy_cancel_dl_cache").await;
    fixture.fake.close_gate();
    let drive = Arc::new(FakeTransport::new(size as u64).with_completion_md5(&expected_md5));
    let store = Arc::new(CopySessionStore::new(temp_dir("copy_store_cancel_dl")));
    let key = song_key();
    let service = Arc::clone(&fixture.service);
    let clock = Arc::clone(&fixture.clock);
    let drive_task = Arc::clone(&drive);
    let store_task = Arc::clone(&store);
    let request = copy_request("copy-cancel-download");
    let task = tokio::spawn(async move {
        run_copy_with_tuning(
            service,
            drive_task.as_ref(),
            None,
            store_task.as_ref(),
            request,
            &mut |_| {},
            &fast_tuning(),
            &clock,
        )
        .await
    });

    wait_for(|| {
        store
            .load_resume(&key, fixture.clock_slot.load(Ordering::SeqCst))
            .is_some()
    })
    .await;
    assert!(
        drive.put_calls().is_empty(),
        "still waiting for Telegram bytes"
    );

    assert!(signal_upload("copy-cancel-download", UploadAction::Cancel));
    let result = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("cancel while waiting on download must return promptly")
        .expect("copy task");
    let error = result.expect_err("a cancelled copy is an error");
    assert_eq!(error.code(), "cancelled");
    assert_eq!(
        drive.deleted_sessions(),
        vec![(
            "https://upload.example/session-1".to_string(),
            "tok".to_string()
        )],
        "cancel must issue a best-effort DELETE on the session URI"
    );
    assert_eq!(
        store.load_resume(&key, fixture.clock_slot.load(Ordering::SeqCst)),
        None,
        "cancel removes the persisted session"
    );
    assert!(drive.put_calls().is_empty());
    fixture.fake.open_gate();
    fixture.shutdown();
}

#[tokio::test]
async fn copy_cancel_during_upload_wait_ignores_delete_failure() {
    let size = 600_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let fixture = Fixture::new(&data, "copy_cancel_ul_cache").await;
    let drive = Arc::new(
        FakeTransport::new(size as u64)
            .with_completion_md5(&expected_md5)
            .with_delete_failure(),
    );
    drive.hold_puts();
    let store = Arc::new(CopySessionStore::new(temp_dir("copy_store_cancel_ul")));
    let key = song_key();
    let service = Arc::clone(&fixture.service);
    let clock = Arc::clone(&fixture.clock);
    let drive_task = Arc::clone(&drive);
    let store_task = Arc::clone(&store);
    let request = copy_request("copy-cancel-upload");
    let task = tokio::spawn(async move {
        run_copy_with_tuning(
            service,
            drive_task.as_ref(),
            None,
            store_task.as_ref(),
            request,
            &mut |_| {},
            &fast_tuning(),
            &clock,
        )
        .await
    });

    wait_for(|| drive.put_calls().len() == 1).await;
    assert!(signal_upload("copy-cancel-upload", UploadAction::Cancel));
    drive.release_puts();
    let result = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("cancel during upload wait returned in time")
        .expect("copy task");
    let error = result.expect_err("a cancelled copy is an error");
    assert_eq!(error.code(), "cancelled");
    assert_eq!(
        drive.deleted_sessions().len(),
        1,
        "the delete must still be attempted (and its failure logged, not fatal)"
    );
    assert_eq!(
        store.load_resume(&key, fixture.clock_slot.load(Ordering::SeqCst)),
        None
    );
    fixture.shutdown();
}

// ---------------------------------------------------------------------------
// Backpressure
// ---------------------------------------------------------------------------

#[tokio::test]
async fn copy_backpressure_bounds_telegram_download_to_two_chunks_ahead() {
    let size = 4 * 1024 * 1024usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let fixture = Fixture::new(&data, "copy_backpressure_cache").await;
    let drive = Arc::new(FakeTransport::new(size as u64).with_completion_md5(&expected_md5));
    drive.hold_puts();
    let store = Arc::new(CopySessionStore::new(temp_dir("copy_store_backpressure")));
    let service = Arc::clone(&fixture.service);
    let clock = Arc::clone(&fixture.clock);
    let drive_task = Arc::clone(&drive);
    let store_task = Arc::clone(&store);
    let request = copy_request("copy-backpressure");
    let task = tokio::spawn(async move {
        run_copy_with_tuning(
            service,
            drive_task.as_ref(),
            None,
            store_task.as_ref(),
            request,
            &mut |_| {},
            &fast_tuning(),
            &clock,
        )
        .await
    });

    wait_for(|| drive.put_calls().len() == 1).await;
    wait_for(|| !fixture.fake.upload_requests().is_empty()).await;
    // Let the read-ahead task finish whatever the first held put would arm.
    tokio::time::sleep(Duration::from_millis(120)).await;
    let requests = fixture.fake.upload_requests();
    let max_end = requests
        .iter()
        .map(|request| request.offset + request.limit as u64)
        .max()
        .unwrap_or(0);
    assert!(
        max_end <= 2 * MIN_CHUNK_SIZE,
        "download must not race past two upload chunks (512 KiB), got max_end={max_end}, requests={requests:?}"
    );
    assert!(max_end < size as u64);
    assert!(requests
        .iter()
        .all(|request| request.kind == RequestKind::Bulk));

    drive.release_puts();
    let outcome = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("copy finished in time")
        .expect("copy task")
        .expect("copy result");
    assert!(matches!(outcome, TelegramCopyOutcome::Uploaded { .. }));
    assert_eq!(drive.received_bytes(), data);
    fixture.shutdown();
}
