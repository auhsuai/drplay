//! P5a: the frontend hands a persisted session URI back, the engine continues
//! from wherever that session says.
//!
//! The properties that matter are the ones a wrong implementation still
//! "passes" by uploading again:
//!
//! * a resumed upload must not create a second session (that would put two
//!   copies of the file on Drive);
//! * the first byte sent must be the byte the server asked for, never 0;
//! * a session that expired is reported, not silently replaced;
//! * the URI itself is a write credential, so no error message may quote it.

use std::sync::atomic::Ordering;

use super::*;
use crate::file_upload::redact::sanitize_error_detail;
use crate::file_upload::{
    upload_error_message, upload_file_with_tuning, UploadControl, UploadProgress, MIN_CHUNK_SIZE,
};

/// A session URI with the shape Google returns: the query string is the
/// credential, so it is what must never surface in a message.
const RESUME_URI: &str = "https://upload.example/upload/drive/v3/files?uploadType=resumable&upload_id=RESUMED-SESSION-1";

/// The status query the engine makes to learn how far a resumed session got.
fn resume_request(path: &std::path::Path, size: u64, uri: &str) -> UploadRequest {
    let mut req = request(path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    req.resume_session_uri = Some(uri.to_string());
    req
}

fn session_events(seen: &Arc<Mutex<Vec<UploadProgress>>>) -> Vec<(String, String, u64)> {
    seen.lock()
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            UploadProgress::Session {
                upload_id,
                session_uri,
                total,
                ..
            } => Some((upload_id.clone(), session_uri.clone(), *total)),
            _ => None,
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 1. Resume mid-file: the first PUT starts where the server stopped
// ---------------------------------------------------------------------------

#[tokio::test]
async fn resuming_mid_file_starts_at_the_server_offset() {
    let dir = temp_dir("resume-mid");
    let size = 700 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = resume_request(&path, size, RESUME_URI);
    // The session already holds the first 100_000 bytes: exactly the state a
    // half-finished upload leaves behind when the app is closed.
    let transport = FakeTransport::new(size).with_held(100_000);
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
    .expect("a resumable session must be continued, not restarted");

    assert_eq!(result.size, size);
    assert_eq!(
        transport.initiations.load(Ordering::SeqCst),
        0,
        "resuming must not create a second session: that would upload the file twice"
    );
    let calls = transport.put_calls();
    assert_eq!(
        calls[0].start, 100_000,
        "the first chunk must start at the server's offset, not at 0: {calls:?}"
    );
    assert!(
        calls.iter().all(|call| call.start >= 100_000),
        "no chunk may re-send bytes the session already holds: {calls:?}"
    );
    let sent: u64 = calls.iter().map(|call| call.len as u64).sum();
    assert_eq!(
        sent,
        size - 100_000,
        "exactly the missing bytes must go over the wire: {calls:?}"
    );
    assert_eq!(
        transport.put_session_uris(),
        vec![RESUME_URI.to_string(); calls.len()],
        "every chunk must be addressed to the session the frontend handed back"
    );
    assert_eq!(transport.violation(), None);
    assert_eq!(
        transport.received_bytes(),
        pattern(size as usize),
        "the assembled file must be byte-identical to the source"
    );
    assert_eq!(
        session_events(&seen),
        vec![("up-1".to_string(), RESUME_URI.to_string(), size)],
        "the frontend needs the session URI back so it can keep (or drop) the row"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 2. The session already holds every byte: no PUT at all
// ---------------------------------------------------------------------------

#[tokio::test]
async fn resuming_a_finished_session_sends_no_bytes() {
    let dir = temp_dir("resume-complete");
    let size = 400 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = resume_request(&path, size, RESUME_URI);
    let transport = FakeTransport::new(size).with_held(size);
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
    .expect("a session holding every byte is a finished upload");

    assert_eq!(result.file_id, "drive-file-1");
    assert_eq!(result.size, size);
    assert!(
        transport.put_calls().is_empty(),
        "nothing may be sent: {:?}",
        transport.put_calls()
    );
    assert_eq!(transport.initiations.load(Ordering::SeqCst), 0);
    assert_eq!(
        transport.received_bytes(),
        pattern(size as usize),
        "no byte may be re-sent over what the session holds"
    );
    // Deliberate: a finished upload reports no `Session` event. The row exists
    // only to resume a transfer, and there is nothing left to resume — the
    // caller deletes it on the `Ok(result)`.
    assert!(
        session_events(&seen).is_empty(),
        "a finished session has no session to persist: {:?}",
        seen.lock().unwrap()
    );
    assert!(
        matches!(seen.lock().unwrap().last(), Some(UploadProgress::Finalizing { upload_id }) if upload_id == "up-1"),
        "the UI still needs the finalizing stage"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 3. An expired session restarts cleanly from byte 0 (same owned id)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn an_expired_resumed_session_restarts_from_zero_with_the_same_id() {
    let dir = temp_dir("resume-expired");
    let size = 700 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = resume_request(&path, size, RESUME_URI);
    req.client_generated_id = Some("owned-file-id".to_string());
    // The status query to the persisted session answers 404 (expired after a
    // week). The fresh session that follows gets the default AcceptAll steps.
    let transport = FakeTransport::new(size).with_script(vec![Step::Status(404)]);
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
    .expect("an expired session restarts from byte 0 instead of failing");

    assert_eq!(result.size, size);
    assert_eq!(
        transport.initiations.load(Ordering::SeqCst),
        1,
        "a fresh session must be created after the 404"
    );
    let calls = transport.put_calls();
    assert_eq!(
        calls[0].start, 0,
        "the fresh session starts at byte 0: {calls:?}"
    );
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    assert_eq!(
        transport.initiate_ids(),
        vec![Some("owned-file-id".to_string())],
        "the fresh creation must carry the same owned file id so the stub is adopted/overwritten, not duplicated"
    );
    assert_eq!(transport.violation(), None);
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 4. An offset past the end is not a protocol answer
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_resume_offset_past_the_end_is_an_invalid_response() {
    let dir = temp_dir("resume-past-end");
    let size = 700 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = resume_request(&path, size, RESUME_URI);
    let transport = FakeTransport::new(size)
        .with_held(100_000)
        .with_script(vec![Step::Incomplete(size + 1)]);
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
    .expect_err("an offset beyond the file cannot be honoured");

    assert!(
        matches!(error, UploadError::InvalidResponse { .. }),
        "asking for byte {} of {size} is a protocol violation: {error:?}",
        size + 1
    );
    assert!(transport.put_calls().is_empty());
    assert_eq!(transport.initiations.load(Ordering::SeqCst), 0);
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 5. No session handed back: the old behaviour, unchanged
// ---------------------------------------------------------------------------

#[tokio::test]
async fn without_a_session_the_engine_still_creates_one() {
    let dir = temp_dir("resume-none");
    let size = 300 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    assert!(req.resume_session_uri.is_none(), "the fixture must not resume");
    let transport = FakeTransport::new(size);
    let control = Arc::new(UploadControl::new());
    let (seen, mut record) = recorder();

    upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("an upload without a session must start from scratch");

    assert_eq!(transport.initiations.load(Ordering::SeqCst), 1);
    assert_eq!(
        transport.put_calls()[0].start,
        0,
        "a fresh session always starts at byte 0"
    );
    assert_eq!(
        session_events(&seen),
        vec![(
            "up-1".to_string(),
            "https://upload.example/session-1".to_string(),
            size
        )],
        "a newly created session must be reported too, or nothing could ever resume"
    );
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 6. The session URI is a credential: it must not reach a message
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_server_error_never_quotes_the_session_uri() {
    // A proxy or a debug build can echo the signed URL it was asked to call.
    // Everything after `upload_id=` is the credential: it must be redacted
    // before the body becomes an error message.
    let echoed = "https://upload.example/upload/drive/v3/files?uploadType=resumable&upload_id=CAESARSECRETSESSION0123456789abcdefGHIJ";
    let body = format!("the upstream proxy rejected {echoed}");
    assert!(body.contains(echoed), "the fixture must actually echo the URI");

    let dir = temp_dir("resume-no-leak");
    let size = 200 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.resume_session_uri = Some(echoed.to_string());
    // The transport maps an error body through the same sanitiser the real one
    // uses, then the engine repeats it until the attempts are spent.
    let transport = FakeTransport::new(size)
        .with_held(50_000)
        .with_default(Step::Transport(UploadError::Server {
            status: 500,
            detail: Some(sanitize_error_detail(&body)),
        }));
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
    .expect_err("the fake server answers 500 forever");

    let message = upload_error_message(&error);
    assert!(
        !message.contains(echoed),
        "the signed URI must never be quoted: {message}"
    );
    assert!(
        !message.contains("CAESARSECRETSESSION0123456789abcdefGHIJ"),
        "the credential run must be redacted: {message}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 7. A zero-byte request fails the pre-flight, even with a session to resume
// ---------------------------------------------------------------------------

#[tokio::test]
async fn an_empty_file_is_rejected_before_the_session_is_even_queried() {
    // `Content-Range` has no defined form for an empty body, so this must fail
    // before the session is touched: resuming cannot make a zero-byte file
    // uploadable.
    let dir = temp_dir("resume-empty");
    let path = fixture(&dir, "song.mp3", 0);
    let req = resume_request(&path, 0, RESUME_URI);
    let transport = FakeTransport::new(0);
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
    .expect_err("an empty file must never be uploaded");

    assert!(matches!(error, UploadError::EmptyFile), "{error:?}");
    assert_eq!(transport.queries.load(Ordering::SeqCst), 0);
    assert_eq!(transport.initiations.load(Ordering::SeqCst), 0);
    assert!(transport.put_calls().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 8. A session holding every byte but not finalised: one empty PUT finishes it
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_session_holding_every_byte_is_finalised_by_the_status_put() {
    let dir = temp_dir("resume-finalise");
    let size = 400 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = resume_request(&path, size, RESUME_URI);
    // The session reports every byte received but still answers 308; the next
    // status query (an empty `Content-Range: bytes */<total>` PUT) is what makes
    // Drive hand over the file id.
    let transport = FakeTransport::new(size)
        .with_held(size)
        .with_script(vec![Step::Incomplete(size)]);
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
    .expect("the forced finalise query must produce the file");

    assert_eq!(result.file_id, "drive-file-1");
    assert_eq!(result.size, size);
    assert!(
        transport.put_calls().is_empty(),
        "a full session needs no chunk, only the status PUT: {:?}",
        transport.put_calls()
    );
    assert_eq!(
        transport.queries.load(Ordering::SeqCst),
        2,
        "one query to learn the offset, one to force the finalise"
    );
    assert_eq!(transport.initiations.load(Ordering::SeqCst), 0);
    let _ = std::fs::remove_dir_all(&dir);
}
