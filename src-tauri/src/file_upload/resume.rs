//! Resuming a transfer the frontend persisted (P5a), and creating the session a
//! new upload starts from (P6-aware).
//!
//! The engine stores nothing: the session URI is a credential, so it lives in
//! the UI's queue row and comes back as
//! [`UploadRequest::resume_session_uri`](super::types::UploadRequest) after a
//! restart. This module turns that hand-back into the chunk loop's starting
//! state, and is the only place that talks to a session *before* the first
//! chunk.
//!
//! Four rules, each of which a wrong implementation would still "pass" by
//! uploading the file again:
//!
//! * a resumed session is never replaced. Starting a fresh one from byte 0
//!   leaves the same file on Drive twice, so an expired session surfaces as
//!   [`UploadError::SessionExpired`] and the caller decides;
//! * the offset comes from the session, never from a guess: the server may hold
//!   less (or more) than the UI remembers;
//! * an offset past the end of the file is a protocol violation, not a reason to
//!   send something;
//! * a creation answered `409` means the pre-generated id already names a
//!   finished file (P6): the answer is that file, and not one byte is sent.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use super::control::{sleep_with_cancel, UploadControl};
use super::engine::with_request_guard;
use super::idempotency::{ensure_file_id, resolve_created_file, ExistingFile};
use super::retry::{upload_backoff_delay_ms, UploadTuning};
use super::transport::{refresh_token, UploadTokenSource, UploadTransport};
use super::types::{
    ChunkOutcome, InitiateOutcome, UploadError, UploadRequest, UploadResult,
};

/// Where the chunk loop must start.
pub(crate) struct SessionStart {
    /// The session every chunk is addressed to.
    pub(crate) session_uri: String,
    /// First byte the server still wants. `0` for a session created now.
    pub(crate) offset: u64,
}

/// The answer to "where does this upload start?".
pub(crate) enum Begin {
    Start(SessionStart),
    /// The file is already on Drive in full: there is nothing left to send.
    /// Either the resumed session held every byte, or the pre-generated id
    /// already named a finished file (P6).
    Complete(UploadResult),
}

/// Resolve the first session: the persisted one when the frontend handed it
/// back, a brand-new one otherwise.
pub(crate) async fn begin(
    transport: &dyn UploadTransport,
    token_source: Option<&dyn UploadTokenSource>,
    current: &mut UploadRequest,
    token_refreshed: &mut bool,
    control: &Arc<UploadControl>,
    tuning: &UploadTuning,
) -> Result<Begin, UploadError> {
    let Some(uri) = current.resume_session_uri.clone() else {
        return new_session(transport, token_source, current, token_refreshed, control, tuning)
            .await;
    };

    // Nothing may be sent before the session has said how far it got: a chunk
    // at a guessed offset either replays bytes or skips them.
    let answer = query_resume(
        transport,
        token_source,
        current,
        token_refreshed,
        control,
        tuning,
        &uri,
    )
    .await?;
    match answer {
        ResumeAnswer::Offset(offset) => Ok(Begin::Start(SessionStart {
            session_uri: uri,
            offset,
        })),
        ResumeAnswer::Complete(file) => Ok(Begin::Complete(file)),
    }
}

