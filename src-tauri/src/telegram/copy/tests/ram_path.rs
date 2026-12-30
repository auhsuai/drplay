use super::common::*;
use super::super::*;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use crate::file_upload::tests::{fast_tuning, FakeTransport, Step};
use crate::file_upload::MIN_CHUNK_SIZE;
use crate::telegram::transfer::tests::{manual_clock, temp_dir, FakeTransferTransport};
use crate::telegram::transfer::transfer_file_key;

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(&path, out);
        } else {
            out.push(path);
        }
    }
}

fn cache_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    collect_files(dir, &mut out);
    out
}

// ---------------------------------------------------------------------------
// RAM path (< 2 GiB per single file)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn copy_under_threshold_keeps_bytes_in_ram_and_writes_no_sparse_cache_files() {
    let size = 600_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let cache_root = temp_dir("copy_ram_single_cache");
    let fake = FakeTransferTransport::new(data.clone());
    let (_slot, clock) = manual_clock(100_000);
    let service = Fixture::service_for(&fake, &cache_root, &clock).await;
    let drive = FakeTransport::new(size as u64).with_completion_md5(&expected_md5);
    let store = CopySessionStore::new(temp_dir("copy_ram_single_store"));

    let (result, events) = run_copy(
        Arc::clone(&service),
        &drive,
        &store,
        &clock,
        copy_request("copy-ram-single"),
    )
    .await;

    assert_eq!(
        result.expect("a clean RAM copy must succeed"),
        TelegramCopyOutcome::Uploaded {
            file_id: "drive-file-1".to_string(),
            name: "song.mp3".to_string(),
            size: size as u64,
            md5: expected_md5,
        }
    );
    assert_eq!(drive.received_bytes(), data);
    assert!(
        cache_files(&cache_root).is_empty(),
        "RAM path must not create data.bin/bitmap.bin or temp files: {:?}",
        cache_files(&cache_root)
    );
    assert!(events.iter().any(|event| matches!(
        event,
        UploadProgress::Session { upload_id, .. } if upload_id == "copy-ram-single"
    )));
    assert!(matches!(
        events.last(),
        Some(UploadProgress::Finalizing { upload_id }) if upload_id == "copy-ram-single"
    ));
    service.shutdown();
}

#[tokio::test]
async fn copy_multi_file_under_threshold_total_above_threshold_uses_ram_for_each() {
    let size = 60_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let cache_root = temp_dir("copy_ram_multi_cache");
    let fake = FakeTransferTransport::new(data.clone());
    let (_slot, clock) = manual_clock(100_000);
    let service = Fixture::service_for(&fake, &cache_root, &clock).await;
    let store = CopySessionStore::new(temp_dir("copy_ram_multi_store"));
    let tuning = CopyTuning {
        ram_threshold_bytes: 100_000,
    };

    for (index, copy_id) in ["copy-ram-a", "copy-ram-b"].iter().enumerate() {
        let mut request = copy_request(copy_id);
        request.message_id = MSG + index as i32;
        let drive = FakeTransport::new(size as u64).with_completion_md5(&expected_md5);
        let mut events = Vec::new();
        let result = run_copy_with_tunings(
            Arc::clone(&service),
            &drive,
            None,
            &store,
            request,
            &mut |event| events.push(event),
            &fast_tuning(),
            &tuning,
            &clock,
        )
        .await
        .expect("each RAM copy must succeed");
        assert!(matches!(result, TelegramCopyOutcome::Uploaded { .. }));
        assert_eq!(drive.received_bytes(), data);
    }
    assert!(
        cache_files(&cache_root).is_empty(),
        "each small file must use RAM independently, never summed into disk path: {:?}",
        cache_files(&cache_root)
    );
    service.shutdown();
}

