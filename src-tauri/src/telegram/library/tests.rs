use std::collections::HashMap;

use serde_json::json;

use super::manifest::{
    apply_part_checks, classify_manifest_content, is_manifest_candidate, is_telegram_part_file_name,
    parse_and_validate_manifest, ManifestContentError, ManifestDocumentMeta,
    ManifestPartMessageInfo,
};
use super::manifest::ClassifiedManifest;
use super::resolve::{
    delete_manifest_messages, manifest_delete_target_ids, validate_manifest_document,
    verify_manifest_parts,
};
use super::types::MANIFEST_MAX_BYTES;

fn hash(ch: char) -> String {
    std::iter::repeat(ch).take(64).collect()
}

fn manifest_json() -> serde_json::Value {
    json!({
        "schema": "drplay.drive-telegram-copy",
        "version": 1,
        "originalName": "movie.mkv",
        "totalSize": 30,
        "mimeType": "video/x-matroska",
        "sha256": hash('a'),
        "peerId": "self",
        "topicId": null,
        "createdAt": "2026-01-01T00:00:00.000Z",
        "parts": [
            { "index": 1, "fileName": "movie.mkv.001", "size": 10, "sha256": hash('b'), "messageId": 10 },
            { "index": 2, "fileName": "movie.mkv.002", "size": 20, "sha256": hash('c'), "messageId": 11 }
        ]
    })
}

fn doc() -> ManifestDocumentMeta {
    ManifestDocumentMeta {
        peer_id: "-1001".to_string(),
        message_id: 20,
        topic_id: None,
        file_name: "movie.mkv.drplay-manifest.json".to_string(),
        mime_type: "application/json".to_string(),
        size: 512,
        modified_time: 1_700_000_000,
    }
}

fn info(
    message_id: i32,
    is_document: bool,
    size: u64,
    file_name: Option<&str>,
) -> ManifestPartMessageInfo {
    ManifestPartMessageInfo {
        message_id,
        exists: true,
        is_document,
        size,
        file_name: file_name.map(str::to_string),
        topic_id: None,
        lookup_failed: false,
    }
}

#[test]
fn accepts_a_well_formed_manifest_and_maps_parts() {
    let bytes = serde_json::to_vec(&manifest_json()).unwrap();
    let manifest = parse_and_validate_manifest(&bytes).unwrap();
    assert_eq!(manifest.original_name, "movie.mkv");
    assert_eq!(manifest.total_size, 30);
    assert_eq!(manifest.parts.len(), 2);

    let classified = classify_manifest_content(&doc(), Ok(bytes.as_slice()));
    let ClassifiedManifest::Valid { manifest, item } = classified else {
        panic!("expected valid manifest");
    };
    assert_eq!(item.status, "ok");
    assert_eq!(item.original_name.as_deref(), Some("movie.mkv"));
    assert_eq!(item.total_size, 30);
    assert_eq!(item.part_message_ids, vec![10, 11]);

    let mut messages = HashMap::new();
    messages.insert(10, info(10, true, 10, Some("movie.mkv.001")));
    messages.insert(11, info(11, true, 20, Some("movie.mkv.002")));
    let mut checked = item;
    apply_part_checks(&mut checked, &manifest, &messages);
    assert_eq!(checked.status, "ok");
    assert!(checked.parts.iter().all(|part| part.status == "ok"));
}

