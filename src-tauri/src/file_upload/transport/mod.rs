//! The network boundary: the `UploadTransport` trait, its real HTTP
//! implementation, and the mapping from Drive's answers onto typed errors.
//!
//! The trait deliberately has no retry logic of its own: retries, backoff and
//! cancellation all live in the engine, where they are testable without a
//! socket.

use bytes::Bytes;
use futures_util::future::BoxFuture;
use serde::Serialize;

use super::constants::{
    DRIVE_LOOKUP_CORPORA, DRIVE_LOOKUP_FIELDS, DRIVE_LOOKUP_MAX_ATTEMPTS, DRIVE_LOOKUP_MAX_PAGES,
    DRIVE_LOOKUP_PAGE_SIZE, FILE_FIELDS_QUERY, FILES_URL, GENERATE_IDS_QUERY, GENERATE_IDS_URL,
    HEADER_UPLOAD_LENGTH, HEADER_UPLOAD_MIME, IDLE_TIMEOUT, SESSION_DELETE_TIMEOUT,
    UPLOAD_CONTENT_TYPE, UPLOAD_FIELDS, UPLOAD_URL,
};
use super::redact::sanitize_error_detail;
use super::retry::{upload_backoff_delay_ms, UploadTuning};
use super::types::{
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

/// Real transport: `reqwest` over rustls (already in the graph).
pub struct HttpUploadTransport {
    client: reqwest::Client,
}

impl HttpUploadTransport {
    pub fn new() -> Result<Self, UploadError> {
        let client = reqwest::Client::builder()
            // A stalled socket, not a slow one: this resets on every successful
            // read, so it is the byte-level idle guard. The engine's per-call
            // guard sits far above it.
            .read_timeout(IDLE_TIMEOUT)
            // A redirect is never part of this protocol, and following one would
            // replay the `Authorization` header to whatever host it names. The
            // auth client (`auth.rs`) refuses redirects for the same reason.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| UploadError::Network {
                detail: describe_reqwest(&e),
            })?;
        Ok(Self { client })
    }
}

/// Whether `uri` may receive the bearer token: only a URI on the configured
/// upload origin (scheme + host + port) may.
///
/// The session URI is a write credential for one file, but the token attached to
/// it is not scoped to that file, so a URI from a `Location` header or from the
/// frontend's `resume_session_uri` must never be trusted on its word. A URI that
/// does not parse is refused: an unparseable URI cannot be proven to share the
/// origin, and guessing is what this guard exists to stop.
fn session_uri_shares_upload_origin(uri: &str) -> bool {
    let Ok(candidate) = url::Url::parse(uri) else {
        return false;
    };
    // `UPLOAD_URL` is a compile-time constant; a parse failure here means the
    // constant was edited into something invalid, which can only be a refusal
    // (never "allow everything").
    let Ok(configured) = url::Url::parse(UPLOAD_URL) else {
        return false;
    };
    candidate.origin() == configured.origin()
}

/// The one refusal returned when a session URI points somewhere other than the
/// configured Drive origin. The message names neither the URI (a credential) nor
/// the token nor the host it pointed at.
fn off_origin_session_uri_error() -> UploadError {
    UploadError::InvalidResponse {
        detail: "the upload session URI is not on the configured Drive origin".to_string(),
    }
}

