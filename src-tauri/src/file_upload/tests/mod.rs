//! Shared fixtures and the Drive stand-in the upload tests drive.
//!
//! The fake owns the file's bytes: every accepted chunk is appended, and a chunk
//! that does not start exactly where the file ends is recorded as a protocol
//! violation. That turns "did the engine seek correctly" into an assertion
//! instead of an opinion.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use futures_util::future::BoxFuture;

use super::constants::IDLE_TIMEOUT;
use super::retry::UploadTuning;
use super::transport::{UploadTokenSource, UploadTransport};
use super::types::{
    ByteRange, ChunkOutcome, InitiateOutcome, UploadError, UploadProgress, UploadRequest,
    UploadResult,
};

mod engine;
mod failures;
mod protocol;
// P3 read-ahead: proof that the next chunk is read while the current one is
// on the wire, and that a stale/cancelled read is aborted instead of sent.
mod prefetch;
// P2 command boundary: error DTO, signal commands, scope classifier, registry guard.
mod commands;
// P5a resume: a persisted session URI is continued, never restarted.
mod resume;
// P6 idempotency: a pre-generated id turns a retry into "the file is already there".
mod idempotency;
// Slice 2: replace-in-place (PATCH) and conflict-resolution fields.
mod replace;
// Slice 2: local MD5 command reusing the download hasher.
mod hash;

// --- fixtures ---------------------------------------------------------------

fn pattern(size: usize) -> Vec<u8> {
    (0..size).map(|i| (i % 251) as u8).collect()
}

fn temp_dir(tag: &str) -> PathBuf {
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
fn fixture(dir: &Path, name: &str, size: u64) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, pattern(size as usize)).expect("fixture must be writable");
    path
}

