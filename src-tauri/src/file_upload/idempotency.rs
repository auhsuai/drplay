//! Idempotent uploads (P6): one file id, minted before the session, so a retry
//! after a lost answer cannot leave a second copy of the file on Drive.
//!
//! The failure this module exists for is narrow and nasty: `initiate` reaches
//! Drive, Drive creates the file, and the response never arrives (a dropped
//! connection, a timeout, the app dying). The engine sees a network error and
//! retries — and without an id it creates file number two. Google's answer is
//! a pre-generated id:
//!
//! 1. `files.generateIds` mints an id BEFORE the session exists;
//! 2. the id goes into the creation metadata, so the retry addresses the same
//!    file instead of a new one;
//! 3. the retry is answered `409 Conflict`, which means "that id already names
//!    a finished file" — a success, not an error.
//!
//! Two rules keep this honest:
//!
//! * a mint failure is NOT fatal. The upload still works, it just loses
//!   idempotency for this attempt; refusing to upload because a one-shot `GET`
//!   failed would be worse than the risk it guards against.
//! * a `409` is only trusted as "already uploaded" when the file it points at
//!   really holds every byte. Reporting a half-written or empty file as a
//!   finished upload would be data loss disguised as success.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use super::control::{sleep_with_cancel, UploadControl};
use super::engine::with_request_guard;
use super::retry::{upload_backoff_delay_ms, UploadTuning};
use super::transport::{refresh_token, UploadTokenSource, UploadTransport};
use super::types::{UploadError, UploadRequest, UploadResult};

/// Give the request a pre-generated Drive id, unless it already has one.
///
/// Called before every session creation, so the *first* attempt mints the id and
/// every later attempt — inside this run, or after a restart if the UI persisted
/// it — reuses it. Failure is logged at `debug` and swallowed: an upload that
/// could not pre-generate an id is still a working upload.
pub(crate) async fn ensure_file_id(
    transport: &dyn UploadTransport,
    current: &mut UploadRequest,
    tuning: &UploadTuning,
) {
    if current.client_generated_id.is_some() {
        return;
    }
    // The mint is a small `GET` with the same token: one guarded call, no retry
    // loop of its own. A 401 here is not worth refreshing the token for — the
    // creation request right after it refreshes once and repeats.
    let call = with_request_guard(
        tuning.request_guard,
        transport.generate_file_id(&current.token),
    );
    match call.await {
        Ok(Some(file_id)) => {
            // A file id is not a credential (unlike the session URI), but it is
            // also not user-facing noise: `debug` keeps it out of the log at the
            // app's default level.
            log::debug!("upload {} owns pre-generated file id", current.upload_id);
            current.client_generated_id = Some(file_id);
        }
        Ok(None) => {
            log::debug!(
                "upload {} runs without a pre-generated id: this transport cannot mint one",
                current.upload_id
            );
        }
        Err(error) => {
            log::debug!(
                "upload {} could not pre-generate a file id ({}): continuing without idempotency",
                current.upload_id,
                error.code()
            );
        }
    }
}

/// Read back the file a `409` says already exists, and prove it is complete.
///
/// The retry policy is the ordinary one (network / 5xx / 429, one 401 refresh):
/// a read that fails transiently must not be reported as "the upload failed",
/// because the bytes are on Drive either way. A read that succeeds but describes
/// a file of the wrong size is terminal: it is a stub from an interrupted
/// attempt, and calling it a finished upload would lose the file.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn resolve_created_file(
    transport: &dyn UploadTransport,
    token_source: Option<&dyn UploadTokenSource>,
    current: &mut UploadRequest,
    token_refreshed: &mut bool,
    control: &Arc<UploadControl>,
    tuning: &UploadTuning,
    file_id: &str,
) -> Result<UploadResult, UploadError> {
    let total = current.total_size;
    let mut attempt: u32 = 0;
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            return Err(UploadError::Cancelled);
        }
        let call = with_request_guard(tuning.request_guard, transport.get_file(file_id, &current.token));
        match call.await {
            Ok(file) => return verify_existing(file, total, file_id),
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

/// The file the id names holds every byte, or this is not a finished upload.
///
/// `size == 0` is treated as "Drive did not say", not as an empty file: the
/// read-back asks for `size` explicitly, so a zero means the answer is unusable
/// and the upload must not be declared done on it.
fn verify_existing(
    file: UploadResult,
    total: u64,
    file_id: &str,
) -> Result<UploadResult, UploadError> {
    if file.size != total {
        return Err(UploadError::InvalidResponse {
            detail: format!(
                "Drive already holds the file id {file_id} with {} of the {total} bytes this upload carries",
                file.size
            ),
        });
    }
    Ok(file)
}
