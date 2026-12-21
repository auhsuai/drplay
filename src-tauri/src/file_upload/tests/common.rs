use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;

use super::super::constants::IDLE_TIMEOUT;
use super::super::retry::UploadTuning;
use super::super::transport::UploadTokenSource;
use super::super::types::{UploadError, UploadProgress, UploadRequest};

// --- fixtures ---------------------------------------------------------------

pub(crate) fn pattern(size: usize) -> Vec<u8> {
    (0..size).map(|i| (i % 251) as u8).collect()
}

pub(crate) fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "drplay_file_upload_{}_{}",
        std::process::id(),
        tag
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("test fixture dir must be creatable");
    dir
}

/// A real file on disk with a deterministic byte pattern.
pub(crate) fn fixture(dir: &Path, name: &str, size: u64) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, pattern(size as usize)).expect("fixture must be writable");
    path
}

pub(crate) fn request(path: &Path, total: u64) -> UploadRequest {
    UploadRequest {
        upload_id: "up-1".to_string(),
        file_path: path.to_string_lossy().into_owned(),
        parent_id: "folder-1".to_string(),
        file_name: "song.mp3".to_string(),
        mime_type: "audio/mpeg".to_string(),
        total_size: total,
        chunk_size: 0,
        token: "tok".to_string(),
        // No session handed back: every pre-P5a test uploads from scratch.
        resume_session_uri: None,
        // No id handed in: the engine mints one through the transport (P6). A
        // fake that mints nothing keeps the pre-P6 path, which is the default.
        client_generated_id: None,
        replace_file_id: None,
        effective_file_name: None,
    }
}

/// Fast tuning: no production backoff, no 30-minute request guard.
pub(crate) fn fast_tuning() -> UploadTuning {
    UploadTuning {
        idle_timeout: IDLE_TIMEOUT,
        request_guard: Duration::from_secs(5),
        max_chunk_attempts: 4,
        max_file_attempts: 2,
        backoff_base_ms: 1,
        backoff_max_ms: 4,
    }
}

// --- scripted answers -------------------------------------------------------

/// One scripted answer for one `initiate` / `put_chunk` / `query_status` call.
#[derive(Debug, Clone)]
pub(crate) enum Step {
    /// Accept everything the request carries (and complete if that fills the
    /// file). For `initiate` this simply means "here is a session".
    AcceptAll,
    /// Accept only the first N bytes of the body, like a server that dropped
    /// the tail of a chunk.
    AcceptPartial(u64),
    /// Accept every byte but still answer `308` with the full offset.
    AcceptAllButIncomplete,
    /// Answer `308` with exactly this next offset (what a session that already
    /// holds some bytes reports).
    Incomplete(u64),
    /// Answer with this HTTP status, mapped exactly as the real transport maps
    /// it.
    Status(u16),
    /// Answer with a rate limit carrying `Retry-After`.
    RateLimited(Option<u64>),
    /// Fail at the transport level.
    Transport(UploadError),
    /// Never answer at all (a dead connection).
    Hang,
}

pub(crate) fn status_to_error(status: u16) -> UploadError {
    match status {
        404 | 410 => UploadError::SessionExpired,
        401 => UploadError::Auth { detail: None },
        409 => UploadError::Server {
            status: 409,
            detail: Some("conflict: the chunk overlaps a previous one".to_string()),
        },
        429 => UploadError::RateLimited {
            retry_after_secs: None,
        },
        other => UploadError::Server {
            status: other,
            detail: None,
        },
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PutCall {
    pub(crate) start: u64,
    pub(crate) end: u64,
    pub(crate) total: u64,
    pub(crate) len: usize,
    pub(crate) token: String,
}

pub(crate) fn take_step(queue: &Mutex<VecDeque<Step>>, fallback: &Step) -> Step {
    queue
        .lock()
        .unwrap()
        .pop_front()
        .unwrap_or_else(|| fallback.clone())
}

pub(crate) struct FixedTokenSource;

impl UploadTokenSource for FixedTokenSource {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, UploadError>> {
        Box::pin(async move { Ok("fresh-tok".to_string()) })
    }
}

/// Collects progress so a test can assert on it afterwards.
pub(crate) fn recorder() -> (
    Arc<Mutex<Vec<UploadProgress>>>,
    impl FnMut(UploadProgress) + Send,
) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    (seen, move |progress: UploadProgress| {
        sink.lock().unwrap().push(progress);
    })
}
