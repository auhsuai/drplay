use super::common::*;
use super::super::*;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use crate::file_upload::tests::{FakeTransport, Step};
use crate::file_upload::MIN_CHUNK_SIZE;
use crate::telegram::scheduler::{RequestKind, BULK_PART_SIZE_BYTES};
use crate::telegram::transfer::tests::{
    manual_clock, temp_dir, FakeTransferTransport,
};
use crate::telegram::transfer::transfer_file_key;

// ---------------------------------------------------------------------------
// Happy path + verification
// ---------------------------------------------------------------------------

#[tokio::test]
async fn copy_streams_telegram_bytes_to_drive_and_verifies_md5() {
    let size = 600_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let fixture = Fixture::new(&data, "copy_stream_cache").await;
    let drive = FakeTransport::new(size as u64).with_completion_md5(&expected_md5);
    let store = CopySessionStore::new(temp_dir("copy_store_stream"));

    let (result, events) = run_copy(
        Arc::clone(&fixture.service),
        &drive,
        &store,
        &fixture.clock,
        copy_request("copy-stream"),
    )
    .await;

    assert_eq!(
        result.expect("a clean copy must succeed"),
        TelegramCopyOutcome::Uploaded {
            file_id: "drive-file-1".to_string(),
            name: "song.mp3".to_string(),
            size: size as u64,
            md5: expected_md5,
        }
    );
    assert_eq!(
        drive.received_bytes(),
        data,
        "Drive must hold every byte in order"
    );
    assert_eq!(drive.violation(), None);
    let puts = drive.put_calls();
    assert_eq!(puts.len(), 3, "600_000 bytes at 256 KiB chunks");
    assert_eq!(puts[0].start, 0);
    assert_eq!(puts[0].len, MIN_CHUNK_SIZE as usize);
    assert_eq!(puts[1].start, MIN_CHUNK_SIZE);
    assert_eq!(puts[2].end + 1, size as u64);
    assert_eq!(drive.initiations(), 1);
    assert_eq!(drive.list_children_calls(), 1, "Ask checks conflicts once");
    assert_eq!(
        drive.initiate_effective_names(),
        vec!["song.mp3".to_string()]
    );
    assert_eq!(drive.deleted_sessions(), Vec::new());
    assert_eq!(
        store.load_resume(&song_key(), fixture.clock_slot.load(Ordering::SeqCst)),
        None,
        "a finished copy removes its persisted session"
    );

    assert!(events.iter().any(|event| matches!(
        event,
        UploadProgress::Session { upload_id, session_uri, .. }
            if upload_id == "copy-stream" && session_uri == "https://upload.example/session-1"
    )));
    assert!(matches!(
        events.last(),
        Some(UploadProgress::Finalizing { upload_id }) if upload_id == "copy-stream"
    ));

    // Telegram traffic goes through the scheduler as P2 bulk requests (the
    // transport sees the request kind; 512 KiB bulk groups for full chunks).
    let requests = fixture.fake.upload_requests();
    assert!(!requests.is_empty());
    assert!(requests
        .iter()
        .all(|request| request.kind == RequestKind::Bulk));
    assert!(
        requests
            .iter()
            .all(|request| request.limit as u64 == BULK_PART_SIZE_BYTES),
        "bulk groups must use 512 KiB parts: {requests:?}"
    );
    fixture.shutdown();
}

