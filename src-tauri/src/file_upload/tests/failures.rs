//! Every way an upload can fail or be interrupted: retries, session loss, auth,
//! conflict, stalls and the pre-flight gates.

use std::time::Instant;

use super::*;
use crate::file_upload::{
    upload_error_message, upload_file_with_tuning, UploadControl, MAX_FILE_BYTES, MIN_CHUNK_SIZE,
};

#[tokio::test]
async fn rate_limited_chunk_is_retried_with_backoff() {
    let dir = temp_dir("retry-429");
    let size = 512 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    let transport = FakeTransport::new(size).with_script(vec![Step::Status(429)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a 429 must be retried, not surfaced");

    let calls = transport.put_calls();
    assert_eq!(calls.len(), 3, "one 429 plus two real chunks: {calls:?}");
    assert_eq!(
        calls[1].start, 0,
        "the retry re-sends the same chunk, not the next one"
    );
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn retry_after_is_honoured_instead_of_the_computed_backoff() {
    let dir = temp_dir("retry-after");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    // The header says wait a second; the tuned backoff base is 1 ms, so
    // anything near 1 s can only come from Retry-After.
    let transport = FakeTransport::new(size).with_script(vec![Step::RateLimited(Some(1))]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    let started = Instant::now();
    upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("the retry must eventually succeed");
    let waited = started.elapsed();

    assert!(
        waited >= Duration::from_millis(900),
        "Retry-After: 1 must actually wait a second, waited {waited:?}"
    );
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn five_hundred_is_retried_then_gives_up_with_the_status() {
    let dir = temp_dir("retry-500");
    let size = 512 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    let transport = FakeTransport::new(size).with_script(vec![
        Step::Status(503),
        Step::Status(503),
        Step::Status(503),
        Step::Status(503),
    ]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    let error = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("a chunk that never gets through must fail");

    assert_eq!(error.code(), "server");
    assert!(
        matches!(error, UploadError::Server { status: 503, .. }),
        "{error:?}"
    );
    // max_chunk_attempts = 4 in the fast tuning.
    assert_eq!(transport.put_calls().len(), 4);
    assert!(upload_error_message(&error).starts_with("server: the server answered with HTTP 503"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_transport_failure_is_retried_like_a_server_error() {
    let dir = temp_dir("retry-network");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    let transport = FakeTransport::new(size).with_script(vec![Step::Transport(
        UploadError::Network {
            detail: "connection reset by peer".to_string(),
        },
    )]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a dropped connection must not lose the upload");

    assert_eq!(transport.put_calls().len(), 2);
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn session_creation_is_retried_after_a_rate_limit() {
    let dir = temp_dir("initiate-429");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    let transport = FakeTransport::new(size).with_initiate_script(vec![Step::Status(429)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a rate-limited session creation must be retried");

    assert_eq!(
        transport.initiations.load(Ordering::SeqCst),
        2,
        "one 429, then the real session"
    );
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn lost_session_is_reported_and_restarted_from_zero() {
    let dir = temp_dir("session-404");
    let size = 512 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;

    // First: the session is gone and no retry is allowed.
    let transport = FakeTransport::new(size).with_script(vec![Step::Status(404)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let mut tuning = fast_tuning();
    tuning.max_file_attempts = 1;
    let error = upload_file_with_tuning(&transport, None, &req, &control, &mut record, &tuning)
        .await
        .expect_err("a lost session must not be silently ignored");
    assert!(
        matches!(error, UploadError::SessionExpired),
        "a 404 on the session is `session_expired`, got {error:?}"
    );
    assert_eq!(error.code(), "session_expired");

    // Then: the same failure with a retry budget restarts the file.
    let transport = FakeTransport::new(size).with_script(vec![Step::Status(404)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let result = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a restart after a lost session must succeed");
    assert_eq!(result.size, size);
    assert_eq!(
        transport.initiations.load(Ordering::SeqCst),
        2,
        "each file attempt creates a fresh session"
    );
    let calls = transport.put_calls();
    assert_eq!(calls.len(), 3, "one lost session, then two real chunks");
    assert_eq!(
        calls[1].start, 0,
        "a new session starts at byte 0: {calls:?}"
    );
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_401_refreshes_the_token_once_and_repeats_the_chunk() {
    let dir = temp_dir("auth");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    let transport = FakeTransport::new(size).with_script(vec![Step::Status(401)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    upload_file_with_tuning(
        &transport,
        Some(&FixedTokenSource),
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a refreshed token must let the chunk through");

    let calls = transport.put_calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].token, "tok");
    assert_eq!(
        calls[1].token, "fresh-tok",
        "the repeated chunk must use the refreshed token"
    );
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_401_without_a_refresh_source_is_a_clear_auth_error() {
    let dir = temp_dir("auth-none");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    let transport = FakeTransport::new(size).with_script(vec![Step::Status(401)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    let error = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("401 with no way to refresh must fail");

    assert_eq!(error.code(), "auth");
    assert!(
        matches!(error, UploadError::Auth { detail: Some(_) }),
        "the message must say why it could not recover: {error:?}"
    );
    assert_eq!(transport.put_calls().len(), 1, "no blind retry of a 401");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn request_timeout_408_is_retried_like_a_server_error() {
    let dir = temp_dir("retry-408");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    let transport = FakeTransport::new(size).with_script(vec![Step::Status(408)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a 408 Request Timeout must be retried");

    assert_eq!(transport.put_calls().len(), 2, "one 408 then the real chunk");
    assert_eq!(transport.received_bytes(), pattern(size as usize));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn permission_403_is_terminal_and_not_retried() {
    let dir = temp_dir("forbidden-403");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    let transport = FakeTransport::new(size).with_script(vec![Step::Status(403)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    let error = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("a permission refusal must surface, not retry forever");

    assert!(
        matches!(error, UploadError::Server { status: 403, .. }),
        "{error:?}"
    );
    assert!(!error.is_retryable());
    assert_eq!(transport.put_calls().len(), 1, "no blind retry of a 403");
    assert!(upload_error_message(&error).starts_with("server: the server answered with HTTP 403"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn conflict_409_is_not_retried() {
    let dir = temp_dir("conflict");
    let size = 512 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;
    let transport = FakeTransport::new(size).with_script(vec![Step::Status(409)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    let error = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("a 409 is terminal");

    assert!(
        matches!(error, UploadError::Server { status: 409, .. }),
        "{error:?}"
    );
    assert!(!error.is_retryable());
    assert_eq!(transport.put_calls().len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_session_that_keeps_nothing_eventually_fails_as_invalid_response() {
    let dir = temp_dir("no-progress");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    // Every chunk is accepted for zero bytes: the offset never moves.
    let transport = FakeTransport::new(size).with_default(Step::AcceptPartial(0));
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let mut tuning = fast_tuning();
    tuning.max_chunk_attempts = 3;

    let error = upload_file_with_tuning(&transport, None, &req, &control, &mut record, &tuning)
        .await
        .expect_err("a session that keeps nothing must fail");

    assert_eq!(error.code(), "invalid_response", "{error:?}");
    assert_eq!(
        transport.put_calls().len(),
        3,
        "the no-progress retry budget is exhausted, not looped forever"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// --- pre-flight -------------------------------------------------------------

#[tokio::test]
async fn files_over_five_tebibytes_are_rejected_before_any_request() {
    let dir = temp_dir("too-large");
    // Deliberately a path that does not exist: the size gate must fire before
    // the engine even opens the file, let alone calls Drive.
    let missing = dir.join("does-not-exist.bin");
    let req = request(&missing, MAX_FILE_BYTES + 1);
    let transport = FakeTransport::new(MAX_FILE_BYTES + 1);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    let error = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("a file above the Drive ceiling must be refused");

    assert!(
        matches!(error, UploadError::TooLarge { total, max } if total == MAX_FILE_BYTES + 1 && max == MAX_FILE_BYTES),
        "{error:?}"
    );
    assert_eq!(error.code(), "too_large");
    assert_eq!(
        transport.initiations.load(Ordering::SeqCst),
        0,
        "no session may be created for a file that cannot fit"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_zero_byte_file_is_rejected_before_any_request() {
    let dir = temp_dir("empty");
    let path = fixture(&dir, "empty.mp3", 0);
    let req = request(&path, 0);
    let transport = FakeTransport::new(0);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    let error = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("an empty file has no legal Content-Range");

    assert!(matches!(error, UploadError::EmptyFile), "{error:?}");
    assert_eq!(error.code(), "empty_file");
    assert_eq!(transport.initiations.load(Ordering::SeqCst), 0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_file_that_shrank_is_refused_instead_of_sent_short() {
    let dir = temp_dir("shrank");
    let path = fixture(&dir, "song.mp3", 1_000);
    let req = request(&path, 2_000);
    let transport = FakeTransport::new(2_000);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();

    let error = upload_file_with_tuning(
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("a size mismatch must not become a truncated upload");

    assert_eq!(error.code(), "io");
    assert_eq!(transport.initiations.load(Ordering::SeqCst), 0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_stalled_transport_surfaces_as_a_network_error() {
    let dir = temp_dir("stall");
    let size = 256 * 1_024u64;
    let path = fixture(&dir, "song.mp3", size);
    let req = request(&path, size);
    let transport = FakeTransport::new(size).with_default(Step::Hang);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let mut tuning = fast_tuning();
    tuning.request_guard = Duration::from_millis(50);

    let started = Instant::now();
    let error = upload_file_with_tuning(&transport, None, &req, &control, &mut record, &tuning)
        .await
        .expect_err("a transport that never answers must not hang the worker");
    let waited = started.elapsed();

    assert_eq!(error.code(), "network", "{error:?}");
    assert!(error.is_retryable(), "a stall is retryable");
    assert!(
        waited < Duration::from_secs(5),
        "the guard must fire on its own, waited {waited:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