impl UploadTransport for HttpUploadTransport {
    fn initiate<'a>(
        &'a self,
        req: &'a UploadRequest,
    ) -> BoxFuture<'a, Result<InitiateOutcome, UploadError>> {
        Box::pin(async move {
            let is_replace = req.replace_file_id.is_some();
            let body = if is_replace {
                replace_metadata_json(req)?
            } else {
                upload_metadata_json(req)?
            };
            let builder = if is_replace {
                self.client.patch(initiate_url(req))
            } else {
                self.client.post(initiate_url(req))
            };
            let response = builder
                .header(
                    reqwest::header::AUTHORIZATION,
                    format!("Bearer {}", req.token),
                )
                .header(reqwest::header::CONTENT_TYPE, UPLOAD_CONTENT_TYPE)
                .header(HEADER_UPLOAD_LENGTH, req.total_size.to_string())
                .header(HEADER_UPLOAD_MIME, req.mime_type.clone())
                .body(body)
                .send()
                .await
                .map_err(|e| UploadError::Network {
                    detail: describe_reqwest(&e),
                })?;

            let status = response.status();
            // `409` only means "already there" because we sent an id we own on a
            // create: the previous attempt created the file and its answer was
            // lost. Without a pre-generated id — and on every replace, which
            // never creates — the same status is a real conflict.
            if status.as_u16() == 409 && !is_replace {
                if let Some(file_id) = req.client_generated_id.clone() {
                    return Ok(InitiateOutcome::AlreadyExists { file_id });
                }
            }
            if !status.is_success() {
                return Err(map_error_response(response).await);
            }
            let session_uri = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(|value| value.to_string())
                .ok_or_else(|| UploadError::InvalidResponse {
                    detail: format!(
                        "the session creation answered HTTP {} without a Location header",
                        status.as_u16()
                    ),
                })?;
            // The `Location` header is attacker-influenceable in the same way a
            // frontend-supplied URI is: it is only kept when it points at the
            // origin the token belongs to.
            if !session_uri_shares_upload_origin(&session_uri) {
                return Err(off_origin_session_uri_error());
            }
            Ok(InitiateOutcome::Started { session_uri })
        })
    }

    fn generate_file_id<'a>(
        &'a self,
        token: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, UploadError>> {
        Box::pin(async move {
            let response = self
                .client
                .get(format!("{GENERATE_IDS_URL}?{GENERATE_IDS_QUERY}"))
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await
                .map_err(|e| UploadError::Network {
                    detail: describe_reqwest(&e),
                })?;
            if !response.status().is_success() {
                return Err(map_error_response(response).await);
            }
            // A short `{ "ids": ["..."] }` object, never a file body.
            let body = response.text().await.unwrap_or_default();
            let value: serde_json::Value =
                serde_json::from_str(&body).map_err(|e| UploadError::InvalidResponse {
                    detail: format!("Drive returned no usable file id: {e}"),
                })?;
            value["ids"]
                .as_array()
                .and_then(|ids| ids.first())
                .and_then(|id| id.as_str())
                .map(|id| Some(id.to_string()))
                .ok_or_else(|| UploadError::InvalidResponse {
                    detail: "Drive generated no file id for this upload".to_string(),
                })
        })
    }

    fn get_file<'a>(
        &'a self,
        file_id: &'a str,
        token: &'a str,
    ) -> BoxFuture<'a, Result<UploadResult, UploadError>> {
        Box::pin(async move {
            let response = self
                .client
                .get(format!("{FILES_URL}/{file_id}?{FILE_FIELDS_QUERY}"))
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await
                .map_err(|e| UploadError::Network {
                    detail: describe_reqwest(&e),
                })?;
            let status = response.status();
            // A 404 here is not an expired session: it means the file the id
            // named is gone, which no retry of this upload can fix. Reporting it
            // as `SessionExpired` would invite a fresh session from byte 0 and a
            // second copy of the file.
            if matches!(status.as_u16(), 404 | 410) {
                return Err(UploadError::InvalidResponse {
                    detail: format!(
                        "Drive accepted the id {file_id} but holds no such file (HTTP {})",
                        status.as_u16()
                    ),
                });
            }
            if !status.is_success() {
                return Err(map_error_response(response).await);
            }
            let body = response.text().await.unwrap_or_default();
            // `total: 0` is deliberate: a missing `size` must stay 0 ("unknown"),
            // so the caller can refuse to call an unverified file complete.
            parse_upload_result(&body, 0)
        })
    }

    fn put_chunk<'a>(
        &'a self,
        session_uri: &'a str,
        range: ByteRange,
        data: Bytes,
        token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>> {
        Box::pin(async move {
            // Before the request exists: a bad URI must never become a socket
            // carrying the token. Covered for both the `Location`-derived URI
            // and the frontend's `resume_session_uri`, which land here.
            if !session_uri_shares_upload_origin(session_uri) {
                return Err(off_origin_session_uri_error());
            }
            let response = self
                .client
                .put(session_uri)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                // `Content-Length` is set by reqwest from the body: writing it
                // by hand could only disagree with the bytes we actually send.
                .header(reqwest::header::CONTENT_RANGE, range.content_range())
                .body(data)
                .send()
                .await
                .map_err(|e| UploadError::Network {
                    detail: describe_reqwest(&e),
                })?;
            chunk_outcome(response, range.total).await
        })
    }

    fn query_status<'a>(
        &'a self,
        session_uri: &'a str,
        total: u64,
        token: &'a str,
    ) -> BoxFuture<'a, Result<ChunkOutcome, UploadError>> {
        Box::pin(async move {
            // Same guard as `put_chunk`: this request also carries the token and
            // the total, so an off-origin URI is refused before any socket opens.
            if !session_uri_shares_upload_origin(session_uri) {
                return Err(off_origin_session_uri_error());
            }
            let response = self
                .client
                .put(session_uri)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .header(reqwest::header::CONTENT_RANGE, format!("bytes */{total}"))
                .body(Bytes::new())
                .send()
                .await
                .map_err(|e| UploadError::Network {
                    detail: describe_reqwest(&e),
                })?;
            chunk_outcome(response, total).await
        })
    }

    fn delete_session<'a>(
        &'a self,
        session_uri: &'a str,
        token: &'a str,
    ) -> BoxFuture<'a, Result<(), UploadError>> {
        Box::pin(async move {
            // Same origin guard as every other session call: the token is
            // never attached to a URI that does not belong to Drive.
            if !session_uri_shares_upload_origin(session_uri) {
                return Err(off_origin_session_uri_error());
            }
            let request = self
                .client
                .delete(session_uri)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .send();
            let response = match tokio::time::timeout(SESSION_DELETE_TIMEOUT, request).await {
                Ok(Ok(response)) => response,
                Ok(Err(err)) => {
                    return Err(UploadError::Network {
                        detail: describe_reqwest(&err),
                    })
                }
                Err(_) => {
                    return Err(UploadError::Network {
                        detail: format!(
                            "the session delete made no progress for {SESSION_DELETE_TIMEOUT:?}"
                        ),
                    })
                }
            };
            let status = response.status();
            // 404/410: the session is already gone (expired or finished), so
            // the cleanup goal is met.
            if status.is_success() || matches!(status.as_u16(), 404 | 410) {
                return Ok(());
            }
            Err(map_error_response_with(response, false).await)
        })
    }

    fn list_children<'a>(
        &'a self,
        parent_id: &'a str,
        token: &'a str,
    ) -> BoxFuture<'a, Result<Vec<DriveChildEntry>, UploadError>> {
        Box::pin(async move {
            let query = format!(
                "'{}' in parents and trashed=false",
                escape_drive_query_literal(parent_id)
            );
            let mut entries = Vec::new();
            let mut page_token: Option<String> = None;
            for _page in 0..DRIVE_LOOKUP_MAX_PAGES {
                let mut url = url::Url::parse(FILES_URL).map_err(|err| {
                    UploadError::InvalidResponse {
                        detail: format!("the Drive files URL is invalid: {err}"),
                    }
                })?;
                {
                    let mut pairs = url.query_pairs_mut();
                    pairs.append_pair("q", &query);
                    pairs.append_pair("fields", DRIVE_LOOKUP_FIELDS);
                    pairs.append_pair("pageSize", &DRIVE_LOOKUP_PAGE_SIZE.to_string());
                    pairs.append_pair("corpora", DRIVE_LOOKUP_CORPORA);
                    pairs.append_pair("includeItemsFromAllDrives", "true");
                    pairs.append_pair("supportsAllDrives", "true");
                    if let Some(page) = page_token.as_deref() {
                        pairs.append_pair("pageToken", page);
                    }
                }
                let response = self.fetch_lookup_page(url, token).await?;
                let body = response.text().await.map_err(|err| UploadError::Network {
                    detail: describe_reqwest(&err),
                })?;
                let value: serde_json::Value =
                    serde_json::from_str(&body).map_err(|err| UploadError::InvalidResponse {
                        detail: format!("Drive files.list returned malformed JSON: {err}"),
                    })?;
                if let Some(files) = value.get("files") {
                    let files = files.as_array().ok_or_else(|| UploadError::InvalidResponse {
                        detail: "Drive files.list returned a non-array files field".to_string(),
                    })?;
                    for file in files {
                        entries.push(parse_child_entry(file)?);
                    }
                }
                let next = value
                    .get("nextPageToken")
                    .and_then(|value| value.as_str())
                    .filter(|token| !token.is_empty())
                    .map(str::to_string);
                match next {
                    Some(token) => page_token = Some(token),
                    None => return Ok(entries),
                }
            }
            Err(UploadError::InvalidResponse {
                detail: format!(
                    "Drive files.list pagination limit ({DRIVE_LOOKUP_MAX_PAGES} pages) reached"
                ),
            })
        })
    }
}

