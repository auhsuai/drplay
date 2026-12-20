//! Tests for the Telegram -> Drive copy pipeline.
//!
//! Real `TransferService` driven by the shared `FakeTransferTransport` (fake
//! Telegram `upload.getFile` server) and the shared `FakeTransport` (fake
//! Drive resumable server) — no network, no Tauri runtime.

use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use md5::{Digest, Md5};

use super::*;
use crate::file_upload::tests::{fast_tuning, FakeTransport, Step};
use crate::file_upload::MIN_CHUNK_SIZE;
use crate::telegram::scheduler::{RequestKind, BULK_PART_SIZE_BYTES};
use crate::telegram::transfer::tests::{
    manual_clock, pattern_bytes, temp_dir, FakeTransferTransport,
};
use crate::telegram::transfer::transfer_file_key;

const PEER: i64 = 12345;
const MSG: i32 = 77;

fn data_of(size: usize) -> Vec<u8> {
    pattern_bytes(size, 0)
}

fn md5_hex(data: &[u8]) -> String {
    let digest = Md5::digest(data);
    let mut out = String::with_capacity(32);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn copy_request(copy_id: &str) -> TelegramCopyRequest {
    TelegramCopyRequest {
        copy_id: copy_id.to_string(),
        account_id: "user@example.com".to_string(),
        peer_id: PEER.to_string(),
        message_id: MSG,
        parent_id: "folder-1".to_string(),
        token: "tok".to_string(),
        conflict_action: TelegramCopyConflictAction::Ask,
        replace_file_id: None,
        effective_file_name: None,
        chunk_size: MIN_CHUNK_SIZE,
    }
}

fn song_key() -> CopySessionKey {
    CopySessionKey::new("user@example.com", PEER, MSG, "folder-1", "song.mp3", None)
}

struct Fixture {
    fake: FakeTransferTransport,
    service: Arc<TransferService<FakeTransferTransport>>,
    clock: ClockFn,
    clock_slot: Arc<std::sync::atomic::AtomicU64>,
}

impl Fixture {
    async fn new(data: &[u8], tag: &str) -> Self {
        let cache_root = temp_dir(tag);
        let fake = FakeTransferTransport::new(data.to_vec());
        let (clock_slot, clock) = manual_clock(100_000);
        let service = Self::service_for(&fake, &cache_root, &clock).await;
        Self {
            fake,
            service,
            clock,
            clock_slot,
        }
    }

    async fn service_for(
        fake: &FakeTransferTransport,
        cache_root: &std::path::Path,
        clock: &ClockFn,
    ) -> Arc<TransferService<FakeTransferTransport>> {
        // Start directly (not through `make_service`) so a restarted fixture
        // can reopen the same sparse cache directory.
        let service = TransferService::start(
            Arc::new(fake.clone()),
            cache_root.to_path_buf(),
            Arc::clone(clock),
        )
        .await
        .expect("transfer service start");
        let service = Arc::new(service);
        service.start_worker();
        service
    }

    fn shutdown(self) {
        self.service.shutdown();
    }
}

async fn run_copy(
    service: Arc<TransferService<FakeTransferTransport>>,
    drive: &FakeTransport,
    store: &CopySessionStore,
    clock: &ClockFn,
    request: TelegramCopyRequest,
) -> (
    Result<TelegramCopyOutcome, TelegramCopyError>,
    Vec<UploadProgress>,
) {
    let mut events = Vec::new();
    let result = run_copy_with_tuning(
        service,
        drive,
        None,
        store,
        request,
        &mut |event| events.push(event),
        &fast_tuning(),
        clock,
    )
    .await;
    (result, events)
}

async fn wait_for<F: FnMut() -> bool>(mut condition: F) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if condition() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("condition not reached in time");
}

