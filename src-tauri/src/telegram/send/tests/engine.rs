use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Semaphore;

use super::super::*;
use super::common::*;
use crate::file_upload::{signal_upload, UploadAction};

// ---------------------------------------------------------------------------
// Happy path + progress + persistence
// ---------------------------------------------------------------------------

#[tokio::test]
async fn happy_path_streams_512k_ranges_uploads_parts_sends_document_and_persists() {
    let part = TELEGRAM_UPLOAD_PART_BYTES as usize;
    let data = data_of(part + 100);
    let size = data.len() as u64;
    let fixture = Fixture::new(data.clone(), "happy");
    let tuning = fast_tuning();

    let (result, events) = fixture.run(request("c-happy"), &tuning).await;
    let outcome = result.expect("copy must succeed");
    assert_eq!(
        outcome,
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-happy".to_string(),
            message_id: 9001,
            file_name: "song.mp3".to_string(),
            size,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: None,
            part_message_ids: Vec::new(),
        }
    );

    assert_eq!(fixture.sender.check_calls.load(Ordering::SeqCst), 1);
    assert_eq!(fixture.drive.metadata_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        *fixture.drive.range_calls.lock().unwrap(),
        vec![(0, part as u32), (part as u64, 100u32)],
        "each Range request must be <= 512 KiB and cover the exact byte spans"
    );
    assert_eq!(
        *fixture.drive.resource_keys.lock().unwrap(),
        vec![Some("rk-1".to_string())]
    );

    let parts = fixture.sender.uploaded_parts.lock().unwrap();
    assert_eq!(parts.len(), 2);
    assert_eq!(parts[0].1, 0);
    assert_eq!(parts[0].2, 2, "total parts");
    assert!(!parts[0].3, "small file uses saveFilePart");
    assert_eq!(parts[0].4, part);
    assert_eq!(parts[1].1, 1);
    assert_eq!(parts[1].4, 100);
    assert_eq!(parts[0].0, parts[1].0, "same upload file_id for every part");
    assert_ne!(parts[0].0, 0);
    let file_id = parts[0].0;
    drop(parts);

    let send_calls = fixture.sender.send_calls.lock().unwrap();
    assert_eq!(send_calls.len(), 1);
    assert_eq!(
        send_calls[0].target,
        TelegramTarget {
            peer_id: "self".to_string(),
            topic_id: None,
        }
    );
    assert_eq!(send_calls[0].file_name, "song.mp3");
    assert_eq!(send_calls[0].mime_type, "audio/mpeg");
    assert_eq!(
        send_calls[0].upload,
        UploadedFileRef::Small {
            id: file_id,
            parts: 2,
            md5_checksum: md5_hex(&data),
        }
    );
    assert_ne!(send_calls[0].random_id, 0);
    drop(send_calls);

    assert!(events.iter().any(|event| matches!(
        event,
        DriveTelegramCopyProgress::Uploading {
            copy_id,
            uploaded: 0,
            total,
            percent: Some(0),
            paused: false,
            ..
        } if copy_id == "c-happy" && *total == size
    )));
    assert!(events.iter().any(|event| matches!(
        event,
        DriveTelegramCopyProgress::Uploading {
            uploaded,
            percent: Some(100),
            ..
        } if *uploaded == size
    )));
    assert!(events.iter().any(|event| matches!(
        event,
        DriveTelegramCopyProgress::Sending { copy_id, total }
            if copy_id == "c-happy" && *total == size
    )));
    assert_eq!(
        events.last(),
        Some(&DriveTelegramCopyProgress::Completed {
            copy_id: "c-happy".to_string(),
            message_id: 9001,
        })
    );

    let entry = fixture
        .store
        .load_resume(&session_key("c-happy"), now_ms())
        .expect("completed session persisted");
    assert_eq!(entry.status, PersistedDriveTelegramCopyStatus::Completed);
    assert_eq!(entry.message_id, Some(9001));
    assert_eq!(entry.uploaded_bytes, size);
    assert_eq!(entry.source_file_id, "drive-file");
    assert_eq!(entry.source_size, size);
    assert_eq!(entry.source_name, "song.mp3");
    assert_eq!(entry.source_mime_type, "audio/mpeg");
    assert_eq!(entry.source_resource_key.as_deref(), Some("rk-1"));
    assert_eq!(entry.target_peer_id, "self");
    assert_eq!(entry.target_topic_id, None);
    assert_eq!(entry.last_error, None);
    assert_eq!(entry.account_id, "user@example.com");
}