#[tokio::test]
async fn copy_under_threshold_releases_memory_after_success_error_and_cancel() {
    let size = 600_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let cache_root = temp_dir("copy_ram_cleanup_cache");
    let fake = FakeTransferTransport::new(data.clone());
    let (_slot, clock) = manual_clock(100_000);
    let service = Fixture::service_for(&fake, &cache_root, &clock).await;
    let store = Arc::new(CopySessionStore::new(temp_dir("copy_ram_cleanup_store")));

    // Success: RAM cache must be gone once the copy returns.
    let drive = Arc::new(FakeTransport::new(size as u64).with_completion_md5(&expected_md5));
    drive.hold_puts();
    let service_task = Arc::clone(&service);
    let clock_task = Arc::clone(&clock);
    let drive_task = Arc::clone(&drive);
    let store_task = Arc::clone(&store);
    let request = copy_request("copy-ram-clean-success");
    let task = tokio::spawn(async move {
        run_copy_with_tunings(
            service_task,
            drive_task.as_ref(),
            None,
            store_task.as_ref(),
            request,
            &mut |_| {},
            &fast_tuning(),
            &CopyTuning::default(),
            &clock_task,
        )
        .await
    });
    wait_for(|| drive.put_calls().len() == 1).await;
    assert!(
        service.memory_cache_bytes() > 0,
        "small file must actually be buffered in RAM while uploading"
    );
    assert!(cache_files(&cache_root).is_empty());
    drive.release_puts();
    let outcome = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("copy task returned")
        .expect("copy task")
        .expect("copy result");
    assert!(matches!(outcome, TelegramCopyOutcome::Uploaded { .. }));
    assert_eq!(service.memory_cache_bytes(), 0);
    assert!(cache_files(&cache_root).is_empty());

    // Error: first chunk accepted, second refused; RAM buffer must be released.
    let drive_err = FakeTransport::new(size as u64)
        .with_completion_md5(&expected_md5)
        .with_script(vec![Step::AcceptAll, Step::Status(403)]);
    let (result, _) = run_copy(
        Arc::clone(&service),
        &drive_err,
        store.as_ref(),
        &clock,
        copy_request("copy-ram-clean-error"),
    )
    .await;
    assert_eq!(
        result.expect_err("403 must fail").code(),
        "server"
    );
    assert_eq!(service.memory_cache_bytes(), 0);
    assert!(cache_files(&cache_root).is_empty());

    // Cancel: held mid-upload, cancel must clean RAM + session.
    let drive_cancel = Arc::new(FakeTransport::new(size as u64).with_completion_md5(&expected_md5));
    drive_cancel.hold_puts();
    let events = Arc::new(Mutex::new(Vec::<UploadProgress>::new()));
    let events_sink = Arc::clone(&events);
    let service_task = Arc::clone(&service);
    let clock_task = Arc::clone(&clock);
    let drive_task = Arc::clone(&drive_cancel);
    let store_task = Arc::clone(&store);
    let request = copy_request("copy-ram-clean-cancel");
    let task = tokio::spawn(async move {
        let mut sink = |event: UploadProgress| {
            events_sink.lock().unwrap().push(event);
        };
        run_copy_with_tunings(
            service_task,
            drive_task.as_ref(),
            None,
            store_task.as_ref(),
            request,
            &mut sink,
            &fast_tuning(),
            &CopyTuning::default(),
            &clock_task,
        )
        .await
    });
    wait_for(|| drive_cancel.put_calls().len() == 1).await;
    assert!(signal_upload("copy-ram-clean-cancel", UploadAction::Cancel));
    drive_cancel.release_puts();
    let result = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("cancel returned promptly")
        .expect("copy task");
    assert_eq!(result.expect_err("cancel is an error").code(), "cancelled");
    assert_eq!(service.memory_cache_bytes(), 0);
    assert!(cache_files(&cache_root).is_empty());
    assert_eq!(
        drive_cancel.deleted_sessions().len(),
        1,
        "cancel still deletes the Drive session best-effort"
    );
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|event| matches!(event, UploadProgress::Uploading { paused: false, .. })));
    service.shutdown();
}

#[tokio::test]
async fn copy_ram_cache_does_not_leak_into_the_next_copy_id() {
    let size = 300_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let cache_root = temp_dir("copy_ram_isolation_cache");
    let fake = FakeTransferTransport::new(data.clone());
    let (_slot, clock) = manual_clock(100_000);
    let service = Fixture::service_for(&fake, &cache_root, &clock).await;
    let store = CopySessionStore::new(temp_dir("copy_ram_isolation_store"));

    for copy_id in ["copy-ram-iso-1", "copy-ram-iso-2"] {
        let drive = FakeTransport::new(size as u64).with_completion_md5(&expected_md5);
        let before_requests = fake.upload_requests().len();
        let (result, _) = run_copy(
            Arc::clone(&service),
            &drive,
            &store,
            &clock,
            copy_request(copy_id),
        )
        .await;
        assert!(matches!(
            result.expect("copy must succeed"),
            TelegramCopyOutcome::Uploaded { .. }
        ));
        assert_eq!(service.memory_cache_bytes(), 0);
        assert!(
            fake.upload_requests().len() > before_requests,
            "a new copy_id must fetch bytes via the scheduler rather than reuse a leaked RAM entry"
        );
    }
    assert!(cache_files(&cache_root).is_empty());
    service.shutdown();
}

// ---------------------------------------------------------------------------
// Disk path (>= threshold) + production threshold stay intact
// ---------------------------------------------------------------------------