impl HttpUploadTransport {
    /// One `files.list` page with bounded retry on transient failures and a
    /// hard timeout per attempt.
    async fn fetch_lookup_page(
        &self,
        url: url::Url,
        token: &str,
    ) -> Result<reqwest::Response, UploadError> {
        let tuning = UploadTuning::default();
        let mut attempt: u32 = 0;
        loop {
            let call = self
                .client
                .get(url.clone())
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .send();
            let result: Result<reqwest::Response, UploadError> =
                match tokio::time::timeout(tuning.request_guard, call).await {
                Ok(Ok(response)) => {
                    if response.status().is_success() {
                        return Ok(response);
                    }
                    Err(map_error_response_with(response, false).await)
                }
                Ok(Err(err)) => Err(UploadError::Network {
                    detail: describe_reqwest(&err),
                }),
                Err(_) => Err(UploadError::Network {
                    detail: format!(
                        "the Drive lookup made no progress for {:?}",
                        tuning.request_guard
                    ),
                }),
            };
            let Err(error) = result else {
                unreachable!("success returned above");
            };
            attempt += 1;
            if error.is_retryable() && attempt < DRIVE_LOOKUP_MAX_ATTEMPTS {
                let delay =
                    upload_backoff_delay_ms(attempt, error.retry_after_secs(), &tuning);
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            } else {
                return Err(error);
            }
        }
    }
}

