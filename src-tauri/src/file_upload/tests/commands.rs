//! P2 boundary tests: the error DTO, the pause/resume/cancel commands, the
//! fs-scope classifier and the registry drop guard.
//!
//! `start_file_upload` itself needs a `Channel` and the real transport, so these
//! tests drive [`run_upload_with`] — the same code the command runs — with a
//! scripted transport. The registry is process-global, so every test uses an id
//! of its own.

use std::path::Path;
use std::sync::atomic::Ordering;

use super::{fixture, recorder, request, temp_dir, FakeTransport, Step};
use crate::file_upload::commands::{
    cancel_upload, pause_upload, resume_upload, run_upload_with, scope_target_for, ScopeTarget,
    UploadErrorDto,
};
use crate::file_upload::control::{release, signal_upload, try_register, UploadAction};
use crate::file_upload::types::{upload_error_message, UploadError, UploadProgress};

// ---------------------------------------------------------------------------
// UploadErrorDto
// ---------------------------------------------------------------------------

/// Every engine variant reaches the frontend as its documented slug, and the
/// message stays the engine's own one-line prose (never `Debug`, which would
/// leak struct detail the UI cannot use).
#[test]
fn dto_maps_every_engine_variant_to_its_slug() {
    let cases: Vec<(UploadError, &str, Option<u64>)> = vec![
        (UploadError::Cancelled, "cancelled", None),
        (UploadError::Paused, "paused", None),
        (UploadError::SessionExpired, "session_expired", None),
        (
            UploadError::TooLarge { total: 9, max: 4 },
            "too_large",
            None,
        ),
        (UploadError::EmptyFile, "empty_file", None),
        (
            UploadError::Auth {
                detail: Some("the token was rejected".to_string()),
            },
            "auth",
            None,
        ),
        (
            UploadError::RateLimited {
                retry_after_secs: Some(42),
            },
            "rate_limited",
            Some(42),
        ),
        (
            UploadError::Network {
                detail: "dns lookup failed".to_string(),
            },
            "network",
            None,
        ),
        (
            UploadError::Server {
                status: 503,
                detail: Some("backend error".to_string()),
            },
            "server",
            None,
        ),
        (
            UploadError::Io {
                detail: "the file vanished".to_string(),
            },
            "io",
            None,
        ),
        (
            UploadError::InvalidResponse {
                detail: "no Location header".to_string(),
            },
            "invalid_response",
            None,
        ),
    ];

    for (error, code, retry_after_secs) in cases {
        let dto = UploadErrorDto::from(&error);
        assert_eq!(dto.code, code, "slug for {error:?}");
        assert_eq!(
            dto.message,
            upload_error_message(&error),
            "message for {error:?}"
        );
        assert!(
            dto.message.starts_with(&format!("{code}: ")),
            "message must keep the download contract (code prefix) for {error:?}: {}",
            dto.message
        );
        assert_eq!(
            dto.retry_after_secs, retry_after_secs,
            "retry-after for {error:?}"
        );
    }
}

/// A rate limit without a `Retry-After` header stays `None` (the UI must fall
/// back to its own default instead of counting down from a made-up number).
#[test]
fn dto_keeps_a_missing_retry_after_absent() {
    let dto = UploadErrorDto::from(&UploadError::RateLimited {
        retry_after_secs: None,
    });
    assert_eq!(dto.code, "rate_limited");
    assert_eq!(dto.retry_after_secs, None);
}

/// The wire shape the frontend reads: `camelCase` fields, not the Rust names.
#[test]
fn dto_serializes_as_camel_case_fields() {
    let dto = UploadErrorDto::from(&UploadError::RateLimited {
        retry_after_secs: Some(7),
    });
    let json = serde_json::to_value(&dto).expect("the DTO must serialize");
    assert_eq!(json["code"], "rate_limited");
    assert_eq!(
        json["message"],
        "rate_limited: Google Drive is rate limiting uploads"
    );
    assert_eq!(json["retryAfterSecs"], 7);
}

// ---------------------------------------------------------------------------
// pause / resume / cancel
// ---------------------------------------------------------------------------

#[test]
fn signals_report_whether_the_id_is_registered() {
    let id = format!("cmd-signal-{}", std::process::id());
    assert!(!pause_upload(id.clone()), "an unknown id must not pause");
    assert!(!resume_upload(id.clone()), "an unknown id must not resume");
    assert!(!cancel_upload(id.clone()), "an unknown id must not cancel");

    let control = try_register(&id).expect("a free id must register");
    assert!(pause_upload(id.clone()));
    assert!(
        control.paused.load(Ordering::SeqCst),
        "pause must set the level"
    );
    assert!(resume_upload(id.clone()));
    assert!(
        !control.paused.load(Ordering::SeqCst),
        "resume must clear it"
    );
    assert!(!control.cancelled.load(Ordering::SeqCst));
    assert!(cancel_upload(id.clone()));
    assert!(
        control.cancelled.load(Ordering::SeqCst),
        "cancel must set it"
    );

    release(&id);
    assert!(
        !pause_upload(id.clone()),
        "a released id must answer false again"
    );
}

// ---------------------------------------------------------------------------
// register_upload_path: validation + dir/file classification
// ---------------------------------------------------------------------------