#[tokio::test]
async fn copy_at_or_above_threshold_uses_disk_sparse_cache() {
    let size = 600_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let cache_root = temp_dir("copy_disk_threshold_cache");
    let fake = FakeTransferTransport::new(data.clone());
    let (_slot, clock) = manual_clock(100_000);
    let service = Fixture::service_for(&fake, &cache_root, &clock).await;
    let drive = FakeTransport::new(size as u64).with_completion_md5(&expected_md5);
    let store = CopySessionStore::new(temp_dir("copy_disk_threshold_store"));
    let tuning = CopyTuning {
        ram_threshold_bytes: size as u64,
    };

    let (result, _) = {
        let mut events = Vec::new();
        let result = run_copy_with_tunings(
            Arc::clone(&service),
            &drive,
            None,
            &store,
            copy_request("copy-disk-threshold"),
            &mut |event| events.push(event),
            &fast_tuning(),
            &tuning,
            &clock,
        )
        .await;
        (result, events)
    };
    assert!(matches!(
        result.expect("disk copy must succeed"),
        TelegramCopyOutcome::Uploaded { .. }
    ));
    assert_eq!(service.memory_cache_bytes(), 0);
    let files = cache_files(&cache_root);
    assert!(
        files.iter().any(|path| path.ends_with("data.bin")),
        "size >= threshold must use data.bin: {files:?}"
    );
    assert!(
        files.iter().any(|path| path.ends_with("bitmap.bin")),
        "size >= threshold must use bitmap.bin: {files:?}"
    );
    assert!(service.chunk_cached(&transfer_file_key(PEER, MSG), 0));
    service.shutdown();
}

#[tokio::test]
async fn copy_ram_resume_persisted_session_from_nonzero_offset_still_verifies() {
    let size = 700_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let cache_root = temp_dir("copy_ram_resume_cache");
    let store_root = temp_dir("copy_ram_resume_store");
    let (_slot, clock) = manual_clock(50_000);
    let key = song_key();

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
        copy_request("copy-ram-resume-1"),
    )
    .await;
    assert_eq!(result1.expect_err("403 fails first run").code(), "server");
    assert!(cache_files(&cache_root).is_empty());
    assert_eq!(service1.memory_cache_bytes(), 0);
    let persisted = CopySessionStore::new(store_root.clone())
        .load_resume(&key, 50_000)
        .expect("session persisted for resume");
    assert_eq!(persisted.session_uri, "https://upload.example/session-1");
    service1.shutdown();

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
        copy_request("copy-ram-resume-2"),
    )
    .await;
    assert_eq!(
        result2.expect("resumed RAM copy must finish"),
        TelegramCopyOutcome::Uploaded {
            file_id: "drive-file-1".to_string(),
            name: "song.mp3".to_string(),
            size: size as u64,
            md5: expected_md5,
        }
    );
    assert_eq!(drive2.initiations(), 0, "resume must not create a second session");
    assert!(drive2.queries() >= 1);
    assert_eq!(drive2.put_calls()[0].start, MIN_CHUNK_SIZE);
    assert!(cache_files(&cache_root).is_empty(), "RAM resume must not fall back to disk");
    assert_eq!(service2.memory_cache_bytes(), 0);
    assert_eq!(store2.load_resume(&key, 50_000), None);
    service2.shutdown();
}

#[tokio::test]
async fn copy_empty_file_fails_without_requests_or_cache_allocation() {
    let data: Vec<u8> = Vec::new();
    let fixture = Fixture::new(&data, "copy_ram_empty_cache").await;
    let drive = FakeTransport::new(0);
    let store = CopySessionStore::new(temp_dir("copy_ram_empty_store"));
    let (result, events) = run_copy(
        Arc::clone(&fixture.service),
        &drive,
        &store,
        &fixture.clock,
        copy_request("copy-ram-empty"),
    )
    .await;
    let error = result.expect_err("empty file must fail");
    assert_eq!(error.code(), "empty_file");
    assert!(events.is_empty());
    assert!(drive.put_calls().is_empty());
    assert!(fixture.fake.upload_requests().is_empty());
    assert_eq!(fixture.service.memory_cache_bytes(), 0);
    assert!(cache_files(&fixture.cache_root).is_empty());
    fixture.shutdown();
}

