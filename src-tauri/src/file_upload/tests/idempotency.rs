//! P6: a retry must never leave a second copy of the file on Drive.
//!
//! The scenario every test here guards against is the same one: the creation
//! request reached Drive, Drive created the file, and the answer was lost. The
//! engine retries, and the only thing that stops it from creating file number
//! two is the pre-generated id.
//!
//! So the properties are:
//!
//! * the id really is in the creation metadata (not just on the request object);
//! * a `409` becomes a finished upload with zero bytes over the wire;
//! * the same id is reused by every later attempt of the same upload;
//! * a `409` whose file cannot be read back is a clear error, never a hung or
//!   silently "successful" upload;
//! * a transport that cannot mint ids still uploads exactly as it did before.

use super::*;
use crate::file_upload::transport::upload_metadata_json;
use crate::file_upload::{upload_file_with_tuning, UploadControl, UploadProgress, MIN_CHUNK_SIZE};

/// The id `files.generateIds` would have answered.
const GENERATED_ID: &str = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2";

fn idempotent_request(path: &std::path::Path, size: u64, id: Option<&str>) -> UploadRequest {
    let mut req = request(path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    req.client_generated_id = id.map(|id| id.to_string());
    req
}

/// The id each `Session` event carried, in emit order.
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
// 1. 409 on the creation request: the file is already there, send nothing
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_conflict_on_creation_reports_the_file_already_there() {
    let dir = temp_dir("idem-conflict");
    let size = 600 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = idempotent_request(&path, size, Some(GENERATED_ID));
    // Drive answers 409 because a previous attempt (whose answer was lost)
    // already created this very file.
    let transport = FakeTransport::new(size)
        .with_initiate_script(vec![Step::Status(409)])
        .with_file(UploadResult {
            file_id: GENERATED_ID.to_string(),
            name: "song.mp3".to_string(),
            size,
            md5_checksum: Some("deadbeef".to_string()),
        });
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
    .expect("a 409 on a pre-generated id is a success, not an error");

    assert_eq!(result.file_id, GENERATED_ID);
    assert_eq!(result.size, size);
    assert_eq!(
        result.md5_checksum.as_deref(),
        Some("deadbeef"),
        "the metadata must come from the file Drive already holds"
    );
    assert!(
        transport.put_calls().is_empty(),
        "not one byte may be re-sent: that is what would duplicate the file: {:?}",
        transport.put_calls()
    );
    assert_eq!(
        transport.initiations.load(Ordering::SeqCst),
        1,
        "exactly one creation attempt, which is the one that got 409"
    );
    // A supplied id is used as-is: nothing to mint.
    assert_eq!(transport.generate_calls.load(Ordering::SeqCst), 0);
    // The UI still sees a finished upload, indistinguishable from a fresh one.
    assert!(
        matches!(
            seen.lock().unwrap().last(),
            Some(UploadProgress::Finalizing { upload_id }) if upload_id == "up-1"
        ),
        "a recovered upload must still end on the finalizing stage: {:?}",
        seen.lock().unwrap()
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 2. The id is really on the wire, and nowhere else
// ---------------------------------------------------------------------------

#[tokio::test]
async fn the_pre_generated_id_is_sent_in_the_creation_metadata() {
    let dir = temp_dir("idem-metadata");
    let size = 300 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = idempotent_request(&path, size, Some(GENERATED_ID));

    let body = String::from_utf8(upload_metadata_json(&req).expect("metadata must encode"))
        .expect("metadata is UTF-8 JSON");
    assert!(
        body.contains(&format!("\"id\":\"{GENERATED_ID}\"")),
        "the creation metadata must carry the id, or a retry creates a second file: {body}"
    );
    assert!(body.contains("\"name\":\"song.mp3\""), "{body}");
    assert!(body.contains("\"parents\":[\"folder-1\"]"), "{body}");

    // And the engine hands the same id to the transport that builds that body.
    let transport = FakeTransport::new(size);
    let control = Arc::new(UploadControl::new());
    let (_, mut record) = recorder();
    upload_file_with_tuning(&transport, None, &req, &control, &mut record, &fast_tuning())
        .await
        .expect("the upload must still work");

    assert_eq!(
        transport.initiate_ids(),
        vec![Some(GENERATED_ID.to_string())],
        "the creation request must carry the id the caller supplied"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn without_a_pre_generated_id_the_metadata_carries_no_id_field() {
    // `"id": null` is not the same request as no id at all: Drive answers 400.
    let dir = temp_dir("idem-metadata-none");
    let size = 100 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = idempotent_request(&path, size, None);

    let body = String::from_utf8(upload_metadata_json(&req).expect("metadata must encode"))
        .expect("metadata is UTF-8 JSON");
    assert!(
        !body.contains("\"id\""),
        "an upload without a pre-generated id must not mention the field: {body}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 3. The engine mints the id itself when the caller has none
// ---------------------------------------------------------------------------

#[tokio::test]
async fn the_engine_mints_an_id_and_reports_it_to_the_ui() {
    let dir = temp_dir("idem-mint");
    let size = 300 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = idempotent_request(&path, size, None);
    let transport = FakeTransport::new(size).with_generated_ids(vec![GENERATED_ID]);
    let control = Arc::new(UploadControl::new());
    let (seen, mut record) = recorder();

    upload_file_with_tuning(&transport, None, &req, &control, &mut record, &fast_tuning())
        .await
        .expect("minting an id must not change the upload");

    assert_eq!(transport.generate_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        transport.initiate_ids(),
        vec![Some(GENERATED_ID.to_string())],
        "the minted id must be the one the session creation carries"
    );
    assert_eq!(
        session_file_ids(&seen),
        vec![Some(GENERATED_ID.to_string())],
        "the UI persists this id so a restart reuses it instead of minting another"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 4. A file-level retry reuses the same id: one file, not two
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_lost_session_retries_with_the_same_id() {
    let dir = temp_dir("idem-retry");
    let size = 600 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = idempotent_request(&path, size, None);
    // First chunk loses the session (404): the file loop starts over, and the
    // question this test answers is "with which id?".
    let transport = FakeTransport::new(size)
        .with_generated_ids(vec![GENERATED_ID])
        .with_script(vec![Step::Status(404)]);
    let control = Arc::new(UploadControl::new());
    let (_, mut record) = recorder();

    upload_file_with_tuning(&transport, None, &req, &control, &mut record, &fast_tuning())
        .await
        .expect("the second attempt must finish the file");

    assert_eq!(
        transport.generate_calls.load(Ordering::SeqCst),
        1,
        "the id is minted once per upload, not once per attempt"
    );
    let ids = transport.initiate_ids();
    assert_eq!(
        ids,
        vec![Some(GENERATED_ID.to_string()), Some(GENERATED_ID.to_string())],
        "both creation attempts must name the same file: {ids:?}"
    );
    assert_eq!(
        transport.received_bytes(),
        pattern(size as usize),
        "the file itself must still be complete and in order"
    );    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 5. A transport that cannot mint ids keeps the pre-P6 path
// ---------------------------------------------------------------------------

#[tokio::test]
async fn without_a_mintable_id_the_upload_behaves_exactly_as_before() {
    let dir = temp_dir("idem-none");
    let size = 400 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = idempotent_request(&path, size, None);
    // No scripted id: `generate_file_id` answers `Ok(None)`.
    let transport = FakeTransport::new(size);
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
    .expect("an upload without idempotency must still work");

    assert_eq!(result.file_id, "drive-file-1");
    assert_eq!(result.size, size);
    assert_eq!(transport.initiate_ids(), vec![None]);
    assert!(
        !transport.put_calls().is_empty(),
        "the bytes still go over the wire when nothing can be pre-generated"
    );
    assert_eq!(
        session_file_ids(&seen),
        vec![None],
        "no id to report, so the event simply carries none"
    );
    assert_eq!(transport.violation(), None);
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 6. 409 whose file cannot be read back: a clear error, not a fake success
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_conflict_whose_file_is_gone_is_a_clear_error() {
    let dir = temp_dir("idem-conflict-gone");
    let size = 600 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = idempotent_request(&path, size, Some(GENERATED_ID));
    let transport = FakeTransport::new(size)
        .with_initiate_script(vec![Step::Status(409)])
        .with_file_script(vec![Step::Status(404)]);
    let control = Arc::new(UploadControl::new());
    let (_, mut record) = recorder();

    let error = tokio::time::timeout(
        Duration::from_secs(5),
        upload_file_with_tuning(&transport, None, &req, &control, &mut record, &fast_tuning()),
    )
    .await
    .expect("the engine must not hang when the read-back fails")
    .expect_err("an unreadable existing file is not a finished upload");

    assert!(
        matches!(error, UploadError::InvalidResponse { .. }),
        "a 404 on the read-back is a protocol/logic failure, not an expired session: {error:?}"
    );
    assert!(
        transport.put_calls().is_empty(),
        "nothing may be sent when we cannot prove the file is complete: {:?}",
        transport.put_calls()
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_stub_left_by_an_interrupted_attempt_is_overwritten_in_place() {
    // The dangerous shape: an interrupted attempt left a stub with the id we
    // own. Reporting it as done would silently lose the rest of the file; a new
    // create answers 409 forever. The fix reuses the stub id via resumable PATCH
    // from byte 0, so the file is completed in place with no duplicate.
    let dir = temp_dir("idem-conflict-stub");
    let size = 600 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = idempotent_request(&path, size, Some(GENERATED_ID));
    let transport = FakeTransport::new(size)
        .with_initiate_script(vec![Step::Status(409)])
        .with_file(UploadResult {
            file_id: GENERATED_ID.to_string(),
            name: "song.mp3".to_string(),
            size: 0,
            md5_checksum: None,
        });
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
    .expect("the partial stub must be completed in place, never called complete or duplicated");

    assert_eq!(result.file_id, GENERATED_ID);
    assert_eq!(result.size, size);
    assert_eq!(
        transport.initiations.load(Ordering::SeqCst),
        2,
        "one create (409), then one PATCH session on the same id"
    );
    assert_eq!(
        transport.initiate_replace_ids(),
        vec![None, Some(GENERATED_ID.to_string())],
        "the recovery session must PATCH the stub file id"
    );
    let calls = transport.put_calls();
    assert_eq!(calls[0].start, 0, "the in-place overwrite starts at byte 0: {calls:?}");
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    assert_eq!(transport.violation(), None);
    let _ = std::fs::remove_dir_all(&dir);
}
