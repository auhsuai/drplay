//! The upload loop: pre-flight gates, then "send a chunk, obey the answer".

use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;

use super::chunk::{chunk_advance, normalize_chunk_size, ChunkAdvance};
use super::constants::MAX_FILE_BYTES;
use super::control::{sleep_with_cancel, wait_for_resume, UploadControl};
use super::progress::{uploading_event, ProgressThrottle};
use super::reader::{ChunkPrefetch, ChunkReader, ChunkSource};
use super::resume::{self, SessionStart};
use super::retry::{upload_backoff_delay_ms, UploadTuning};
use super::transport::{refresh_token, UploadTokenSource, UploadTransport};
use super::types::{
    ByteRange, ChunkOutcome, UploadError, UploadProgress, UploadRequest, UploadResult,
};

/// Wrap one transport call in the "never resolves" guard. `call` is a whole
/// request (connect + send + response), so the guard is deliberately generous;
/// byte-level stalls are the transport's own timeout.
pub(crate) async fn with_request_guard<T, F>(guard: Duration, call: F) -> Result<T, UploadError>
where
    F: std::future::Future<Output = Result<T, UploadError>>,
{
    match tokio::time::timeout(guard, call).await {
        Ok(result) => result,
        Err(_elapsed) => Err(UploadError::Network {
            detail: format!("the upload made no progress for {guard:?}"),
        }),
    }
}

/// Uploads one file, default [`UploadTuning`].
pub async fn upload_file(
    transport: &dyn UploadTransport,
    token_source: Option<&dyn UploadTokenSource>,
    req: &UploadRequest,
    control: &Arc<UploadControl>,
    on_progress: &mut (dyn FnMut(UploadProgress) + Send),
) -> Result<UploadResult, UploadError> {
    upload_file_with_tuning(
        transport,
        token_source,
        req,
        control,
        on_progress,
        &UploadTuning::default(),
    )
    .await
}

/// Uploads one file to completion (or a terminal error), driving `transport`.
///
/// Pure with respect to the network and the clock: every request goes through
/// `transport`, every token refresh through `token_source`, and every timing
/// constant through `tuning`.
#[allow(clippy::too_many_arguments)]
pub async fn upload_file_with_tuning(
    transport: &dyn UploadTransport,
    token_source: Option<&dyn UploadTokenSource>,
    req: &UploadRequest,
    control: &Arc<UploadControl>,
    on_progress: &mut (dyn FnMut(UploadProgress) + Send),
    tuning: &UploadTuning,
) -> Result<UploadResult, UploadError> {
    // --- Pre-flight: no request, no read ------------------------------------
    // The protocol has no `Content-Range` for an empty body, and a file beyond
    // Drive's ceiling cannot succeed, so both fail before anything moves.
    if req.total_size == 0 {
        return Err(UploadError::EmptyFile);
    }
    if req.total_size > MAX_FILE_BYTES {
        return Err(UploadError::TooLarge {
            total: req.total_size,
            max: MAX_FILE_BYTES,
        });
    }

    // --- Source file --------------------------------------------------------
    let path = PathBuf::from(&req.file_path);
    let reader = ChunkReader::open(&path).await?;
    let on_disk = reader.len().await?;
    if on_disk != req.total_size {
        // Sending a `Content-Range` for bytes the file does not have would
        // either truncate the far end or upload someone else's data.
        return Err(UploadError::Io {
            detail: format!(
                "the file is {on_disk} bytes but the upload was sized at {}",
                req.total_size
            ),
        });
    }

    upload_with_source(
        &reader,
        transport,
        token_source,
        req,
        control,
        on_progress,
        tuning,
    )
    .await
}