#[tokio::test]
async fn copy_ram_conflict_ask_and_inspect_keep_behavior_without_disk_files() {
    let size = 250_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let fixture = Fixture::new(&data, "copy_ram_conflict_cache").await;
    let store = CopySessionStore::new(temp_dir("copy_ram_conflict_store"));
    let children = vec![child(
        "same-1",
        "song.mp3",
        "audio/mpeg",
        Some(size as u64),
        Some(&expected_md5.to_uppercase()),
        Some("2024-01-02T00:00:00.000Z"),
    )];
    let drive = FakeTransport::new(size as u64)
        .with_completion_md5(&expected_md5)
        .with_children(children);
    let (ask_result, _) = run_copy(
        Arc::clone(&fixture.service),
        &drive,
        &store,
        &fixture.clock,
        copy_request("copy-ram-ask"),
    )
    .await;
    let info = match ask_result.expect("ask returns conflict") {
        TelegramCopyOutcome::Conflict { info } => info,
        other => panic!("expected Conflict, got {other:?}"),
    };
    assert_eq!(info.md5.as_deref(), Some(expected_md5.as_str()));
    assert!(info.conflict.expect("candidate").identical);
    assert!(cache_files(&fixture.cache_root).is_empty());
    assert_eq!(fixture.service.memory_cache_bytes(), 0);

    let inspect_request = TelegramCopyInspectRequest {
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        parent_id: "folder-1".to_string(),
        token: "tok".to_string(),
    };
    let info = inspect_copy_with(&*fixture.service, &drive, &inspect_request)
        .await
        .expect("inspect must succeed");
    assert_eq!(info.md5.as_deref(), Some(expected_md5.as_str()));
    assert!(info.conflict.expect("candidate").identical);
    assert!(cache_files(&fixture.cache_root).is_empty());
    assert_eq!(fixture.service.memory_cache_bytes(), 0);
    fixture.shutdown();
}

#[tokio::test]
async fn inspect_dropped_mid_hash_releases_ram_and_cancels_pending_requests() {
    let size = 250_000usize;
    let data = data_of(size);
    let fixture = Fixture::new(&data, "copy_ram_inspect_drop_cache").await;
    fixture.fake.close_gate();
    let drive = Arc::new(FakeTransport::new(size as u64).with_children(vec![child(
        "same-1",
        "song.mp3",
        "audio/mpeg",
        Some(size as u64),
        Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        Some("2024-01-02T00:00:00.000Z"),
    )]));
    let request = TelegramCopyInspectRequest {
        peer_id: PEER.to_string(),
        message_id: MSG,
        manifest_message_id: None,
        parent_id: "folder-1".to_string(),
        token: "tok".to_string(),
    };
    let service = Arc::clone(&fixture.service);
    let drive_task = Arc::clone(&drive);
    let task = tokio::spawn(async move {
        super::super::source::inspect_copy_with_tuning(
            service.as_ref(),
            drive_task.as_ref(),
            &request,
            &CopyTuning::default(),
        )
        .await
    });

    wait_for(|| {
        fixture.service.memory_cache_entries() == 1
            && fixture.service.pending_request_count() > 0
    })
    .await;
    task.abort();
    let _ = task.await;

    assert_eq!(fixture.service.memory_cache_bytes(), 0);
    assert_eq!(fixture.service.memory_cache_entries(), 0);
    assert_eq!(fixture.service.pending_request_count(), 0);
    assert!(cache_files(&fixture.cache_root).is_empty());
    fixture.fake.open_gate();
    fixture.shutdown();
}

#[tokio::test]
async fn copy_at_threshold_minus_one_takes_ram_path() {
    let size = 60_000usize;
    let data = data_of(size);
    let expected_md5 = md5_hex(&data);
    let cache_root = temp_dir("copy_threshold_minus_one_cache");
    let fake = FakeTransferTransport::new(data.clone());
    let (_slot, clock) = manual_clock(100_000);
    let service = Fixture::service_for(&fake, &cache_root, &clock).await;
    let drive = FakeTransport::new(size as u64).with_completion_md5(&expected_md5);
    let store = CopySessionStore::new(temp_dir("copy_threshold_minus_one_store"));
    let tuning = CopyTuning {
        ram_threshold_bytes: size as u64 + 1,
    };
    let (result, _) = {
        let mut events = Vec::new();
        let result = run_copy_with_tunings(
            Arc::clone(&service),
            &drive,
            None,
            &store,
            copy_request("copy-threshold-minus-one"),
            &mut |event| events.push(event),
            &fast_tuning(),
            &tuning,
            &clock,
        )
        .await;
        (result, events)
    };
    assert!(matches!(
        result.expect("threshold-1 copy must succeed"),
        TelegramCopyOutcome::Uploaded { .. }
    ));
    assert_eq!(service.memory_cache_bytes(), 0);
    assert_eq!(service.memory_cache_entries(), 0);
    assert!(
        cache_files(&cache_root).is_empty(),
        "size == threshold - 1 must take RAM path with no disk files"
    );
    service.shutdown();
}

#[test]
fn production_copy_threshold_is_strictly_2_gib_per_file() {
    assert_eq!(
        CopyTuning::default().ram_threshold_bytes,
        2 * 1024 * 1024 * 1024
    );
    assert_eq!(COPY_RAM_THRESHOLD_BYTES, 2 * 1024 * 1024 * 1024);
}
