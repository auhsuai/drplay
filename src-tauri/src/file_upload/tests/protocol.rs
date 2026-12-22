//! Pure functions: chunk-size policy, `308` offset arithmetic, backoff, error
//! slugs and the wire shape of a progress event.

use super::super::chunk::{chunk_advance, ChunkAdvance};
use super::super::constants::{IDLE_TIMEOUT, JITTER_PER_MILLE};
use super::super::progress::{uploading_event, ProgressThrottle};
use super::*;
use crate::file_upload::{
    normalize_chunk_size, parse_range_next_offset, release, signal_upload, try_register,
    upload_backoff_delay_ms, upload_error_message, ByteRange, UploadAction, UploadControl,
    UploadError, UploadProgress, UploadTuning, DEFAULT_CHUNK_SIZE, MAX_CHUNK_SIZE, MIN_CHUNK_SIZE,
};

// --- chunk size is a parameter, not a constant -----------------------------

#[test]
fn chunk_size_follows_the_settings_value() {
    assert_eq!(normalize_chunk_size(0), DEFAULT_CHUNK_SIZE);
    assert_eq!(normalize_chunk_size(1), MIN_CHUNK_SIZE);
    assert_eq!(normalize_chunk_size(MIN_CHUNK_SIZE - 1), MIN_CHUNK_SIZE);
    assert_eq!(normalize_chunk_size(MAX_CHUNK_SIZE + 1), MAX_CHUNK_SIZE);
    // 10 MiB is not a power of two: round down so the ceiling still holds.
    assert_eq!(normalize_chunk_size(10 * 1024 * 1024), 8 * 1024 * 1024);
    assert_eq!(normalize_chunk_size(16 * 1024 * 1024), 16 * 1024 * 1024);
    assert_eq!(normalize_chunk_size(MIN_CHUNK_SIZE), MIN_CHUNK_SIZE);
    assert_eq!(normalize_chunk_size(MAX_CHUNK_SIZE), MAX_CHUNK_SIZE);
}

#[test]
fn every_normalised_chunk_size_is_a_usable_power_of_two() {
    let mut candidates = vec![0, 1, 2, 1024, 100_000, MIN_CHUNK_SIZE - 1, MIN_CHUNK_SIZE];
    for step in 1..=40u64 {
        candidates.push(MIN_CHUNK_SIZE * step);
        candidates.push(step * 1_000_000);
    }
    candidates.push(MAX_CHUNK_SIZE + 1);
    candidates.push(u64::MAX);
    for requested in candidates {
        let size = normalize_chunk_size(requested);
        assert!(
            size.is_power_of_two(),
            "{requested} normalised to {size}, which is not a power of two"
        );
        assert!(
            (MIN_CHUNK_SIZE..=MAX_CHUNK_SIZE).contains(&size),
            "{requested} normalised to {size}, outside [{MIN_CHUNK_SIZE}, {MAX_CHUNK_SIZE}]"
        );
        // Google's "multiple of 256 KiB" rule follows from the power of two.
        assert_eq!(size % MIN_CHUNK_SIZE, 0);
    }
}

// --- protocol ---------------------------------------------------------------

#[test]
fn range_header_round_trips_and_missing_means_zero() {
    let range = ByteRange {
        start: 0,
        end: 524_287,
        total: 2_000_000,
    };
    assert_eq!(range.content_range(), "bytes 0-524287/2000000");
    // `Range: bytes=0-42` means "I hold 0..=42", so 43 is next.
    assert_eq!(parse_range_next_offset("bytes=0-42"), Some(43));
    assert_eq!(parse_range_next_offset("bytes=0-0"), Some(1));
    assert_eq!(parse_range_next_offset("bytes=0-42/100"), Some(43));
    assert_eq!(parse_range_next_offset("garbage"), None);
    assert_eq!(parse_range_next_offset(""), None);
}

#[test]
fn a_308_is_forward_but_never_assumed_to_be_complete() {
    // Fully accepted.
    assert_eq!(chunk_advance(0, 262_144, 262_144), ChunkAdvance::Forward);
    // Partially accepted: seek to what the server actually holds.
    assert_eq!(chunk_advance(0, 262_144, 100_000), ChunkAdvance::Forward);
    assert_eq!(chunk_advance(0, 262_144, 1), ChunkAdvance::Forward);
    // Accepted nothing.
    assert_eq!(chunk_advance(0, 262_144, 0), ChunkAdvance::NoProgress);
    // Past the end of what was sent, or before the chunk start.
    assert_eq!(chunk_advance(0, 262_144, 262_145), ChunkAdvance::Impossible);
    assert_eq!(chunk_advance(262_144, 524_288, 10), ChunkAdvance::Impossible);
}

// --- retry policy -----------------------------------------------------------

#[test]
fn backoff_grows_caps_and_respects_retry_after() {
    let tuning = UploadTuning {
        backoff_base_ms: 1_000,
        backoff_max_ms: 60_000,
        ..fast_tuning()
    };
    // A server-sent Retry-After wins outright (no jitter applied to it).
    assert_eq!(upload_backoff_delay_ms(0, Some(7), &tuning), 7_000);
    // Exponential growth, ±20 % jitter.
    for (attempt, centre) in [(0u32, 1_000u64), (1, 2_000), (2, 4_000), (3, 8_000)] {
        let delay = upload_backoff_delay_ms(attempt, None, &tuning);
        let low = centre - centre * JITTER_PER_MILLE / 1_000;
        let high = centre + centre * JITTER_PER_MILLE / 1_000;
        assert!(
            (low..=high).contains(&delay),
            "attempt {attempt} waited {delay} ms, outside [{low}, {high}]"
        );
    }
    // Capped, jitter included.
    let capped = upload_backoff_delay_ms(20, None, &tuning);
    assert!(
        (48_000..=60_000).contains(&capped),
        "backoff must cap near 60 s, got {capped}"
    );
}

