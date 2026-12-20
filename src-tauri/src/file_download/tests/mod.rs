use super::*;
use crate::file_download::types::MIN_PARALLEL_TOTAL;

use bytes::Bytes;
use futures_util::future::BoxFuture;
use futures_util::stream;
use futures_util::StreamExt;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

mod errors;
mod paths;
mod resume;
mod segmented;
mod single;
mod transport;

fn no_progress(_: FileDownloadProgress) {}

fn req(dest: &Path) -> FileDownloadRequest {
    FileDownloadRequest {
        download_id: "dl-1".to_string(),
        file_id: "file-1".to_string(),
        dest_path: dest.to_string_lossy().into_owned(),
        token: "tok".to_string(),
        expected_size: None,
        md5: None,
        resource_key: None,
    }
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "drplay_file_download_{}_{}",
        std::process::id(),
        tag
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("test fixture dir must be creatable");
    dir
}

/// A transport serving a fixed body with a fixed status, optionally
/// failing the stream after `fail_after_chunks` chunks.
struct StubTransport {
    body: Vec<u8>,
    status: u16,
    content_range_start: Option<u64>,
    total: Option<u64>,
    fail_after_chunks: Option<usize>,
    /// The server's own error body, as `response_to_fetched` would have
    /// read it for a non-2xx status.
    error_detail: Option<String>,
    calls: Arc<AtomicUsize>,
}

impl StubTransport {
    fn serving(body: Vec<u8>) -> Arc<Self> {
        Arc::new(Self {
            total: Some(body.len() as u64),
            body,
            status: 200,
            content_range_start: None,
            fail_after_chunks: None,
            error_detail: None,
            calls: Arc::new(AtomicUsize::new(0)),
        })
    }

    /// A transport that answers `status` with a server error body and no
    /// stream, like the real one does for any non-200/206.
    fn failing(status: u16, error_detail: &str) -> Arc<Self> {
        Arc::new(Self {
            total: None,
            body: Vec::new(),
            status,
            content_range_start: None,
            fail_after_chunks: None,
            error_detail: Some(error_detail.to_string()),
            calls: Arc::new(AtomicUsize::new(0)),
        })
    }
}

impl FileTransport for StubTransport {
    fn fetch<'a>(
        &'a self,
        req: &'a FetchRequest,
    ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        let body = self.body.clone();
        let status = self.status;
        let total = self.total;
        let start = self.content_range_start;
        let fail_after = self.fail_after_chunks;
        let error_detail = self.error_detail.clone();
        // A ranged request against a 200-only stub simulates a server
        // that ignores Range: the stub answers 200 with the whole body.
        let effective_status = if req.range_start.is_some() && status == 200 {
            200
        } else {
            status
        };
        Box::pin(async move {
            let _ = call;
            let stream: BoxByteStream = if effective_status == 200 || effective_status == 206 {
                let chunks: Vec<Result<Bytes, FileDownloadError>> = body
                    .chunks(4)
                    .enumerate()
                    .map(|(i, c)| {
                        if let Some(limit) = fail_after {
                            if i >= limit {
                                return Err(FileDownloadError::Network {
                                    detail: "stub stream cut".to_string(),
                                });
                            }
                        }
                        Ok(Bytes::copy_from_slice(c))
                    })
                    .collect();
                Box::pin(stream::iter(chunks))
            } else {
                Box::pin(stream::empty())
            };
            Ok(FetchedFile {
                status: effective_status,
                total,
                etag: Some("\"etag-1\"".to_string()),
                last_modified: None,
                content_range_start: start,
                rate_limited: false,
                retry_after_secs: None,
                error_detail,
                stream: if effective_status == 200 || effective_status == 206 {
                    Some(stream)
                } else {
                    None
                },
            })
        })
    }
}

struct FixedToken;
impl TokenRefresher for FixedToken {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, FileDownloadError>> {
        Box::pin(async move { Ok("fresh-tok".to_string()) })
    }
}

/// A transport that hands back one small chunk and then never yields
/// again: the worker parks until it is cancelled (the 30 s idle timeout is
/// the only other exit, and every caller cancels first).
struct OneChunkThenStall {
    first: Bytes,
    total: u64,
}

impl FileTransport for OneChunkThenStall {
    fn fetch<'a>(
        &'a self,
        _req: &'a FetchRequest,
    ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
        let first = self.first.clone();
        let total = self.total;
        let stream: BoxByteStream =
            Box::pin(stream::iter([Ok(first)]).chain(stream::pending()));
        Box::pin(async move {
            Ok(FetchedFile {
                status: 200,
                total: Some(total),
                etag: Some("\"etag-1\"".to_string()),
                last_modified: None,
                content_range_start: None,
                rate_limited: false,
                retry_after_secs: None,
                error_detail: None,
                stream: Some(stream),
            })
        })
    }
}

/// Wraps any transport and logs every FetchRequest it was handed, so the
/// download engines' header propagation can be asserted without network.
struct RecordingTransport<T: FileTransport> {
    inner: Arc<T>,
    seen: Mutex<Vec<FetchRequest>>,
}

impl<T: FileTransport> RecordingTransport<T> {
    fn new(inner: Arc<T>) -> Self {
        Self {
            inner,
            seen: Mutex::new(Vec::new()),
        }
    }

    fn resource_key_headers(&self) -> Vec<Option<String>> {
        self.seen
            .lock()
            .expect("recording lock")
            .iter()
            .map(|req| req.resource_key_header.clone())
            .collect()
    }
}

impl<T: FileTransport> FileTransport for RecordingTransport<T> {
    fn fetch<'a>(
        &'a self,
        req: &'a FetchRequest,
    ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
        self.seen
            .lock()
            .expect("recording lock")
            .push(req.clone());
        self.inner.fetch(req)
    }
}