#[tokio::test]
async fn topic_target_is_passed_through_to_telegram_and_session() {
    let fixture = Fixture::new(data_of(10), "topic");
    let tuning = fast_tuning();
    let mut req = request("c-topic");
    req.topic_id = Some(42);
    let (result, _) = fixture.run(req, &tuning).await;
    assert_eq!(
        result.expect("topic copy"),
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-topic".to_string(),
            message_id: 9001,
            file_name: "song.mp3".to_string(),
            size: 10,
            peer_id: "self".to_string(),
            topic_id: Some(42),
            manifest_message_id: None,
            part_message_ids: Vec::new(),
        }
    );
    let send_calls = fixture.sender.send_calls.lock().unwrap();
    assert_eq!(send_calls[0].target.topic_id, Some(42));
    drop(send_calls);
    let entry = fixture
        .store
        .load_resume(&session_key("c-topic"), now_ms())
        .expect("session");
    assert_eq!(entry.target_topic_id, Some(42));
}

#[tokio::test]
async fn large_file_uses_big_file_parts_and_big_upload_ref() {
    let size = TELEGRAM_BIG_FILE_THRESHOLD_BYTES + 1;
    let fixture = Fixture::new(data_of(size as usize), "big");
    let tuning = fast_tuning();
    let (result, _) = fixture.run(request("c-big"), &tuning).await;
    assert!(result.is_ok(), "{result:?}");
    let parts = fixture.sender.uploaded_parts.lock().unwrap();
    assert_eq!(parts.len(), 21);
    assert!(parts.iter().all(|part| part.3), "all parts use saveBigFilePart");
    let send_calls = fixture.sender.send_calls.lock().unwrap();
    assert!(matches!(
        send_calls[0].upload,
        UploadedFileRef::Big { parts: 21, .. }
    ));
}

// ---------------------------------------------------------------------------
// Session resume / completed reuse
// ---------------------------------------------------------------------------

#[tokio::test]
async fn completed_session_is_returned_without_any_network_or_upload() {
    let fixture = Fixture::new(data_of(10), "completed_resume");
    let key = session_key("c-done");
    let entry = PersistedDriveTelegramSession {
        copy_id: "c-done".to_string(),
        account_id: "user@example.com".to_string(),
        source_file_id: "drive-file".to_string(),
        source_name: "song.mp3".to_string(),
        source_size: 10,
        source_mime_type: "audio/mpeg".to_string(),
        source_resource_key: Some("rk-1".to_string()),
        target_peer_id: "self".to_string(),
        target_topic_id: None,
        status: PersistedDriveTelegramCopyStatus::Completed,
        uploaded_bytes: 10,
        message_id: Some(4321),
        last_error: None,
        created_at_ms: 1_000,
        updated_at_ms: 1_000,
        whole_sha256: None,
        parts: Vec::new(),
        manifest_message_id: None,
    };
    fixture
        .store
        .save(&key, &entry, now_ms() - 10)
        .expect("seed session");

    let tuning = fast_tuning();
    let (result, events) = fixture.run(request("c-done"), &tuning).await;
    assert_eq!(
        result.expect("completed session reused"),
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-done".to_string(),
            message_id: 4321,
            file_name: "song.mp3".to_string(),
            size: 10,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: None,
            part_message_ids: Vec::new(),
        }
    );
    assert_eq!(fixture.drive.metadata_calls.load(Ordering::SeqCst), 0);
    assert_eq!(fixture.sender.check_calls.load(Ordering::SeqCst), 0);
    assert!(fixture.sender.uploaded_parts.lock().unwrap().is_empty());
    assert!(fixture.sender.send_calls.lock().unwrap().is_empty());
    assert_eq!(
        events,
        vec![DriveTelegramCopyProgress::Completed {
            copy_id: "c-done".to_string(),
            message_id: 4321,
        }]
    );
    let stored = fixture
        .store
        .load_resume(&key, now_ms())
        .expect("session kept");
    assert_eq!(stored.message_id, Some(4321));
    assert_eq!(
        stored.updated_at_ms,
        now_ms() - 10,
        "reused completed session is not rewritten"
    );
}