/// The upload loop itself, against any [`ChunkSource`].
///
/// Split from [`upload_file_with_tuning`] so the read-ahead contract can be
/// driven by a source that records its own timing: "the next chunk is already
/// being read while this one is on the wire" is otherwise unobservable.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) async fn upload_with_source(
    source: &dyn ChunkSource,
    transport: &dyn UploadTransport,
    token_source: Option<&dyn UploadTokenSource>,
    req: &UploadRequest,
    control: &Arc<UploadControl>,
    on_progress: &mut (dyn FnMut(UploadProgress) + Send),
    tuning: &UploadTuning,
) -> Result<UploadResult, UploadError> {
    let total = req.total_size;
    let chunk_size = normalize_chunk_size(req.chunk_size);

    // `current` exists only so a 401 can swap the token: everything else in the
    // request is immutable for the whole upload.
    let mut current = req.clone();
    // A replace target is not an idempotency id: drop any creation id a caller
    // sent along so the replace path can never mint, send or report one.
    if current.replace_file_id.is_some() {
        current.client_generated_id = None;
    }
    let mut token_refreshed = false;
    let mut throttle = ProgressThrottle::new();
    on_progress(uploading_event(&req.upload_id, 0, total, None, false));

    // The session is resolved before the chunk loop. When the frontend handed
    // one back (P5a) its answer decides both where the first byte comes from and
    // whether a session may be created at all: an expired resumed session is
    // terminal, because a fresh one from byte 0 would put the file on Drive
    // twice. `pending` carries that session into the first attempt only.
    let mut pending: Option<SessionStart> = match resume::begin(
        transport,
        token_source,
        &mut current,
        &mut token_refreshed,
        control,
        tuning,
    )
    .await
    {
        Ok(resume::Begin::Complete(file)) => {
            return finish_upload(
                &req.upload_id,
                file,
                total,
                None,
                on_progress,
                current.replace_file_id.as_deref(),
            )
        }
        Ok(resume::Begin::Start(start)) => Some(start),
        // A persisted session that has expired (404) is restarted from byte 0
        // with a fresh session; the pre-generated file id keeps the restart
        // idempotent (409 adoption or in-place PATCH of a partial stub).
        Err(UploadError::SessionExpired) => {
            current.resume_session_uri = None;
            None
        }
        Err(error) => return Err(error),
    };

    for file_attempt in 1..=tuning.max_file_attempts {
        // A fresh session always starts at byte 0: an expired session cannot be
        // resumed, so the body really is sent again from the beginning. It also
        // carries the same pre-generated id (P6), so a creation that already
        // succeeded on Drive answers `409` and lands in the `Complete` arm below
        // instead of uploading the file a second time.
        let start = match pending.take() {
            Some(start) => start,
            None => match resume::new_session(
                transport,
                token_source,
                &mut current,
                &mut token_refreshed,
                control,
                tuning,
            )
            .await?
            {
                resume::Begin::Complete(file) => {
                    return finish_upload(
                        &req.upload_id,
                        file,
                        total,
                        None,
                        on_progress,
                        current.replace_file_id.as_deref(),
                    )
                }
                resume::Begin::Start(start) => start,
            },
        };
        // Reported before the first chunk: the UI persists this URI so the
        // upload can be resumed after a restart, and refreshes the shifted
        // offset when it is a resumed one. The pre-generated id rides along so
        // the UI can hand it back on a retry (P6).
        on_progress(UploadProgress::Session {
            upload_id: req.upload_id.clone(),
            session_uri: start.session_uri.clone(),
            total,
            file_id: current.client_generated_id.clone(),
        });
        let session = start.session_uri;
        let mut offset: u64 = start.offset;

        let mut attempt: u32 = 0;
        // Only one read-ahead is ever armed, and it dies with this attempt: a
        // fresh session starts at byte 0, so nothing read for the previous one
        // may survive into it.
        let mut readahead: Option<ChunkPrefetch> = None;
        loop {
            if control.cancelled.load(Ordering::SeqCst) {
                return Err(UploadError::Cancelled);
            }
            wait_for_resume(control, &req.upload_id, offset, total, on_progress).await?;

            // Either send the next chunk, or — when the server already holds
            // every byte but has not confirmed completion — ask the session for
            // its status. Both answer with the same `ChunkOutcome`; only the
            // status query can turn a "308 with everything received" into the
            // file id.
            let mut sent_through = total;
            let call = if offset < total {
                let len = chunk_size.min(total - offset);
                let data = next_chunk(source, &mut readahead, offset, len).await?;
                // Arm the following read *before* awaiting the network below.
                // That ordering is the whole feature: the disk fills the second
                // buffer while these bytes are on the wire, instead of after.
                readahead = arm_read(source, offset + len, total, chunk_size)?;
                let range = ByteRange {
                    start: offset,
                    end: offset + len - 1,
                    total,
                };
                sent_through = range.end + 1;
                transport.put_chunk(&session, range, data, &current.token)
            } else {
                transport.query_status(&session, total, &current.token)
            };
            let outcome = with_request_guard(tuning.request_guard, call).await;

            match outcome {
                Ok(ChunkOutcome::Complete { file }) => {
                    return finish_upload(
                        &req.upload_id,
                        file,
                        total,
                        Some(&mut throttle),
                        on_progress,
                        current.replace_file_id.as_deref(),
                    )
                }
                Ok(ChunkOutcome::Incomplete { next_offset }) => {
                    match chunk_advance(offset, sent_through, next_offset) {
                        ChunkAdvance::Forward => {
                            // The server may have kept less than it was sent:
                            // seek to exactly what it asks for, never assume.
                            offset = next_offset;
                            attempt = 0;
                            if let Some(progress) =
                                throttle.should_emit(&req.upload_id, offset, total)
                            {
                                on_progress(progress);
                            }
                        }
                        ChunkAdvance::NoProgress => {
                            attempt += 1;
                            if attempt < tuning.max_chunk_attempts {
                                let delay = upload_backoff_delay_ms(attempt, None, tuning);
                                sleep_with_cancel(control, delay).await?;
                            } else {
                                return Err(UploadError::InvalidResponse {
                                    detail: format!(
                                        "the session kept none of the bytes starting at {offset}"
                                    ),
                                });
                            }
                        }
                        ChunkAdvance::Impossible => {
                            return Err(UploadError::InvalidResponse {
                                detail: format!(
                                    "the session asked for byte {next_offset} after a chunk from {offset} to {sent_through}"
                                ),
                            })
                        }
                    }
                }
                Err(UploadError::SessionExpired) => {
                    // Drive expires idle sessions after a week (404/410). Both a
                    // fresh and a resumed session restart from byte 0 within the
                    // bounded file-attempt budget; the pre-generated id keeps it
                    // duplicate-free (409 adoption or in-place stub PATCH).
                    current.resume_session_uri = None;
                    if file_attempt >= tuning.max_file_attempts {
                        return Err(UploadError::SessionExpired);
                    }
                    // Out to the file loop: a fresh session from byte 0.
                    break;
                }
                Err(UploadError::Auth { .. }) if !token_refreshed => {
                    refresh_token(token_source, &mut current, &mut token_refreshed).await?;
                    // A refresh is not a network attempt: the loop repeats the
                    // same chunk with the new token.
                }
                Err(error) => {
                    attempt += 1;
                    if error.is_retryable() && attempt < tuning.max_chunk_attempts {
                        let delay =
                            upload_backoff_delay_ms(attempt, error.retry_after_secs(), tuning);
                        sleep_with_cancel(control, delay).await?;
                    } else {
                        return Err(error);
                    }
                }
            }
        }
    }

    Err(UploadError::SessionExpired)
}