// ---------------------------------------------------------------------------
// Resume across restart (both sides)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn copy_resume_reuses_persisted_session_and_telegram_cache() {
    let size = 700_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let cache_root = temp_dir("copy_resume_cache");
    let store_root = temp_dir("copy_resume_store");
    let (_slot, clock) = manual_clock(50_000);
    let key = song_key();

    // First run: Drive accepts the first 256 KiB chunk, then refuses the
    // second chunk with a terminal 403. The copy fails, but its session URI is
    // persisted and the prefix is cached.
    let fake1 = FakeTransferTransport::new(data.clone());
    let service1 = Fixture::service_for(&fake1, &cache_root, &clock).await;
    let store1 = CopySessionStore::new(store_root.clone());
    let drive1 = FakeTransport::new(size as u64)
        .with_completion_md5(&expected_md5)
        .with_script(vec![Step::AcceptAll, Step::Status(403)]);
    let (result1, _) = run_copy_disk(
        Arc::clone(&service1),
        &drive1,
        &store1,
        &clock,
        copy_request("copy-resume-1"),
    )
    .await;
    let error = result1.expect_err("the 403 must fail the copy");
    assert_eq!(error.code(), "server", "{error:?}");
    assert_eq!(drive1.received_bytes().len(), MIN_CHUNK_SIZE as usize);
    assert!(service1.chunk_cached(&transfer_file_key(PEER, MSG), 0));

    let persisted = CopySessionStore::new(store_root.clone())
        .load_resume(&key, 50_000)
        .expect("the resumable session must be persisted on disk");
    assert_eq!(persisted.session_uri, "https://upload.example/session-1");
    assert_eq!(persisted.total_size, size as u64);
    assert_eq!(persisted.copy_id, "copy-resume-1");
    assert_eq!(persisted.account_id, "user@example.com");
    service1.shutdown();

    // Second run (simulated process restart): new service on the same sparse
    // cache directory, new session store instance on the same file, new Drive
    // stand-in holding the first 256 KiB, and a new copy id.
    let fake2 = FakeTransferTransport::new(data.clone());
    let service2 = Fixture::service_for(&fake2, &cache_root, &clock).await;
    let store2 = CopySessionStore::new(store_root.clone());
    let drive2 = FakeTransport::new(size as u64)
        .with_held(MIN_CHUNK_SIZE)
        .with_completion_md5(&expected_md5);
    let (result2, _) = run_copy_disk(
        Arc::clone(&service2),
        &drive2,
        &store2,
        &clock,
        copy_request("copy-resume-2"),
    )
    .await;

    assert_eq!(
        result2.expect("the resumed copy must finish"),
        TelegramCopyOutcome::Uploaded {
            file_id: "drive-file-1".to_string(),
            name: "song.mp3".to_string(),
            size: size as u64,
            md5: expected_md5,
        }
    );
    assert_eq!(
        drive2.initiations(),
        0,
        "resume must not create a second session"
    );
    assert!(
        drive2.queries() >= 1,
        "resume must query the session offset first"
    );
    let puts = drive2.put_calls();
    assert_eq!(
        puts[0].start, MIN_CHUNK_SIZE,
        "upload must continue from the server offset"
    );
    assert_eq!(
        drive2.put_session_uris(),
        vec!["https://upload.example/session-1".to_string(); puts.len()],
        "every chunk must address the persisted session"
    );
    assert_eq!(drive2.received_bytes(), data);

    let requests2 = fake2.upload_requests();
    assert!(
        requests2
            .iter()
            .all(|request| request.offset >= MIN_CHUNK_SIZE),
        "cached Telegram chunks must not be fetched again: {requests2:?}"
    );
    assert!(service2.chunk_cached(&transfer_file_key(PEER, MSG), 0));
    assert_eq!(
        store2.load_resume(&key, 50_000),
        None,
        "finished copy removes the persisted session"
    );
    service2.shutdown();
}

// ---------------------------------------------------------------------------
// Verification failures
// ---------------------------------------------------------------------------

#[tokio::test]
async fn copy_md5_mismatch_and_size_mismatch_are_explicit_errors() {
    let size = 300_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let fixture = Fixture::new(&data, "copy_md5_cache").await;
    let store = CopySessionStore::new(temp_dir("copy_store_md5"));

    let wrong_md5_drive =
        FakeTransport::new(size as u64).with_completion_md5("00000000000000000000000000000000");
    let (result, _) = run_copy(
        Arc::clone(&fixture.service),
        &wrong_md5_drive,
        &store,
        &fixture.clock,
        copy_request("copy-md5-mismatch"),
    )
    .await;
    let error = result.expect_err("a md5 mismatch must never be reported as success");
    assert!(
        matches!(error, TelegramCopyError::Verification { .. }),
        "expected verification_failed, got {error:?}"
    );
    assert_eq!(error.code(), "verification_failed");
    assert!(error.to_string().contains("md5"));
    assert_eq!(
        store.load_resume(&song_key(), fixture.clock_slot.load(Ordering::SeqCst)),
        None
    );

    let wrong_size_drive = FakeTransport::new(size as u64)
        .with_completion_size(size as u64 - 1)
        .with_completion_md5(&expected_md5);
    let (result, _) = run_copy(
        Arc::clone(&fixture.service),
        &wrong_size_drive,
        &store,
        &fixture.clock,
        copy_request("copy-size-mismatch"),
    )
    .await;
    let error = result.expect_err("a size mismatch must never be reported as success");
    assert_eq!(error.code(), "invalid_response", "{error:?}");
    assert!(error.to_string().contains("bytes"));
    fixture.shutdown();
}
