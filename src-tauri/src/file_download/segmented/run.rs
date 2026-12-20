use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use tokio::sync::Notify;

use super::super::resume::{
    merge_ranges, write_sidecar_v2, ByteRange, PartSidecarV2, PART_SIDECAR_VERSION_V2,
};
use super::super::transport::{FetchedFile, ProgressThrottle};
use super::super::types::{FileDownloadError, FileDownloadProgress};

/// The progress callback shared by all workers of one segmented run.
///
/// It is a `FnMut`, so it cannot be cloned into the futures and every worker
/// needs a mutable borrow. A `std::sync::Mutex` around the `&mut` makes that
/// sound; [`emit_progress`] takes the guard, calls it, and drops it in one
/// synchronous step, so a slow channel can never stall another worker's
/// network loop (and no guard is ever held across an `await`).
pub(super) type ProgressFn<'a> = dyn FnMut(FileDownloadProgress) + Send + 'a;

pub(super) fn emit_progress(sink: &Mutex<&mut ProgressFn<'_>>, progress: FileDownloadProgress) {
    let mut guard = sink.lock().unwrap_or_else(|e| e.into_inner());
    let callback: &mut ProgressFn<'_> = &mut **guard;
    callback(progress);
}

/// Unthrottled report (the initial event and the paused/resumed edges), with
/// the shared running total so the number never goes backwards.
pub(super) fn emit_downloading_progress(run: &SegmentRun<'_>, sink: &Mutex<&mut ProgressFn<'_>>, paused: bool) {
    let downloaded = run.downloaded.load(Ordering::SeqCst);
    let total = Some(run.total);
    emit_progress(
        sink,
        FileDownloadProgress::Downloading {
            download_id: run.download_id.to_string(),
            downloaded,
            total,
            percent: ProgressThrottle::percent_of(downloaded, total).map(|p| p as u8),
            speed_bytes_per_sec: None,
            paused,
        },
    );
}

/// Throttled report for a worker's chunk. The throttle is locked just long
/// enough to decide, then the event is sent with the lock released.
pub(super) fn emit_segment_progress(run: &SegmentRun<'_>, sink: &Mutex<&mut ProgressFn<'_>>) {
    let downloaded = run.downloaded.load(Ordering::SeqCst);
    let emitted = {
        let mut throttle = run.throttle.lock().unwrap_or_else(|e| e.into_inner());
        throttle.should_emit(run.download_id, downloaded, Some(run.total), false)
    };
    if let Some(progress) = emitted {
        emit_progress(sink, progress);
    }
}

/// Everything the workers of one segmented run share.
///
/// Every field is atomic or behind a `std::sync::Mutex` whose critical
/// sections are field reads and small vector merges — never an I/O wait — so
/// eight workers do not serialise on each other.
pub(super) struct SegmentRun<'a> {
    pub(super) part: &'a Path,
    pub(super) sidecar_path: &'a Path,
    pub(super) download_id: &'a str,
    pub(super) file_id: &'a str,
    pub(super) total: u64,
    /// The validator this run knows about. Interior-mutable because it is
    /// learned from the response: a fresh run starts with `None` (nothing was
    /// resumed), and the first accepted 206 fills it in so the sidecar records
    /// it and the next run can send `If-Range`. Guards are only held for a
    /// clone, never across an `await`.
    pub(super) etag: Mutex<Option<String>>,
    pub(super) last_modified: Mutex<Option<String>>,
    /// Flushed, trustworthy intervals; merged on every insert.
    pub(super) ranges: Mutex<Vec<ByteRange>>,
    /// Serialises the sidecar *file* write against the snapshot it records.
    ///
    /// Up to [`MAX_SEGMENT_CONNECTIONS`] workers persist from the same wave, and
    /// two concurrent writes of the same path are not independent: they can tear
    /// the JSON (a later run then rejects the sidecar and deletes a perfectly
    /// good part), and the loser of a race can land an *older* snapshot after a
    /// newer one, silently regressing the checkpoint. Holding this lock across
    /// "merge, snapshot, write" makes the file always match one complete,
    /// monotonically newer state.
    ///
    /// This is ordering between concurrent writers, not crash atomicity: a
    /// process kill in the middle of `std::fs::write` can still tear the file,
    /// which is the pre-existing trade-off of the v1 checkpoint too.
    ///
    /// Lock order (the only one used): `sidecar_lock` then `ranges`. `snapshot()`
    /// takes only `ranges`, so it can never be part of a cycle.
    pub(super) sidecar_lock: Mutex<()>,
    /// Bytes this run knows are on disk: the trusted bytes it started with plus
    /// every byte a worker wrote. Only ever grows, so progress never regresses.
    pub(super) downloaded: AtomicU64,
    pub(super) throttle: Mutex<ProgressThrottle>,
    /// Set between the single `paused: true` event and the single
    /// `paused: false` event that follows it.
    pub(super) paused_reported: AtomicBool,
    /// Set by the first worker to hit a run-fatal condition (a fatal error, a
    /// validator change, a server that ignored `Range`). Peers stop at their
    /// next chunk boundary instead of finishing a doomed download.
    pub(super) aborted: AtomicBool,
    pub(super) abort_notify: Notify,
    pub(super) token: Mutex<String>,
    /// Pre-built resource-key header value, identical for every segment/retry.
    pub(super) resource_key_header: Option<String>,
    /// The single 401 refresh this run allows, shared by all workers.
    pub(super) token_refreshed: AtomicBool,
    /// Serialises the refresh itself so eight 401s mint exactly one token.
    pub(super) refresh_lock: tokio::sync::Mutex<()>,
}