/// Escape a Drive query literal exactly like `escapeDriveQueryLiteral` in
/// `src/search/driveSearchQuery.ts`: backslashes first, then single quotes.
fn escape_drive_query_literal(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

/// Parse one `files.list` item into the normalized lookup entry.
fn parse_child_entry(value: &serde_json::Value) -> Result<DriveChildEntry, UploadError> {
    let id = value["id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| UploadError::InvalidResponse {
            detail: "Drive files.list returned an item without id".to_string(),
        })?;
    let name = value["name"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| UploadError::InvalidResponse {
            detail: "Drive files.list returned an item without name".to_string(),
        })?;
    let mime_type = value["mimeType"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| UploadError::InvalidResponse {
            detail: "Drive files.list returned an item without mimeType".to_string(),
        })?;
    let size = value["size"]
        .as_u64()
        .or_else(|| value["size"].as_str().and_then(|raw| raw.trim().parse().ok()));
    let md5_checksum = value["md5Checksum"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let modified_time = value["modifiedTime"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    Ok(DriveChildEntry {
        id: id.to_string(),
        name: name.to_string(),
        mime_type: mime_type.to_string(),
        size,
        md5_checksum,
        modified_time,
    })
}

/// reqwest errors can embed the full URL (including the session URI, which is
/// a credential of sorts). Only the classification and a short generic cause
/// surface. Duplicated from `file_download::describe_reqwest` because P1 must
/// not modify that module; both belong in one helper once it is split.
fn describe_reqwest(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "request timed out".to_string()
    } else if err.is_connect() {
        "could not connect to Google Drive".to_string()
    } else if err.is_body() || err.is_decode() {
        "the upload stream was interrupted".to_string()
    } else if err.is_redirect() {
        "too many redirects".to_string()
    } else if err.is_builder() {
        "the upload request could not be built".to_string()
    } else {
        "a network error occurred".to_string()
    }
}

/// Turn a chunk/status response into [`ChunkOutcome`], or into the typed error
/// its status implies.
async fn chunk_outcome(
    response: reqwest::Response,
    total: u64,
) -> Result<ChunkOutcome, UploadError> {
    let status = response.status().as_u16();
    match status {
        // `308 Resume Incomplete`: the session is alive. `Range` names the last
        // byte it holds; without one it holds nothing yet.
        308 => {
            let next_offset = response
                .headers()
                .get(reqwest::header::RANGE)
                .and_then(|value| value.to_str().ok())
                .and_then(parse_range_next_offset)
                .unwrap_or(0);
            Ok(ChunkOutcome::Incomplete { next_offset })
        }
        200 | 201 => {
            let body = response.text().await.unwrap_or_default();
            parse_upload_result(&body, total).map(|file| ChunkOutcome::Complete { file })
        }
        _ => Err(map_error_response(response).await),
    }
}

/// Parse the `File` resource Drive returns when an upload completes.
///
/// `size` arrives as a JSON *string* (int64) and may be absent when `fields` was
/// not honoured; falling back to the known total keeps the reported size honest
/// instead of inventing a zero. `id` is the only field the engine cannot work
/// without.
fn parse_upload_result(body: &str, total: u64) -> Result<UploadResult, UploadError> {
    let value: serde_json::Value =
        serde_json::from_str(body).map_err(|e| UploadError::InvalidResponse {
            detail: format!("the finished upload did not return a file resource: {e}"),
        })?;
    let file_id = value["id"]
        .as_str()
        .ok_or_else(|| UploadError::InvalidResponse {
            detail: "the finished upload returned no file id".to_string(),
        })?
        .to_string();
    let size = value["size"]
        .as_u64()
        .or_else(|| value["size"].as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(total);
    Ok(UploadResult {
        file_id,
        name: value["name"].as_str().unwrap_or_default().to_string(),
        size,
        md5_checksum: value["md5Checksum"].as_str().map(|s| s.to_string()),
    })
}

/// `Range: bytes=0-42` → `43` (the byte the server wants next). A malformed
/// value is `None`, and the caller treats that as "nothing received yet".
pub fn parse_range_next_offset(value: &str) -> Option<u64> {
    let rest = value.trim();
    let rest = rest
        .strip_prefix("bytes=")
        .or_else(|| rest.strip_prefix("bytes "))?;
    // Tolerate the `bytes=0-42/100` shape some proxies emit.
    let range = rest.split('/').next()?;
    let (_, end) = range.split_once('-')?;
    end.trim().parse::<u64>().ok().map(|end| end + 1)
}

/// Map a non-2xx response onto a typed error, reading the (small) Drive error
/// body for the reason and for the rate-limit classification.
async fn map_error_response(response: reqwest::Response) -> UploadError {
    map_error_response_with(response, true).await
}

/// Same mapping, with `gone_is_session_expired` false for non-session calls
/// (`files.list`, `DELETE`): a 404 there means "file not found", never "the
/// resumable session expired".
async fn map_error_response_with(
    response: reqwest::Response,
    gone_is_session_expired: bool,
) -> UploadError {
    let status = response.status().as_u16();
    let retry_after_secs = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_retry_after_secs);
    // A Drive error body is a short JSON object, never a file body.
    let body = response.text().await.unwrap_or_default();
    let detail = if body.trim().is_empty() {
        None
    } else {
        Some(sanitize_error_detail(&body))
    };

    match status {
        404 | 410 if gone_is_session_expired => UploadError::SessionExpired,
        401 => UploadError::Auth { detail },
        // 403 with a Drive usage-limit reason is a rate limit wearing a
        // permission status; anything else is a real refusal.
        403 if body.contains("rateLimitExceeded") || body.contains("userRateLimitExceeded") => {
            UploadError::RateLimited { retry_after_secs }
        }
        429 => UploadError::RateLimited { retry_after_secs },
        _ => UploadError::Server { status, detail },
    }
}

/// `Retry-After` header value (numeric seconds only; HTTP-dates are ignored
/// rather than misread).
fn parse_retry_after_secs(value: &str) -> Option<u64> {
    value.trim().parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A literal that is obviously not a credential: the refusal tests must
    /// never carry a real token, and the message they assert must not echo it.
    const FAKE_TOKEN: &str = "fake-token-not-a-real-credential";

    /// Port 1 is closed locally, so a request that reaches the socket layer
    /// fails as `Network`. Reaching that error is exactly the defect: the
    /// bearer token was handed to a URI nobody validated.
    const OFF_ORIGIN_SESSION_URI: &str = "http://127.0.0.1:1/upload";

    #[tokio::test]
    async fn put_chunk_refuses_a_session_uri_off_the_upload_origin() {
        let transport = HttpUploadTransport::new().expect("the HTTP client should build");
        let range = ByteRange {
            start: 0,
            end: 0,
            total: 1,
        };
        let outcome = transport
            .put_chunk(
                OFF_ORIGIN_SESSION_URI,
                range,
                Bytes::from_static(b"x"),
                FAKE_TOKEN,
            )
            .await;
        assert!(
            matches!(outcome, Err(UploadError::InvalidResponse { .. })),
            "an off-origin session URI must be refused before any socket opens, got {outcome:?}"
        );
    }

    #[tokio::test]
    async fn query_status_refuses_a_session_uri_off_the_upload_origin() {
        let transport = HttpUploadTransport::new().expect("the HTTP client should build");
        let outcome = transport
            .query_status(OFF_ORIGIN_SESSION_URI, 1, FAKE_TOKEN)
            .await;
        assert!(
            matches!(outcome, Err(UploadError::InvalidResponse { .. })),
            "an off-origin session URI must be refused before any socket opens, got {outcome:?}"
        );
    }

    #[test]
    fn the_upload_origin_accepts_a_real_drive_session_uri() {
        // The shape Drive's `Location` header actually has, query string and all:
        // the origin is scheme + host + port, so the session id plays no part.
        assert!(session_uri_shares_upload_origin(
            "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc"
        ));
    }

    #[test]
    fn the_upload_origin_rejects_another_host() {
        assert!(!session_uri_shares_upload_origin(
            "https://evil.example/upload"
        ));
    }

    #[test]
    fn the_upload_origin_rejects_a_scheme_downgrade() {
        // Same host and port, weaker transport: the token must not travel in
        // cleartext, so the scheme is part of the comparison.
        assert!(!session_uri_shares_upload_origin(
            "http://www.googleapis.com/upload/drive/v3/files"
        ));
    }

    #[test]
    fn the_upload_origin_rejects_a_different_port() {
        assert!(!session_uri_shares_upload_origin(
            "https://www.googleapis.com:444/upload"
        ));
    }

    #[test]
    fn the_upload_origin_rejects_an_unparseable_uri() {
        // Not a URI at all: unprovable, so refused rather than guessed.
        assert!(!session_uri_shares_upload_origin("not a uri"));
        assert!(!session_uri_shares_upload_origin(""));
    }
}