/// Create a session from scratch, retrying the transient failures and the one
/// 401 — this is the behaviour every upload had before P5a.
///
/// P6 runs first: the request gets a pre-generated id, and a `409` on the
/// creation request is turned into [`Begin::Complete`] with the file that id
/// already names. That is the whole anti-duplicate path: the retry that used to
/// upload the file a second time now reports the first one.
pub(crate) async fn new_session(
    transport: &dyn UploadTransport,
    token_source: Option<&dyn UploadTokenSource>,
    current: &mut UploadRequest,
    token_refreshed: &mut bool,
    control: &Arc<UploadControl>,
    tuning: &UploadTuning,
) -> Result<Begin, UploadError> {
    // A replace updates an existing file in place: there is no creation, so
    // there is no id to mint and no `409` idempotency path either.
    if current.replace_file_id.is_none() {
        ensure_file_id(transport, current, tuning).await;
    }

    let mut attempt: u32 = 0;
    loop {
        let call = with_request_guard(tuning.request_guard, transport.initiate(current));
        match call.await {
            Ok(InitiateOutcome::Started { session_uri }) => {
                return Ok(Begin::Start(SessionStart {
                    session_uri,
                    offset: 0,
                }));
            }
            Ok(InitiateOutcome::AlreadyExists { file_id }) => {
                if current.replace_file_id.is_some() {
                    return Err(UploadError::InvalidResponse {
                        detail:
                            "a replace upload answered as an already-existing creation".to_string(),
                    });
                }
                match resolve_created_file(
                    transport,
                    token_source,
                    current,
                    token_refreshed,
                    control,
                    tuning,
                    &file_id,
                )
                .await?
                {
                    ExistingFile::Complete(file) => return Ok(Begin::Complete(file)),
                    ExistingFile::IncompleteStub { file_id } => {
                        // A previous attempt created a partial stub under the id
                        // we own. Continuing the old create would answer 409
                        // forever; a resumable PATCH to that same id overwrites
                        // its content from byte 0, so the file is completed in
                        // place and no duplicate is created.
                        current.replace_file_id = Some(file_id);
                        continue;
                    }
                }
            }
            Err(UploadError::Auth { .. }) if !*token_refreshed => {
                refresh_token(token_source, current, token_refreshed).await?;
            }
            Err(error) => {
                attempt += 1;
                if error.is_retryable() && attempt < tuning.max_chunk_attempts {
                    let delay = upload_backoff_delay_ms(attempt, error.retry_after_secs(), tuning);
                    sleep_with_cancel(control, delay).await?;
                } else {
                    return Err(error);
                }
            }
        }
    }
}

/// What the session said about itself.
enum ResumeAnswer {
    /// `308`: the session is alive and wants this byte next.
    Offset(u64),
    /// `200`: the file is already there.
    Complete(UploadResult),
}

/// Ask the session how many bytes it holds, retrying only what a retry can fix.
async fn query_resume(
    transport: &dyn UploadTransport,
    token_source: Option<&dyn UploadTokenSource>,
    current: &mut UploadRequest,
    token_refreshed: &mut bool,
    control: &Arc<UploadControl>,
    tuning: &UploadTuning,
    session_uri: &str,
) -> Result<ResumeAnswer, UploadError> {
    let total = current.total_size;
    let mut attempt: u32 = 0;
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            return Err(UploadError::Cancelled);
        }
        let call = with_request_guard(
            tuning.request_guard,
            transport.query_status(session_uri, total, &current.token),
        );
        match call.await {
            Ok(ChunkOutcome::Incomplete { next_offset }) => {
                // `next_offset == total` is legal: the server holds everything
                // but still answers 308, so the chunk loop's status query (an
                // empty `Content-Range: bytes */<total>` PUT) is what finalises
                // it.
                if next_offset > total {
                    return Err(UploadError::InvalidResponse {
                        detail: format!(
                            "the resumed session asked for byte {next_offset} of a {total} byte file"
                        ),
                    });
                }
                return Ok(ResumeAnswer::Offset(next_offset));
            }
            Ok(ChunkOutcome::Complete { file }) => return Ok(ResumeAnswer::Complete(file)),
            Err(UploadError::Auth { .. }) if !*token_refreshed => {
                refresh_token(token_source, current, token_refreshed).await?;
            }
            // Google drops a resumable session after a week, and the real
            // transport maps 404/410 onto `SessionExpired` already. A transport
            // that reports the raw status is treated the same way.
            Err(error) if is_expired(&error) => return Err(UploadError::SessionExpired),
            Err(error) => {
                attempt += 1;
                if error.is_retryable() && attempt < tuning.max_chunk_attempts {
                    let delay = upload_backoff_delay_ms(attempt, error.retry_after_secs(), tuning);
                    sleep_with_cancel(control, delay).await?;
                } else {
                    return Err(error);
                }
            }
        }
    }
}

/// `true` when the answer means the session no longer exists.
fn is_expired(error: &UploadError) -> bool {
    match error {
        UploadError::SessionExpired => true,
        UploadError::Server { status, .. } => matches!(status, 404 | 410),
        _ => false,
    }
}