#[tokio::test]
async fn completed_session_for_different_target_is_replaced_and_uploaded_fresh() {
    let data = data_of(10);
    let fixture = Fixture::new(data, "completed_mismatch");
    let key = session_key("c-reuse");
    let entry = PersistedDriveTelegramSession {
        copy_id: "c-reuse".to_string(),
        account_id: "user@example.com".to_string(),
        source_file_id: "other-drive-file".to_string(),
        source_name: "old.mp3".to_string(),
        source_size: 10,
        source_mime_type: "audio/mpeg".to_string(),
        source_resource_key: None,
        target_peer_id: "self".to_string(),
        target_topic_id: None,
        status: PersistedDriveTelegramCopyStatus::Completed,
        uploaded_bytes: 10,
        message_id: Some(4321),
        last_error: None,
        created_at_ms: 1_000,
        updated_at_ms: 1_000,
        whole_sha256: None,
        parts: Vec::new(),
        manifest_message_id: None,
    };
    fixture
        .store
        .save(&key, &entry, now_ms() - 10)
        .expect("seed session");

    let tuning = fast_tuning();
    let (result, _) = fixture.run(request("c-reuse"), &tuning).await;
    assert_eq!(
        result.expect("fresh upload"),
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-reuse".to_string(),
            message_id: 9001,
            file_name: "song.mp3".to_string(),
            size: 10,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: None,
            part_message_ids: Vec::new(),
        }
    );
    assert_eq!(fixture.drive.metadata_calls.load(Ordering::SeqCst), 1);
    assert_eq!(fixture.sender.send_calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn unfinished_session_restarts_upload_from_first_part_and_completes() {
    let data = data_of(600_000);
    let fixture = Fixture::new(data.clone(), "unfinished_resume");
    let key = session_key("c-resume");
    let entry = PersistedDriveTelegramSession {
        copy_id: "c-resume".to_string(),
        account_id: "user@example.com".to_string(),
        source_file_id: "drive-file".to_string(),
        source_name: "song.mp3".to_string(),
        source_size: data.len() as u64,
        source_mime_type: "audio/mpeg".to_string(),
        source_resource_key: Some("rk-1".to_string()),
        target_peer_id: "self".to_string(),
        target_topic_id: None,
        status: PersistedDriveTelegramCopyStatus::Uploading,
        uploaded_bytes: 524_288,
        message_id: None,
        last_error: None,
        created_at_ms: 1_000,
        updated_at_ms: 2_000,
        whole_sha256: None,
        parts: Vec::new(),
        manifest_message_id: None,
    };
    fixture
        .store
        .save(&key, &entry, now_ms() - 10)
        .expect("seed session");

    let tuning = fast_tuning();
    let (result, _) = fixture.run(request("c-resume"), &tuning).await;
    assert!(matches!(result, Ok(DriveTelegramCopyOutcome::Completed { .. })));
    let ranges = fixture.drive.range_calls.lock().unwrap();
    assert_eq!(
        ranges[0].0, 0,
        "phase 1 restarts the file upload from the first part"
    );
    assert_eq!(ranges.len(), 2);
    drop(ranges);
    let stored = fixture
        .store
        .load_resume(&key, now_ms())
        .expect("session");
    assert_eq!(stored.status, PersistedDriveTelegramCopyStatus::Completed);
    assert_eq!(stored.message_id, Some(9001));
    assert_eq!(stored.uploaded_bytes, data.len() as u64);
}

// ---------------------------------------------------------------------------
// Pre-flight validation: metadata / permission
// ---------------------------------------------------------------------------

#[tokio::test]
async fn source_not_downloadable_is_refused_before_telegram_or_upload() {
    let fixture = Fixture::new(data_of(10), "protected");
    fixture
        .drive
        .metadata_errors
        .lock()
        .unwrap()
        .push_back(DriveTelegramCopyError::SourceNotDownloadable);
    let tuning = fast_tuning();
    let (result, _) = fixture.run(request("c-protected"), &tuning).await;
    let error = result.expect_err("protected source must fail");
    assert_eq!(error.code(), "source_not_downloadable");
    assert_eq!(fixture.sender.check_calls.load(Ordering::SeqCst), 0);
    assert!(fixture.sender.uploaded_parts.lock().unwrap().is_empty());
    assert!(fixture
        .store
        .load_resume(&session_key("c-protected"), now_ms())
        .is_none());
}

#[tokio::test]
async fn empty_source_is_refused() {
    let tuning = fast_tuning();
    let mut fixture = Fixture::new(data_of(1), "empty");
    fixture.drive = FakeDrive::new(Vec::new()).with_metadata(metadata(0));
    let (result, _) = fixture.run(request("c-empty"), &tuning).await;
    assert_eq!(result.expect_err("empty").code(), "empty_file");
    assert_eq!(fixture.sender.check_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn telegram_permission_is_checked_before_any_byte_is_uploaded() {
    let fixture = Fixture::new(data_of(10), "forbidden");
    fixture
        .sender
        .check_errors
        .lock()
        .unwrap()
        .push_back(DriveTelegramCopyError::TelegramForbidden {
            detail: "CHAT_WRITE_FORBIDDEN".to_string(),
        });
    let tuning = fast_tuning();
    let (result, _) = fixture.run(request("c-forbidden"), &tuning).await;
    let error = result.expect_err("forbidden target");
    assert_eq!(error.code(), "telegram_forbidden");
    assert!(fixture.drive.range_calls.lock().unwrap().is_empty());
    assert!(fixture.sender.uploaded_parts.lock().unwrap().is_empty());
    assert!(fixture
        .store
        .load_resume(&session_key("c-forbidden"), now_ms())
        .is_none());
}

#[tokio::test]
async fn invalid_requests_fail_before_claiming_or_network() {
    let fixture = Fixture::new(data_of(10), "invalid");
    let tuning = fast_tuning();
    let mut req = request("   ");
    let (result, _) = fixture.run(req.clone(), &tuning).await;
    assert_eq!(result.expect_err("empty copy id").code(), "invalid_request");

    req = request("c-bad-peer");
    req.peer_id = "not-a-peer".to_string();
    let (result, _) = fixture.run(req, &tuning).await;
    assert_eq!(result.expect_err("bad peer").code(), "invalid_request");

    let mut req = request("c-bad-topic");
    req.topic_id = Some(0);
    let (result, _) = fixture.run(req, &tuning).await;
    assert_eq!(result.expect_err("bad topic").code(), "invalid_request");

    let mut req = request("c-bad-file");
    req.file_id = "../evil".to_string();
    let (result, _) = fixture.run(req, &tuning).await;
    assert_eq!(result.expect_err("bad file id").code(), "invalid_request");

    assert_eq!(fixture.drive.metadata_calls.load(Ordering::SeqCst), 0);
    assert_eq!(fixture.sender.check_calls.load(Ordering::SeqCst), 0);
}

// ---------------------------------------------------------------------------
// Retry / flood wait / timeout classification
// ---------------------------------------------------------------------------

#[tokio::test]
async fn flood_wait_and_premium_flood_wait_sleep_exact_server_seconds_then_retry() {
    let fixture = Fixture::new(data_of(100), "flood");
    {
        let mut errors = fixture.sender.upload_errors.lock().unwrap();
        errors.push_back(DriveTelegramCopyError::TelegramFloodWait { seconds: 7 });
        errors.push_back(DriveTelegramCopyError::TelegramPremiumFloodWait { seconds: 3 });
    }
    let tuning = fast_tuning();
    let (result, _) = fixture.run(request("c-flood"), &tuning).await;
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(
        *fixture.sleeper.sleeps.lock().unwrap(),
        vec![Duration::from_secs(7), Duration::from_secs(3)]
    );
    assert_eq!(fixture.sender.upload_attempts.load(Ordering::SeqCst), 3);
    assert_eq!(fixture.sender.uploaded_parts.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn flood_waits_are_bounded_by_max_flood_waits() {
    let fixture = Fixture::new(data_of(100), "flood_bound");
    {
        let mut errors = fixture.sender.upload_errors.lock().unwrap();
        for _ in 0..5 {
            errors.push_back(DriveTelegramCopyError::TelegramFloodWait { seconds: 5 });
        }
    }
    let tuning = DriveTelegramCopyTuning {
        max_flood_waits: 2,
        ..fast_tuning()
    };
    let (result, _) = fixture.run(request("c-flood-bound"), &tuning).await;
    let error = result.expect_err("bounded flood waits");
    assert_eq!(error.code(), "flood_wait");
    assert_eq!(error.retry_after_secs(), Some(5));
    assert_eq!(
        fixture.sleeper.sleeps.lock().unwrap().len(),
        2,
        "waits only before the allowed retries"
    );
    assert_eq!(fixture.sender.upload_attempts.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn telegram_network_errors_retry_with_bounded_backoff_then_succeed() {
    let fixture = Fixture::new(data_of(100), "network_retry");
    {
        let mut errors = fixture.sender.upload_errors.lock().unwrap();
        errors.push_back(DriveTelegramCopyError::TelegramNetwork {
            detail: "timed out".to_string(),
        });
        errors.push_back(DriveTelegramCopyError::TelegramNetwork {
            detail: "rpc 500 INTERNAL".to_string(),
        });
    }
    let tuning = DriveTelegramCopyTuning {
        max_attempts: 3,
        backoff_base_ms: 100,
        backoff_max_ms: 1_000,
        ..fast_tuning()
    };
    let (result, _) = fixture.run(request("c-net"), &tuning).await;
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(fixture.sender.upload_attempts.load(Ordering::SeqCst), 3);
    let sleeps = fixture.sleeper.sleeps.lock().unwrap();
    assert_eq!(sleeps.len(), 2);
    assert!(sleeps[0] >= Duration::from_millis(80) && sleeps[0] <= Duration::from_millis(120));
    assert!(sleeps[1] >= Duration::from_millis(160) && sleeps[1] <= Duration::from_millis(240));
}

#[tokio::test]
async fn telegram_network_errors_are_bounded_and_fail_cleanly() {
    let fixture = Fixture::new(data_of(100), "network_fail");
    {
        let mut errors = fixture.sender.upload_errors.lock().unwrap();
        for _ in 0..5 {
            errors.push_back(DriveTelegramCopyError::TelegramNetwork {
                detail: "offline".to_string(),
            });
        }
    }
    let tuning = DriveTelegramCopyTuning {
        max_attempts: 3,
        ..fast_tuning()
    };
    let (result, _) = fixture.run(request("c-offline"), &tuning).await;
    let error = result.expect_err("bounded retries");
    assert_eq!(error.code(), "telegram_network");
    assert_eq!(fixture.sender.upload_attempts.load(Ordering::SeqCst), 3);
    let entry = fixture
        .store
        .load_resume(&session_key("c-offline"), now_ms())
        .expect("failed session kept");
    assert_eq!(entry.status, PersistedDriveTelegramCopyStatus::Failed);
    assert!(entry.message_id.is_none());
    assert!(entry.last_error.as_deref().unwrap_or("").contains("telegram_network"));
    let raw = std::fs::read_to_string(fixture.store.file_path()).expect("session file");
    assert!(!raw.contains("tok-secret"));
}

#[tokio::test]
async fn drive_range_errors_retry_and_drive_metadata_errors_retry() {
    let fixture = Fixture::new(data_of(100), "drive_retry");
    fixture
        .drive
        .metadata_errors
        .lock()
        .unwrap()
        .push_back(DriveTelegramCopyError::DriveNetwork {
            detail: "connect".to_string(),
        });
    fixture
        .drive
        .range_errors
        .lock()
        .unwrap()
        .push_back(DriveTelegramCopyError::DriveServer { status: 503 });
    let tuning = fast_tuning();
    let (result, _) = fixture.run(request("c-drive-retry"), &tuning).await;
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(fixture.drive.metadata_calls.load(Ordering::SeqCst), 2);
    assert_eq!(fixture.drive.range_calls.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn short_drive_range_response_is_treated_as_retryable_invalid_response() {
    let mut fixture = Fixture::new(data_of(10), "short_range");
    fixture.drive = FakeDrive::new(data_of(5)).with_metadata(metadata(10));
    let tuning = DriveTelegramCopyTuning {
        max_attempts: 2,
        ..fast_tuning()
    };
    let (result, _) = fixture.run(request("c-short"), &tuning).await;
    assert_eq!(
        result.expect_err("short read").code(),
        "drive_invalid_response"
    );
    assert!(fixture.sender.uploaded_parts.lock().unwrap().is_empty());
}

// ---------------------------------------------------------------------------
// Pause / resume / cancel
// ---------------------------------------------------------------------------

#[tokio::test]
async fn pause_holds_before_next_part_and_resume_continues() {
    let data = data_of((TELEGRAM_UPLOAD_PART_BYTES as usize) * 2 + 10);
    let fixture = Fixture::new(data.clone(), "pause");
    let gate = Arc::new(Semaphore::new(0));
    fixture.sender.hold_next_upload(Arc::clone(&gate));
    let tuning = fast_tuning();

    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let events_sink = Arc::clone(&events);
    let mut sink = move |event| events_sink.lock().unwrap().push(event);
    let copy_fut = run_drive_telegram_copy(
        &fixture.drive,
        &fixture.sender,
        &fixture.store,
        request("c-pause"),
        &mut sink,
        &tuning,
        &fixture.sleeper,
        &fixture.clock,
    );
    tokio::pin!(copy_fut);

    {
        let arrival = wait_for(|| fixture.sender.arrived.load(Ordering::SeqCst) >= 1);
        tokio::pin!(arrival);
        tokio::select! {
            _ = &mut copy_fut => panic!("copy finished before the upload arrived"),
            _ = &mut arrival => {}
        }
    }
    assert!(signal_upload("c-pause", UploadAction::Pause));
    gate.add_permits(1);
    {
        let paused = wait_for(|| {
            events.lock().unwrap().iter().any(|event| matches!(
                event,
                DriveTelegramCopyProgress::Uploading { paused: true, .. }
            ))
        });
        tokio::pin!(paused);
        tokio::select! {
            _ = &mut copy_fut => panic!("copy finished while paused"),
            _ = &mut paused => {}
        }
    }
    assert_eq!(
        fixture.sender.uploaded_parts.lock().unwrap().len(),
        1,
        "paused before the second part"
    );

    assert!(signal_upload("c-pause", UploadAction::Resume));
    let outcome = tokio::time::timeout(Duration::from_secs(10), &mut copy_fut)
        .await
        .expect("resumed copy finishes")
        .expect("copy result");
    assert!(matches!(outcome, DriveTelegramCopyOutcome::Completed { .. }));
    assert_eq!(fixture.sender.uploaded_parts.lock().unwrap().len(), 3);
    assert_eq!(fixture.drive.range_calls.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn cancel_during_upload_stops_and_removes_session_state() {
    let fixture = Fixture::new(data_of(10), "cancel");
    let gate = Arc::new(Semaphore::new(0));
    fixture.sender.hold_next_upload(Arc::clone(&gate));
    let tuning = fast_tuning();

    let mut noop = |_: DriveTelegramCopyProgress| {};
    let copy_fut = run_drive_telegram_copy(
        &fixture.drive,
        &fixture.sender,
        &fixture.store,
        request("c-cancel"),
        &mut noop,
        &tuning,
        &fixture.sleeper,
        &fixture.clock,
    );
    tokio::pin!(copy_fut);

    {
        let arrival = wait_for(|| fixture.sender.arrived.load(Ordering::SeqCst) >= 1);
        tokio::pin!(arrival);
        tokio::select! {
            _ = &mut copy_fut => panic!("copy finished before the upload arrived"),
            _ = &mut arrival => {}
        }
    }
    assert!(signal_upload("c-cancel", UploadAction::Cancel));
    gate.add_permits(1);
    let result = tokio::time::timeout(Duration::from_secs(5), &mut copy_fut)
        .await
        .expect("cancel returns promptly");
    let error = result.expect_err("cancelled copy is an error");
    assert_eq!(error.code(), "cancelled");
    assert!(fixture.sender.send_calls.lock().unwrap().is_empty());
    assert!(
        fixture
            .store
            .load_resume(&session_key("c-cancel"), now_ms())
            .is_none(),
        "cancel clears the persisted session"
    );
}

#[tokio::test]
async fn duplicate_running_copy_id_is_rejected() {
    let fixture = Fixture::new(data_of(10), "duplicate");
    let gate = Arc::new(Semaphore::new(0));
    fixture.sender.hold_next_upload(Arc::clone(&gate));
    let tuning = fast_tuning();

    let mut noop = |_: DriveTelegramCopyProgress| {};
    let copy_fut = run_drive_telegram_copy(
        &fixture.drive,
        &fixture.sender,
        &fixture.store,
        request("c-dup"),
        &mut noop,
        &tuning,
        &fixture.sleeper,
        &fixture.clock,
    );
    tokio::pin!(copy_fut);
    {
        let arrival = wait_for(|| fixture.sender.arrived.load(Ordering::SeqCst) >= 1);
        tokio::pin!(arrival);
        tokio::select! {
            _ = &mut copy_fut => panic!("copy finished before the upload arrived"),
            _ = &mut arrival => {}
        }
    }

    let mut noop_second = |_: DriveTelegramCopyProgress| {};
    let second = run_drive_telegram_copy(
        &fixture.drive,
        &fixture.sender,
        &fixture.store,
        request("c-dup"),
        &mut noop_second,
        &tuning,
        &fixture.sleeper,
        &fixture.clock,
    );
    tokio::pin!(second);
    tokio::select! {
        result = &mut second => assert_eq!(
            result.expect_err("duplicate id").code(),
            "already_in_progress"
        ),
        _ = &mut copy_fut => panic!("first copy finished unexpectedly"),
    }

    assert!(signal_upload("c-dup", UploadAction::Cancel));
    gate.add_permits(1);
    let _ = tokio::time::timeout(Duration::from_secs(5), &mut copy_fut).await;
}

// ---------------------------------------------------------------------------
// Send stage failures / idempotent retries
// ---------------------------------------------------------------------------

#[tokio::test]
async fn send_stage_retries_keep_same_random_id_and_succeed() {
    let fixture = Fixture::new(data_of(10), "send_retry");
    fixture
        .sender
        .send_errors
        .lock()
        .unwrap()
        .push_back(DriveTelegramCopyError::TelegramNetwork {
            detail: "lost answer".to_string(),
        });
    let tuning = fast_tuning();
    let (result, _) = fixture.run(request("c-send-retry"), &tuning).await;
    assert!(result.is_ok(), "{result:?}");
    let send_calls = fixture.sender.send_calls.lock().unwrap();
    assert_eq!(send_calls.len(), 2);
    assert_eq!(
        send_calls[0].random_id, send_calls[1].random_id,
        "retry reuses random_id so Telegram deduplicates the message"
    );
}

#[tokio::test]
async fn missing_or_zero_message_id_fails_instead_of_being_accepted() {
    let mut fixture = Fixture::new(data_of(10), "zero_msg");
    fixture.sender.message_id = 0;
    let tuning = fast_tuning();
    let (result, _) = fixture.run(request("c-zero-msg"), &tuning).await;
    let error = result.expect_err("id 0 is not a valid sent message id");
    assert_eq!(error.code(), "message_id_unavailable");
    let entry = fixture
        .store
        .load_resume(&session_key("c-zero-msg"), now_ms())
        .expect("failed session");
    assert_eq!(entry.status, PersistedDriveTelegramCopyStatus::Failed);
    assert!(entry.message_id.is_none());
    assert!(entry.last_error.as_deref().unwrap_or("").contains("message_id_unavailable"));
}

#[tokio::test]
async fn cancel_while_paused_stops_cleanly_without_sending() {
    let data = data_of((TELEGRAM_UPLOAD_PART_BYTES as usize) * 2);
    let fixture = Fixture::new(data, "cancel_paused");
    let gate = Arc::new(Semaphore::new(0));
    fixture.sender.hold_next_upload(Arc::clone(&gate));
    let tuning = fast_tuning();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let events_sink = Arc::clone(&events);
    let mut sink = move |event| events_sink.lock().unwrap().push(event);
    let copy_fut = run_drive_telegram_copy(
        &fixture.drive,
        &fixture.sender,
        &fixture.store,
        request("c-cancel-paused"),
        &mut sink,
        &tuning,
        &fixture.sleeper,
        &fixture.clock,
    );
    tokio::pin!(copy_fut);
    {
        let arrival = wait_for(|| fixture.sender.arrived.load(Ordering::SeqCst) >= 1);
        tokio::pin!(arrival);
        tokio::select! {
            _ = &mut copy_fut => panic!("copy finished before the upload arrived"),
            _ = &mut arrival => {}
        }
    }
    assert!(signal_upload("c-cancel-paused", UploadAction::Pause));
    gate.add_permits(1);
    {
        let paused = wait_for(|| {
            events.lock().unwrap().iter().any(|event| matches!(
                event,
                DriveTelegramCopyProgress::Uploading { paused: true, .. }
            ))
        });
        tokio::pin!(paused);
        tokio::select! {
            _ = &mut copy_fut => panic!("copy finished while paused"),
            _ = &mut paused => {}
        }
    }
    assert!(signal_upload("c-cancel-paused", UploadAction::Cancel));
    let result = tokio::time::timeout(Duration::from_secs(5), &mut copy_fut)
        .await
        .expect("cancel returns promptly");
    assert_eq!(result.expect_err("cancelled").code(), "cancelled");
    assert!(fixture.sender.send_calls.lock().unwrap().is_empty());
    assert!(fixture
        .store
        .load_resume(&session_key("c-cancel-paused"), now_ms())
        .is_none());
}