#[test]
fn scope_target_classifies_an_existing_directory_and_file() {
    let dir = temp_dir("cmd_scope_kinds");
    let file = fixture(&dir, "song.mp3", 8);

    let (canonical_dir, dir_target) =
        scope_target_for(&dir.to_string_lossy()).expect("an existing dir must pass");
    assert!(canonical_dir.is_dir());
    assert_eq!(dir_target, ScopeTarget::Directory);

    let (canonical_file, file_target) =
        scope_target_for(&file.to_string_lossy()).expect("an existing file must pass");
    assert!(canonical_file.is_file());
    assert_eq!(file_target, ScopeTarget::File);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn scope_target_rejects_a_path_that_does_not_exist() {
    let dir = temp_dir("cmd_scope_missing");
    let missing = dir.join("nope.mp3");
    let error =
        scope_target_for(&missing.to_string_lossy()).expect_err("a missing path must be rejected");
    assert!(error.contains("does not exist"), "{error}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The scope is never widened into a system directory, whatever the user (or an
/// XSS payload) passes.
#[cfg(windows)]
#[test]
fn scope_target_rejects_a_system_directory() {
    let windir = std::env::var("WINDIR").expect("WINDIR must be set on Windows");
    let system32 = Path::new(&windir).join("system32");
    let error = scope_target_for(&system32.to_string_lossy())
        .expect_err("a system directory must be rejected");
    assert!(error.contains("system directory not allowed"), "{error}");
}

#[cfg(unix)]
#[test]
fn scope_target_rejects_a_system_directory() {
    let error = scope_target_for("/etc").expect_err("a system directory must be rejected");
    assert!(error.contains("system directory not allowed"), "{error}");
}

// ---------------------------------------------------------------------------
// Registry guard: the id is always given back
// ---------------------------------------------------------------------------

/// A failure before the first byte still releases the id — otherwise every later
/// upload reusing it would answer `already_in_progress` for the process lifetime.
#[tokio::test]
async fn a_preflight_failure_releases_the_id() {
    let transport = FakeTransport::new(0);
    let mut req = request(Path::new("no-such-file.mp3"), 0);
    req.upload_id = format!("cmd-guard-preflight-{}", std::process::id());
    let id = req.upload_id.clone();
    let (_, mut sink) = recorder();

    let error = run_upload_with(&transport, None, req, &mut sink)
        .await
        .expect_err("an empty file is rejected before anything is read or sent");

    assert_eq!(error.code, "empty_file");
    assert_eq!(
        transport.initiations.load(Ordering::SeqCst),
        0,
        "the pre-flight gate must not open a session"
    );
    assert!(
        !signal_upload(&id, UploadAction::Pause),
        "the registry entry must be gone"
    );
    assert!(!signal_upload(&id, UploadAction::Cancel));

    // ... and the id is reusable straight away.
    let control = try_register(&id).expect("the released id must be claimable again");
    drop(control);
    release(&id);
}

/// Two starts on one id: the second is rejected *without* releasing the first
/// worker's entry (otherwise a pause would silently stop addressing it).
#[tokio::test]
async fn a_busy_id_is_rejected_without_stealing_the_entry() {
    let id = format!("cmd-guard-busy-{}", std::process::id());
    let control = try_register(&id).expect("the id must be free");
    let mut req = request(Path::new("no-such-file.mp3"), 0);
    req.upload_id = id.clone();
    let (_, mut sink) = recorder();

    let error = run_upload_with(&FakeTransport::new(0), None, req, &mut sink)
        .await
        .expect_err("a busy id must be rejected");

    assert_eq!(error.code, "already_in_progress");
    assert!(
        signal_upload(&id, UploadAction::Pause),
        "the first worker must keep its entry"
    );
    assert!(control.paused.load(Ordering::SeqCst));
    release(&id);
}

/// A successful upload releases the id and forwards the final event.
#[tokio::test]
async fn a_finished_upload_releases_the_id_and_forwards_finalizing() {
    let dir = temp_dir("cmd_guard_ok");
    let size = 4096u64; // smaller than the default chunk: one request
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.upload_id = format!("cmd-guard-ok-{}", std::process::id());
    let id = req.upload_id.clone();
    let transport = FakeTransport::new(size);
    let (seen, mut sink) = recorder();

    let result = run_upload_with(&transport, None, req, &mut sink)
        .await
        .expect("the fake accepts every byte");

    assert_eq!(result.size, size);
    assert_eq!(result.file_id, "drive-file-1");
    assert!(
        !signal_upload(&id, UploadAction::Cancel),
        "a finished upload must not stay registered"
    );
    {
        let seen = seen.lock().expect("progress recorder");
        assert!(
            matches!(seen.last(), Some(UploadProgress::Finalizing { upload_id }) if upload_id == &id),
            "the command must forward the final event: {seen:?}"
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// An engine failure reaches the frontend as the DTO, not as a raw `UploadError`,
/// and still releases the id.
#[tokio::test]
async fn an_engine_failure_is_mapped_to_the_dto_and_releases_the_id() {
    let dir = temp_dir("cmd_guard_403");
    let size = 4096u64;
    let path = fixture(&dir, "song.mp3", size);
    let mut req = request(&path, size);
    req.upload_id = format!("cmd-guard-403-{}", std::process::id());
    let id = req.upload_id.clone();
    // 403 is terminal, so the engine answers immediately: no backoff to wait for.
    let transport = FakeTransport::new(size).with_initiate_script(vec![Step::Status(403)]);
    let (_, mut sink) = recorder();

    let error = run_upload_with(&transport, None, req, &mut sink)
        .await
        .expect_err("403 is terminal");

    assert_eq!(error.code, "server");
    assert!(error.message.contains("HTTP 403"), "{}", error.message);
    assert!(!signal_upload(&id, UploadAction::Pause));
    let _ = std::fs::remove_dir_all(&dir);
}
