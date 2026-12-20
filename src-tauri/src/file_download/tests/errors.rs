use super::*;
use crate::file_download::transport::ProgressThrottle;
use crate::file_download::types::{
    sanitize_error_detail, MAX_ERROR_DETAIL_CHARS, REDACTED,
};

// --- HttpStatus detail (the server's own reason) ------------------------

/// The frontend picks a localised message from the text *before the first
/// `:`* (`classifyDownloadError` in `src/utils/fileDownload.ts`), so the
/// slug must survive any detail — including a detail that contains `:`.
fn frontend_code_of(message: &str) -> &str {
    message.split(':').next().unwrap_or_default().trim()
}

#[test]
fn http_status_detail_is_appended_after_the_unchanged_prefix() {
    let err = FileDownloadError::HttpStatus {
        status: 403,
        detail: Some("The user does not have sufficient permissions".to_string()),
    };
    let display = err.to_string();
    assert!(
        display.starts_with("the server answered with HTTP 403"),
        "the fixed prefix must not move: {display}"
    );
    assert!(
        display.contains("The user does not have sufficient permissions"),
        "the server's own reason must reach the message: {display}"
    );
    assert_eq!(
        download_error_message(&err),
        format!("http_status: {display}"),
        "the command string is always `<slug>: <display>`"
    );
}

#[test]
fn http_status_without_detail_keeps_the_old_message_exactly() {
    let err = FileDownloadError::HttpStatus {
        status: 500,
        detail: None,
    };
    assert_eq!(
        err.to_string(),
        "the server answered with HTTP 500",
        "no detail must not add a separator, a stray dash or `None`"
    );
    assert_eq!(
        download_error_message(&err),
        "http_status: the server answered with HTTP 500"
    );
    // An empty body is the same case as no body: `response_to_fetched`
    // stores `None`, but a transport is free to hand back `Some("")`.
    let empty = FileDownloadError::HttpStatus {
        status: 500,
        detail: Some(String::new()),
    };
    assert_eq!(empty.to_string(), "the server answered with HTTP 500");
    let blank = FileDownloadError::HttpStatus {
        status: 500,
        detail: Some("   \n\t ".to_string()),
    };
    assert_eq!(
        blank.to_string(),
        "the server answered with HTTP 500",
        "whitespace-only detail must not leave a dangling separator"
    );
}

#[test]
fn http_status_code_slug_is_unchanged_with_and_without_detail() {
    for detail in [None, Some("rate limited: try later".to_string())] {
        let err = FileDownloadError::HttpStatus {
            status: 503,
            detail,
        };
        assert_eq!(err.code(), "http_status");
        assert!(err.is_retryable(), "5xx stays retryable");
    }
}

