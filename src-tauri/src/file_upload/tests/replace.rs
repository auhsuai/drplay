//! Slice 2: replacing an existing Drive file in place.
//!
//! The contract:
//! * a request carrying `replace_file_id` initiates with `PATCH` against that
//!   file id, with metadata containing only the name (no `id`, no `parents`);
//! * it never mints an id, never sends creation metadata, and never takes the
//!   `409` read-back path;
//! * chunks still go to the returned session URI, and resume/restart from zero
//!   still PATCH the same target;
//! * the finished upload reports the replaced file's id.
//!
//! Requests without `replace_file_id` keep 100% of the old create behavior —
//! the existing idempotency/resume/failure suites cover that side.

use std::sync::atomic::Ordering;

use super::*;
use crate::file_upload::constants::UPLOAD_FIELDS;
use crate::file_upload::transport::{
    initiate_method, initiate_url, replace_metadata_json, upload_metadata_json,
};
use crate::file_upload::{
    upload_file_with_tuning, UploadControl, UploadProgress, MIN_CHUNK_SIZE,
};

const GENERATED_ID: &str = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2";
const REPLACE_ID: &str = "drive-file-old";
const EFFECTIVE_NAME: &str = "a (1).mp3";

fn replace_request(path: &std::path::Path, size: u64) -> UploadRequest {
    let mut req = request(path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    req.replace_file_id = Some(REPLACE_ID.to_string());
    req.effective_file_name = Some(EFFECTIVE_NAME.to_string());
    req
}

fn session_file_ids(seen: &Arc<Mutex<Vec<UploadProgress>>>) -> Vec<Option<String>> {
    seen.lock()
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            UploadProgress::Session { file_id, .. } => Some(file_id.clone()),
            _ => None,
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Protocol: metadata and initiation target
// ---------------------------------------------------------------------------

#[test]
fn replace_metadata_carries_only_the_effective_name() {
    let dir = temp_dir("replace-metadata");
    let path = fixture(&dir, "song.mp3", 8);
    let req = replace_request(&path, 8);

    let body = String::from_utf8(replace_metadata_json(&req).expect("metadata must encode"))
        .expect("metadata is UTF-8 JSON");
    let value: serde_json::Value = serde_json::from_str(&body).expect("valid JSON");
    assert_eq!(value["name"], EFFECTIVE_NAME);
    assert!(value.get("id").is_none(), "replace must not send an id: {body}");
    assert!(
        value.get("parents").is_none(),
        "replace must not send parents: {body}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn replace_metadata_falls_back_to_file_name_when_no_effective_name() {
    let dir = temp_dir("replace-metadata-fallback");
    let path = fixture(&dir, "song.mp3", 8);
    let mut req = request(&path, 8);
    req.replace_file_id = Some(REPLACE_ID.to_string());

    let body = String::from_utf8(replace_metadata_json(&req).expect("metadata must encode"))
        .expect("metadata is UTF-8 JSON");
    let value: serde_json::Value = serde_json::from_str(&body).expect("valid JSON");
    assert_eq!(value["name"], "song.mp3");
    assert!(value.get("id").is_none());
    assert!(value.get("parents").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn create_metadata_uses_the_effective_name_without_losing_create_fields() {
    let dir = temp_dir("replace-effective-create");
    let path = fixture(&dir, "song.mp3", 8);
    let mut req = request(&path, 8);
    req.effective_file_name = Some(EFFECTIVE_NAME.to_string());
    req.client_generated_id = Some(GENERATED_ID.to_string());

    let body = String::from_utf8(upload_metadata_json(&req).expect("metadata must encode"))
        .expect("metadata is UTF-8 JSON");
    let value: serde_json::Value = serde_json::from_str(&body).expect("valid JSON");
    assert_eq!(value["name"], EFFECTIVE_NAME);
    assert_eq!(value["id"], GENERATED_ID);
    assert_eq!(value["parents"][0], "folder-1");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn create_metadata_falls_back_to_file_name_without_effective_name() {
    let dir = temp_dir("replace-create-default");
    let path = fixture(&dir, "song.mp3", 8);
    let req = request(&path, 8);
    let body = String::from_utf8(upload_metadata_json(&req).expect("metadata must encode"))
        .expect("metadata is UTF-8 JSON");
    let value: serde_json::Value = serde_json::from_str(&body).expect("valid JSON");
    assert_eq!(value["name"], "song.mp3");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn replace_initiates_with_patch_on_the_target_file_and_create_stays_post() {
    let dir = temp_dir("replace-target");
    let path = fixture(&dir, "song.mp3", 8);

    let replace = replace_request(&path, 8);
    assert_eq!(initiate_method(&replace), "PATCH");
    assert_eq!(
        initiate_url(&replace),
        format!(
            "https://www.googleapis.com/upload/drive/v3/files/{REPLACE_ID}?uploadType=resumable&fields={UPLOAD_FIELDS}"
        )
    );

    let create = request(&path, 8);
    assert_eq!(initiate_method(&create), "POST");
    assert_eq!(
        initiate_url(&create),
        format!("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields={UPLOAD_FIELDS}")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Engine: replace flow
// ---------------------------------------------------------------------------

#[tokio::test]
async fn replace_upload_patches_target_without_minting_or_creating() {
    let dir = temp_dir("replace-flow");
    let size = 300 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = replace_request(&path, size);
    // If the engine wrongly minted an id, this transport would hand it out.
    let transport = FakeTransport::new(size).with_generated_ids(vec![GENERATED_ID]);
    let control = Arc::new(UploadControl::new());
    let (seen, mut record) = recorder();

    let result = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a replace upload must complete");

    assert_eq!(
        result.file_id, REPLACE_ID,
        "a replace must report the id of the file it replaced"
    );
    assert_eq!(
        transport.generate_calls.load(Ordering::SeqCst),
        0,
        "replace must never mint an idempotency id"
    );
    assert_eq!(
        transport.initiate_ids(),
        vec![None],
        "replace must never send a creation id"
    );
    assert_eq!(
        transport.initiate_replace_ids(),
        vec![Some(REPLACE_ID.to_string())],
        "the initiation request must carry the replace target"
    );
    assert_eq!(
        transport.initiate_effective_names(),
        vec![EFFECTIVE_NAME.to_string()],
        "the initiation request must carry the effective name"
    );
    assert_eq!(
        session_file_ids(&seen),
        vec![None],
        "replace must not report a minted id on the session event"
    );
    assert_eq!(
        transport.received_bytes(),
        pattern(size as usize),
        "the file bytes must still be uploaded in order"
    );
    assert_eq!(transport.violation(), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_lost_session_on_replace_restarts_from_zero_at_the_same_target() {
    let dir = temp_dir("replace-restart");
    let size = 600 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = replace_request(&path, size);
    let transport = FakeTransport::new(size)
        .with_generated_ids(vec![GENERATED_ID])
        .with_script(vec![Step::Status(404)]);
    let control = Arc::new(UploadControl::new());
    let (_, mut record) = recorder();

    let result = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("the second attempt must finish the replaced file");

    assert_eq!(result.file_id, REPLACE_ID);
    assert_eq!(
        transport.generate_calls.load(Ordering::SeqCst),
        0,
        "a restart must not fall back to minting a creation id"
    );
    assert_eq!(
        transport.initiations.load(Ordering::SeqCst),
        2,
        "a fresh session must be initiated again"
    );
    assert_eq!(
        transport.initiate_replace_ids(),
        vec![
            Some(REPLACE_ID.to_string()),
            Some(REPLACE_ID.to_string())
        ],
        "both attempts must PATCH the same existing file"
    );
    assert_eq!(transport.initiate_ids(), vec![None, None]);
    assert_eq!(
        transport.received_bytes(),
        pattern(size as usize),
        "the restarted upload must still send the whole file in order"
    );
    assert_eq!(transport.violation(), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_resumed_replace_session_continues_and_returns_the_target_id() {
    let dir = temp_dir("replace-resume");
    let size = 600 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = replace_request(&path, size);
    req.resume_session_uri = Some("https://upload.example/session-1".to_string());
    let transport = FakeTransport::new(size).with_held(MIN_CHUNK_SIZE);
    let control = Arc::new(UploadControl::new());
    let (_, mut record) = recorder();

    let result = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a resumed replace session must continue to completion");

    assert_eq!(result.file_id, REPLACE_ID);
    assert_eq!(transport.initiations.load(Ordering::SeqCst), 0);
    assert_eq!(transport.generate_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        transport.put_calls()[0].start,
        MIN_CHUNK_SIZE,
        "the resumed session must continue at the server offset"
    );
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    assert_eq!(transport.violation(), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_409_on_replace_is_an_error_and_never_reads_back() {
    let dir = temp_dir("replace-409");
    let size = 300 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = replace_request(&path, size);
    // Even a caller that erroneously passes a creation id must not turn a 409
    // on replace into an idempotent "already exists" read-back.
    req.client_generated_id = Some(GENERATED_ID.to_string());
    let transport = FakeTransport::new(size)
        .with_generated_ids(vec![GENERATED_ID])
        .with_initiate_script(vec![Step::Status(409)]);
    let control = Arc::new(UploadControl::new());
    let (_, mut record) = recorder();

    let error = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("a conflict on a replace is not an idempotent creation success");

    assert!(
        matches!(error, UploadError::Server { status: 409, .. }),
        "expected the raw 409 conflict, got {error:?}"
    );
    assert_eq!(transport.generate_calls.load(Ordering::SeqCst), 0);
    assert!(
        transport.put_calls().is_empty(),
        "nothing may be uploaded on a failed initiation"
    );
    assert_eq!(transport.violation(), None);
    let _ = std::fs::remove_dir_all(&dir);
}
