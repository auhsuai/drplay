use std::sync::atomic::Ordering;

use sha2::{Digest, Sha256};

use super::super::*;
use super::common::*;

const GIB: u64 = 1024 * 1024 * 1024;
const MIB: u64 = 1024 * 1024;

fn sha256_of(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

// ---------------------------------------------------------------------------
// Pure split planning / hashing / manifest rules
// ---------------------------------------------------------------------------

#[test]
fn split_planning_boundaries_2gib_2gib_plus_1_and_3_plus_parts() {
    assert_eq!(MAX_PHASE1_FILE_BYTES, 2 * GIB - 1);
    assert!(!should_split(0));
    assert!(!should_split(MAX_PHASE1_FILE_BYTES));
    assert!(should_split(2 * GIB));
    assert!(should_split(2 * GIB + 1));

    // Exactly 2 GiB: 1800 MiB + 248 MiB remainder.
    let two_gib = plan_split_parts("movie.mkv", 2 * GIB);
    assert_eq!(two_gib.len(), 2);
    assert_eq!(two_gib[0].index, 1);
    assert_eq!(two_gib[0].offset, 0);
    assert_eq!(two_gib[0].size, 1800 * MIB);
    assert_eq!(two_gib[0].file_name, "movie.mkv.001");
    assert_eq!(two_gib[1].index, 2);
    assert_eq!(two_gib[1].offset, 1800 * MIB);
    assert_eq!(two_gib[1].size, 2 * GIB - 1800 * MIB);
    assert_eq!(two_gib[1].file_name, "movie.mkv.002");
    assert_eq!(
        two_gib.iter().map(|part| part.size).sum::<u64>(),
        2 * GIB
    );

    let two_gib_plus_one = plan_split_parts("movie.mkv", 2 * GIB + 1);
    assert_eq!(two_gib_plus_one.len(), 2);
    assert_eq!(two_gib_plus_one[1].size, 2 * GIB - 1800 * MIB + 1);

    // Exact multiple of the chunk size => no empty trailing part.
    let exact_three = plan_split_parts("a.bin", 3 * 1800 * MIB);
    assert_eq!(exact_three.len(), 3);
    assert_eq!(
        exact_three
            .iter()
            .map(|part| part.file_name.as_str())
            .collect::<Vec<_>>(),
        vec!["a.bin.001", "a.bin.002", "a.bin.003"]
    );
    assert!(exact_three.iter().all(|part| part.size == 1800 * MIB));

    // 4 parts with small remainder.
    let four = plan_split_parts("a.bin", 3 * 1800 * MIB + 77);
    assert_eq!(four.len(), 4);
    assert_eq!(four[3].size, 77);
    assert_eq!(four[3].offset, 3 * 1800 * MIB);
    assert_eq!(four[3].file_name, "a.bin.004");

    // Every part stays strictly below Telegram's 2 GiB ceiling.
    for part in &four {
        assert!(part.size > 0);
        assert!(part.size <= MAX_PHASE1_FILE_BYTES);
    }
    assert!(plan_split_parts("empty", 0).is_empty());
}

#[test]
fn sha256_hex_and_iso_timestamp_are_stable() {
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(sha256_hex(Vec::<u8>::new()), sha256_of(&[]));
    assert_eq!(format_iso8601_utc(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(
        format_iso8601_utc(1_700_000_000_123),
        "2023-11-14T22:13:20.123Z"
    );
    assert_eq!(
        format_iso8601_utc(1_704_164_645_000),
        "2024-01-02T03:04:05.000Z"
    );
}

#[test]
fn manifest_json_contains_schema_whole_hash_and_ordered_parts() {
    let parts = vec![
        ManifestPart {
            index: 1,
            file_name: "movie.mkv.001".to_string(),
            size: 10,
            sha256: "aa".repeat(32),
            message_id: 501,
        },
        ManifestPart {
            index: 2,
            file_name: "movie.mkv.002".to_string(),
            size: 3,
            sha256: "bb".repeat(32),
            message_id: 502,
        },
    ];
    let manifest = build_manifest(
        "movie.mkv",
        13,
        "video/x-matroska",
        &"cc".repeat(32),
        "self",
        Some(42),
        1_700_000_000_000,
        parts,
    );
    assert_eq!(manifest_file_name("movie.mkv"), "movie.mkv.drplay-manifest.json");
    let json = serde_json::to_value(&manifest).expect("serialize manifest");
    assert_eq!(json["schema"], MANIFEST_SCHEMA);
    assert_eq!(json["version"], MANIFEST_VERSION);
    assert_eq!(json["originalName"], "movie.mkv");
    assert_eq!(json["totalSize"], 13);
    assert_eq!(json["mimeType"], "video/x-matroska");
    assert_eq!(json["sha256"], "cc".repeat(32));
    assert_eq!(json["peerId"], "self");
    assert_eq!(json["topicId"], 42);
    assert_eq!(json["createdAt"], "2023-11-14T22:13:20.000Z");
    assert_eq!(json["parts"][0]["index"], 1);
    assert_eq!(json["parts"][0]["fileName"], "movie.mkv.001");
    assert_eq!(json["parts"][0]["size"], 10);
    assert_eq!(json["parts"][0]["sha256"], "aa".repeat(32));
    assert_eq!(json["parts"][0]["messageId"], 501);
    assert_eq!(json["parts"][1]["messageId"], 502);

    let raw = serde_json::to_string(&manifest).expect("raw manifest");
    let canonical = serde_json::to_string(&manifest).expect("canonical");
    assert_eq!(raw, canonical);
    let parsed: DriveTelegramCopyManifest = serde_json::from_str(&raw).expect("parse back");
    assert_eq!(parsed, manifest);
}

// ---------------------------------------------------------------------------
// Engine split flow
// ---------------------------------------------------------------------------

#[tokio::test]
async fn split_file_uploads_parts_in_order_then_manifest_and_persists_hashes() {
    let data = data_of(2500);
    let size = data.len() as u64;
    let fixture = Fixture::new(data.clone(), "split_happy");
    fixture.sender.set_next_message_ids(&[101, 102, 103, 104]);
    let tuning = split_tuning(1000, 900);

    let (result, events) = fixture.run(request("c-split"), &tuning).await;
    let outcome = result.expect("split copy");
    assert_eq!(
        outcome,
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-split".to_string(),
            message_id: 104,
            file_name: "song.mp3".to_string(),
            size,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: Some(104),
            part_message_ids: vec![101, 102, 103],
        }
    );

    // Every Drive Range stays <= 512 KiB; pre-pass reads parts once, upload
    // reads the same byte spans once more.
    let ranges = fixture.drive.range_calls.lock().unwrap().clone();
    assert_eq!(
        ranges,
        vec![
            (0, 900),
            (900, 900),
            (1800, 700),
            (0, 900),
            (900, 900),
            (1800, 700),
        ]
    );
    assert!(ranges.iter().all(|(_, len)| *len <= TELEGRAM_UPLOAD_PART_BYTES));

    let send_calls = fixture.sender.send_calls.lock().unwrap().clone();
    assert_eq!(
        send_calls
            .iter()
            .map(|call| call.file_name.as_str())
            .collect::<Vec<_>>(),
        vec![
            "song.mp3.001",
            "song.mp3.002",
            "song.mp3.003",
            "song.mp3.drplay-manifest.json",
        ]
    );
    assert_eq!(send_calls[0].mime_type, "audio/mpeg");
    assert_eq!(send_calls[3].mime_type, "application/json");
    assert!(send_calls.iter().all(|call| call.target.peer_id == "self"));
    // Manifest JSON is uploaded LAST and describes every part with real ids
    // and SHA-256 values matching the source bytes.
    let UploadedFileRef::Small {
        id: manifest_file_id,
        parts: manifest_parts,
        md5_checksum,
    } = send_calls[3].upload.clone()
    else {
        panic!("small manifest upload");
    };
    assert_eq!(manifest_parts, 1);
    let manifest_bytes = fixture
        .sender
        .uploaded_bytes_for(manifest_file_id)
        .expect("manifest bytes");
    assert_eq!(md5_checksum, md5_hex(&manifest_bytes));
    let manifest: DriveTelegramCopyManifest =
        serde_json::from_slice(&manifest_bytes).expect("manifest json");
    assert_eq!(manifest.schema, MANIFEST_SCHEMA);
    assert_eq!(manifest.version, MANIFEST_VERSION);
    assert_eq!(manifest.original_name, "song.mp3");
    assert_eq!(manifest.total_size, size);
    assert_eq!(manifest.mime_type, "audio/mpeg");
    assert_eq!(manifest.sha256, sha256_of(&data));
    assert_eq!(manifest.created_at, format_iso8601_utc(now_ms()));
    assert_eq!(manifest.parts.len(), 3);
    let expected_ids = [101, 102, 103];
    let spans = [(0usize, 900usize), (900, 1800), (1800, 2500)];
    for (i, part) in manifest.parts.iter().enumerate() {
        assert_eq!(part.index as usize, i + 1);
        assert_eq!(part.file_name, format!("song.mp3.{:03}", i + 1));
        assert_eq!(part.size as usize, spans[i].1 - spans[i].0);
        assert_eq!(part.sha256, sha256_of(&data[spans[i].0..spans[i].1]));
        assert_eq!(part.message_id, expected_ids[i]);
    }

    // Progress carries partIndex/partCount for split copies.
    assert!(events.iter().any(|event| matches!(
        event,
        DriveTelegramCopyProgress::Uploading {
            part_index: Some(1),
            part_count: Some(3),
            ..
        }
    )));
    assert!(events.iter().any(|event| matches!(
        event,
        DriveTelegramCopyProgress::Uploading {
            part_index: Some(3),
            part_count: Some(3),
            uploaded,
            percent: Some(100),
            ..
        } if *uploaded == size
    )));
    assert_eq!(
        events.last(),
        Some(&DriveTelegramCopyProgress::Completed {
            copy_id: "c-split".to_string(),
            message_id: 104,
        })
    );

    let entry = fixture
        .store
        .load_resume(&session_key("c-split"), now_ms())
        .expect("session");
    assert_eq!(entry.status, PersistedDriveTelegramCopyStatus::Completed);
    assert_eq!(entry.message_id, Some(104));
    assert_eq!(entry.manifest_message_id, Some(104));
    assert_eq!(entry.whole_sha256.as_deref(), Some(sha256_of(&data).as_str()));
    assert_eq!(entry.uploaded_bytes, size);
    assert_eq!(entry.parts.len(), 3);
    for (i, part) in entry.parts.iter().enumerate() {
        assert_eq!(part.message_id, Some(expected_ids[i]));
        assert_eq!(part.sha256, sha256_of(&data[spans[i].0..spans[i].1]));
    }
    let raw = std::fs::read_to_string(fixture.store.file_path()).expect("raw sessions");
    assert!(!raw.contains("tok-secret"));
}

#[tokio::test]
async fn checkpoint_after_each_part_resumes_without_reuploading_sent_parts() {
    let data = data_of(2500);
    let fixture = Fixture::new(data.clone(), "split_checkpoint");
    let tuning = split_tuning(1000, 900);
    fixture.sender.fail_send_for_file("song.mp3.002");

    fixture.sender.set_next_message_ids(&[101]);
    let (result, _) = fixture.run(request("c-ckpt"), &tuning).await;
    let error = result.expect_err("part 2 send fails");
    assert_eq!(error.code(), "telegram_rpc_error");
    let entry = fixture
        .store
        .load_resume(&session_key("c-ckpt"), now_ms())
        .expect("failed session kept for resume");
    assert_eq!(entry.status, PersistedDriveTelegramCopyStatus::Failed);
    assert_eq!(entry.parts.len(), 3);
    assert_eq!(entry.parts[0].message_id, Some(101));
    assert_eq!(entry.parts[1].message_id, None);
    assert_eq!(entry.parts[2].message_id, None);
    assert!(entry.whole_sha256.is_some());
    assert_eq!(entry.manifest_message_id, None);
    assert!(entry.last_error.as_deref().unwrap_or("").contains("telegram_rpc_error"));
    // Pre-pass (3) + part 1 (1) + part 2 upload before the failed send (1).
    assert_eq!(fixture.drive.range_calls.lock().unwrap().len(), 5);

    // Resume: part 1 is skipped entirely (no range, no upload, no send);
    // hashes come from the session (no pre-pass); remaining parts + manifest
    // are uploaded once.
    fixture.sender.clear_fail_send();
    fixture.sender.set_next_message_ids(&[102, 103, 104]);
    let ranges_before = fixture.drive.range_calls.lock().unwrap().len();
    let (result, _) = fixture.run(request("c-ckpt"), &tuning).await;
    let outcome = result.expect("resume completes");
    assert_eq!(
        outcome,
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-ckpt".to_string(),
            message_id: 104,
            file_name: "song.mp3".to_string(),
            size: 2500,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: Some(104),
            part_message_ids: vec![101, 102, 103],
        }
    );
    let ranges = fixture.drive.range_calls.lock().unwrap().clone();
    let resumed_ranges = &ranges[ranges_before..];
    assert_eq!(
        resumed_ranges,
        &[(900, 900), (1800, 700)],
        "part 1 bytes are never read again on resume"
    );

    let send_calls = fixture.sender.send_calls.lock().unwrap().clone();
    let sent_names: Vec<&str> = send_calls.iter().map(|c| c.file_name.as_str()).collect();
    assert_eq!(
        sent_names,
        vec![
            "song.mp3.001",
            "song.mp3.002", // failed attempt (no message created)
            "song.mp3.002",
            "song.mp3.003",
            "song.mp3.drplay-manifest.json",
        ]
    );
    let successful_manifest = send_calls
        .iter()
        .find(|call| call.file_name == "song.mp3.drplay-manifest.json")
        .expect("manifest sent");
    let UploadedFileRef::Small {
        id: manifest_id, ..
    } = successful_manifest.upload
    else {
        panic!("small manifest");
    };
    let manifest: DriveTelegramCopyManifest = serde_json::from_slice(
        &fixture
            .sender
            .uploaded_bytes_for(manifest_id)
            .expect("manifest bytes"),
    )
    .expect("manifest");
    assert_eq!(
        manifest
            .parts
            .iter()
            .map(|part| part.message_id)
            .collect::<Vec<_>>(),
        vec![101, 102, 103]
    );
    assert_eq!(manifest.sha256, sha256_of(&data));
}

#[tokio::test]
async fn resume_with_all_parts_only_uploads_missing_manifest() {
    let data = data_of(2500);
    let fixture = Fixture::new(data.clone(), "split_manifest_only");
    let tuning = split_tuning(1000, 900);
    let specs = plan_split_parts_with_chunk("song.mp3", 2500, 900);
    let key = session_key("c-manifest");
    let parts = specs
        .iter()
        .zip([201, 202, 203])
        .map(|(spec, id)| PersistedDriveTelegramPart {
            index: spec.index,
            file_name: spec.file_name.clone(),
            offset: spec.offset,
            size: spec.size,
            sha256: sha256_of(&data[spec.offset as usize..(spec.offset + spec.size) as usize]),
            message_id: Some(id),
        })
        .collect();
    let entry = PersistedDriveTelegramSession {
        copy_id: "c-manifest".to_string(),
        account_id: "user@example.com".to_string(),
        source_file_id: "drive-file".to_string(),
        source_name: "song.mp3".to_string(),
        source_size: 2500,
        source_mime_type: "audio/mpeg".to_string(),
        source_resource_key: Some("rk-1".to_string()),
        target_peer_id: "self".to_string(),
        target_topic_id: None,
        status: PersistedDriveTelegramCopyStatus::Uploading,
        uploaded_bytes: 2500,
        message_id: None,
        last_error: None,
        created_at_ms: 1_000,
        updated_at_ms: 2_000,
        whole_sha256: Some(sha256_of(&data)),
        parts,
        manifest_message_id: None,
    };
    fixture
        .store
        .save(&key, &entry, now_ms() - 10)
        .expect("seed session");
    fixture.sender.set_next_message_ids(&[300]);

    let (result, _) = fixture.run(request("c-manifest"), &tuning).await;
    assert_eq!(
        result.expect("manifest completed"),
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-manifest".to_string(),
            message_id: 300,
            file_name: "song.mp3".to_string(),
            size: 2500,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: Some(300),
            part_message_ids: vec![201, 202, 203],
        }
    );
    assert!(fixture.drive.range_calls.lock().unwrap().is_empty());
    assert!(fixture.sender.uploaded_parts.lock().unwrap().len() == 1);
    let send_calls = fixture.sender.send_calls.lock().unwrap();
    assert_eq!(send_calls.len(), 1);
    assert_eq!(send_calls[0].file_name, "song.mp3.drplay-manifest.json");
    let stored = fixture
        .store
        .load_resume(&key, now_ms())
        .expect("session");
    assert_eq!(stored.status, PersistedDriveTelegramCopyStatus::Completed);
    assert_eq!(stored.message_id, Some(300));
    assert_eq!(stored.manifest_message_id, Some(300));
    assert_eq!(stored.created_at_ms, 1_000);
}

