//! HTTP Drive half of the Drive -> Telegram copy: metadata read (with the
//! `capabilities.canDownload` gate) and bounded `Range` reads.
//!
//! The Google access token is only ever sent to the configured Drive origin:
//! redirects are followed manually with the shared `plan_redirect_hop` policy,
//! and the `X-Goog-Drive-Resource-Keys` header follows the same origin rule.
//! A 401 refreshes the token through the app's existing vault +
//! `auth::refresh_google_token` path (`ProductionTokenRefresher`) once per
//! request and retries. Tokens, refresh errors and signed URLs are never logged.

use std::sync::Arc;
use std::time::Duration;

use crate::drive_resource_key::{header_value, DRIVE_RESOURCE_KEYS_HEADER};
use crate::file_download::{ProductionTokenRefresher, TokenRefresher};
use crate::stream_proxy::{plan_redirect_hop, HopPlan};

use crate::file_download::parse_retry_after_secs;

use super::types::{
    BoxCopyFut, DriveFileMetadata, DriveMediaSource, DriveTelegramCopyError,
};

pub(crate) const DRIVE_BASE_URL: &str = "https://www.googleapis.com";
const DRIVE_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 5;
const METADATA_FIELDS: &str = "id,name,size,mimeType,capabilities(canDownload)";
const MAX_FILE_ID_LEN: usize = 128;
const MAX_METADATA_BODY_BYTES: usize = 1024 * 1024;

/// Drive file ids are `[A-Za-z0-9_-]{1,128}` (same rule as the stream proxy).
pub(crate) fn is_valid_drive_file_id(file_id: &str) -> bool {
    !file_id.is_empty()
        && file_id.len() <= MAX_FILE_ID_LEN
        && file_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn drive_file_url(base_url: &str, file_id: &str, query: &str) -> url::Url {
    let mut url = url::Url::parse(base_url)
        .unwrap_or_else(|_| url::Url::parse(DRIVE_BASE_URL).expect("constant Drive base URL"));
    url.set_path(&format!("/drive/v3/files/{file_id}"));
    url.set_query(Some(query));
    url
}

pub(crate) fn drive_metadata_url(base_url: &str, file_id: &str) -> url::Url {
    drive_file_url(
        base_url,
        file_id,
        &format!("fields={METADATA_FIELDS}&supportsAllDrives=true"),
    )
}

pub(crate) fn drive_media_url(base_url: &str, file_id: &str) -> url::Url {
    drive_file_url(base_url, file_id, "alt=media&supportsAllDrives=true")
}

/// Parse the `files.get` response, refusing anything whose
/// `capabilities.canDownload` is not literally `true`.
pub(crate) fn parse_drive_metadata(
    body: &str,
) -> Result<DriveFileMetadata, DriveTelegramCopyError> {
    let value: serde_json::Value =
        serde_json::from_str(body).map_err(|err| DriveTelegramCopyError::DriveInvalidResponse {
            detail: format!("metadata JSON could not be parsed: {err}"),
        })?;
    if value["capabilities"]["canDownload"].as_bool() != Some(true) {
        return Err(DriveTelegramCopyError::SourceNotDownloadable);
    }
    let file_id = value["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| DriveTelegramCopyError::DriveInvalidResponse {
            detail: "Drive metadata has no file id".to_string(),
        })?
        .to_string();
    let name = value["name"]
        .as_str()
        .filter(|name| !name.trim().is_empty())
        .ok_or_else(|| DriveTelegramCopyError::DriveInvalidResponse {
            detail: "Drive metadata has no file name".to_string(),
        })?
        .to_string();
    let size = value["size"]
        .as_u64()
        .or_else(|| value["size"].as_str().and_then(|s| s.trim().parse().ok()))
        .ok_or_else(|| DriveTelegramCopyError::DriveInvalidResponse {
            detail: "Drive metadata has no valid size".to_string(),
        })?;
    let mime_type = value["mimeType"]
        .as_str()
        .map(str::trim)
        .filter(|mime| !mime.is_empty())
        .unwrap_or("application/octet-stream")
        .to_string();
    Ok(DriveFileMetadata {
        file_id,
        name,
        size,
        mime_type,
    })
}

/// Never include the reqwest error string detail: it can embed the URL/token.
fn describe_reqwest(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "request timed out"
    } else if err.is_connect() {
        "could not connect to Google Drive"
    } else if err.is_body() || err.is_decode() {
        "the response stream was interrupted"
    } else if err.is_redirect() {
        "too many redirects"
    } else if err.is_builder() {
        "the request could not be built"
    } else {
        "a network error occurred"
    }
}

pub struct HttpDriveMediaSource {
    client: reqwest::Client,
    base_url: String,
    token: tokio::sync::Mutex<String>,
    refresher: Arc<dyn TokenRefresher>,
}