#[test]
fn http_status_frontend_classification_survives_a_colon_in_the_detail() {
    // A real Drive body is JSON and full of `:` characters.
    let err = FileDownloadError::HttpStatus {
        status: 403,
        detail: Some(r#"{"error":{"code":403,"message":"forbidden"}}"#.to_string()),
    };
    let message = download_error_message(&err);
    assert_eq!(
        frontend_code_of(&message),
        "http_status",
        "the first `:` still ends the slug: {message}"
    );
    // And the same holds for the plain URL/prose shape of the body.
    let prose = download_error_message(&FileDownloadError::HttpStatus {
        status: 404,
        detail: Some("notFound: File not found: abc123".to_string()),
    });
    assert_eq!(frontend_code_of(&prose), "http_status", "{prose}");
}

#[test]
fn http_status_detail_is_flattened_to_one_line() {
    let err = FileDownloadError::HttpStatus {
        status: 403,
        detail: Some("line one\r\nline two\n\tline three".to_string()),
    };
    let display = err.to_string();
    assert!(
        !display.contains('\n') && !display.contains('\r'),
        "a logged error must stay on one line: {display:?}"
    );
    assert!(
        display.contains("line one line two line three"),
        "{display:?}"
    );
}

#[test]
fn http_status_detail_is_truncated_and_redacts_credentials() {
    // A long body is cut so a log line stays readable. The fixture is
    // spaced prose, not one long run: a 1000-char unbroken run IS
    // credential-shaped and is redacted (asserted separately below).
    let long = "word ".repeat(MAX_ERROR_DETAIL_CHARS);
    assert_eq!(
        sanitize_error_detail(&long).chars().count(),
        MAX_ERROR_DETAIL_CHARS
    );

    // A token-shaped run (no spaces, long) is replaced wholesale.
    let token = "A1b2C3d4E5".repeat(6);
    let with_token = format!("access denied for bearer {token} (reason: forbidden)");
    let cleaned = sanitize_error_detail(&with_token);
    assert!(
        !cleaned.contains(&token),
        "a bearer-shaped run must not survive: {cleaned}"
    );
    assert!(cleaned.contains(REDACTED), "{cleaned}");
    assert!(
        cleaned.contains("access denied for bearer"),
        "the prose around a secret must survive: {cleaned}"
    );
    assert!(cleaned.ends_with("(reason: forbidden)"), "{cleaned}");

    // Prose is left alone: real Drive reasons are camelCase, no 40-char run.
    let prose = r#"{"error":{"code":403,"message":"The user does not have sufficient permissions for this file"}}"#;
    assert_eq!(sanitize_error_detail(prose), prose);
}

/// The whole point of the change: the reason Drive sent must travel from
/// the transport's `FetchedFile.error_detail` to the error message the
/// frontend shows, instead of being dropped on the floor.
#[tokio::test]
async fn server_error_body_reaches_the_download_error_message() {
    let dir = temp_dir("error-detail");
    let dest = dir.join("song.mp3");
    // 400 takes the catch-all arm (an unmapped status) with no retry.
    let reason = r#"{"error":{"code":400,"message":"Invalid Value: bad file id"}}"#;
    let transport = StubTransport::failing(400, reason);
    let control = Arc::new(DownloadControl::new());
    let err = download_file(
        &*transport,
        &FixedToken,
        &req(&dest),
        &control,
        &mut no_progress,
    )
    .await
    .expect_err("a 400 must fail the download");
    let message = download_error_message(&err);
    assert!(
        message.starts_with("http_status: the server answered with HTTP 400"),
        "the slug prefix is unchanged: {message}"
    );
    assert!(
        message.contains("Invalid Value: bad file id"),
        "Drive's own reason must reach the UI: {message}"
    );
    // 5xx reaches the same variant after the retries run out.
    let transport = StubTransport::failing(503, "backendError: try again");
    let control = Arc::new(DownloadControl::new());
    let err = download_file(
        &*transport,
        &FixedToken,
        &req(&dest),
        &control,
        &mut no_progress,
    )
    .await
    .expect_err("a 503 must fail the download");
    let message = download_error_message(&err);
    assert_eq!(err.code(), "http_status");
    assert!(
        message.contains("backendError"),
        "the retry-exhausted 5xx must keep the server reason too: {message}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn error_codes_are_stable_slugs() {
    assert_eq!(FileDownloadError::Cancelled.code(), "cancelled");
    assert_eq!(
        FileDownloadError::ChecksumMismatch.code(),
        "checksum_mismatch"
    );
    assert_eq!(
        FileDownloadError::InsufficientSpace {
            needed: 1,
            available: 0
        }
        .code(),
        "insufficient_space"
    );
    assert_eq!(
        download_error_message(&FileDownloadError::FileMissing { status: 404 }),
        "file_missing: the file is no longer available on Google Drive (HTTP 404)"
    );
    assert!(!FileDownloadError::ChecksumMismatch.is_retryable());
    assert!(!FileDownloadError::Cancelled.is_retryable());
    assert!(FileDownloadError::IdleTimeout.is_retryable());
    assert!(FileDownloadError::Network { detail: "x".into() }.is_retryable());
}

#[test]
fn progress_never_fabricates_a_percentage() {
    // `percent_of` is the single source of truth for the percentage that
    // goes on the wire (the old `FileDownloadProgress::percent()` was a
    // second, dead copy of it and has been removed).
    assert_eq!(ProgressThrottle::percent_of(25, Some(100)), Some(25));
    assert_eq!(ProgressThrottle::percent_of(25, None), None);
    assert_eq!(
        ProgressThrottle::percent_of(25, Some(0)),
        None,
        "a zero total is an unknown total, never a division by zero"
    );
    assert_eq!(
        ProgressThrottle::percent_of(500, Some(100)),
        Some(100),
        "an over-running download is clamped, never 500%"
    );
    let unknown = FileDownloadProgress::Downloading {
        download_id: "d".into(),
        downloaded: 25,
        total: None,
        percent: None,
        speed_bytes_per_sec: None,
        paused: false,
    };
    let json = serde_json::to_string(&unknown).unwrap();
    assert_eq!(
        json, r#"{"stage":"downloading","downloadId":"d","downloaded":25,"paused":false}"#,
        "unknown total/percent/speed must be absent, never zero"
    );
}