#[tokio::test]
async fn resume_after_manifest_checkpoint_never_uploads_a_second_manifest() {
    let data = data_of(2500);
    let fixture = Fixture::new(data.clone(), "split_manifest_done");
    let tuning = split_tuning(1000, 900);
    let key = session_key("c-manifest-id");
    let parts = plan_split_parts_with_chunk("song.mp3", 2500, 900)
        .into_iter()
        .zip([201, 202, 203])
        .map(|(spec, id)| PersistedDriveTelegramPart {
            index: spec.index,
            file_name: spec.file_name,
            offset: spec.offset,
            size: spec.size,
            sha256: sha256_of(&data[spec.offset as usize..(spec.offset + spec.size) as usize]),
            message_id: Some(id),
        })
        .collect();
    fixture
        .store
        .save(
            &key,
            &PersistedDriveTelegramSession {
                copy_id: "c-manifest-id".to_string(),
                account_id: "user@example.com".to_string(),
                source_file_id: "drive-file".to_string(),
                source_name: "song.mp3".to_string(),
                source_size: 2500,
                source_mime_type: "audio/mpeg".to_string(),
                source_resource_key: Some("rk-1".to_string()),
                target_peer_id: "self".to_string(),
                target_topic_id: None,
                status: PersistedDriveTelegramCopyStatus::Sending,
                uploaded_bytes: 2500,
                message_id: Some(555),
                last_error: None,
                created_at_ms: 1_000,
                updated_at_ms: 2_000,
                whole_sha256: Some(sha256_of(&data)),
                parts,
                manifest_message_id: Some(555),
            },
            now_ms() - 10,
        )
        .expect("seed");

    let (result, _) = fixture.run(request("c-manifest-id"), &tuning).await;
    assert_eq!(
        result.expect("completed from manifest checkpoint"),
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-manifest-id".to_string(),
            message_id: 555,
            file_name: "song.mp3".to_string(),
            size: 2500,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: Some(555),
            part_message_ids: vec![201, 202, 203],
        }
    );
    assert!(fixture.drive.range_calls.lock().unwrap().is_empty());
    assert!(fixture.sender.uploaded_parts.lock().unwrap().is_empty());
    assert!(fixture.sender.send_calls.lock().unwrap().is_empty());
    let stored = fixture.store.load_resume(&key, now_ms()).expect("session");
    assert_eq!(stored.status, PersistedDriveTelegramCopyStatus::Completed);
    assert_eq!(stored.manifest_message_id, Some(555));
}

