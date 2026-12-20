use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use futures_util::future::join_all;

use super::super::control::DownloadControl;
use super::super::resume::Segment;
use super::super::transport::{FileTransport, TokenRefresher};
use super::super::types::{FileDownloadError, MAX_SEGMENT_CONNECTIONS};
use super::run::{ProgressFn, SegmentOutcome, SegmentRun};
use super::worker::run_segment;

/// Outcome of the whole wave loop (all planned segments).
pub(super) enum WaveOutcome {
    Finished,
    Cancelled,
    Fallback,
    ValidatorChanged { etag: Option<String> },
    Fatal(FileDownloadError),
}

/// Runs `segments` in waves of at most [`MAX_SEGMENT_CONNECTIONS`] concurrent
/// futures and reports the first run-level condition.
///
/// Deliberately `join_all` over borrowed futures rather than `tokio::spawn`:
/// the workers share the caller's progress callback and control handle by
/// reference, and a dropped download future (a process kill) must drop them
/// together with it.
pub(super) async fn run_waves(
    segments: &[Segment],
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    url: &str,
    sink: &Mutex<&mut ProgressFn<'_>>,
) -> WaveOutcome {
    let mut index = 0;
    while index < segments.len() {
        let end = (index + MAX_SEGMENT_CONNECTIONS).min(segments.len());
        let wave = &segments[index..end];
        let results = join_all(wave.iter().map(|segment| {
            run_segment(*segment, transport, token_source, run, control, url, sink)
        }))
        .await;
        index = end;

        let mut cancelled = false;
        let mut fallback = false;
        let mut validator: Option<Option<String>> = None;
        let mut fatal: Option<FileDownloadError> = None;
        for result in results {
            match result {
                SegmentOutcome::Complete | SegmentOutcome::Aborted => {}
                SegmentOutcome::Cancelled => cancelled = true,
                SegmentOutcome::FallbackFullBody => fallback = true,
                SegmentOutcome::ValidatorChanged { etag } => {
                    if validator.is_none() {
                        validator = Some(etag);
                    }
                }
                SegmentOutcome::Fatal(err) => {
                    if fatal.is_none() {
                        fatal = Some(err);
                    }
                }
            }
        }

        // A user cancel wins over every error a worker hit on its way out: the
        // outcome the user asked for is `Cancelled`, not the write error that
        // the cancel itself caused.
        if cancelled || control.cancelled.load(Ordering::SeqCst) {
            return WaveOutcome::Cancelled;
        }
        if let Some(etag) = validator {
            return WaveOutcome::ValidatorChanged { etag };
        }
        if fallback {
            return WaveOutcome::Fallback;
        }
        if let Some(err) = fatal {
            return WaveOutcome::Fatal(err);
        }
    }
    WaveOutcome::Finished
}
