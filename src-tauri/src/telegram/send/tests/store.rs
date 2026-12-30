use super::super::*;
use crate::telegram::transfer::tests::temp_dir;

fn persisted(copy_id: &str) -> PersistedDriveTelegramSession {
    PersistedDriveTelegramSession {
        copy_id: copy_id.to_string(),
        account_id: "ignored-on-save".to_string(),
        source_file_id: "drive-file".to_string(),
        source_name: "song.mp3".to_string(),
        source_size: 1000,
        source_mime_type: "audio/mpeg".to_string(),
        source_resource_key: Some("rk-1".to_string()),
        target_peer_id: "self".to_string(),
        target_topic_id: Some(42),
        status: PersistedDriveTelegramCopyStatus::Uploading,
        uploaded_bytes: 128,
        message_id: None,
        last_error: None,
        created_at_ms: 0,
        updated_at_ms: 0,
        whole_sha256: None,
        parts: Vec::new(),
        manifest_message_id: None,
    }
}

#[test]
fn session_store_persists_prunes_ttl_and_scopes_by_account() {
    let root = temp_dir("drive_to_tg_store");
    let store = DriveTelegramSessionStore::new(root.clone());
    let key = DriveTelegramSessionKey::new("User@Example.com", "copy-1");
    assert_eq!(key.account, "user@example.com");
    assert_eq!(key.copy_id, "copy-1");

    let entry = persisted("copy-1");
    store.save(&key, &entry, 10_000).expect("save");

    let reopened = DriveTelegramSessionStore::new(root.clone());
    let loaded = reopened
        .load_resume(&key, 10_500)
        .expect("persisted entry must survive a store restart");
    assert_eq!(loaded.source_file_id, "drive-file");
    assert_eq!(loaded.source_name, "song.mp3");
    assert_eq!(loaded.source_size, 1000);
    assert_eq!(loaded.source_mime_type, "audio/mpeg");
    assert_eq!(loaded.source_resource_key.as_deref(), Some("rk-1"));
    assert_eq!(loaded.target_peer_id, "self");
    assert_eq!(loaded.target_topic_id, Some(42));
    assert_eq!(loaded.status, PersistedDriveTelegramCopyStatus::Uploading);
    assert_eq!(loaded.uploaded_bytes, 128);
    assert_eq!(loaded.account_id, "user@example.com");
    assert_eq!(loaded.updated_at_ms, 10_000);
    assert_eq!(loaded.created_at_ms, 10_000, "zero created_at is set on first save");

    let other_key = DriveTelegramSessionKey::new("other@example.com", "copy-1");
    assert!(
        reopened.load_resume(&other_key, 10_500).is_none(),
        "another account must never see this session"
    );

    // A completed session keeps its message id and survives restarts.
    let completed = PersistedDriveTelegramSession {
        status: PersistedDriveTelegramCopyStatus::Completed,
        uploaded_bytes: 1000,
        message_id: Some(9001),
        ..entry.clone()
    };
    store
        .save(&key, &completed, 20_000)
        .expect("save completed");
    let loaded = reopened
        .load_resume(&key, 20_500)
        .expect("completed session");
    assert_eq!(loaded.status, PersistedDriveTelegramCopyStatus::Completed);
    assert_eq!(loaded.message_id, Some(9001));
    assert_eq!(loaded.created_at_ms, 10_000, "created_at is preserved");
    assert_eq!(loaded.updated_at_ms, 20_000);

    assert!(
        reopened
            .load_resume(&key, 20_000 + DRIVE_TO_TELEGRAM_SESSION_TTL_MS)
            .is_some(),
        "exactly at TTL is still valid"
    );
    assert!(
        reopened
            .load_resume(&key, 20_000 + DRIVE_TO_TELEGRAM_SESSION_TTL_MS + 1)
            .is_none(),
        "past the 1-week TTL the session is pruned"
    );
    let raw = std::fs::read_to_string(reopened.file_path()).expect("store file exists");
    assert!(
        !raw.contains("copy-1"),
        "pruned session must be removed from disk"
    );

    store.save(&key, &entry, 20_000).expect("save again");
    let key2 = DriveTelegramSessionKey::new("other@example.com", "copy-2");
    store
        .save(&key2, &persisted("copy-2"), 20_000)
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
fn session_store_remove_is_used_for_cancel_and_serializes_camel_case() {
    let root = temp_dir("drive_to_tg_store_cancel");
    let store = DriveTelegramSessionStore::new(root.clone());
    let key = DriveTelegramSessionKey::new("user@example.com", "c-cancel");
    let mut entry = persisted("c-cancel");
    entry.status = PersistedDriveTelegramCopyStatus::Failed;
    entry.last_error = Some("telegram_network: retry later".to_string());
    store.save(&key, &entry, 1_000).expect("save");
    let raw = std::fs::read_to_string(store.file_path()).expect("file");
    assert!(raw.contains("\"copyId\""));
    assert!(raw.contains("\"sourceFileId\""));
    assert!(raw.contains("\"sourceResourceKey\""));
    assert!(raw.contains("\"targetTopicId\""));
    assert!(raw.contains("\"uploadedBytes\""));
    assert!(raw.contains("\"messageId\""));
    assert!(raw.contains("\"lastError\""));
    assert!(raw.contains("\"createdAtMs\""));
    assert!(raw.contains("\"updatedAtMs\""));
    assert!(raw.contains("\"failed\""));
    assert!(
        !raw.contains("tok-secret"),
        "tokens are never persisted in copy sessions"
    );

    store.remove(&key, 2_000);
    assert!(store.load_resume(&key, 2_000).is_none());
    let _ = std::fs::remove_dir_all(&root);
}