#[tokio::test]
async fn completed_split_session_is_reused_without_any_network() {
    let data = data_of(2500);
    let fixture = Fixture::new(data.clone(), "split_completed");
    let key = session_key("c-done-split");
    let entry = PersistedDriveTelegramSession {
        copy_id: "c-done-split".to_string(),
        account_id: "user@example.com".to_string(),
        source_file_id: "drive-file".to_string(),
        source_name: "song.mp3".to_string(),
        source_size: 2500,
        source_mime_type: "audio/mpeg".to_string(),
        source_resource_key: Some("rk-1".to_string()),
        target_peer_id: "self".to_string(),
        target_topic_id: None,
        status: PersistedDriveTelegramCopyStatus::Completed,
        uploaded_bytes: 2500,
        message_id: Some(700),
        last_error: None,
        created_at_ms: 1_000,
        updated_at_ms: 1_000,
        whole_sha256: Some(sha256_of(&data)),
        parts: plan_split_parts_with_chunk("song.mp3", 2500, 900)
            .into_iter()
            .zip([701, 702, 703])
            .map(|(spec, id)| PersistedDriveTelegramPart {
                index: spec.index,
                file_name: spec.file_name,
                offset: spec.offset,
                size: spec.size,
                sha256: String::new(),
                message_id: Some(id),
            })
            .collect(),
        manifest_message_id: Some(700),
    };
    fixture
        .store
        .save(&key, &entry, now_ms() - 10)
        .expect("seed");

    let tuning = split_tuning(1000, 900);
    let (result, events) = fixture.run(request("c-done-split"), &tuning).await;
    assert_eq!(
        result.expect("reused"),
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-done-split".to_string(),
            message_id: 700,
            file_name: "song.mp3".to_string(),
            size: 2500,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: Some(700),
            part_message_ids: vec![701, 702, 703],
        }
    );
    assert_eq!(fixture.drive.metadata_calls.load(Ordering::SeqCst), 0);
    assert_eq!(fixture.sender.check_calls.load(Ordering::SeqCst), 0);
    assert!(fixture.drive.range_calls.lock().unwrap().is_empty());
    assert!(fixture.sender.send_calls.lock().unwrap().is_empty());
    assert_eq!(
        events,
        vec![DriveTelegramCopyProgress::Completed {
            copy_id: "c-done-split".to_string(),
            message_id: 700,
        }]
    );
}

