use super::*;
use md5::{Digest, Md5};
use crate::file_download::resume::sidecar_path_for;

#[tokio::test]
async fn single_stream_requests_carry_the_resource_key_header() {
    let dir = temp_dir("resource_key_single");
    let dest = dir.join("song.mp3");
    let body = b"small shared body".to_vec();
    let stub = StubTransport::serving(body.clone());
    let transport = RecordingTransport::new(Arc::clone(&stub));
    let control = Arc::new(DownloadControl::new());
    let mut r = req(&dest);
    r.resource_key = Some("rk-1".to_string());
    download_file(&transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("single-stream download must succeed");
    let headers = transport.resource_key_headers();
    assert!(!headers.is_empty());
    assert!(
        headers.iter().all(|h| h.as_deref() == Some("file-1/rk-1")),
        "every single-stream request must carry fileId/resourceKey: {headers:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);

    let dir = temp_dir("resource_key_single_none");
    let dest = dir.join("plain.mp3");
    let stub = StubTransport::serving(b"plain".to_vec());
    let transport = RecordingTransport::new(Arc::clone(&stub));
    let control = Arc::new(DownloadControl::new());
    download_file(
        &transport,
        &FixedToken,
        &req(&dest),
        &control,
        &mut no_progress,
    )
    .await
    .expect("plain download must succeed");
    assert!(
        transport
            .resource_key_headers()
            .iter()
            .all(|h| h.is_none()),
        "a file without resourceKey must keep the request header-free"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// --- end-to-end through the stub transport ------------------------------

#[tokio::test]
async fn whole_file_streams_to_disk_and_publishes() {
    let dir = temp_dir("whole");
    let dest = dir.join("song.mp3");
    let body = b"a small but genuine media payload".to_vec();
    let mut r = req(&dest);
    r.expected_size = Some(body.len() as u64);
    // Correct MD5 for the body.
    let mut hasher = Md5::new();
    hasher.update(&body);
    let mut hex = String::new();
    for b in hasher.finalize() {
        hex.push_str(&format!("{b:02x}"));
    }
    r.md5 = Some(hex);

    let transport = StubTransport::serving(body.clone());
    let control = Arc::new(DownloadControl::new());
    let mut seen = Vec::new();
    let out = download_file(&*transport, &FixedToken, &r, &control, &mut |p| {
        seen.push(p)
    })
    .await
    .expect("a matching stub download must succeed");

    assert_eq!(out.path, dest.to_string_lossy());
    assert_eq!(out.size, body.len() as u64);
    assert!(!out.resumed);
    assert_eq!(std::fs::read(&dest).unwrap(), body);
    assert!(
        !part_path_for(&dest).exists(),
        "no .part file may survive success"
    );
    assert!(!sidecar_path_for(&part_path_for(&dest)).exists());
    assert!(!seen.is_empty());
    let last = seen
        .iter()
        .rev()
        .find_map(|p| match p {
            FileDownloadProgress::Downloading {
                downloaded,
                total,
                percent,
                ..
            } => Some((*downloaded, *total, *percent)),
            FileDownloadProgress::Verifying { .. } => None,
        })
        .unwrap();
    assert_eq!(
        last,
        (body.len() as u64, Some(body.len() as u64), Some(100)),
        "the final download report must carry 100%"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn existing_complete_destination_is_skipped_without_network() {
    // Re-running the same selection must not re-download a file that is
    // already on disk at the expected size: the transport is never
    // called (calls stays 0) and the result reports the existing size.
    let dir = temp_dir("skip-complete");
    let dest = dir.join("song.mp3");
    let body = b"already here".to_vec();
    std::fs::write(&dest, &body).unwrap();
    let mut r = req(&dest);
    r.expected_size = Some(body.len() as u64);

    let transport = StubTransport::serving(b"different bytes".to_vec());
    let calls = Arc::clone(&transport.calls);
    let control = Arc::new(DownloadControl::new());
    let out = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("a complete destination must be skipped, not re-downloaded");
    assert_eq!(out.path, dest.to_string_lossy());
    assert_eq!(out.size, body.len() as u64);
    assert_eq!(calls.load(Ordering::SeqCst), 0, "no bytes may move");
    assert_eq!(std::fs::read(&dest).unwrap(), body);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn existing_destination_with_wrong_size_is_an_error_not_an_overwrite() {
    let dir = temp_dir("skip-wrong-size");
    let dest = dir.join("song.mp3");
    std::fs::write(&dest, b"short").unwrap();
    let mut r = req(&dest);
    r.expected_size = Some(100);

    let transport = StubTransport::serving(vec![0u8; 100]);
    let control = Arc::new(DownloadControl::new());
    let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect_err("a same-named file of a different size must fail");
    assert!(
        matches!(err, FileDownloadError::AlreadyExists { .. }),
        "{err:?}"
    );
    // The user's file is untouched.
    assert_eq!(std::fs::read(&dest).unwrap(), b"short");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn existing_destination_directory_is_an_invalid_path() {
    let dir = temp_dir("skip-is-dir");
    let dest = dir.join("song.mp3");
    std::fs::create_dir_all(&dest).unwrap();
    let mut r = req(&dest);
    r.expected_size = Some(10);

    let transport = StubTransport::serving(vec![0u8; 10]);
    let control = Arc::new(DownloadControl::new());
    let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect_err("a directory at the destination must fail");
    assert!(
        matches!(err, FileDownloadError::InvalidPath { .. }),
        "{err:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn checksum_mismatch_deletes_the_part_file() {
    let dir = temp_dir("checksum");
    let dest = dir.join("song.mp3");
    let body = vec![0xABu8; 64];
    let mut r = req(&dest);
    r.expected_size = Some(64);
    r.md5 = Some("00000000000000000000000000000000".to_string());

    let transport = StubTransport::serving(body);
    let control = Arc::new(DownloadControl::new());
    let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect_err("a wrong MD5 must fail");
    assert!(
        matches!(err, FileDownloadError::ChecksumMismatch),
        "{err:?}"
    );
    assert!(!dest.exists());
    assert!(
        !part_path_for(&dest).exists(),
        "a bad download must not leave a .part file"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn size_mismatch_is_reported() {
    let dir = temp_dir("size");
    let dest = dir.join("song.mp3");
    let body = vec![7u8; 32];
    let mut r = req(&dest);
    r.expected_size = Some(33);

    let transport = StubTransport::serving(body);
    let control = Arc::new(DownloadControl::new());
    let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect_err("a short payload must fail the size gate");
    assert!(
        matches!(
            err,
            FileDownloadError::SizeMismatch {
                expected: 33,
                actual: 32
            }
        ),
        "{err:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A server that keeps sending bytes with no body-length field to stop it
/// must be cut off at the declared size instead of filling the volume: the
/// over-limit chunk is never written and the part is left at or below the
/// cap (the error contract keeps it, it is not deleted).
#[tokio::test]
async fn an_overlong_body_never_grows_the_part_past_the_declared_size() {
    let dir = temp_dir("overlong_body");
    let dest = dir.join("song.mp3");
    let r = req(&dest);

    // `total` is the only length known here (no `expected_size`).
    let transport = Arc::new(StubTransport {
        body: vec![b'x'; 20],
        status: 200,
        content_range_start: None,
        total: Some(10),
        fail_after_chunks: None,
        error_detail: None,
        calls: Arc::new(AtomicUsize::new(0)),
    });
    let control = Arc::new(DownloadControl::new());
    let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect_err("a body that outgrows the declared length must fail");
    assert!(
        matches!(err, FileDownloadError::SizeMismatch { expected: 10, .. }),
        "{err:?}"
    );
    assert!(!dest.exists(), "an overlong body must never be published");
    let part_len = std::fs::metadata(part_path_for(&dest))
        .expect("the part survives the fatal size error")
        .len();
    assert!(
        part_len <= 10,
        "the over-limit chunk reached the volume: {part_len} bytes"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Same cap when the transport lies about the length (no `total` at all)
/// and only `expected_size` knows where the body has to stop.
#[tokio::test]
async fn an_overlong_body_is_capped_by_expected_size_alone() {
    let dir = temp_dir("overlong_expected_size");
    let dest = dir.join("song.mp3");
    let mut r = req(&dest);
    r.expected_size = Some(10);

    let transport = Arc::new(StubTransport {
        body: vec![b'x'; 20],
        status: 200,
        content_range_start: None,
        total: None,
        fail_after_chunks: None,
        error_detail: None,
        calls: Arc::new(AtomicUsize::new(0)),
    });
    let control = Arc::new(DownloadControl::new());
    let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect_err("a body that outgrows the expected size must fail");
    assert!(
        matches!(err, FileDownloadError::SizeMismatch { expected: 10, .. }),
        "{err:?}"
    );
    assert!(!dest.exists(), "an overlong body must never be published");
    let part_len = std::fs::metadata(part_path_for(&dest))
        .expect("the part survives the fatal size error")
        .len();
    assert!(
        part_len <= 10,
        "the over-limit chunk reached the volume: {part_len} bytes"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_cut_stream_is_retried_from_the_part_length() {
    let dir = temp_dir("retry");
    let dest = dir.join("song.mp3");
    let body: Vec<u8> = (0..40u8).collect();
    let mut r = req(&dest);
    r.expected_size = Some(40);

    // First attempt serves 200 and dies after 2 chunks (8 bytes); the
    // retry must resume with Range instead of restarting.
    let failing = Arc::new(StubTransport {
        body: body.clone(),
        status: 200,
        content_range_start: None,
        total: Some(40),
        fail_after_chunks: Some(2),
        error_detail: None,
        calls: Arc::new(AtomicUsize::new(0)),
    });
    let control = Arc::new(DownloadControl::new());
    let err = download_file(&*failing, &FixedToken, &r, &control, &mut no_progress).await;
    // The stub always fails the same way, so after MAX_ATTEMPTS the
    // download gives up — but the .part file must hold the 8 bytes.
    assert!(
        err.is_err(),
        "a permanently failing stub must eventually fail"
    );
    assert_eq!(std::fs::read(part_path_for(&dest)).unwrap().len(), 8);

    // A healthy 206 transport resumes from those 8 bytes.
    let mut resumed_body = body.clone();
    let prefix = resumed_body.drain(..8).collect::<Vec<u8>>();
    assert_eq!(prefix.len(), 8);
    let transport = Arc::new(StubTransport {
        body: resumed_body,
        status: 206,
        content_range_start: Some(8),
        total: Some(40),
        fail_after_chunks: None,
        error_detail: None,
        calls: Arc::new(AtomicUsize::new(0)),
    });
    let out = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect("a 206 resume must complete the file");
    assert!(out.resumed);
    assert_eq!(std::fs::read(&dest).unwrap(), body);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn insufficient_space_is_refused_before_any_network() {
    let dir = temp_dir("space");
    let dest = dir.join("huge.mp3");
    let mut r = req(&dest);
    r.expected_size = Some(u64::MAX);

    let transport = StubTransport::serving(vec![1, 2, 3]);
    let control = Arc::new(DownloadControl::new());
    let err = download_file(&*transport, &FixedToken, &r, &control, &mut no_progress)
        .await
        .expect_err("an impossible size must be refused up front");
    assert!(
        matches!(err, FileDownloadError::InsufficientSpace { .. }),
        "{err:?}"
    );
    assert_eq!(
        transport.calls.load(Ordering::SeqCst),
        0,
        "no request may be sent"
    );
    assert!(!dest.exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cancel_keeps_the_part_file_for_resume() {
    let dir = temp_dir("cancel");
    let dest = dir.join("song.mp3");
    let body: Vec<u8> = (0..64u8).collect();
    let mut r = req(&dest);
    r.expected_size = Some(64);

    let transport = Arc::new(OneChunkThenStall {
        first: Bytes::copy_from_slice(&body[..4]),
        total: 64,
    });
    let control = Arc::new(DownloadControl::new());
    let control2 = control.clone();
    let handle = tokio::spawn(async move {
        download_file(&*transport, &FixedToken, &r, &control2, &mut no_progress).await
    });
    // Let the first chunk land, then cancel.
    tokio::time::sleep(Duration::from_millis(100)).await;
    control.cancelled.store(true, Ordering::SeqCst);
    control.notify.notify_waiters();
    let err = handle
        .await
        .expect("the task must join")
        .expect_err("cancel must fail the download");
    assert!(matches!(err, FileDownloadError::Cancelled), "{err:?}");
    assert!(
        part_path_for(&dest).exists(),
        "cancel must keep the .part file"
    );
    assert!(
        sidecar_path_for(&part_path_for(&dest)).exists(),
        "cancel must keep the sidecar"
    );
    assert_eq!(
        std::fs::read(part_path_for(&dest)).unwrap().len(),
        4,
        "one 4-byte chunk landed"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A cancel must stay a cancel: the flush + sidecar refresh is best-effort
/// there, because an `Io` outcome is a fatal job error for the caller and
/// the user asked to stop, not to report a disk problem.
///
/// The flush-failure half of that contract cannot be faked in this test
/// module — the writer's sink is a real `tokio::fs::File` on the test
/// fixture volume and there is no injectable writer, so a failing flush
/// would need a genuinely full disk or an unmounted volume. This pins the
/// neighbouring, testable half: a sidecar that cannot be written (here its
/// path is a directory, so `std::fs::write` fails the way an unwritable or
/// full volume would) leaves the cancel outcome and the kept `.part`
/// untouched.
#[tokio::test]
async fn a_sidecar_write_failure_does_not_change_the_cancel_outcome() {
    let dir = temp_dir("cancel_sidecar_fail");
    let dest = dir.join("song.mp3");
    let body: Vec<u8> = (0..64u8).collect();
    let mut r = req(&dest);
    r.expected_size = Some(64);

    let part = part_path_for(&dest);
    std::fs::create_dir_all(sidecar_path_for(&part))
        .expect("the unwritable sidecar fixture must be creatable");

    let transport = Arc::new(OneChunkThenStall {
        first: Bytes::copy_from_slice(&body[..4]),
        total: 64,
    });
    let control = Arc::new(DownloadControl::new());
    let control2 = control.clone();
    let handle = tokio::spawn(async move {
        download_file(&*transport, &FixedToken, &r, &control2, &mut no_progress).await
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    control.cancelled.store(true, Ordering::SeqCst);
    control.notify.notify_waiters();
    let err = handle
        .await
        .expect("the task must join")
        .expect_err("cancel must fail the download");
    assert!(
        matches!(err, FileDownloadError::Cancelled),
        "a sidecar write failure must not turn a cancel into a write error, got {err:?}"
    );
    assert!(part.exists(), "cancel must keep the .part file");
    assert_eq!(
        std::fs::read(&part).unwrap().len(),
        4,
        "one 4-byte chunk landed"
    );
    assert!(
        sidecar_path_for(&part).is_dir(),
        "the fixture must keep the sidecar path unwritable"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
