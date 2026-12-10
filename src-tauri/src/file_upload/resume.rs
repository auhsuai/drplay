//! Resuming a transfer the frontend persisted (P5a).
//!
//! The engine stores nothing: the session URI is a credential, so it lives in
//! the UI's queue row and comes back as
//! [`UploadRequest::resume_session_uri`](super::types::UploadRequest) after a
//! restart. This module turns that hand-back into the chunk loop's starting
//! state, and is the only place that talks to a session *before* the first
//! chunk.
//!
//! Three rules, each of which a wrong implementation would still "pass" by
//! uploading the file again:
//!
//! * a resumed session is never replaced. Starting a fresh one from byte 0
//!   leaves the same file on Drive twice, so an expired session surfaces as
//!   [`UploadError::SessionExpired`] and the caller decides;
//! * the offset comes from the session, never from a guess: the server may hold
//!   less (or more) than the UI remembers;
//! * an offset past the end of the file is a protocol violation, not a reason to
//!   send something.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use super::control::{sleep_with_cancel, UploadControl};
use super::engine::{initiate_session, with_request_guard};
use super::retry::{upload_backoff_delay_ms, UploadTuning};
use super::transport::{refresh_token, UploadTokenSource, UploadTransport};
use super::types::{ChunkOutcome, UploadError, UploadRequest, UploadResult};

/// Where the chunk loop must start.
pub(crate) struct SessionStart {
    /// The session every chunk is addressed to.
    pub(crate) session_uri: String,
    /// First byte the server still wants. `0` for a session created now.
    pub(crate) offset: u64,
    /// This session came from the frontend, so it must not be replaced.
    pub(crate) resumed: bool,
}

/// The answer to "where does this upload start?".
pub(crate) enum Begin {
    Start(SessionStart),
    /// The session already holds every byte: there is nothing left to send.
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
        return Ok(Begin::Start(
            new_session(transport, token_source, current, token_refreshed, control, tuning).await?,
        ));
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
            resumed: true,
        })),
        ResumeAnswer::Complete(file) => Ok(Begin::Complete(file)),
    }
}

/// Create a session from scratch — the behaviour every upload had before P5a.
pub(crate) async fn new_session(
    transport: &dyn UploadTransport,
    token_source: Option<&dyn UploadTokenSource>,
    current: &mut UploadRequest,
    token_refreshed: &mut bool,
    control: &Arc<UploadControl>,
    tuning: &UploadTuning,
) -> Result<SessionStart, UploadError> {
    let session_uri =
        initiate_session(transport, current, token_source, token_refreshed, control, tuning).await?;
    Ok(SessionStart {
        session_uri,
        offset: 0,
        resumed: false,
    })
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
