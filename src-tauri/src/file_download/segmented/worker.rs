use std::io::SeekFrom;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncSeekExt, AsyncWriteExt};

use super::super::control::DownloadControl;
use super::super::finish::map_io_error;
use super::super::resume::{backoff_delay_ms, segment_persist_bytes, Segment};
use super::super::transport::{FetchRequest, FileTransport, TokenRefresher};
use super::super::types::{FileDownloadError, MAX_ATTEMPTS};
use super::body::{
    pause_gate, refresh_segment_token, segment_backoff, stream_segment_body,
    SegmentBodyOutcome, SegmentSleep,
};
use super::run::{fatal, ProgressFn, SegmentOutcome, SegmentRun};

/// Downloads one segment `[start, end)` into the part at its absolute offsets.
///
/// Every retry re-asks for **this segment's** current offset, so a retry never
/// re-downloads bytes another worker owns and never restarts from zero.
pub(super) async fn run_segment(
    segment: Segment,
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    run: &SegmentRun<'_>,
    control: &Arc<DownloadControl>,
    url: &str,
    sink: &Mutex<&mut ProgressFn<'_>>,
) -> SegmentOutcome {
    // One handle per worker, positioned explicitly before every attempt: no
    // append mode, because segments write out of order by definition.
    let mut file = match tokio::fs::OpenOptions::new().write(true).open(run.part).await {
        Ok(file) => file,
        Err(err) => return fatal(run, map_io_error("open the partial download file", err)),
    };
    let persist_every = segment_persist_bytes(segment);
    let mut cursor = segment.start;
    let mut persisted_at = segment.start;
    let mut attempt: u32 = 0;

    loop {
        // Every exit that leaves bytes behind records the flushed interval: a
        // cancel costs at most the bytes in flight, never the whole segment.
        if control.cancelled.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, cursor);
            return SegmentOutcome::Cancelled;
        }
        if run.aborted.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, cursor);
            return SegmentOutcome::Aborted;
        }
        if control.paused.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            run.persist(segment.start, cursor);
            persisted_at = cursor;
            if let Some(outcome) = pause_gate(run, control, sink).await {
                return outcome;
            }
            continue;
        }

        // The attempt counter is bumped before every request, exactly like the
        // single stream: a 401 retry counts as a request too, while the
        // refresh itself is bounded separately by `token_refreshed`.
        attempt += 1;
        let token = run
            .token
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let fetch_req = FetchRequest {
            url: url.to_string(),
            token: token.clone(),
            range_start: Some(cursor),
            // Built from the *current* validator snapshot, so a resume (and
            // every retry after the first response) carries `If-Range` and the
            // server can refuse to splice a changed file.
            if_range: run.validator_snapshot(),
            resource_key_header: run.resource_key_header.clone(),
        };
        let fetched = match transport.fetch(&fetch_req).await {
            Ok(fetched) => fetched,
            Err(err) => {
                if !(err.is_retryable() && attempt < MAX_ATTEMPTS) {
                    return fatal(run, err);
                }
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                match segment_backoff(
                    run,
                    control,
                    backoff_delay_ms(attempt, err.retry_after_secs()),
                )
                .await
                {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
        };

        match fetched.status {
            401 => {
                // One refresh per run, single-flight: the retry re-asks for
                // this segment's own offset, so nothing is downloaded twice.
                match refresh_segment_token(run, token_source, &token).await {
                    Ok(()) => continue,
                    Err(err) => return fatal(run, err),
                }
            }
            404 | 410 => {
                return fatal(
                    run,
                    FileDownloadError::FileMissing {
                        status: fetched.status,
                    },
                )
            }
            403 if fetched.rate_limited => {
                let err = FileDownloadError::RateLimited {
                    retry_after_secs: fetched.retry_after_secs,
                };
                if attempt >= MAX_ATTEMPTS {
                    return fatal(run, err);
                }
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                match segment_backoff(
                    run,
                    control,
                    backoff_delay_ms(attempt, fetched.retry_after_secs),
                )
                .await
                {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
            403 => {
                return fatal(run, FileDownloadError::Forbidden { status: 403 });
            }
            429 => {
                if attempt >= MAX_ATTEMPTS {
                    return fatal(
                        run,
                        FileDownloadError::RateLimited {
                            retry_after_secs: fetched.retry_after_secs,
                        },
                    );
                }
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                match segment_backoff(
                    run,
                    control,
                    backoff_delay_ms(attempt, fetched.retry_after_secs),
                )
                .await
                {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
            500..=599 => {
                if attempt >= MAX_ATTEMPTS {
                    return fatal(
                        run,
                        FileDownloadError::HttpStatus {
                            status: fetched.status,
                            detail: fetched.error_detail.clone(),
                        },
                    );
                }
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                match segment_backoff(run, control, backoff_delay_ms(attempt, None)).await {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
            200 => {
                // `Range` was ignored. A whole-file body cannot be placed into
                // one segment of a segmented plan, so stop every worker and let
                // the caller re-run the single stream from zero.
                run.abort();
                return SegmentOutcome::FallbackFullBody;
            }
            206 => {
                // A 206 that starts anywhere else is not our bytes. Retrying
                // this segment from its own flushed offset is the only answer
                // that cannot splice foreign data into the file.
                if fetched.content_range_start != Some(cursor) {
                    let err = FileDownloadError::HttpStatus {
                        status: 206,
                        detail: Some(
                            "the server answered a byte range that was not requested".to_string(),
                        ),
                    };
                    if attempt >= MAX_ATTEMPTS {
                        return fatal(run, err);
                    }
                    let _ = file.flush().await;
                    run.persist(segment.start, cursor);
                    match segment_backoff(run, control, backoff_delay_ms(attempt, None)).await {
                        SegmentSleep::Slept => continue,
                        SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                        SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                    }
                }
            }
            other => {
                return fatal(
                    run,
                    FileDownloadError::HttpStatus {
                        status: other,
                        detail: fetched.error_detail.clone(),
                    },
                )
            }
        }

        // A different validator means the file itself changed: the whole part
        // (not just this segment) is stale, so stop the run.
        if run.validator_changed(&fetched) {
            run.abort();
            return SegmentOutcome::ValidatorChanged {
                etag: fetched.etag.clone(),
            };
        }
        // Record what the server reported on first sight, and persist it at
        // once: waiting for the next checkpoint would leave a window in which
        // the sidecar says `null` even though the run is already validated.
        if run.record_validator(fetched.etag.as_deref(), fetched.last_modified.as_deref()) {
            run.write_sidecar();
        }
        // The server's own total must agree with the plan: a different total is
        // a different file, not a slow one.
        if let Some(server_total) = fetched.total {
            if server_total != run.total {
                return fatal(
                    run,
                    FileDownloadError::SizeMismatch {
                        expected: run.total,
                        actual: server_total,
                    },
                );
            }
        }

        let Some(stream) = fetched.stream else {
            return fatal(
                run,
                FileDownloadError::HttpStatus {
                    status: fetched.status,
                    detail: fetched.error_detail.clone(),
                },
            );
        };
        if let Err(err) = file.seek(SeekFrom::Start(cursor)).await {
            return fatal(run, map_io_error("seek the partial download file", err));
        }

        match stream_segment_body(
            stream,
            &mut file,
            &mut cursor,
            segment,
            persist_every,
            &mut persisted_at,
            run,
            control,
            sink,
        )
        .await
        {
            SegmentBodyOutcome::Complete => {
                if let Err(err) = file.flush().await {
                    return fatal(
                        run,
                        map_io_error("flush the partial download file", err),
                    );
                }
                // Durability before the publish gates, exactly like the single
                // stream: the bytes must be on disk, not only in the page cache.
                if let Err(err) = file.sync_all().await {
                    return fatal(
                        run,
                        map_io_error("sync the partial download file", err),
                    );
                }
                run.persist(segment.start, cursor);
                return SegmentOutcome::Complete;
            }
            SegmentBodyOutcome::Retry(err) => {
                let _ = file.flush().await;
                run.persist(segment.start, cursor);
                if attempt >= MAX_ATTEMPTS {
                    return fatal(run, err);
                }
                match segment_backoff(run, control, backoff_delay_ms(attempt, err.retry_after_secs()))
                    .await
                {
                    SegmentSleep::Slept => continue,
                    SegmentSleep::Cancelled => return SegmentOutcome::Cancelled,
                    SegmentSleep::Aborted => return SegmentOutcome::Aborted,
                }
            }
            SegmentBodyOutcome::Stop(outcome) => return outcome,
        }
    }
}
