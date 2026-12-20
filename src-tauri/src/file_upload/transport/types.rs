//! Transport contracts and wire metadata for resumable uploads.

use bytes::Bytes;
use futures_util::future::BoxFuture;
use serde::Serialize;

use super::super::constants::{UPLOAD_FIELDS, UPLOAD_URL};
use super::super::types::{
    ByteRange, ChunkOutcome, DriveChildEntry, InitiateOutcome, UploadError, UploadRequest,
    UploadResult,
};

/// Injected network boundary: five calls, no policy.
///
/// Implementations must map protocol statuses onto [`UploadError`]:
/// `404`/`410` → [`UploadError::SessionExpired`], `401` → [`UploadError::Auth`],
/// `429` → [`UploadError::RateLimited`] (with `Retry-After` when present), `5xx`
/// → [`UploadError::Server`]. A `308` that carries no `Range` header maps to
/// `Incomplete { next_offset: 0 }` — that is what Google means by it.
///
/// `409` on a creation request that carried a pre-generated id is NOT an error:
/// it maps to [`InitiateOutcome::AlreadyExists`] (see P6 idempotency).
pub trait UploadTransport: Send + Sync {
    /// Create a resumable session and return its URI (`Location` header), or
    /// report that the pre-generated id already names a finished file.
    fn initiate<'a>(
        &'a self,
        req: &'a UploadRequest,
    ) -> BoxFuture<'a, Result<InitiateOutcome, UploadError>>;

    /// Mint one Drive file id (`files.generateIds`) to put in the creation
    /// metadata, so the upload can be retried without creating a second file.
    ///
    /// `Ok(None)` means "this transport cannot pre-generate ids": the upload
    /// still works, it just is not idempotent — the pre-P6 behaviour, kept so a
    /// test double (or a future transport) needs no new method.
    fn generate_file_id<'a>(
        &'a self,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, UploadError>> {
        Box::pin(async { Ok(None) })
    }

    /// Read back a file the server already created (`files.get`). Used only
    /// after a `409`, to report the existing file instead of uploading again.
    fn get_file<'a>(
        &'a self,
        _file_id: &'a str,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<UploadResult, UploadError>> {
        Box::pin(async {
            Err(UploadError::InvalidResponse {
                detail: "this transport cannot read back a file it already created".to_string(),
            })
        })
    }

    /// Send one chunk starting exactly at `range.start`.
    fn put_chunk<'a>(
        &'a self,
        session_uri: &'a str,
        range: ByteRange,
        data: Bytes,
        token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>>;

    /// Ask a session how many bytes it already holds (`Content-Range:
    /// bytes */total`, no body). Needed when the server holds every byte but a
    /// `308` has not yet turned into the final `200`: only that answer carries
    /// the file id.
    fn query_status<'a>(
        &'a self,
        session_uri: &'a str,
        total: u64,
        token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>>;

    /// Best-effort `DELETE <session URI>` used when a copy is cancelled.
    ///
    /// Default is a no-op so every pre-existing test transport keeps working;
    /// the real transport performs the delete and treats 404/410 as success.
    fn delete_session<'a>(
        &'a self,
        _session_uri: &'a str,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<(), UploadError>> {
        Box::pin(async { Ok(()) })
    }

    /// List every non-trashed direct child of `parent_id` (`files.list`,
    /// shared drives included) for duplicate-name lookup.
    ///
    /// Default is an explicit error instead of an empty list: a transport that
    /// cannot look up conflicts must never make every name look free.
    fn list_children<'a>(
        &'a self,
        _parent_id: &'a str,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<Vec<DriveChildEntry>, UploadError>> {
        Box::pin(async {
            Err(UploadError::InvalidResponse {
                detail: "this transport cannot list Drive children".to_string(),
            })
        })
    }
}