fn request(path: &Path, total: u64) -> UploadRequest {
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
fn fast_tuning() -> UploadTuning {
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
enum Step {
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

fn status_to_error(status: u16) -> UploadError {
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
struct PutCall {
    start: u64,
    end: u64,
    total: u64,
    len: usize,
    token: String,
}

struct FakeTransport {
    /// Bytes the "server" holds, in order.
    received: Mutex<Vec<u8>>,
    /// Answers for `put_chunk` / `query_status`, in call order.
    script: Mutex<VecDeque<Step>>,
    /// Answers for `initiate`, in call order (empty = always succeed).
    initiate_script: Mutex<VecDeque<Step>>,
    default_step: Step,
    total: u64,
    puts: Mutex<Vec<PutCall>>,
    /// The session URI each `put_chunk` was addressed to, in call order.
    put_sessions: Mutex<Vec<String>>,
    initiations: AtomicUsize,
    queries: AtomicUsize,
    /// The pre-generated id each `initiate` carried, in call order (P6).
    initiate_ids: Mutex<Vec<Option<String>>>,
    /// The replace target each `initiate` carried, in call order (Slice 2).
    initiate_replace_ids: Mutex<Vec<Option<String>>>,
    /// The effective name each `initiate` resolved, in call order.
    initiate_effective_names: Mutex<Vec<String>>,
    /// Ids `generate_file_id` hands out, in call order. Empty = this transport
    /// cannot mint ids, which is the pre-P6 behaviour every older test expects.
    generated_ids: Mutex<VecDeque<String>>,
    generate_calls: AtomicUsize,
    /// What `get_file` answers when no scripted step takes over, by id.
    files: Mutex<HashMap<String, UploadResult>>,
    /// Answers for `get_file`, in call order (wins over `files`).
    file_script: Mutex<VecDeque<Step>>,
    violation: Mutex<Option<String>>,
    /// Runs before each `put_chunk` answer, so a test can flip pause/cancel
    /// from inside the transfer.
    hook: Option<Box<dyn Fn() + Send + Sync>>,
}

impl FakeTransport {
    fn new(total: u64) -> Self {
        Self {
            received: Mutex::new(Vec::new()),
            script: Mutex::new(VecDeque::new()),
            initiate_script: Mutex::new(VecDeque::new()),
            default_step: Step::AcceptAll,
            total,
            puts: Mutex::new(Vec::new()),
            put_sessions: Mutex::new(Vec::new()),
            initiations: AtomicUsize::new(0),
            queries: AtomicUsize::new(0),
            initiate_ids: Mutex::new(Vec::new()),
            initiate_replace_ids: Mutex::new(Vec::new()),
            initiate_effective_names: Mutex::new(Vec::new()),
            generated_ids: Mutex::new(VecDeque::new()),
            generate_calls: AtomicUsize::new(0),
            files: Mutex::new(HashMap::new()),
            file_script: Mutex::new(VecDeque::new()),
            violation: Mutex::new(None),
            hook: None,
        }
    }

    /// Pretend the session already holds the first `bytes` bytes of the file —
    /// the state a resumed session is in after the app restarted.
    fn with_held(self, bytes: u64) -> Self {
        *self.received.lock().unwrap() = pattern(bytes as usize);
        self
    }

    fn with_script(mut self, steps: Vec<Step>) -> Self {
        self.script = Mutex::new(steps.into());
        self
    }

    fn with_default(mut self, step: Step) -> Self {
        self.default_step = step;
        self
    }

    fn with_hook(mut self, hook: Box<dyn Fn() + Send + Sync>) -> Self {
        self.hook = Some(hook);
        self
    }

    fn with_initiate_script(mut self, steps: Vec<Step>) -> Self {
        self.initiate_script = Mutex::new(steps.into());
        self
    }

    /// Let `generate_file_id` hand out these ids, in order (P6).
    fn with_generated_ids(self, ids: Vec<&str>) -> Self {
        *self.generated_ids.lock().unwrap() = ids.into_iter().map(|id| id.to_string()).collect();
        self
    }

    /// A file `get_file` can read back, as if an earlier attempt created it.
    fn with_file(self, file: UploadResult) -> Self {
        self.files
            .lock()
            .unwrap()
            .insert(file.file_id.clone(), file);
        self
    }

    fn with_file_script(mut self, steps: Vec<Step>) -> Self {
        self.file_script = Mutex::new(steps.into());
        self
    }

    /// The pre-generated id each `initiate` carried, in call order.
    fn initiate_ids(&self) -> Vec<Option<String>> {
        self.initiate_ids.lock().unwrap().clone()
    }

    fn initiate_replace_ids(&self) -> Vec<Option<String>> {
        self.initiate_replace_ids.lock().unwrap().clone()
    }

    fn initiate_effective_names(&self) -> Vec<String> {
        self.initiate_effective_names.lock().unwrap().clone()
    }

    fn next_step(&self) -> Step {
        take_step(&self.script, &self.default_step)
    }

    fn put_calls(&self) -> Vec<PutCall> {
        self.puts.lock().unwrap().clone()
    }

    /// Every session URI a chunk was addressed to, in call order.
    fn put_session_uris(&self) -> Vec<String> {
        self.put_sessions.lock().unwrap().clone()
    }

    fn received_bytes(&self) -> Vec<u8> {
        self.received.lock().unwrap().clone()
    }

    fn violation(&self) -> Option<String> {
        self.violation.lock().unwrap().clone()
    }

    /// Record every way a chunk can disagree with what the server holds.
    fn accept(&self, range: ByteRange, data: &[u8], accept_len: usize) -> ChunkOutcome {
        if (range.end + 1).saturating_sub(range.start) != data.len() as u64 {
            *self.violation.lock().unwrap() = Some(format!(
                "Content-Range {}-{} does not cover the {} bytes sent",
                range.start,
                range.end,
                data.len()
            ));
        }
        let mut received = self.received.lock().unwrap();
        if range.start != received.len() as u64 {
            let violation = format!(
                "chunk starts at {} but the server holds {} (bytes would be lost or replayed)",
                range.start,
                received.len()
            );
            *self.violation.lock().unwrap() = Some(violation);
            return ChunkOutcome::Incomplete { next_offset: 0 };
        }
        let take = accept_len.min(data.len());
        received.extend_from_slice(&data[..take]);
        let next_offset = received.len() as u64;
        drop(received);
        if next_offset >= self.total && take == data.len() {
            ChunkOutcome::Complete {
                file: UploadResult {
                    file_id: "drive-file-1".to_string(),
                    name: "song.mp3".to_string(),
                    size: self.total,
                    md5_checksum: Some("deadbeef".to_string()),
                },
            }
        } else {
            ChunkOutcome::Incomplete { next_offset }
        }
    }
}

fn take_step(queue: &Mutex<VecDeque<Step>>, fallback: &Step) -> Step {
    queue
        .lock()
        .unwrap()
        .pop_front()
        .unwrap_or_else(|| fallback.clone())
}

impl UploadTransport for FakeTransport {
    fn initiate<'a>(
        &'a self,
        req: &'a UploadRequest,
    ) -> BoxFuture<'a, Result<InitiateOutcome, UploadError>> {
        self.initiations.fetch_add(1, Ordering::SeqCst);
        self.initiate_ids
            .lock()
            .unwrap()
            .push(req.client_generated_id.clone());
        self.initiate_replace_ids
            .lock()
            .unwrap()
            .push(req.replace_file_id.clone());
        self.initiate_effective_names.lock().unwrap().push(
            req.effective_file_name
                .clone()
                .unwrap_or_else(|| req.file_name.clone()),
        );
        let step = take_step(&self.initiate_script, &Step::AcceptAll);
        let requested_id = req.client_generated_id.clone();
        Box::pin(async move {
            match step {
                Step::Hang => std::future::pending::<Result<InitiateOutcome, UploadError>>().await,
                // The real transport turns a 409 into "already exists" only when
                // the request carried an id we own; without one it stays a
                // conflict error. Mirrored exactly here.
                Step::Status(409) => match requested_id {
                    Some(file_id) if req.replace_file_id.is_none() => {
                        Ok(InitiateOutcome::AlreadyExists { file_id })
                    }
                    _ => Err(status_to_error(409)),
                },
                Step::Status(status) => Err(status_to_error(status)),
                Step::RateLimited(retry_after_secs) => Err(UploadError::RateLimited {
                    retry_after_secs,
                }),
                Step::Transport(error) => Err(error),
                _ => Ok(InitiateOutcome::Started {
                    session_uri: "https://upload.example/session-1".to_string(),
                }),
            }
        })
    }

    fn generate_file_id<'a>(
        &'a self,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, UploadError>> {
        self.generate_calls.fetch_add(1, Ordering::SeqCst);
        let id = self.generated_ids.lock().unwrap().pop_front();
        Box::pin(async move { Ok(id) })
    }

    fn get_file<'a>(
        &'a self,
        file_id: &'a str,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<UploadResult, UploadError>> {
        let step = take_step(&self.file_script, &Step::AcceptAll);
        let known = self.files.lock().unwrap().get(file_id).cloned();
        Box::pin(async move {
            match step {
                Step::Hang => std::future::pending::<Result<UploadResult, UploadError>>().await,
                Step::Transport(error) => Err(error),
                // A 404 on a file read means the file is gone, not that a
                // session expired: the real transport types it the same way.
                Step::Status(404) | Step::Status(410) => Err(UploadError::InvalidResponse {
                    detail: format!("Drive holds no file with id {file_id}"),
                }),
                Step::Status(status) => Err(status_to_error(status)),
                _ => known.ok_or_else(|| UploadError::InvalidResponse {
                    detail: format!("Drive holds no file with id {file_id}"),
                }),
            }
        })
    }

    fn put_chunk<'a>(
        &'a self,
        session_uri: &'a str,
        range: ByteRange,
        data: Bytes,
        token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>> {
        if let Some(hook) = &self.hook {
            hook();
        }
        self.puts.lock().unwrap().push(PutCall {
            start: range.start,
            end: range.end,
            total: range.total,
            len: data.len(),
            token: token.to_string(),
        });
        self.put_sessions.lock().unwrap().push(session_uri.to_string());
        let step = self.next_step();
        Box::pin(async move {
            match step {
                Step::Hang => {
                    std::future::pending::<Result<ChunkOutcome, UploadError>>().await
                }
                Step::Status(status) => Err(status_to_error(status)),
                Step::RateLimited(retry_after_secs) => Err(UploadError::RateLimited {
                    retry_after_secs,
                }),
                Step::Transport(error) => Err(error),
                Step::Incomplete(next_offset) => Ok(ChunkOutcome::Incomplete { next_offset }),
                Step::AcceptAll => Ok(self.accept(range, &data, data.len())),
                Step::AcceptPartial(limit) => {
                    let take = usize::try_from(limit.min(data.len() as u64)).unwrap_or(0);
                    Ok(self.accept(range, &data, take))
                }
                Step::AcceptAllButIncomplete => {
                    let _ = self.accept(range, &data, data.len());
                    Ok(ChunkOutcome::Incomplete {
                        next_offset: self.received.lock().unwrap().len() as u64,
                    })
                }
            }
        })
    }

    fn query_status<'a>(
        &'a self,
        _session_uri: &'a str,
        _total: u64,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>> {
        self.queries.fetch_add(1, Ordering::SeqCst);
        let step = self.next_step();
        let held = self.received.lock().unwrap().len() as u64;
        Box::pin(async move {
            match step {
                Step::Hang => {
                    std::future::pending::<Result<ChunkOutcome, UploadError>>().await
                }
                Step::Status(status) => Err(status_to_error(status)),
                Step::RateLimited(retry_after_secs) => Err(UploadError::RateLimited {
                    retry_after_secs,
                }),
                Step::Transport(error) => Err(error),
                Step::Incomplete(next_offset) => Ok(ChunkOutcome::Incomplete { next_offset }),
                _ if held >= self.total => Ok(ChunkOutcome::Complete {
                    file: UploadResult {
                        file_id: "drive-file-1".to_string(),
                        name: "song.mp3".to_string(),
                        size: self.total,
                        md5_checksum: Some("deadbeef".to_string()),
                    },
                }),
                _ => Ok(ChunkOutcome::Incomplete { next_offset: held }),
            }
        })
    }
}

struct FixedTokenSource;

impl UploadTokenSource for FixedTokenSource {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, UploadError>> {
        Box::pin(async move { Ok("fresh-tok".to_string()) })
    }
}

/// Collects progress so a test can assert on it afterwards.
fn recorder() -> (
    Arc<Mutex<Vec<UploadProgress>>>,
    impl FnMut(UploadProgress) + Send,
) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    (seen, move |progress: UploadProgress| {
        sink.lock().unwrap().push(progress);
    })
}
