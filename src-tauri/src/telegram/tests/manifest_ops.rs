use std::collections::HashMap;

use serde_json::json;

use super::super::library::{
    parse_and_validate_manifest, ManifestDocumentMeta, ManifestOperationError,
    ManifestPartMessageInfo, ResolvedManifestDocument,
};
use super::common::{enabled_config, login_service, make_service, FakeServer};

fn hash(ch: char) -> String {
    std::iter::repeat(ch).take(64).collect()
}

fn manifest_bytes() -> Vec<u8> {
    serde_json::to_vec(&json!({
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
    }))
    .unwrap()
}

fn resolved() -> ResolvedManifestDocument {
    let manifest = parse_and_validate_manifest(&manifest_bytes()).unwrap();
    ResolvedManifestDocument {
        manifest,
        document: ManifestDocumentMeta {
            peer_id: "-1001".to_string(),
            message_id: 20,
            topic_id: None,
            file_name: "movie.mkv.drplay-manifest.json".to_string(),
            mime_type: "application/json".to_string(),
            size: 512,
            modified_time: 1_700_000_000,
        },
    }
}

fn info(message_id: i32, size: u64, file_name: &str) -> ManifestPartMessageInfo {
    ManifestPartMessageInfo {
        message_id,
        exists: true,
        is_document: true,
        size,
        file_name: Some(file_name.to_string()),
        topic_id: None,
        lookup_failed: false,
    }
}

#[tokio::test]
async fn service_resolve_manifest_verifies_all_parts_and_rejects_missing() {
    let server = FakeServer::new();
    let (service, _root) = make_service("resolve_manifest", enabled_config(), &server);
    login_service(&service).await;
    {
        let mut state = server.lock();
        state.manifest_document = Some(Ok(resolved()));
        let mut infos = HashMap::new();
        infos.insert(10, info(10, 10, "movie.mkv.001"));
        state.manifest_infos = infos;
    }
    let error = service
        .resolve_manifest("-1001", 20)
        .await
        .expect_err("missing part 2 must reject");
    assert_eq!(error.code(), "manifest_incomplete");
    assert!(error.to_string().contains("messageId 11"));

    server
        .lock()
        .manifest_infos
        .insert(11, info(11, 20, "movie.mkv.002"));
    let document = service
        .resolve_manifest("-1001", 20)
        .await
        .expect("complete manifest resolves");
    assert_eq!(document.manifest.original_name, "movie.mkv");
    assert_eq!(document.manifest.total_size, 30);
}

#[tokio::test]
async fn service_delete_manifest_never_deletes_when_manifest_invalid() {
    let server = FakeServer::new();
    let (service, _root) = make_service("delete_invalid_manifest", enabled_config(), &server);
    login_service(&service).await;
    {
        let mut state = server.lock();
        state.manifest_document = Some(Err(ManifestOperationError::manifest(
            "invalid_json",
            "invalid JSON at line 1 column 2",
        )));
        state.manifest_infos.insert(20, info(20, 512, "manifest.json"));
        state.manifest_infos.insert(10, info(10, 10, "movie.mkv.001"));
    }
    let error = service
        .delete_manifest("-1001", 20)
        .await
        .expect_err("invalid manifest must fail before delete");
    assert_eq!(error.code(), "invalid_json");
    assert!(server.lock().deleted_batches.is_empty());
}

#[tokio::test]
async fn service_delete_manifest_deletes_only_manifest_and_present_parts() {
    let server = FakeServer::new();
    let (service, _root) = make_service("delete_manifest_partial", enabled_config(), &server);
    login_service(&service).await;
    {
        let mut state = server.lock();
        state.manifest_document = Some(Ok(resolved()));
        // Part 11 is already missing; manifest 20 and part 10 still exist.
        state.manifest_infos.insert(20, info(20, 512, "movie.mkv.drplay-manifest.json"));
        state.manifest_infos.insert(10, info(10, 10, "movie.mkv.001"));
        state.manifest_infos.insert(99, info(99, 1, "unrelated.txt"));
    }
    let outcome = service
        .delete_manifest("-1001", 20)
        .await
        .expect("partial delete still succeeds");
    assert_eq!(outcome.deleted_message_ids, vec![10, 20]);
    assert_eq!(outcome.deleted_count, 2);
    assert_eq!(outcome.total_count, 3);
    assert!(outcome.partial);
    assert_eq!(outcome.failed.len(), 1);
    assert_eq!(outcome.failed[0].message_id, 11);
    assert_eq!(outcome.failed[0].code, "missing");
    let batches = server.lock().deleted_batches.clone();
    let deleted: Vec<i32> = batches.into_iter().flatten().collect();
    assert_eq!(deleted, vec![10, 20]);
    assert!(!deleted.contains(&99), "unrelated message must never be deleted");
    assert!(server.lock().manifest_infos.contains_key(&99));
}