#[test]
fn rejects_bad_manifests_with_specific_reason_codes() {
    let bytes = serde_json::to_vec(&manifest_json()).unwrap();
    assert!(parse_and_validate_manifest(&bytes).is_ok());

    assert_eq!(
        parse_and_validate_manifest(b"{not json").unwrap_err().code,
        "invalid_json"
    );

    let mut wrong_schema = manifest_json();
    wrong_schema["schema"] = json!("other");
    assert_eq!(
        parse_and_validate_manifest(&serde_json::to_vec(&wrong_schema).unwrap())
            .unwrap_err()
            .code,
        "unsupported_schema"
    );

    let mut wrong_version = manifest_json();
    wrong_version["version"] = json!(2);
    assert_eq!(
        parse_and_validate_manifest(&serde_json::to_vec(&wrong_version).unwrap())
            .unwrap_err()
            .code,
        "unsupported_version"
    );

    let mut sum_mismatch = manifest_json();
    sum_mismatch["totalSize"] = json!(31);
    assert_eq!(
        parse_and_validate_manifest(&serde_json::to_vec(&sum_mismatch).unwrap())
            .unwrap_err()
            .code,
        "total_size_mismatch"
    );

    let mut zero_part = manifest_json();
    zero_part["parts"][1]["size"] = json!(0);
    zero_part["totalSize"] = json!(10);
    assert_eq!(
        parse_and_validate_manifest(&serde_json::to_vec(&zero_part).unwrap())
            .unwrap_err()
            .code,
        "invalid_part_size"
    );

    let mut bad_sha = manifest_json();
    bad_sha["sha256"] = json!("xyz");
    assert_eq!(
        parse_and_validate_manifest(&serde_json::to_vec(&bad_sha).unwrap())
            .unwrap_err()
            .code,
        "invalid_sha256"
    );

    let mut bad_name = manifest_json();
    bad_name["parts"][0]["fileName"] = json!("movie.mkv.01");
    assert_eq!(
        parse_and_validate_manifest(&serde_json::to_vec(&bad_name).unwrap())
            .unwrap_err()
            .code,
        "part_name_mismatch"
    );

    let mut gap = manifest_json();
    gap["parts"][1]["index"] = json!(3);
    gap["parts"][1]["fileName"] = json!("movie.mkv.003");
    assert_eq!(
        parse_and_validate_manifest(&serde_json::to_vec(&gap).unwrap())
            .unwrap_err()
            .code,
        "invalid_part_index"
    );

    let mut duplicate_message = manifest_json();
    duplicate_message["parts"][1]["messageId"] = json!(10);
    assert_eq!(
        parse_and_validate_manifest(&serde_json::to_vec(&duplicate_message).unwrap())
            .unwrap_err()
            .code,
        "duplicate_part_message_id"
    );

    let mut empty = manifest_json();
    empty["parts"] = json!([]);
    assert_eq!(
        parse_and_validate_manifest(&serde_json::to_vec(&empty).unwrap())
            .unwrap_err()
            .code,
        "empty_parts"
    );
}

#[test]
fn broken_declared_manifest_still_becomes_an_error_item() {
    let classified = classify_manifest_content(&doc(), Ok(b"{oops".as_slice()));
    let ClassifiedManifest::Invalid(item) = classified else {
        panic!("expected invalid item");
    };
    assert_eq!(item.status, "invalid");
    assert_eq!(item.error_code.as_deref(), Some("invalid_json"));
    assert_eq!(item.message_id, 20);
    assert_eq!(item.file_name, "movie.mkv.drplay-manifest.json");

    // Size cap is enforced before any allocation/parse.
    let too_large = classify_manifest_content(
        &doc(),
        Err(ManifestContentError::TooLarge {
            size: MANIFEST_MAX_BYTES + 1,
        }),
    );
    let ClassifiedManifest::Invalid(item) = too_large else {
        panic!("expected invalid item");
    };
    assert_eq!(item.error_code.as_deref(), Some("manifest_too_large"));

    // An invalid manifest with parseable JSON still exposes its originalName
    // and referenced part ids so the UI can title it and hide the parts.
    let mut broken = manifest_json();
    broken["totalSize"] = json!(999);
    let classified = classify_manifest_content(
        &doc(),
        Ok(serde_json::to_vec(&broken).unwrap().as_slice()),
    );
    let ClassifiedManifest::Invalid(item) = classified else {
        panic!("expected invalid item");
    };
    assert_eq!(item.error_code.as_deref(), Some("total_size_mismatch"));
    assert_eq!(item.original_name.as_deref(), Some("movie.mkv"));
    assert_eq!(item.part_message_ids, vec![10, 11]);
}