fn child(
    id: &str,
    name: &str,
    mime: &str,
    size: Option<u64>,
    md5: Option<&str>,
    modified: Option<&str>,
) -> DriveChildEntry {
    DriveChildEntry {
        id: id.to_string(),
        name: name.to_string(),
        mime_type: mime.to_string(),
        size,
        md5_checksum: md5.map(str::to_string),
        modified_time: modified.map(str::to_string),
    }
}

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
    let (result1, _) = run_copy(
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
    let (result2, _) = run_copy(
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

// ---------------------------------------------------------------------------
// Duplicate handling
// ---------------------------------------------------------------------------

#[tokio::test]
async fn copy_skip_does_no_work() {
    let size = 300_000usize;
    let data = data_of(size);
    let fixture = Fixture::new(&data, "copy_skip_cache").await;
    let drive = FakeTransport::new(size as u64).with_children(vec![child(
        "existing-1",
        "song.mp3",
        "audio/mpeg",
        Some(size as u64),
        Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        Some("2024-01-02T00:00:00.000Z"),
    )]);
    let store = CopySessionStore::new(temp_dir("copy_store_skip"));
    let mut request = copy_request("copy-skip");
    request.conflict_action = TelegramCopyConflictAction::Skip;

    let (result, events) = run_copy(
        Arc::clone(&fixture.service),
        &drive,
        &store,
        &fixture.clock,
        request,
    )
    .await;

    assert_eq!(
        result.expect("skip is not an error"),
        TelegramCopyOutcome::Skipped {
            reason: "duplicate-name".to_string()
        }
    );
    assert!(events.is_empty());
    assert_eq!(drive.list_children_calls(), 0);
    assert_eq!(drive.initiations(), 0);
    assert!(drive.put_calls().is_empty());
    assert!(fixture.fake.upload_requests().is_empty());
    fixture.shutdown();
}

#[tokio::test]
async fn copy_ask_reports_conflict_and_modes_reuse_cached_telegram_bytes() {
    let size = 300_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let fixture = Fixture::new(&data, "copy_conflict_cache").await;
    let store = CopySessionStore::new(temp_dir("copy_store_conflict"));
    let children = vec![
        child(
            "existing-1",
            "song.mp3",
            "audio/mpeg",
            Some(size as u64),
            Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
            Some("2024-01-02T00:00:00.000Z"),
        ),
        child(
            "folder-1",
            "song.mp3",
            "application/vnd.google-apps.folder",
            None,
            None,
            Some("2025-01-01T00:00:00.000Z"),
        ),
        child(
            "existing-2",
            "song (1).mp3",
            "audio/mpeg",
            Some(size as u64),
            Some("cccccccccccccccccccccccccccccccc"),
            Some("2024-01-01T00:00:00.000Z"),
        ),
    ];

    // Ask mode returns the conflict dossier and never uploads.
    let drive = FakeTransport::new(size as u64)
        .with_completion_md5(&expected_md5)
        .with_children(children.clone());
    let (ask_result, _) = run_copy(
        Arc::clone(&fixture.service),
        &drive,
        &store,
        &fixture.clock,
        copy_request("copy-ask"),
    )
    .await;
    let info = match ask_result.expect("ask returns a conflict outcome") {
        TelegramCopyOutcome::Conflict { info } => info,
        other => panic!("expected Conflict, got {other:?}"),
    };
    assert_eq!(info.file_name, "song.mp3");
    assert_eq!(info.mime_type, "audio/mpeg");
    assert_eq!(info.size, size as u64);
    assert_eq!(info.md5.as_deref(), Some(expected_md5.as_str()));
    assert_eq!(info.keep_both_name, "song (2).mp3");
    let candidate = info.conflict.expect("conflict candidate");
    assert_eq!(candidate.file_id, "existing-1");
    assert_eq!(candidate.size, Some(size as u64));
    assert_eq!(candidate.name, "song.mp3");
    assert!(!candidate.identical);
    assert_eq!(drive.initiations(), 0);
    assert!(drive.put_calls().is_empty());
    let requests_after_ask = fixture.fake.upload_requests().len();
    assert!(
        requests_after_ask > 0,
        "the md5 check downloaded the track once"
    );

    // Replace (no explicit id): looks up the candidate and PATCHes it in
    // place; the result keeps the existing id and sends no new Telegram data.
    let mut replace_request = copy_request("copy-replace");
    replace_request.conflict_action = TelegramCopyConflictAction::Replace;
    let (replace_result, _) = run_copy(
        Arc::clone(&fixture.service),
        &drive,
        &store,
        &fixture.clock,
        replace_request,
    )
    .await;
    assert_eq!(
        replace_result.expect("replace must succeed"),
        TelegramCopyOutcome::Uploaded {
            file_id: "existing-1".to_string(),
            name: "song.mp3".to_string(),
            size: size as u64,
            md5: expected_md5.clone(),
        }
    );
    assert_eq!(
        drive.initiate_replace_ids(),
        vec![Some("existing-1".to_string())]
    );
    assert_eq!(
        drive.generate_calls(),
        0,
        "replace must not mint a creation id"
    );
    assert_eq!(drive.received_bytes(), data);
    assert_eq!(
        fixture.fake.upload_requests().len(),
        requests_after_ask,
        "replace must reuse cached Telegram chunks"
    );

    // Keep both: suffix progression against existing non-folder names,
    // creating a new file with the derived effective name.
    let keep_drive = FakeTransport::new(size as u64)
        .with_completion_md5(&expected_md5)
        .with_children(children);
    let mut keep_request = copy_request("copy-keep-both");
    keep_request.conflict_action = TelegramCopyConflictAction::KeepBoth;
    let (keep_result, _) = run_copy(
        Arc::clone(&fixture.service),
        &keep_drive,
        &store,
        &fixture.clock,
        keep_request,
    )
    .await;
    assert_eq!(
        keep_result.expect("keep both must succeed"),
        TelegramCopyOutcome::Uploaded {
            file_id: "drive-file-1".to_string(),
            name: "song (2).mp3".to_string(),
            size: size as u64,
            md5: expected_md5,
        }
    );
    assert_eq!(
        keep_drive.initiate_effective_names(),
        vec!["song (2).mp3".to_string()]
    );
    assert_eq!(keep_drive.initiate_replace_ids(), vec![None]);
    assert_eq!(keep_drive.received_bytes(), data);
    assert_eq!(
        fixture.fake.upload_requests().len(),
        requests_after_ask,
        "keep both must reuse cached Telegram chunks"
    );
    fixture.shutdown();
}

#[tokio::test]
async fn copy_ask_and_inspect_flag_identical_files_by_size_and_md5() {
    let size = 250_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let fixture = Fixture::new(&data, "copy_identical_cache").await;
    let store = CopySessionStore::new(temp_dir("copy_store_identical"));
    let identical_children = vec![child(
        "same-1",
        "song.mp3",
        "audio/mpeg",
        Some(size as u64),
        Some(&expected_md5.to_uppercase()),
        Some("2024-01-02T00:00:00.000Z"),
    )];

    let drive = FakeTransport::new(size as u64)
        .with_completion_md5(&expected_md5)
        .with_children(identical_children.clone());
    let (ask_result, _) = run_copy(
        Arc::clone(&fixture.service),
        &drive,
        &store,
        &fixture.clock,
        copy_request("copy-ask-identical"),
    )
    .await;
    let info = match ask_result.expect("ask outcome") {
        TelegramCopyOutcome::Conflict { info } => info,
        other => panic!("expected Conflict, got {other:?}"),
    };
    assert_eq!(info.md5.as_deref(), Some(expected_md5.as_str()));
    assert!(info.conflict.expect("candidate").identical);
    assert_eq!(drive.initiations(), 0);
    let requests_after_ask = fixture.fake.upload_requests().len();
    assert!(requests_after_ask > 0);

    // Inspect reuses the cached chunks: no further Telegram requests.
    let inspect_request = TelegramCopyInspectRequest {
        peer_id: PEER.to_string(),
        message_id: MSG,
        parent_id: "folder-1".to_string(),
        token: "tok".to_string(),
    };
    let info = inspect_copy_with(&*fixture.service, &drive, &inspect_request)
        .await
        .expect("inspect must succeed");
    assert_eq!(info.file_name, "song.mp3");
    assert_eq!(info.mime_type, "audio/mpeg");
    assert_eq!(info.size, size as u64);
    assert_eq!(info.md5.as_deref(), Some(expected_md5.as_str()));
    assert_eq!(info.keep_both_name, "song (1).mp3");
    assert!(info.conflict.expect("candidate").identical);
    assert_eq!(
        fixture.fake.upload_requests().len(),
        requests_after_ask,
        "inspect must not re-download cached chunks"
    );

    // Different md5 at the same size => conflict, not identical.
    let different = FakeTransport::new(size as u64).with_children(vec![child(
        "diff-1",
        "song.mp3",
        "audio/mpeg",
        Some(size as u64),
        Some("dddddddddddddddddddddddddddddddd"),
        None,
    )]);
    let info = inspect_copy_with(&*fixture.service, &different, &inspect_request)
        .await
        .expect("inspect must succeed");
    assert!(!info.conflict.expect("candidate").identical);
    assert_eq!(
        fixture.fake.upload_requests().len(),
        requests_after_ask,
        "hash still reused cached chunks"
    );

    // A Google-native same-name item is never identical.
    let native = FakeTransport::new(size as u64).with_children(vec![child(
        "native-1",
        "song.mp3",
        "application/vnd.google-apps.document",
        Some(size as u64),
        Some(&expected_md5),
        None,
    )]);
    let info = inspect_copy_with(&*fixture.service, &native, &inspect_request)
        .await
        .expect("inspect must succeed");
    assert!(!info.conflict.expect("candidate").identical);
    assert_eq!(info.md5, None, "a Google-native item needs no local hash");
    fixture.shutdown();
}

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

// ---------------------------------------------------------------------------
// Session store + pure duplicate rules
// ---------------------------------------------------------------------------

#[test]
fn session_store_persists_prunes_ttl_and_scopes_by_account() {
    let root = temp_dir("copy_store_unit");
    let store = CopySessionStore::new(root.clone());
    let key = CopySessionKey::new("User@Example.com", 1, 2, "parent", "song.mp3", None);
    assert_eq!(key.account, "user@example.com");
    let entry = PersistedCopySession {
        session_uri: "https://upload.example/secret-session".to_string(),
        copy_id: "c1".to_string(),
        account_id: "ignored-on-save".to_string(),
        peer_id: 1,
        message_id: 2,
        parent_id: "parent".to_string(),
        target_name: "song.mp3".to_string(),
        replace_file_id: None,
        total_size: 100,
        mime_type: "audio/mpeg".to_string(),
        file_name: "song.mp3".to_string(),
        client_generated_id: Some("gen-1".to_string()),
        created_at_ms: 1_000,
        updated_at_ms: 0,
    };
    store.save(&key, &entry, 10_000).expect("save");

    let reopened = CopySessionStore::new(root.clone());
    let loaded = reopened
        .load_resume(&key, 10_500)
        .expect("persisted entry must survive a store restart");
    assert_eq!(loaded.session_uri, entry.session_uri);
    assert_eq!(loaded.account_id, "user@example.com");
    assert_eq!(loaded.updated_at_ms, 10_000);
    assert_eq!(loaded.client_generated_id.as_deref(), Some("gen-1"));

    let other_key = CopySessionKey::new("other@example.com", 1, 2, "parent", "song.mp3", None);
    assert!(
        reopened.load_resume(&other_key, 10_500).is_none(),
        "another account must never see this session"
    );

    assert!(
        reopened
            .load_resume(&key, 10_000 + COPY_SESSION_TTL_MS)
            .is_some(),
        "exactly at TTL is still valid"
    );
    assert!(
        reopened
            .load_resume(&key, 10_000 + COPY_SESSION_TTL_MS + 1)
            .is_none(),
        "past the 1-week TTL the session is pruned"
    );
    let raw = std::fs::read_to_string(reopened.file_path()).expect("store file exists");
    assert!(
        !raw.contains("secret-session"),
        "pruned session URI must be removed from disk"
    );

    store.save(&key, &entry, 20_000).expect("save again");
    let entry2 = PersistedCopySession {
        target_name: "x.mp3".to_string(),
        ..entry.clone()
    };
    let key2 = CopySessionKey::new("other@example.com", 3, 4, "p", "x.mp3", None);
    store
        .save(&key2, &entry2, 20_000)
        .expect("save second account");
    store
        .clear_account("USER@example.com")
        .expect("clear account");
    assert!(store.load_resume(&key, 20_000).is_none());
    assert!(store.load_resume(&key2, 20_000).is_some());
    store.clear_all().expect("clear all");
    assert!(store.load_resume(&key2, 20_000).is_none());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn keep_both_file_name_matches_the_upload_rule() {
    let names =
        |list: &[&str]| -> HashSet<String> { list.iter().map(|name| name.to_string()).collect() };
    assert_eq!(
        next_keep_both_file_name("song.mp3", &names(&["song.mp3"])),
        "song (1).mp3"
    );
    assert_eq!(
        next_keep_both_file_name(
            "song.mp3",
            &names(&["song.mp3", "song (1).mp3", "other.mp3"])
        ),
        "song (2).mp3"
    );
    assert_eq!(
        next_keep_both_file_name("report (1).txt", &names(&["report (1).txt"])),
        "report (2).txt"
    );
    assert_eq!(
        next_keep_both_file_name("a (1) (2).mp3", &names(&["a (1) (2).mp3"])),
        "a (1) (3).mp3"
    );
    assert_eq!(
        next_keep_both_file_name(".env", &names(&[".env"])),
        ".env (1)"
    );
    assert_eq!(
        next_keep_both_file_name("song", &names(&["song"])),
        "song (1)"
    );
    assert_eq!(
        next_keep_both_file_name("a (final).mp3", &names(&["a (final).mp3"])),
        "a (final) (1).mp3"
    );
    assert_eq!(
        next_keep_both_file_name("archive.tar.gz", &names(&["archive.tar.gz"])),
        "archive.tar (1).gz"
    );
}

#[test]
fn conflict_rules_pick_newest_then_id_and_require_size_plus_md5() {
    let entries = vec![
        child(
            "folder",
            "song.mp3",
            "application/vnd.google-apps.folder",
            None,
            None,
            Some("2099-01-01T00:00:00Z"),
        ),
        child(
            "old",
            "song.mp3",
            "audio/mpeg",
            Some(100),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            Some("2024-01-01T00:00:00Z"),
        ),
        child(
            "newest",
            "song.mp3",
            "audio/mpeg",
            Some(100),
            Some("ABCDEFABCDEFABCDEFABCDEFABCDEFAB"),
            Some("2024-01-02T00:00:00.000Z"),
        ),
        child("no-time", "song.mp3", "audio/mpeg", Some(100), None, None),
    ];
    let winner = find_file_conflict(&entries, "song.mp3").expect("winner");
    assert_eq!(winner.id, "newest", "folders are ignored, newest time wins");
    assert!(find_file_conflict(&entries, "other.mp3").is_none());

    let ties = vec![
        child(
            "b",
            "x.mp3",
            "audio/mpeg",
            Some(5),
            None,
            Some("2024-01-01T00:00:00Z"),
        ),
        child(
            "c",
            "x.mp3",
            "audio/mpeg",
            Some(5),
            None,
            Some("2024-01-01T00:00:00Z"),
        ),
    ];
    assert_eq!(find_file_conflict(&ties, "x.mp3").unwrap().id, "c");
    let no_times = vec![
        child("a", "x.mp3", "audio/mpeg", Some(5), None, None),
        child(
            "z",
            "x.mp3",
            "audio/mpeg",
            Some(5),
            None,
            Some("not-a-date"),
        ),
    ];
    assert_eq!(find_file_conflict(&no_times, "x.mp3").unwrap().id, "z");

    let candidate = child(
        "c1",
        "song.mp3",
        "audio/mpeg",
        Some(100),
        Some(" ABCDEFABCDEFABCDEFABCDEFABCDEFAB "),
        None,
    );
    assert!(needs_identical_hash(&candidate, 100));
    assert!(is_identical_file(
        &candidate,
        100,
        Some("abcdefabcdefabcdefabcdefabcdefab")
    ));
    assert!(!is_identical_file(
        &candidate,
        101,
        Some("abcdefabcdefabcdefabcdefabcdefab")
    ));
    assert!(!is_identical_file(&candidate, 100, None));
    assert!(!needs_identical_hash(&candidate, 101));
    let mut native = candidate.clone();
    native.mime_type = "application/vnd.google-apps.document".to_string();
    assert!(!needs_identical_hash(&native, 100));
    assert!(!is_identical_file(
        &native,
        100,
        Some("abcdefabcdefabcdefabcdefabcdefab")
    ));
}

#[test]
fn rfc3339_timestamps_parse_and_order_like_date_parse() {
    assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
    assert_eq!(parse_rfc3339_ms("1970-01-01T01:00:00+01:00"), Some(0));
    assert_eq!(
        parse_rfc3339_ms("2020-01-01T00:00:00Z"),
        Some(1_577_836_800_000)
    );
    assert_eq!(
        parse_rfc3339_ms("2020-01-01T00:00:00.5Z"),
        Some(1_577_836_800_500)
    );
    assert!(parse_rfc3339_ms("2024-01-02T00:00:00Z") > parse_rfc3339_ms("2024-01-01T00:00:00Z"));
    assert_eq!(parse_rfc3339_ms("not-a-date"), None);
    assert_eq!(parse_rfc3339_ms(""), None);
}

#[test]
fn copy_error_dto_serializes_stable_camel_case_fields() {
    let error = TelegramCopyError::Verification {
        detail: "Drive reported md5 wrong".to_string(),
    };
    let dto = TelegramCopyErrorDto::from(&error);
    let json = serde_json::to_value(&dto).expect("serialize dto");
    assert_eq!(json["code"], "verification_failed");
    assert_eq!(
        json["message"],
        "verification_failed: the uploaded file failed verification: Drive reported md5 wrong"
    );
    assert!(json.get("retryAfterSecs").is_some());
}