impl SegmentRun<'_> {
    /// Records `[start, end)` as flushed and rewrites the v2 sidecar.
    ///
    /// Best-effort by design, like every other sidecar write in this module: a
    /// missing record costs a re-fetch, never correctness. The sidecar lock is
    /// taken *before* the merge so the interval and the snapshot that reaches
    /// the file are one atomic step, and no second worker can interleave its
    /// own write between them. Neither guard spans an `await`.
    pub(super) fn persist(&self, start: u64, end: u64) {
        let _writing = self
            .sidecar_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let ranges = {
            let mut ranges = self.ranges.lock().unwrap_or_else(|e| e.into_inner());
            if end > start {
                ranges.push(ByteRange { start, end });
                *ranges = merge_ranges(std::mem::take(&mut *ranges));
            }
            ranges.clone()
        };
        self.write_sidecar_locked(&ranges);
    }

    /// Rewrites the sidecar from the current ranges and validators.
    ///
    /// Used by `record_validator` (the validator was just filled in) and for
    /// the record written before the first request. Takes the sidecar lock
    /// itself, so callers must not hold it.
    pub(super) fn write_sidecar(&self) {
        let _writing = self
            .sidecar_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let ranges = self
            .ranges
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        self.write_sidecar_locked(&ranges);
    }

    /// The file write itself; the caller must hold [`Self::sidecar_lock`].
    ///
    /// Deliberately private and lock-free with respect to the sidecar lock: a
    /// `write_sidecar` that re-locked the same mutex would deadlock (a std
    /// mutex is not reentrant).
    fn write_sidecar_locked(&self, ranges: &[ByteRange]) {
        let etag = self.etag.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let last_modified = self
            .last_modified
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        write_sidecar_v2(
            self.sidecar_path,
            &PartSidecarV2 {
                version: PART_SIDECAR_VERSION_V2,
                file_id: self.file_id.to_string(),
                total: self.total,
                etag,
                last_modified,
                ranges: ranges.to_vec(),
            },
        );
    }

    /// The validator to send as `If-Range` and to compare against the server's:
    /// ETag first, Last-Modified otherwise — one validator, never both.
    pub(super) fn validator_snapshot(&self) -> Option<String> {
        let etag = self.etag.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if etag.is_some() {
            return etag;
        }
        self.last_modified
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Stores the validators the server reported, on first sight only.
    ///
    /// Returns `true` when a previously empty slot was filled: the caller then
    /// writes the sidecar immediately, so a kill one chunk later still has the
    /// validator instead of leaving a whole checkpoint window recorded as
    /// `null` (which would silently disable change detection on resume).
    pub(super) fn record_validator(&self, etag: Option<&str>, last_modified: Option<&str>) -> bool {
        let mut recorded = false;
        if let Some(value) = etag {
            let mut slot = self.etag.lock().unwrap_or_else(|e| e.into_inner());
            if slot.is_none() {
                *slot = Some(value.to_string());
                recorded = true;
            }
        }
        if let Some(value) = last_modified {
            let mut slot = self
                .last_modified
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if slot.is_none() {
                *slot = Some(value.to_string());
                recorded = true;
            }
        }
        recorded
    }

    /// `true` when the server's own validator contradicts the recorded one.
    /// The ETag wins when it is known, otherwise Last-Modified is compared; a
    /// response that carries no validator of the relevant kind cannot prove a
    /// change.
    pub(super) fn validator_changed(&self, fetched: &FetchedFile) -> bool {
        let recorded = self.etag.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(recorded) = recorded {
            return matches!(fetched.etag.as_deref(), Some(server) if server != recorded);
        }
        let recorded = self
            .last_modified
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        match (recorded, fetched.last_modified.as_deref()) {
            (Some(recorded), Some(server)) => server != recorded,
            _ => false,
        }
    }

    pub(super) fn snapshot(&self) -> Vec<ByteRange> {
        self.ranges.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub(super) fn abort(&self) {
        self.aborted.store(true, Ordering::SeqCst);
        self.abort_notify.notify_waiters();
    }
}

/// Outcome of one worker's segment.
pub(super) enum SegmentOutcome {
    Complete,
    Cancelled,
    /// A peer stopped the run; this worker's segment is unfinished but the
    /// cause is reported by that peer.
    Aborted,
    /// The server ignored `Range`: the run cannot continue as segments.
    FallbackFullBody,
    /// The recorded validator no longer matches the file on Drive.
    ValidatorChanged { etag: Option<String> },
    Fatal(FileDownloadError),
}

/// A run-fatal error: stop every peer *before* reporting it.
///
/// `run_waves` only sees the outcome once the whole wave is joined, so a
/// worker that merely returns would leave its peers streaming (or sleeping out
/// a 32 s backoff) for a download that is already lost.
pub(super) fn fatal(run: &SegmentRun<'_>, err: FileDownloadError) -> SegmentOutcome {
    run.abort();
    SegmentOutcome::Fatal(err)
}