#[tokio::test]
async fn source_size_change_discards_incompatible_session_and_starts_fresh() {
    let data = data_of(2500);
    let fixture = Fixture::new(data.clone(), "split_source_changed");
    let tuning = split_tuning(1000, 900);
    let key = session_key("c-changed");
    let old_size = 1800u64;
    let entry = PersistedDriveTelegramSession {
        copy_id: "c-changed".to_string(),
        account_id: "user@example.com".to_string(),
        source_file_id: "drive-file".to_string(),
        source_name: "song.mp3".to_string(),
        source_size: old_size,
        source_mime_type: "audio/mpeg".to_string(),
        source_resource_key: Some("rk-1".to_string()),
        target_peer_id: "self".to_string(),
        target_topic_id: None,
        status: PersistedDriveTelegramCopyStatus::Uploading,
        uploaded_bytes: 900,
        message_id: None,
        last_error: None,
        created_at_ms: 1_000,
        updated_at_ms: 2_000,
        whole_sha256: Some("ff".repeat(32)),
        parts: plan_split_parts_with_chunk("song.mp3", old_size, 900)
            .into_iter()
            .map(|spec| PersistedDriveTelegramPart {
                index: spec.index,
                file_name: spec.file_name,
                offset: spec.offset,
                size: spec.size,
                sha256: "ee".repeat(32),
                message_id: Some(999),
            })
            .collect(),
        manifest_message_id: None,
    };
    fixture
        .store
        .save(&key, &entry, now_ms() - 10)
        .expect("seed old session");
    fixture.sender.set_next_message_ids(&[411, 412, 413, 414]);

    let (result, _) = fixture.run(request("c-changed"), &tuning).await;
    let outcome = result.expect("fresh split after source change");
    assert_eq!(
        outcome,
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-changed".to_string(),
            message_id: 414,
            file_name: "song.mp3".to_string(),
            size: 2500,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: Some(414),
            part_message_ids: vec![411, 412, 413],
        }
    );
    let sent_names: Vec<String> = fixture
        .sender
        .send_calls
        .lock()
        .unwrap()
        .iter()
        .map(|call| call.file_name.clone())
        .collect();
    assert_eq!(
        sent_names,
        vec![
            "song.mp3.001",
            "song.mp3.002",
            "song.mp3.003",
            "song.mp3.drplay-manifest.json",
        ],
        "stale part message id 999 must not be reused"
    );
    let stored = fixture.store.load_resume(&key, now_ms()).expect("session");
    assert_eq!(stored.source_size, 2500);
    assert_eq!(
        stored.created_at_ms, 50_000,
        "incompatible old session is discarded and a fresh one created"
    );
    assert_eq!(
        stored.parts.iter().map(|p| p.message_id).collect::<Vec<_>>(),
        vec![Some(411), Some(412), Some(413)]
    );
}

