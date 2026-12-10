//! P3 read-ahead: the engine must read chunk N+1 while chunk N is on the wire.
//!
//! Every test here drives the real engine (`upload_with_source`) against a
//! source that records its own timeline, because "the code looks like it
//! prefetches" is not evidence. Three properties can rot silently:
//!
//! * overlap — a read armed only after the `put` returns is the old sequential
//!   pipeline with extra bookkeeping, and it must fail a test, not a benchmark;
//! * staleness — a `308` that asks for an offset *behind* the buffer already
//!   being read would corrupt the file byte for byte with no error at all;
//! * cancellation — an abandoned read must be aborted, not left on the disk.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::future::BoxFuture;

use super::*;
use crate::file_upload::engine::upload_with_source;
use crate::file_upload::reader::{ChunkPrefetch, ChunkReader, ChunkSource};
use crate::file_upload::{UploadControl, MIN_CHUNK_SIZE};

// ---------------------------------------------------------------------------
// A chunk source that records its own timeline
// ---------------------------------------------------------------------------

/// One read the engine asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ReadRecord {
    offset: u64,
    len: u64,
    /// `false` means the task was aborted before it produced bytes.
    completed: bool,
}

/// Owns the bytes of one chunk and counts itself while alive, so a test can
/// prove the engine never holds more than two buffers.
struct Tracked {
    bytes: Vec<u8>,
    state: Arc<SourceState>,
}