impl HttpDriveMediaSource {
    pub fn new(token: String) -> Result<Self, DriveTelegramCopyError> {
        Self::with_refresher(
            token,
            DRIVE_BASE_URL.to_string(),
            Arc::new(ProductionTokenRefresher),
        )
    }

    pub(crate) fn with_refresher(
        token: String,
        base_url: String,
        refresher: Arc<dyn TokenRefresher>,
    ) -> Result<Self, DriveTelegramCopyError> {
        let client = reqwest::Client::builder()
            // Redirects are followed manually so credentials only reach the
            // configured Drive origin.
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(DRIVE_REQUEST_TIMEOUT)
            .build()
            .map_err(|err| DriveTelegramCopyError::DriveNetwork {
                detail: describe_reqwest(&err).to_string(),
            })?;
        Ok(Self {
            client,
            base_url,
            token: tokio::sync::Mutex::new(token),
            refresher,
        })
    }

    async fn refresh_token_once(&self) -> Result<(), DriveTelegramCopyError> {
        match self.refresher.refresh().await {
            Ok(token) if !token.is_empty() => {
                *self.token.lock().await = token;
                log::info!("[telegram][send] Google access token refreshed");
                Ok(())
            }
            _ => {
                // Never log or surface the raw token-endpoint error.
                log::warn!("[telegram][send] Google access token refresh failed");
                Err(DriveTelegramCopyError::DriveAuth { detail: None })
            }
        }
    }

    /// GET with manual redirects and one token refresh on 401.
    async fn get(
        &self,
        url: url::Url,
        range: Option<&str>,
        resource_key_header: Option<&str>,
    ) -> Result<reqwest::Response, DriveTelegramCopyError> {
        let base = url.clone();
        let mut current = url;
        let mut hops = 0usize;
        loop {
            let plan = plan_redirect_hop(&base, &current).map_err(|reason| {
                log::warn!("[telegram][send] Drive redirect refused");
                DriveTelegramCopyError::DriveNetwork {
                    detail: reason.to_string(),
                }
            })?;
            let mut refreshed = false;
            let response = loop {
                let token = self.token.lock().await.clone();
                let mut request = self.client.get(current.clone());
                if matches!(plan, HopPlan::WithCredentials) {
                    request = request.header(
                        reqwest::header::AUTHORIZATION,
                        format!("Bearer {token}"),
                    );
                    if let Some(value) = resource_key_header {
                        request = request.header(DRIVE_RESOURCE_KEYS_HEADER, value);
                    }
                }
                if let Some(range) = range {
                    request = request.header(reqwest::header::RANGE, range);
                }
                let sent = match tokio::time::timeout(DRIVE_REQUEST_TIMEOUT, request.send()).await {
                    Ok(Ok(response)) => response,
                    Ok(Err(err)) => {
                        return Err(DriveTelegramCopyError::DriveNetwork {
                            detail: describe_reqwest(&err).to_string(),
                        })
                    }
                    Err(_) => {
                        log::warn!("[telegram][send] Drive request timed out");
                        return Err(DriveTelegramCopyError::DriveNetwork {
                            detail: "request timed out".to_string(),
                        });
                    }
                };
                if sent.status().as_u16() == 401 && !refreshed {
                    refreshed = true;
                    self.refresh_token_once().await?;
                    continue;
                }
                break sent;
            };

            if response.status().is_redirection() {
                if hops >= MAX_REDIRECTS {
                    return Err(DriveTelegramCopyError::DriveNetwork {
                        detail: format!("exceeded {MAX_REDIRECTS} redirects"),
                    });
                }
                let location = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|value| value.to_str().ok())
                    .ok_or_else(|| DriveTelegramCopyError::DriveInvalidResponse {
                        detail: "Drive redirect has no Location header".to_string(),
                    })?;
                let next = current.join(location).map_err(|_| {
                    DriveTelegramCopyError::DriveInvalidResponse {
                        detail: "Drive redirect has an invalid Location header".to_string(),
                    }
                })?;
                plan_redirect_hop(&base, &next).map_err(|reason| {
                    log::warn!("[telegram][send] Drive redirect refused");
                    DriveTelegramCopyError::DriveNetwork {
                        detail: reason.to_string(),
                    }
                })?;
                current = next;
                hops += 1;
                continue;
            }
            return Ok(response);
        }
    }

    async fn read_at_most(
        &self,
        mut response: reqwest::Response,
        max_len: usize,
    ) -> Result<Vec<u8>, DriveTelegramCopyError> {
        let mut out = Vec::with_capacity(max_len.min(64 * 1024));
        while out.len() < max_len {
            match tokio::time::timeout(DRIVE_REQUEST_TIMEOUT, response.chunk()).await {
                Ok(Ok(Some(chunk))) => {
                    let take = (max_len - out.len()).min(chunk.len());
                    out.extend_from_slice(&chunk[..take]);
                    if take < chunk.len() {
                        break;
                    }
                }
                Ok(Ok(None)) => break,
                Ok(Err(err)) => {
                    return Err(DriveTelegramCopyError::DriveNetwork {
                        detail: describe_reqwest(&err).to_string(),
                    })
                }
                Err(_) => {
                    log::warn!("[telegram][send] Drive response body timed out");
                    return Err(DriveTelegramCopyError::DriveNetwork {
                        detail: "response body timed out".to_string(),
                    });
                }
            }
        }
        Ok(out)
    }

    fn map_status_error(status: reqwest::StatusCode, retry_after: Option<u64>) -> DriveTelegramCopyError {
        match status.as_u16() {
            404 | 410 => DriveTelegramCopyError::DriveNotFound,
            401 => DriveTelegramCopyError::DriveAuth { detail: None },
            429 => DriveTelegramCopyError::DriveRateLimited {
                retry_after_secs: retry_after,
            },
            code => DriveTelegramCopyError::DriveServer { status: code },
        }
    }
}