// --- segmented engine (stub transports, no network) ---------------------

/// Exactly [`MIN_PARALLEL_TOTAL`], so these tests exercise the production
/// threshold and segment constants instead of shrinking them.
const SEGMENTED_TOTAL: usize = MIN_PARALLEL_TOTAL as usize;
/// Chunk size the segmented stubs deliver: 1 MiB gives a 32 MiB body 32
/// chunks, so a cut/stall lands mid-segment with real bytes on disk.
const SEGMENT_CHUNK: usize = 1024 * 1024;

fn pattern_body(len: usize) -> Arc<Vec<u8>> {
    Arc::new((0..len).map(|i| (i % 251) as u8).collect())
}

/// How a stub answers the *first* request for one start offset.
#[derive(Clone, Copy)]
enum SegmentReply {
    /// Serve `body[start..]` like a correct Drive range response.
    Full,
    /// Serve `n` chunks, then fail with a network error.
    CutAfter(usize),
    /// Serve `n` chunks, then never produce another item.
    StallAfter(usize),
    /// Answer 200 with the whole body, ignoring `Range`.
    WholeBody200,
    /// Refuse the range outright: 403 with no body, not a rate limit.
    Forbidden,
}

#[derive(Clone, Copy)]
enum BodyPlan {
    Full,
    CutAfter(usize),
    StallAfter(usize),
}

/// Lazily chunks `body[from..]`: only one chunk is in memory per request,
/// so a 32 MiB fixture costs 1 MiB per in-flight request, not a full copy.
fn ranged_stream(body: Arc<Vec<u8>>, from: usize, plan: BodyPlan) -> BoxByteStream {
    Box::pin(stream::unfold(
        (from, 0usize),
        move |(pos, delivered)| {
            let body = Arc::clone(&body);
            async move {
                match plan {
                    BodyPlan::CutAfter(limit) if delivered >= limit => Some((
                        Err(FileDownloadError::Network {
                            detail: "stub stream cut".to_string(),
                        }),
                        (pos, delivered + 1),
                    )),
                    BodyPlan::StallAfter(limit) if delivered >= limit => {
                        std::future::pending::<()>().await;
                        None
                    }
                    _ => {
                        if pos >= body.len() {
                            return None;
                        }
                        let end = (pos + SEGMENT_CHUNK).min(body.len());
                        let bytes = Bytes::copy_from_slice(&body[pos..end]);
                        Some((Ok(bytes), (end, delivered + 1)))
                    }
                }
            }
        },
    ))
}

/// A transport that answers byte ranges the way Drive does, with a per-
/// start behaviour for the failure scenarios, and records every start and
/// `If-Range` it was asked for (that log is the assertion surface of these
/// tests).
struct SegmentStub {
    body: Arc<Vec<u8>>,
    replies: Mutex<HashMap<u64, SegmentReply>>,
    seen: Mutex<Vec<Option<u64>>>,
    seen_if_range: Mutex<Vec<Option<String>>>,
}

impl SegmentStub {
    fn new(body: Arc<Vec<u8>>) -> Self {
        Self {
            body,
            replies: Mutex::new(HashMap::new()),
            seen: Mutex::new(Vec::new()),
            seen_if_range: Mutex::new(Vec::new()),
        }
    }

    fn reply(mut self, start: u64, reply: SegmentReply) -> Self {
        self.replies
            .get_mut()
            .expect("the reply map is not poisoned")
            .insert(start, reply);
        self
    }

    fn starts(&self) -> Vec<Option<u64>> {
        let mut starts = self.seen.lock().expect("the range log is not poisoned").clone();
        starts.sort();
        starts
    }

    fn if_ranges(&self) -> Vec<Option<String>> {
        self.seen_if_range
            .lock()
            .expect("the validator log is not poisoned")
            .clone()
    }
}

impl FileTransport for SegmentStub {
    fn fetch<'a>(
        &'a self,
        req: &'a FetchRequest,
    ) -> BoxFuture<'a, Result<FetchedFile, FileDownloadError>> {
        let start = req.range_start;
        self.seen
            .lock()
            .expect("the range log is not poisoned")
            .push(start);
        self.seen_if_range
            .lock()
            .expect("the validator log is not poisoned")
            .push(req.if_range.clone());
        let reply = match start {
            Some(offset) => self
                .replies
                .lock()
                .expect("the reply map is not poisoned")
                .remove(&offset)
                .unwrap_or(SegmentReply::Full),
            None => SegmentReply::Full,
        };
        let body = Arc::clone(&self.body);
        let total = body.len() as u64;
        Box::pin(async move {
            let (status, content_range_start, stream) = match reply {
                SegmentReply::WholeBody200 => {
                    (200, None, Some(ranged_stream(body, 0, BodyPlan::Full)))
                }
                // A refused range: no body, so no stream and no total.
                SegmentReply::Forbidden => (403, None, None),
                other => {
                    let from = start.unwrap_or(0) as usize;
                    let plan = match other {
                        SegmentReply::CutAfter(n) => BodyPlan::CutAfter(n),
                        SegmentReply::StallAfter(n) => BodyPlan::StallAfter(n),
                        _ => BodyPlan::Full,
                    };
                    let status = if start.is_some() { 206 } else { 200 };
                    (status, start, Some(ranged_stream(body, from, plan)))
                }
            };
            let has_stream = stream.is_some();
            Ok(FetchedFile {
                status,
                total: if has_stream { Some(total) } else { None },
                etag: if has_stream {
                    Some("\"etag-1\"".to_string())
                } else {
                    None
                },
                last_modified: None,
                content_range_start,
                rate_limited: false,
                retry_after_secs: None,
                error_detail: None,
                stream,
            })
        })
    }
}