impl AsRef<[u8]> for Tracked {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

impl Drop for Tracked {
    fn drop(&mut self) {
        self.state.buffers.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Marks one read task as running; dropping it before `done` is exactly
/// "aborted".
///
/// Constructed *before* `tokio::spawn` and moved into the future, so it is part
/// of the task from the moment it exists: a task aborted before its first poll
/// still drops this guard (a guard created inside the body would never run, and
/// the test would claim a leak that did not happen).
struct ReadTask {
    state: Arc<SourceState>,
    index: usize,
    done: bool,
}

impl ReadTask {
    fn new(state: Arc<SourceState>, index: usize) -> Self {
        state.live.fetch_add(1, Ordering::SeqCst);
        Self {
            state,
            index,
            done: false,
        }
    }
}

impl Drop for ReadTask {
    fn drop(&mut self) {
        self.state.live.fetch_sub(1, Ordering::SeqCst);
        if !self.done {
            self.state.aborted.fetch_add(1, Ordering::SeqCst);
        }
    }
}

struct SourceState {
    /// The bytes of the "file".
    data: Vec<u8>,
    /// How long one read of the chunk at this offset takes.
    delay: Box<dyn Fn(u64) -> Duration + Send + Sync>,
    reads: Mutex<Vec<ReadRecord>>,
    /// Reads the engine asked for (the task exists), including finished ones.
    requested: AtomicUsize,
    /// Reads whose task body actually started running. The overlap probe uses
    /// this, not `requested`: a task that was merely created proves nothing.
    running: AtomicUsize,
    completed: AtomicUsize,
    aborted: AtomicUsize,
    live: AtomicUsize,
    buffers: AtomicUsize,
    max_buffers: AtomicUsize,
    notify: tokio::sync::Notify,
}

/// Handle to the fake source (cloneable: a spawned task needs `'static`).
#[derive(Clone)]
struct FakeSource {
    state: Arc<SourceState>,
}

impl FakeSource {
    fn new(size: u64) -> Self {
        Self::with_delay(size, |_| Duration::ZERO)
    }

    fn with_delay<F>(size: u64, delay: F) -> Self
    where
        F: Fn(u64) -> Duration + Send + Sync + 'static,
    {
        Self {
            state: Arc::new(SourceState {
                data: pattern(size as usize),
                delay: Box::new(delay),
                reads: Mutex::new(Vec::new()),
                requested: AtomicUsize::new(0),
                running: AtomicUsize::new(0),
                completed: AtomicUsize::new(0),
                aborted: AtomicUsize::new(0),
                live: AtomicUsize::new(0),
                buffers: AtomicUsize::new(0),
                max_buffers: AtomicUsize::new(0),
                notify: tokio::sync::Notify::new(),
            }),
        }
    }

    fn reads(&self) -> Vec<ReadRecord> {
        self.state.reads.lock().unwrap().clone()
    }

    fn offsets(&self) -> Vec<u64> {
        self.reads().iter().map(|read| read.offset).collect()
    }

    fn aborted(&self) -> usize {
        self.state.aborted.load(Ordering::SeqCst)
    }

    fn completed(&self) -> usize {
        self.state.completed.load(Ordering::SeqCst)
    }

    fn live(&self) -> usize {
        self.state.live.load(Ordering::SeqCst)
    }

    fn max_buffers(&self) -> usize {
        self.state.max_buffers.load(Ordering::SeqCst)
    }

    /// Wait (bounded) until `n` read tasks have actually started running. A
    /// `false` answer is the "this chunk was read only after the put returned"
    /// evidence.
    async fn wait_until_running(&self, n: usize) -> bool {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if self.state.running.load(Ordering::SeqCst) >= n {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            let _ = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                self.state.notify.notified(),
            )
            .await;
        }
    }

    /// Wait (bounded) until no read task is alive any more.
    async fn wait_until_idle(&self) {
        let deadline = Instant::now() + Duration::from_secs(2);
        while self.live() != 0 && Instant::now() < deadline {
            tokio::task::yield_now().await;
        }
    }
}

impl ChunkSource for FakeSource {
    fn prefetch_at(&self, offset: u64, len: u64) -> Result<ChunkPrefetch, UploadError> {
        let state = Arc::clone(&self.state);
        let index = {
            let mut reads = state.reads.lock().unwrap();
            reads.push(ReadRecord {
                offset,
                len,
                completed: false,
            });
            reads.len() - 1
        };
        state.requested.fetch_add(1, Ordering::SeqCst);
        state.notify.notify_waiters();

        // A read past the end is an engine bug, and it has to surface as a
        // failed read instead of a panic inside a detached task.
        let start = usize::try_from(offset).unwrap_or(usize::MAX);
        let end = usize::try_from(offset.saturating_add(len)).unwrap_or(usize::MAX);
        if start >= end || end > state.data.len() {
            let detail = format!(
                "the test source was asked for {offset}+{len} of {} bytes",
                state.data.len()
            );
            return Ok(ChunkPrefetch::spawned(
                tokio::spawn(async move { Err(UploadError::Io { detail }) }),
                offset,
                len,
            ));
        }

        let delay = (state.delay)(offset);
        let task = ReadTask::new(Arc::clone(&state), index);
        let handle = tokio::spawn(async move {
            let mut task = task;
            state.running.fetch_add(1, Ordering::SeqCst);
            state.notify.notify_waiters();

            let bytes = state.data[start..end].to_vec();
            tokio::time::sleep(delay).await;

            let live = state.buffers.fetch_add(1, Ordering::SeqCst) + 1;
            state.max_buffers.fetch_max(live, Ordering::SeqCst);
            let buffer = Bytes::from_owner(Tracked {
                bytes,
                state: Arc::clone(&state),
            });

            state.reads.lock().unwrap()[task.index].completed = true;
            state.completed.fetch_add(1, Ordering::SeqCst);
            task.done = true;
            Ok(buffer)
        });
        Ok(ChunkPrefetch::spawned(handle, offset, len))
    }
}

// ---------------------------------------------------------------------------
// A transport that can hold a put open while the next read is armed
// ---------------------------------------------------------------------------

struct RecordingTransport {
    total: u64,
    source: FakeSource,
    /// How long one `put_chunk` takes (stands in for the network).
    put_duration: Duration,
    /// On the first put, require a second read to be *running* while this
    /// chunk is unanswered, and record a violation when it is not.
    probe_overlap: bool,
    received: Mutex<Vec<u8>>,
    puts: Mutex<Vec<(u64, u64, usize)>>,
    violation: Mutex<Option<String>>,
    /// Runs when the first chunk is already on the wire, so a test can cancel
    /// at exactly that moment.
    on_first_put: Option<Box<dyn Fn() + Send + Sync>>,
    /// `Some(n)` stands in for a session that already holds the first `n` bytes
    /// and reports exactly that on a status query (a resumed upload).
    resume_at: Option<u64>,
    /// The offset and first byte of the first chunk that reached the "server":
    /// proof that a resumed upload started at the right byte of the file.
    first_sent_byte: Mutex<Option<(u64, u8)>>,
}

impl RecordingTransport {
    fn new(total: u64, source: FakeSource) -> Self {
        Self {
            total,
            source,
            put_duration: Duration::ZERO,
            probe_overlap: false,
            received: Mutex::new(Vec::new()),
            puts: Mutex::new(Vec::new()),
            violation: Mutex::new(None),
            on_first_put: None,
            resume_at: None,
            first_sent_byte: Mutex::new(None),
        }
    }

