use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;

use super::super::control::DownloadControl;
use super::super::finish::map_io_error;
use super::super::resume::Segment;
use super::super::transport::{BoxByteStream, TokenRefresher};
use super::super::types::{FileDownloadError, IDLE_TIMEOUT};
use super::run::{
    emit_downloading_progress, emit_segment_progress, fatal, ProgressFn, SegmentOutcome,
    SegmentRun,
};

/// Outcome of streaming one response body into one segment.
pub(super) enum SegmentBodyOutcome {
    /// The segment's whole range is on disk.
    Complete,
    /// The body failed or ended early: retry this segment from its offset.
    Retry(FileDownloadError),
    /// A run-level stop (cancel, peer abort, disk error).
    Stop(SegmentOutcome),
}

/// Copies one response body into `[cursor, segment.end)` at absolute offsets.
///
/// The wait for the next chunk selects on the run-local abort, the pause/cancel
/// notification and the idle timeout, so a stream that stops producing bytes
/// never pins a worker until the 30 s idle deadline when the user (or a peer
/// that already failed) has asked it to stop.
#[allow(clippy::too_many_arguments)]
pub(super) async fn stream_segment_body(
    mut stream: BoxByteStream,
    file: &mut tokio::fs::File,
    cursor: &mut u64,
    segment: Segment,
    persist_every: u64,
    persisted_at: &mut u64,
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    sink: &Mutex<&mut ProgressFn<'_>>,
) -> SegmentBodyOutcome {
    loop {
        if *cursor >= segment.end {
            return SegmentBodyOutcome::Complete;
        }
        if control.cancelled.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, *cursor);
            return SegmentBodyOutcome::Stop(SegmentOutcome::Cancelled);
        }
        if run.aborted.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, *cursor);
            return SegmentBodyOutcome::Stop(SegmentOutcome::Aborted);
        }
        if control.paused.load(Ordering::SeqCst) {
            // The pause boundary is a chunk boundary: the current chunk is
            // already written (or was never read), so the checkpoint is exact.
            if let Err(err) = file.flush().await {
                return SegmentBodyOutcome::Stop(fatal(
                    run,
                    map_io_error("flush the partial download file", err),
                ));
            }
            run.persist(segment.start, *cursor);
            *persisted_at = *cursor;
            if let Some(outcome) = pause_gate(run, control, sink).await {
                return SegmentBodyOutcome::Stop(outcome);
            }
            continue;
        }

        let next = tokio::select! {
            biased;
            () = run.abort_notify.notified() => continue,
            () = control.notify.notified() => continue,
            next = tokio::time::timeout(IDLE_TIMEOUT, stream.next()) => next,
        };
        let chunk = match next {
            Ok(Some(Ok(bytes))) => bytes,
            Ok(Some(Err(err))) => {
                let _ = file.flush().await;
                run.persist(segment.start, *cursor);
                return SegmentBodyOutcome::Retry(err);
            }
            Ok(None) => {
                // The body ended before the planned end of this segment. That
                // is a truncated response, never a complete segment.
                let _ = file.flush().await;
                run.persist(segment.start, *cursor);
                return SegmentBodyOutcome::Retry(FileDownloadError::Network {
                    detail: "the download stream ended before the requested range arrived"
                        .to_string(),
                });
            }
            Err(_elapsed) => {
                let _ = file.flush().await;
                run.persist(segment.start, *cursor);
                return SegmentBodyOutcome::Retry(FileDownloadError::IdleTimeout);
            }
        };

        // Never write past this segment: a server is free to answer a range
        // request with more bytes than asked for.
        let remaining = segment.end - *cursor;
        let take = (chunk.len() as u64).min(remaining) as usize;
        if take == 0 {
            continue;
        }
        if let Err(err) = file.write_all(&chunk[..take]).await {
            return SegmentBodyOutcome::Stop(fatal(
                run,
                map_io_error("write the partial download file", err),
            ));
        }
        *cursor += take as u64;
        // Only bytes that really reached the file count, so the percentage can
        // never claim progress the disk does not have.
        run.downloaded.fetch_add(take as u64, Ordering::SeqCst);

        if *cursor - *persisted_at >= persist_every {
            if let Err(err) = file.flush().await {
                return SegmentBodyOutcome::Stop(fatal(
                    run,
                    map_io_error("flush the partial download file", err),
                ));
            }
            run.persist(segment.start, *cursor);
            *persisted_at = *cursor;
        }
        emit_segment_progress(run, sink);
    }
}