/// Something that can mint a fresh access token. P1 ships the seam only; P2
/// implements it over the OS vault + `auth::refresh_google_token` (the same
/// path `file_download::ProductionTokenRefresher` uses).
pub trait UploadTokenSource: Send + Sync {
    fn refresh<'a>(&'a self) -> BoxFuture<'a, Result<String, UploadError>>;
}

/// Replace the token after a 401, at most once per upload.
pub(crate) async fn refresh_token(
    token_source: Option<&dyn UploadTokenSource>,
    current: &mut UploadRequest,
    already_refreshed: &mut bool,
) -> Result<(), UploadError> {
    if *already_refreshed {
        return Err(UploadError::Auth {
            detail: Some("the refreshed token was rejected".to_string()),
        });
    }
    let Some(source) = token_source else {
        return Err(UploadError::Auth {
            detail: Some("no token refresh source is wired up".to_string()),
        });
    };
    let fresh = source.refresh().await?;
    current.token = fresh;
    *already_refreshed = true;
    Ok(())
}

/// The `name` + `parents` (+ the optional pre-generated `id`) metadata body of
/// the session-creation request.
///
/// `id` is omitted entirely when absent: sending `"id": null` is not the same
/// request as sending nothing, and Drive would answer 400.
#[derive(Serialize)]
pub(crate) struct UploadMetadata<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<&'a str>,
    name: &'a str,
    parents: [&'a str; 1],
}

/// Metadata body for replacing an existing file: only `name` may be updated.
/// Sending `id` or `parents` here would change update semantics, not create.
#[derive(Serialize)]
pub(crate) struct ReplaceUploadMetadata<'a> {
    name: &'a str,
}

/// The name Drive should store: `effective_file_name` when present, else the
/// original `file_name`.
fn effective_upload_name(req: &UploadRequest) -> &str {
    req.effective_file_name
        .as_deref()
        .unwrap_or(&req.file_name)
}

/// Serialise the creation metadata for one request.
///
/// Split out of [`UploadTransport::initiate`] so "the pre-generated id really is
/// on the wire" is a testable property instead of an untested line: a retry that
/// forgets the id uploads the file a second time, silently.
pub(crate) fn upload_metadata_json(req: &UploadRequest) -> Result<Vec<u8>, UploadError> {
    let metadata = UploadMetadata {
        // A replace request never carries a creation id, even if a caller
        // supplied one by mistake.
        id: if req.replace_file_id.is_some() {
            None
        } else {
            req.client_generated_id.as_deref()
        },
        name: effective_upload_name(req),
        parents: [&req.parent_id],
    };
    serde_json::to_vec(&metadata).map_err(|e| UploadError::InvalidResponse {
        detail: format!("the upload metadata could not be encoded: {e}"),
    })
}

/// Serialise the replace metadata: the effective name only.
pub(crate) fn replace_metadata_json(req: &UploadRequest) -> Result<Vec<u8>, UploadError> {
    let metadata = ReplaceUploadMetadata {
        name: effective_upload_name(req),
    };
    serde_json::to_vec(&metadata).map_err(|e| UploadError::InvalidResponse {
        detail: format!("the replace metadata could not be encoded: {e}"),
    })
}

/// `PATCH` when replacing an existing file, `POST` when creating a new one.
#[cfg(test)]
pub(crate) fn initiate_method(req: &UploadRequest) -> &'static str {
    if req.replace_file_id.is_some() {
        "PATCH"
    } else {
        "POST"
    }
}

/// Initiation URL: `/files/{fileId}` for an update, `/files` for a create,
/// both with `uploadType=resumable` and the result `fields`.
pub(crate) fn initiate_url(req: &UploadRequest) -> String {
    match req.replace_file_id.as_deref() {
        Some(file_id) => format!(
            "{UPLOAD_URL}/{file_id}?uploadType=resumable&fields={UPLOAD_FIELDS}"
        ),
        None => format!("{UPLOAD_URL}?uploadType=resumable&fields={UPLOAD_FIELDS}"),
    }
}