    /// Pretend the session already holds the first `bytes` bytes.
    fn with_held(mut self, bytes: u64) -> Self {
        self.received = Mutex::new(pattern(bytes as usize));
        self.resume_at = Some(bytes);
        self
    }

    fn first_sent_byte(&self) -> Option<(u64, u8)> {
        *self.first_sent_byte.lock().unwrap()
    }

    fn with_put_duration(mut self, duration: Duration) -> Self {
        self.put_duration = duration;
        self
    }

    fn with_overlap_probe(mut self) -> Self {
        self.probe_overlap = true;
        self
    }

    fn with_on_first_put(mut self, hook: Box<dyn Fn() + Send + Sync>) -> Self {
        self.on_first_put = Some(hook);
        self
    }

    fn received(&self) -> Vec<u8> {
        self.received.lock().unwrap().clone()
    }

    fn put_calls(&self) -> Vec<(u64, u64, usize)> {
        self.puts.lock().unwrap().clone()
    }

    fn violation(&self) -> Option<String> {
        self.violation.lock().unwrap().clone()
    }

    fn fail(&self, detail: String) {
        let mut violation = self.violation.lock().unwrap();
        if violation.is_none() {
            *violation = Some(detail);
        }
    }
}

impl UploadTransport for RecordingTransport {
    fn initiate<'a>(
        &'a self,
        _req: &'a UploadRequest,
    ) -> BoxFuture<'a, Result<InitiateOutcome, UploadError>> {
        Box::pin(async move {
            Ok(InitiateOutcome::Started {
                session_uri: "https://upload.example/session-1".to_string(),
            })
        })
    }

    fn put_chunk<'a>(
        &'a self,
        _session_uri: &'a str,
        range: ByteRange,
        data: Bytes,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>> {
        let index = {
            let mut puts = self.puts.lock().unwrap();
            puts.push((range.start, range.end, data.len()));
            puts.len() - 1
        };
        Box::pin(async move {
            if index == 0 {
                if let Some(hook) = &self.on_first_put {
                    hook();
                }
                if self.probe_overlap && !self.source.wait_until_running(2).await {
                    self.fail(format!(
                        "chunk {} was on the wire but chunk {} was not being read yet",
                        range.start,
                        range.end + 1
                    ));
                }
            }
            if !self.put_duration.is_zero() {
                tokio::time::sleep(self.put_duration).await;
            }

            if let Some(byte) = data.first() {
                let mut first = self.first_sent_byte.lock().unwrap();
                if first.is_none() {
                    *first = Some((range.start, *byte));
                }
            }

            let mut received = self.received.lock().unwrap();
            if range.start != received.len() as u64 {
                let detail = format!(
                    "chunk starts at {} but the server holds {}",
                    range.start,
                    received.len()
                );
                drop(received);
                self.fail(detail);
                return Ok(ChunkOutcome::Incomplete { next_offset: 0 });
            }
            received.extend_from_slice(&data);
            let held = received.len() as u64;
            drop(received);
            if held >= self.total {
                Ok(ChunkOutcome::Complete {
                    file: UploadResult {
                        file_id: "drive-file-1".to_string(),
                        name: "song.mp3".to_string(),
                        size: self.total,
                        md5_checksum: None,
                    },
                })
            } else {
                Ok(ChunkOutcome::Incomplete { next_offset: held })
            }
        })
    }