/// The `File` Drive returns once the bytes are all there, with a size that must
/// agree with the upload. `size: 0` means Drive did not honour `fields`, not
/// that the file is empty, so the known total replaces it.
fn finished_file(file: UploadResult, total: u64) -> Result<UploadResult, UploadError> {
    if file.size != 0 && file.size != total {
        return Err(UploadError::InvalidResponse {
            detail: format!("Drive reported {} bytes for a {total} byte upload", file.size),
        });
    }
    Ok(UploadResult {
        size: if file.size == 0 { total } else { file.size },
        ..file
    })
}

/// Every "the file is now on Drive in full" exit, in one place.
///
/// Three different roads end here: the last chunk completed, a session handed
/// back by the frontend already held every byte (P5a), and a creation answered
/// `409` because the pre-generated id already names a finished file (P6). They
/// must look identical to the UI — counters at 100 %, then `finalizing` — or the
/// queue would report a recovered upload differently from a fresh one.
///
/// `throttle` is the transfer's own, when there is one: the last byte count the
/// UI sees is then the same unconditional report it always was, speed included.
fn finish_upload(
    upload_id: &str,
    file: UploadResult,
    total: u64,
    throttle: Option<&mut ProgressThrottle>,
    on_progress: &mut (dyn FnMut(UploadProgress) + Send),
    replace_target: Option<&str>,
) -> Result<UploadResult, UploadError> {
    let file = finished_file(file, total)?;
    // A replace updates the target in place; Drive returns that same id, and
    // normalising here guarantees the caller always receives the old file id.
    let file = match replace_target {
        Some(target) => UploadResult {
            file_id: target.to_string(),
            ..file
        },
        None => file,
    };
    let final_event = match throttle {
        Some(throttle) => throttle.report(upload_id, total, total),
        None => uploading_event(upload_id, total, total, None, false),
    };
    on_progress(final_event);
    on_progress(UploadProgress::Finalizing {
        upload_id: upload_id.to_string(),
    });
    Ok(file)
}

/// Take the buffer that was read ahead for this chunk, or read it now when there
/// is none (the first chunk, a retry, a session restart) or when it belongs to
/// an offset the server has since moved away from.
async fn next_chunk(
    source: &dyn ChunkSource,
    readahead: &mut Option<ChunkPrefetch>,
    offset: u64,
    len: u64,
) -> Result<Bytes, UploadError> {
    if let Some(ready) = readahead.take() {
        if ready.is_for(offset, len) {
            return ready.take().await;
        }
        // A `308` accepted less than it was sent, so the buffer in hand starts
        // where the server no longer wants bytes. Sending it would silently
        // corrupt the file: drop it (which aborts the read) and read the offset
        // the server actually asked for.
        drop(ready);
    }
    source.prefetch_at(offset, len)?.take().await
}

/// Arm the read for the chunk starting at `next_offset`, unless the file ends
/// there: a read past EOF is never armed, so the last chunk never costs a
/// pointless extra read and the buffer count stays at two.
fn arm_read(
    source: &dyn ChunkSource,
    next_offset: u64,
    total: u64,
    chunk_size: u64,
) -> Result<Option<ChunkPrefetch>, UploadError> {
    if next_offset >= total {
        return Ok(None);
    }
    let len = chunk_size.min(total - next_offset);
    source.prefetch_at(next_offset, len).map(Some)
}