#[tokio::test]
async fn source_content_change_during_upload_fails_with_source_changed_and_clears_session() {
    let data = data_of(2500);
    let fixture = Fixture::new(data.clone(), "split_content_changed");
    let tuning = split_tuning(1000, 900);
    let specs = plan_split_parts_with_chunk("song.mp3", 2500, 900);

    let parts: Vec<PersistedDriveTelegramPart> = specs
        .iter()
        .map(|spec| PersistedDriveTelegramPart {
            index: spec.index,
            file_name: spec.file_name.clone(),
            offset: spec.offset,
            size: spec.size,
            sha256: "00".repeat(32),
            message_id: None,
        })
        .collect();
    let key = session_key("c-content");
    fixture
        .store
        .save(
            &key,
            &PersistedDriveTelegramSession {
                copy_id: "c-content".to_string(),
                account_id: "user@example.com".to_string(),
                source_file_id: "drive-file".to_string(),
                source_name: "song.mp3".to_string(),
                source_size: 2500,
                source_mime_type: "audio/mpeg".to_string(),
                source_resource_key: Some("rk-1".to_string()),
                target_peer_id: "self".to_string(),
                target_topic_id: None,
                status: PersistedDriveTelegramCopyStatus::Uploading,
                uploaded_bytes: 0,
                message_id: None,
                last_error: None,
                created_at_ms: 1_000,
                updated_at_ms: 2_000,
                whole_sha256: Some("11".repeat(32)),
                parts,
                manifest_message_id: None,
            },
            now_ms() - 10,
        )
        .expect("seed");

    let (result, _) = fixture.run(request("c-content"), &tuning).await;
    assert_eq!(result.expect_err("hash mismatch").code(), "source_changed");
    assert!(
        fixture.sender.send_calls.lock().unwrap().is_empty(),
        "no document is sent for mismatched bytes"
    );
    assert!(
        fixture.store.load_resume(&key, now_ms()).is_none(),
        "stale hashes are discarded so a retry recomputes them"
    );
}