/// Waits out a pause at a chunk boundary.
///
/// Callers must check `control.paused` first. Returns `Some` when the run must
/// stop (cancel or a peer abort), `None` when it may continue.
pub(super) async fn pause_gate(
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    sink: &Mutex<&mut ProgressFn<'_>>,
) -> Option<SegmentOutcome> {
    // One paused edge per run, not one per worker: eight identical events
    // would be noise in the UI, not information.
    if run
        .paused_reported
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        emit_downloading_progress(run, sink, true);
    }
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            return Some(SegmentOutcome::Cancelled);
        }
        if run.aborted.load(Ordering::SeqCst) {
            return Some(SegmentOutcome::Aborted);
        }
        if !control.paused.load(Ordering::SeqCst) {
            break;
        }
        // A 250 ms cap keeps a missed notification from parking a worker
        // forever, exactly like the single-stream pause.
        tokio::select! {
            () = control.notify.notified() => {}
            () = run.abort_notify.notified() => {}
            () = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
    if run.paused_reported.swap(false, Ordering::SeqCst) {
        emit_downloading_progress(run, sink, false);
    }
    None
}

/// How a per-segment backoff wait ended.
pub(super) enum SegmentSleep {
    Slept,
    Cancelled,
    Aborted,
}

/// Per-segment backoff: like [`sleep_with_cancel`], but a peer's abort also
/// ends the wait.
///
/// The single-stream helper is shared with the other engine (and pinned by its
/// existing behaviour), so this lives separately instead of widening it: a
/// segment waiting out a 32 s `Retry-After` must not keep a run alive when
/// another worker already proved it is doomed.
pub(super) async fn segment_backoff(
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    ms: u64,
) -> SegmentSleep {
    let sleep = tokio::time::sleep(Duration::from_millis(ms));
    tokio::pin!(sleep);
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            return SegmentSleep::Cancelled;
        }
        if run.aborted.load(Ordering::SeqCst) {
            return SegmentSleep::Aborted;
        }
        tokio::select! {
            () = control.notify.notified() => {}
            () = run.abort_notify.notified() => {}
            () = &mut sleep => return SegmentSleep::Slept,
        }
    }
}

/// Refreshes the access token once per run, coordinating all workers.
///
/// `stale` is the token the request that got the 401 was sent with: a worker
/// whose peer already refreshed simply retries with the new token, so eight
/// simultaneous 401s mint exactly one token and the run allows exactly one
/// refresh (a second 401 after it means the sign-in is dead).
pub(super) async fn refresh_segment_token(
    run: &SegmentRun<'_>,
    token_source: &dyn TokenRefresher,
    stale: &str,
) -> Result<(), FileDownloadError> {
    {
        let current = run.token.lock().unwrap_or_else(|e| e.into_inner());
        if current.as_str() != stale {
            return Ok(());
        }
    }
    let _refreshing = run.refresh_lock.lock().await;
    {
        let current = run.token.lock().unwrap_or_else(|e| e.into_inner());
        if current.as_str() != stale {
            return Ok(());
        }
    }
    if run.token_refreshed.swap(true, Ordering::SeqCst) {
        return Err(FileDownloadError::Unauthorized);
    }
    let fresh = token_source.refresh().await?;
    *run.token.lock().unwrap_or_else(|e| e.into_inner()) = fresh;
    Ok(())
}