#[test]
fn mime_only_json_that_is_not_a_manifest_is_ignored() {
    let meta = ManifestDocumentMeta {
        file_name: "notes.json".to_string(),
        ..doc()
    };
    let classified = classify_manifest_content(&meta, Ok(br#"{"hello":"world"}"#.as_slice()));
    assert_eq!(classified, ClassifiedManifest::NotManifest);

    // Invalid JSON in an unrelated .json document is ignored, not recorded.
    let classified = classify_manifest_content(&meta, Ok(b"{bad".as_slice()));
    assert_eq!(classified, ClassifiedManifest::NotManifest);

    // A MIME-only manifest-shaped JSON is recognized.
    let bytes = serde_json::to_vec(&manifest_json()).unwrap();
    let classified = classify_manifest_content(&meta, Ok(bytes.as_slice()));
    assert!(matches!(classified, ClassifiedManifest::Valid { .. }));
}

#[test]
fn part_checks_report_missing_corrupt_and_topic_mismatch() {
    let bytes = serde_json::to_vec(&manifest_json()).unwrap();
    let manifest = parse_and_validate_manifest(&bytes).unwrap();
    let ClassifiedManifest::Valid { item, .. } =
        classify_manifest_content(&doc(), Ok(bytes.as_slice()))
    else {
        panic!("expected valid manifest");
    };

    // Missing message id 11 entirely.
    let mut messages = HashMap::new();
    messages.insert(10, info(10, true, 10, Some("movie.mkv.001")));
    let mut checked = item.clone();
    apply_part_checks(&mut checked, &manifest, &messages);
    assert_eq!(checked.status, "incomplete");
    assert_eq!(checked.parts[0].status, "ok");
    assert_eq!(checked.parts[1].status, "missing");
    assert_eq!(checked.parts[1].reason.as_deref(), Some("not_found"));

    // Wrong size, wrong name, non-document, wrong topic, lookup failure.
    messages.insert(11, info(11, true, 19, Some("movie.mkv.002")));
    let mut checked = item.clone();
    apply_part_checks(&mut checked, &manifest, &messages);
    assert_eq!(checked.parts[1].status, "corrupt");
    assert_eq!(checked.parts[1].reason.as_deref(), Some("size_mismatch"));

    messages.insert(11, info(11, true, 20, Some("other.mkv.002")));
    let mut checked = item.clone();
    apply_part_checks(&mut checked, &manifest, &messages);
    assert_eq!(checked.parts[1].reason.as_deref(), Some("name_mismatch"));

    messages.insert(11, info(11, true, 20, None));
    let mut checked = item.clone();
    apply_part_checks(&mut checked, &manifest, &messages);
    assert_eq!(checked.parts[1].status, "ok");

    messages.insert(11, info(11, false, 0, None));
    let mut checked = item.clone();
    apply_part_checks(&mut checked, &manifest, &messages);
    assert_eq!(checked.parts[1].reason.as_deref(), Some("not_document"));

    messages.insert(11, info(11, true, 20, Some("movie.mkv.002")));
    messages.get_mut(&11).unwrap().topic_id = Some(99);
    let mut in_topic = item.clone();
    in_topic.topic_id = Some(7);
    apply_part_checks(&mut in_topic, &manifest, &messages);
    assert_eq!(in_topic.parts[1].reason.as_deref(), Some("topic_mismatch"));

    messages.get_mut(&11).unwrap().lookup_failed = true;
    let mut checked = item.clone();
    apply_part_checks(&mut checked, &manifest, &messages);
    assert_eq!(checked.parts[1].status, "corrupt");
    assert_eq!(checked.parts[1].reason.as_deref(), Some("lookup_failed"));
}

#[test]
fn validate_manifest_document_accepts_valid_and_rejects_bad_content() {
    let bytes = serde_json::to_vec(&manifest_json()).unwrap();
    let manifest = validate_manifest_document(&doc(), Ok(bytes.as_slice())).unwrap();
    assert_eq!(manifest.original_name, "movie.mkv");

    let invalid = validate_manifest_document(&doc(), Ok(b"{not json".as_slice())).unwrap_err();
    assert_eq!(invalid.code(), "invalid_json");

    let too_large = validate_manifest_document(
        &doc(),
        Err(ManifestContentError::TooLarge {
            size: MANIFEST_MAX_BYTES + 1,
        }),
    )
    .unwrap_err();
    assert_eq!(too_large.code(), "manifest_too_large");

    let unreadable = validate_manifest_document(
        &doc(),
        Err(ManifestContentError::Unreadable("timeout".to_string())),
    )
    .unwrap_err();
    assert_eq!(unreadable.code(), "manifest_unreadable");
}

#[test]
fn verify_manifest_parts_rejects_missing_and_corrupt_before_transfer() {
    let bytes = serde_json::to_vec(&manifest_json()).unwrap();
    let manifest = parse_and_validate_manifest(&bytes).unwrap();

    let mut ok_messages = HashMap::new();
    ok_messages.insert(10, info(10, true, 10, Some("movie.mkv.001")));
    ok_messages.insert(11, info(11, true, 20, Some("movie.mkv.002")));
    assert!(verify_manifest_parts(&manifest, None, &ok_messages).is_ok());

    let mut missing = HashMap::new();
    missing.insert(10, info(10, true, 10, Some("movie.mkv.001")));
    let error = verify_manifest_parts(&manifest, None, &missing).unwrap_err();
    assert_eq!(error.code(), "manifest_incomplete");
    assert!(error.to_string().contains("messageId 11"));

    let mut corrupt = HashMap::new();
    corrupt.insert(10, info(10, true, 10, Some("movie.mkv.001")));
    corrupt.insert(11, info(11, true, 19, Some("movie.mkv.002")));
    let error = verify_manifest_parts(&manifest, None, &corrupt).unwrap_err();
    assert_eq!(error.code(), "manifest_incomplete");
    assert!(error.to_string().contains("size_mismatch"));
}

#[test]
fn delete_target_ids_are_only_manifest_and_listed_parts() {
    let bytes = serde_json::to_vec(&manifest_json()).unwrap();
    let manifest = parse_and_validate_manifest(&bytes).unwrap();
    assert_eq!(manifest_delete_target_ids(&manifest, 20), vec![10, 11, 20]);
    // An unrelated id is never included even if the message id repeats a part.
    assert_eq!(manifest_delete_target_ids(&manifest, 10), vec![10, 11]);
}

#[tokio::test]
async fn delete_manifest_messages_skips_missing_and_isolates_batch_failure() {
    use std::future::Future;
    use std::pin::Pin;

    let mut calls: Vec<Vec<i32>> = Vec::new();
    let existing: std::collections::HashSet<i32> = [20, 10].into_iter().collect();
    let outcome = {
        let calls_ref = &mut calls;
        delete_manifest_messages(&[10, 11, 20], &existing, move |ids| {
            let result: Result<(), String> = if ids.len() > 1 {
                Err("batch_failed".to_string())
            } else if ids == vec![10] {
                Err("server_error".to_string())
            } else {
                Ok(())
            };
            calls_ref.push(ids);
            let fut: Pin<Box<dyn Future<Output = Result<(), String>> + '_>> =
                Box::pin(async move { result });
            fut
        })
        .await
    };
    assert_eq!(outcome.deleted_message_ids, vec![20]);
    assert_eq!(outcome.deleted_count, 1);
    assert_eq!(outcome.total_count, 3);
    assert!(outcome.partial);
    assert_eq!(
        outcome.failed,
        vec![
            super::resolve::ManifestDeleteFailure {
                message_id: 10,
                code: "server_error".to_string(),
            },
            super::resolve::ManifestDeleteFailure {
                message_id: 11,
                code: "missing".to_string(),
            },
        ]
    );
    // 11 was missing so no delete call ever targeted it; 99 is not in targets.
    assert!(calls.iter().all(|batch| !batch.contains(&11) && !batch.contains(&99)));
}

#[tokio::test]
async fn delete_manifest_messages_deletes_batch_and_reports_missing_without_failure() {
    let existing: std::collections::HashSet<i32> = [20, 10].into_iter().collect();
    let mut calls = Vec::new();
    let outcome = delete_manifest_messages(&[10, 11, 20], &existing, |ids| {
        calls.push(ids);
        std::future::ready(Ok(()))
    })
    .await;
    assert_eq!(calls, vec![vec![10, 20]]);
    assert_eq!(outcome.deleted_message_ids, vec![10, 20]);
    assert_eq!(outcome.failed.len(), 1);
    assert_eq!(outcome.failed[0].message_id, 11);
    assert_eq!(outcome.failed[0].code, "missing");
    assert!(outcome.partial);
}

#[test]
fn part_file_names_and_manifest_candidates_are_detected() {
    assert!(is_telegram_part_file_name("movie.mkv.001"));
    assert!(is_telegram_part_file_name("movie.mkv.0002"));
    assert!(!is_telegram_part_file_name("movie.mkv"));
    assert!(!is_telegram_part_file_name("song.abc001"));
    assert!(!is_telegram_part_file_name("song.001.mp3"));
    assert!(!is_telegram_part_file_name(".001"));

    assert!(is_manifest_candidate("movie.mkv.drplay-manifest.json", ""));
    assert!(is_manifest_candidate("movie.mkv.DRPLAY-MANIFEST.JSON", ""));
    assert!(is_manifest_candidate("weird.txt", "application/json"));
    assert!(!is_manifest_candidate("song.mp3", "audio/mpeg"));

    // Hiding is read-only: classifying an invalid manifest never mutates or
    // drops the item (it is returned with an explicit error status instead).
    let classified = classify_manifest_content(&doc(), Ok(b"".as_slice()));
    assert!(matches!(classified, ClassifiedManifest::Invalid(_)));
}