#[tokio::test]
async fn duplicate_source_and_target_completed_session_is_reused_across_copy_ids() {
    let data = data_of(10);
    let fixture = Fixture::new(data.clone(), "dedupe");
    let tuning = fast_tuning();
    let key_first = session_key("c-first");
    let entry = PersistedDriveTelegramSession {
        copy_id: "c-first".to_string(),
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
        .save(&key_first, &entry, now_ms() - 10)
        .expect("seed");
    let _ = data;

    let (result, events) = fixture.run(request("c-second"), &tuning).await;
    assert_eq!(
        result.expect("duplicate reused"),
        DriveTelegramCopyOutcome::Completed {
            copy_id: "c-second".to_string(),
            message_id: 4321,
            file_name: "song.mp3".to_string(),
            size: 10,
            peer_id: "self".to_string(),
            topic_id: None,
            manifest_message_id: None,
            part_message_ids: Vec::new(),
        }
    );
    assert_eq!(fixture.drive.metadata_calls.load(Ordering::SeqCst), 1);
    assert_eq!(fixture.sender.check_calls.load(Ordering::SeqCst), 0);
    assert!(fixture.drive.range_calls.lock().unwrap().is_empty());
    assert!(fixture.sender.send_calls.lock().unwrap().is_empty());
    assert_eq!(
        events,
        vec![DriveTelegramCopyProgress::Completed {
            copy_id: "c-second".to_string(),
            message_id: 4321,
        }]
    );
}

#[test]
fn progress_part_fields_are_optional_and_backward_compatible() {
    let legacy = DriveTelegramCopyProgress::Uploading {
        copy_id: "c1".to_string(),
        uploaded: 5,
        total: 10,
        percent: Some(50),
        speed_bytes_per_sec: Some(100),
        paused: false,
        part_index: None,
        part_count: None,
    };
    let json = serde_json::to_value(&legacy).expect("serialize");
    assert!(json.get("partIndex").is_none());
    assert!(json.get("partCount").is_none());

    let split = DriveTelegramCopyProgress::Uploading {
        copy_id: "c1".to_string(),
        uploaded: 5,
        total: 10,
        percent: Some(50),
        speed_bytes_per_sec: Some(100),
        paused: false,
        part_index: Some(2),
        part_count: Some(4),
    };
    let json = serde_json::to_value(&split).expect("serialize");
    assert_eq!(json["partIndex"], 2);
    assert_eq!(json["partCount"], 4);
}