impl DriveMediaSource for HttpDriveMediaSource {
    fn fetch_metadata<'a>(
        &'a self,
        file_id: &'a str,
        resource_key: Option<&'a str>,
    ) -> BoxCopyFut<'a, Result<DriveFileMetadata, DriveTelegramCopyError>> {
        Box::pin(async move {
            if !is_valid_drive_file_id(file_id) {
                return Err(DriveTelegramCopyError::InvalidRequest(
                    "invalid Drive file id".to_string(),
                ));
            }
            let url = drive_metadata_url(&self.base_url, file_id);
            let resource_key_header = header_value(file_id, resource_key);
            let response = self
                .get(url, None, resource_key_header.as_deref())
                .await?;
            let status = response.status();
            if !status.is_success() {
                let retry_after = response
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(parse_retry_after_secs);
                let error = Self::map_status_error(status, retry_after);
                if matches!(&error, DriveTelegramCopyError::DriveRateLimited { .. }) {
                    return Err(error);
                }
                if status.as_u16() == 403 {
                    let body = self
                        .read_at_most(response, MAX_METADATA_BODY_BYTES)
                        .await
                        .unwrap_or_default();
                    let text = String::from_utf8_lossy(&body);
                    if text.contains("rateLimitExceeded") || text.contains("userRateLimitExceeded") {
                        return Err(DriveTelegramCopyError::DriveRateLimited {
                            retry_after_secs: retry_after,
                        });
                    }
                    return Err(DriveTelegramCopyError::DriveServer { status: 403 });
                }
                return Err(error);
            }
            let body = self.read_at_most(response, MAX_METADATA_BODY_BYTES).await?;
            let text = String::from_utf8(body).map_err(|_| {
                DriveTelegramCopyError::DriveInvalidResponse {
                    detail: "metadata response is not UTF-8".to_string(),
                }
            })?;
            parse_drive_metadata(&text)
        })
    }

    fn read_range<'a>(
        &'a self,
        file_id: &'a str,
        resource_key: Option<&'a str>,
        offset: u64,
        len: u32,
    ) -> BoxCopyFut<'a, Result<Vec<u8>, DriveTelegramCopyError>> {
        Box::pin(async move {
            if !is_valid_drive_file_id(file_id) {
                return Err(DriveTelegramCopyError::InvalidRequest(
                    "invalid Drive file id".to_string(),
                ));
            }
            if len == 0 {
                return Err(DriveTelegramCopyError::InvalidRequest(
                    "empty Drive range".to_string(),
                ));
            }
            let end = offset
                .checked_add(u64::from(len) - 1)
                .ok_or_else(|| DriveTelegramCopyError::InvalidRequest(
                    "Drive range overflow".to_string(),
                ))?;
            let url = drive_media_url(&self.base_url, file_id);
            let range_header = format!("bytes={offset}-{end}");
            let resource_key_header = header_value(file_id, resource_key);
            let response = self
                .get(url, Some(&range_header), resource_key_header.as_deref())
                .await?;
            let status = response.status();
            if !status.is_success() {
                let retry_after = response
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(parse_retry_after_secs);
                return Err(Self::map_status_error(status, retry_after));
            }
            if status.as_u16() == 200 && offset > 0 {
                return Err(DriveTelegramCopyError::DriveInvalidResponse {
                    detail: "Drive ignored the Range header".to_string(),
                });
            }
            self.read_at_most(response, len as usize).await
        })
    }
}