    fn query_status<'a>(
        &'a self,
        _session_uri: &'a str,
        total: u64,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>> {
        let total = if total == 0 { self.total } else { total };
        // A resumed session answers with the offset it really holds; everything
        // else (the pre-P5a path) is finished as far as this fake is concerned.
        let answer = match self.resume_at {
            Some(held) if held < total => ChunkOutcome::Incomplete { next_offset: held },
            _ => ChunkOutcome::Complete {
                file: UploadResult {
                    file_id: "drive-file-1".to_string(),
                    name: "song.mp3".to_string(),
                    size: total,
                    md5_checksum: None,
                },
            },
        };
        Box::pin(async move { Ok(answer) })
    }
}

/// A request for a size-only fake upload: the path is never opened because
/// `upload_with_source` is handed the source directly.
fn fake_request(size: u64) -> UploadRequest {
    let mut req = request(std::path::Path::new("fake-source"), size);
    req.chunk_size = MIN_CHUNK_SIZE;
    req
}

// ---------------------------------------------------------------------------
// 1. Overlap: the next read runs before the current put returns
// ---------------------------------------------------------------------------

#[tokio::test]
async fn the_next_chunk_is_read_while_the_current_one_is_on_the_wire() {
    let size = 4 * MIN_CHUNK_SIZE;
    let source = FakeSource::with_delay(size, |_| Duration::from_millis(20));
    let transport = RecordingTransport::new(size, source.clone())
        .with_put_duration(Duration::from_millis(40))
        .with_overlap_probe();
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let req = fake_request(size);

    upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("the read-ahead upload must finish");

    // The probe is the assertion: it only passes when the task reading chunk 1
    // was actually *running* while chunk 0 had not been answered. A sequential
    // engine never reaches that state and records a violation instead.
    assert_eq!(
        transport.violation(),
        None,
        "{}",
        transport.violation().unwrap_or_default()
    );
    assert_eq!(
        source.offsets(),
        vec![0, MIN_CHUNK_SIZE, 2 * MIN_CHUNK_SIZE, 3 * MIN_CHUNK_SIZE],
        "each chunk must be read exactly once, in order"
    );
    assert_eq!(transport.put_calls().len(), 4, "one put per chunk");
    assert_eq!(source.completed(), 4);
    assert_eq!(transport.received(), pattern(size as usize));
}

// ---------------------------------------------------------------------------
// 1b. Read-ahead and resume together: the first read is the server's offset
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_resumed_upload_reads_ahead_from_the_server_offset() {
    // Resuming must not degrade into "read from 0 and throw it away": the first
    // read is the byte the session asked for, and the read-ahead still runs
    // while that chunk is on the wire.
    let size = 4 * MIN_CHUNK_SIZE;
    let held = 100_000u64;
    let source = FakeSource::with_delay(size, |_| Duration::from_millis(20));
    let transport = RecordingTransport::new(size, source.clone())
        .with_held(held)
        .with_put_duration(Duration::from_millis(40))
        .with_overlap_probe();
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let mut req = fake_request(size);
    req.resume_session_uri = Some("https://upload.example/session-resumed".to_string());

    upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a resumed read-ahead upload must finish");

    let read_offsets = source.offsets();
    assert_eq!(
        read_offsets[0], held,
        "the first read must be the offset the session reported, not 0: {read_offsets:?}"
    );
    assert!(
        read_offsets.iter().all(|offset| *offset >= held),
        "the bytes the session already holds must never be read again: {read_offsets:?}"
    );
    let (offset, byte) = transport
        .first_sent_byte()
        .expect("a resumed upload must send the missing chunks");
    assert_eq!(offset, held, "the first chunk starts at the server offset");
    assert_eq!(
        byte,
        pattern(size as usize)[held as usize],
        "the first byte on the wire must be byte {held} of the source file"
    );
    // The probe already asserted that the next read was running while this
    // chunk was unanswered; a violation here is the sequential pipeline.
    assert_eq!(
        transport.violation(),
        None,
        "{}",
        transport.violation().unwrap_or_default()
    );
    assert_eq!(transport.put_calls()[0].0, held);
    assert_eq!(
        transport.received(),
        pattern(size as usize),
        "the assembled file must be byte-identical to the source"
    );
}

