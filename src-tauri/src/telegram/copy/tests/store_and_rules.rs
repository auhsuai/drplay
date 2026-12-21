use super::common::*;
use super::super::*;
use std::collections::HashSet;
use crate::telegram::transfer::tests::temp_dir;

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
