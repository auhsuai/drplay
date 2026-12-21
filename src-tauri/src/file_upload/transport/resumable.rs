//! Real HTTP transport: the resumable-session client and its origin guard.

use bytes::Bytes;
use futures_util::future::BoxFuture;

use super::super::constants::{
    DRIVE_LOOKUP_CORPORA, DRIVE_LOOKUP_FIELDS, DRIVE_LOOKUP_MAX_ATTEMPTS, DRIVE_LOOKUP_MAX_PAGES,
    DRIVE_LOOKUP_PAGE_SIZE, FILE_FIELDS_QUERY, FILES_URL, GENERATE_IDS_QUERY, GENERATE_IDS_URL,
    HEADER_UPLOAD_LENGTH, HEADER_UPLOAD_MIME, IDLE_TIMEOUT, SESSION_DELETE_TIMEOUT,
    UPLOAD_CONTENT_TYPE, UPLOAD_URL,
};
use super::super::retry::{upload_backoff_delay_ms, UploadTuning};
use super::super::types::{
    ByteRange, ChunkOutcome, DriveChildEntry, InitiateOutcome, UploadError, UploadRequest,
    UploadResult,
};
use super::errors::{
    chunk_outcome, describe_reqwest, map_error_response, map_error_response_with,
    parse_upload_result,
};
use super::types::{initiate_url, replace_metadata_json, upload_metadata_json, UploadTransport};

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
pub(super) fn session_uri_shares_upload_origin(uri: &str) -> bool {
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