// ---------------------------------------------------------------------------
// 2. A 308 that asks for an earlier offset must throw the buffer away
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_308_that_moves_the_offset_backwards_aborts_the_read_ahead() {
    // The regression this test exists for: the server keeps only 100_000 of
    // the first chunk. The engine had already armed the read for 256 KiB;
    // sending that buffer for byte 100_000 would write the wrong 256 KiB and
    // still look like a success.
    let size = 700 * 1_024u64;
    let dir = temp_dir("prefetch-short-308");
    let path = fixture(&dir, "song.mp3", size);
    let source = FakeSource::with_delay(size, |_| Duration::from_millis(100));
    let transport = FakeTransport::new(size).with_script(vec![Step::AcceptPartial(100_000)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;

    upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a partially accepted chunk must be resumed, not failed");

    let reads = source.reads();
    let stale: Vec<&ReadRecord> = reads
        .iter()
        .filter(|read| read.offset == MIN_CHUNK_SIZE)
        .collect();
    assert_eq!(
        stale.len(),
        1,
        "the read for 256 KiB happened once: {reads:?}"
    );
    assert!(
        !stale[0].completed,
        "the buffer for the abandoned offset must be aborted, not awaited: {reads:?}"
    );
    assert_eq!(
        source.aborted(),
        1,
        "exactly the stale read is aborted: {reads:?}"
    );
    assert_eq!(
        reads.iter().map(|r| r.offset).collect::<Vec<_>>(),
        vec![
            0,
            MIN_CHUNK_SIZE,
            100_000,
            100_000 + MIN_CHUNK_SIZE,
            100_000 + 2 * MIN_CHUNK_SIZE
        ],
        "after the 308 every read starts at the server's offset"
    );
    assert_eq!(
        transport.violation(),
        None,
        "{}",
        transport.violation().unwrap_or_default()
    );
    assert_eq!(
        transport.received_bytes(),
        pattern(size as usize),
        "the assembled file must be byte-identical to the source"
    );
    source.wait_until_idle().await;
    assert_eq!(
        source.live(),
        0,
        "the aborted read must not outlive the upload"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 3. Cancel mid-prefetch: abort, do not wait for the disk
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cancel_aborts_the_read_ahead_instead_of_waiting_for_it() {
    let size = 5 * MIN_CHUNK_SIZE;
    // Every chunk after the first takes 5 s, so waiting for one is unmissable.
    let source = FakeSource::with_delay(size, |offset| {
        if offset == 0 {
            Duration::ZERO
        } else {
            Duration::from_secs(5)
        }
    });
    let control = Arc::new(UploadControl::new());
    let canceller = Arc::clone(&control);
    let transport =
        RecordingTransport::new(size, source.clone()).with_on_first_put(Box::new(move || {
            canceller.cancelled.store(true, Ordering::SeqCst)
        }));
    let (_seen, mut record) = recorder();
    let req = fake_request(size);

    let started = Instant::now();
    let error = upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("a cancelled upload must not report success");
    let waited = started.elapsed();

    assert!(matches!(error, UploadError::Cancelled), "{error:?}");
    assert!(
        waited < Duration::from_secs(2),
        "cancel must not wait for the 5 s read, waited {waited:?}"
    );
    assert_eq!(
        source.completed(),
        1,
        "only the chunk already on the wire finished: {:?}",
        source.reads()
    );
    // The abort has to actually reach the runtime, not just be requested.
    source.wait_until_idle().await;
    assert_eq!(
        source.aborted(),
        1,
        "the read armed for the next chunk must be aborted: {:?}",
        source.reads()
    );
    assert_eq!(
        source.live(),
        0,
        "no read task may outlive a cancelled upload"
    );
    assert_eq!(
        transport.received(),
        pattern(MIN_CHUNK_SIZE as usize),
        "only the first chunk reached the server"
    );
}

// ---------------------------------------------------------------------------
// 4/5. No read past the end
// ---------------------------------------------------------------------------

#[tokio::test]
async fn the_last_chunk_arms_no_read_past_the_end() {
    let size = 2 * MIN_CHUNK_SIZE;
    let source = FakeSource::new(size);
    let transport = RecordingTransport::new(size, source.clone());
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let req = fake_request(size);

    let result = upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a two-chunk upload must finish");

    assert_eq!(result.size, size);
    assert_eq!(
        source.offsets(),
        vec![0, MIN_CHUNK_SIZE],
        "a third read for a two-chunk file is a wasted read past EOF"
    );
    assert_eq!(transport.violation(), None);
    assert_eq!(transport.received(), pattern(size as usize));
}

#[tokio::test]
async fn a_single_chunk_file_arms_exactly_one_read() {
    let size = 1_024;
    let source = FakeSource::new(size);
    let transport = RecordingTransport::new(size, source.clone());
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let req = fake_request(size);

    upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a one-chunk upload must finish");

    assert_eq!(
        source.offsets(),
        vec![0],
        "there is no chunk after the last one to read ahead"
    );
    assert_eq!(source.aborted(), 0);
    source.wait_until_idle().await;
    assert_eq!(source.live(), 0);
    assert_eq!(transport.received(), pattern(size as usize));
}

// ---------------------------------------------------------------------------
// 6. RAM: never more than two buffers
// ---------------------------------------------------------------------------

#[tokio::test]
async fn at_most_two_chunk_buffers_are_alive_at_any_moment() {
    let size = 5 * MIN_CHUNK_SIZE;
    let source = FakeSource::with_delay(size, |_| Duration::from_millis(2));
    let transport =
        RecordingTransport::new(size, source.clone()).with_put_duration(Duration::from_millis(15));
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let req = fake_request(size);

    upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("the upload must finish");

    assert!(
        source.max_buffers() >= 2,
        "the test never observed the overlap window, so the bound proves nothing"
    );
    assert!(
        source.max_buffers() <= 2,
        "read-ahead must never hold more than two buffers, saw {}",
        source.max_buffers()
    );
    assert_eq!(transport.received(), pattern(size as usize));
}

// ---------------------------------------------------------------------------
// The real reader hands out the right bytes through the same handle type
// ---------------------------------------------------------------------------

#[tokio::test]
async fn the_real_reader_prefetches_the_exact_bytes() {
    let dir = temp_dir("prefetch-real-reader");
    let size = 3 * MIN_CHUNK_SIZE;
    let path = fixture(&dir, "song.mp3", size);
    let reader = ChunkReader::open(&path).await.expect("fixture opens");
    assert_eq!(reader.len().await.expect("size"), size);
    assert!(!reader
        .prefetch_at(0, MIN_CHUNK_SIZE)
        .expect("arm the first read")
        .is_for(MIN_CHUNK_SIZE, MIN_CHUNK_SIZE));

    let first = reader
        .prefetch_at(0, MIN_CHUNK_SIZE)
        .expect("arm the first read")
        .take()
        .await
        .expect("the first chunk must arrive");
    assert_eq!(first.as_ref(), pattern(MIN_CHUNK_SIZE as usize).as_slice());

    let tail_offset = size - 1_000;
    let tail = reader
        .prefetch_at(tail_offset, 1_000)
        .expect("arm a tail read")
        .take()
        .await
        .expect("the tail must arrive");
    assert_eq!(
        tail.as_ref(),
        &pattern(size as usize)[tail_offset as usize..]
    );

    // Dropping an armed read aborts it instead of leaving it on the disk.
    let abandoned = reader
        .prefetch_at(MIN_CHUNK_SIZE, MIN_CHUNK_SIZE)
        .expect("arm");
    drop(abandoned);
    let _ = std::fs::remove_dir_all(&dir);
}