#[test]
fn default_tuning_matches_the_documented_limits() {
    let tuning = UploadTuning::default();
    assert_eq!(tuning.idle_timeout, IDLE_TIMEOUT);
    assert_eq!(tuning.idle_timeout, Duration::from_secs(60));
    assert_eq!(tuning.max_chunk_attempts, 10);
    assert_eq!(tuning.max_file_attempts, 3);
    assert_eq!(tuning.backoff_base_ms, 1_000);
    assert_eq!(tuning.backoff_max_ms, 60_000);
    assert!(
        tuning.request_guard > tuning.idle_timeout,
        "the whole-request guard must sit above the byte-level idle timeout"
    );
}

// --- progress ---------------------------------------------------------------

#[test]
fn percent_is_clamped_and_never_divides_by_zero() {
    assert_eq!(ProgressThrottle::percent_of(0, 100), 0);
    assert_eq!(ProgressThrottle::percent_of(50, 100), 50);
    assert_eq!(ProgressThrottle::percent_of(100, 100), 100);
    assert_eq!(ProgressThrottle::percent_of(150, 100), 100);
    assert_eq!(ProgressThrottle::percent_of(10, 0), 0);
}

#[test]
fn progress_serialises_with_the_field_names_the_ui_reads() {
    let event = uploading_event("up-1", 256, 1_024, Some(9_000), true);
    let json = serde_json::to_string(&event).unwrap();
    assert_eq!(
        json,
        r#"{"stage":"uploading","uploadId":"up-1","uploaded":256,"total":1024,"percent":25,"speedBytesPerSec":9000,"paused":true}"#
    );
    let finalizing = UploadProgress::Finalizing {
        upload_id: "up-1".to_string(),
    };
    assert_eq!(
        serde_json::to_string(&finalizing).unwrap(),
        r#"{"stage":"finalizing","uploadId":"up-1"}"#
    );
}

// --- errors -----------------------------------------------------------------

#[test]
fn error_codes_are_stable_slugs() {
    assert_eq!(UploadError::Cancelled.code(), "cancelled");
    assert_eq!(UploadError::Paused.code(), "paused");
    assert_eq!(UploadError::SessionExpired.code(), "session_expired");
    assert_eq!(UploadError::TooLarge { total: 1, max: 0 }.code(), "too_large");
    assert_eq!(UploadError::EmptyFile.code(), "empty_file");
    assert_eq!(UploadError::Auth { detail: None }.code(), "auth");
    assert_eq!(
        UploadError::RateLimited {
            retry_after_secs: None
        }
        .code(),
        "rate_limited"
    );
    assert_eq!(UploadError::Network { detail: "x".into() }.code(), "network");
    assert_eq!(
        UploadError::Server {
            status: 500,
            detail: None
        }
        .code(),
        "server"
    );
    assert_eq!(UploadError::Io { detail: "x".into() }.code(), "io");
    assert_eq!(
        UploadError::InvalidResponse { detail: "x".into() }.code(),
        "invalid_response"
    );
    assert_eq!(
        upload_error_message(&UploadError::EmptyFile),
        "empty_file: an empty file cannot be uploaded"
    );
    assert!(!UploadError::SessionExpired.is_retryable());
    assert!(!UploadError::Auth { detail: None }.is_retryable());
    assert!(UploadError::Network { detail: "x".into() }.is_retryable());
    assert!(UploadError::Server {
        status: 503,
        detail: None
    }
    .is_retryable());
    assert!(UploadError::Server {
        status: 408,
        detail: None
    }
    .is_retryable());
    assert!(!UploadError::Server {
        status: 403,
        detail: None
    }
    .is_retryable());
    assert!(!UploadError::Server {
        status: 400,
        detail: None
    }
    .is_retryable());
}

#[test]
fn server_detail_is_flattened_and_keeps_the_slug_prefix() {
    let error = UploadError::Server {
        status: 403,
        detail: Some("line one\r\nline two: forbidden".to_string()),
    };
    let display = error.to_string();
    assert!(display.starts_with("the server answered with HTTP 403"));
    assert!(
        !display.contains('\n') && !display.contains('\r'),
        "{display:?}"
    );
    assert_eq!(
        upload_error_message(&error)
            .split(':')
            .next()
            .unwrap()
            .trim(),
        "server"
    );
}

// --- registry ---------------------------------------------------------------

#[test]
fn the_registry_allows_one_upload_per_id() {
    let first = try_register("up-registry");
    assert!(first.is_some(), "the first registration must win");
    assert!(
        try_register("up-registry").is_none(),
        "a second start with the same id must be refused"
    );
    assert!(signal_upload("up-registry", UploadAction::Pause));
    assert!(signal_upload("up-registry", UploadAction::Cancel));
    let control: Arc<UploadControl> = first.unwrap();
    assert!(control.paused.load(Ordering::SeqCst));
    assert!(control.cancelled.load(Ordering::SeqCst));
    release("up-registry");
    assert!(
        !signal_upload("up-registry", UploadAction::Resume),
        "a released id has no control any more"
    );
    assert!(
        try_register("up-registry").is_some(),
        "the id is reusable after release"
    );
    release("up-registry");
}
