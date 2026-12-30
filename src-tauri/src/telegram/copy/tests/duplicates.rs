use super::common::*;
use super::super::*;
use std::sync::Arc;
use crate::file_upload::tests::FakeTransport;
use crate::telegram::transfer::tests::temp_dir;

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
    let (ask_result, _) = run_copy_disk(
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
    let (replace_result, _) = run_copy_disk(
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
    let (keep_result, _) = run_copy_disk(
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
    let (ask_result, _) = run_copy_disk(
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
        manifest_message_id: None,
        parent_id: "folder-1".to_string(),
        token: "tok".to_string(),
    };
    let info = inspect_copy_disk(&fixture.service, &drive, &inspect_request)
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
    let info = inspect_copy_disk(&fixture.service, &different, &inspect_request)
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
    let info = inspect_copy_disk(&fixture.service, &native, &inspect_request)
        .await
        .expect("inspect must succeed");
    assert!(!info.conflict.expect("candidate").identical);
    assert_eq!(info.md5, None, "a Google-native item needs no local hash");
    fixture.shutdown();
}
