//! Permanent Video source 3 show covers on disk.
//!
//! Posters live under `<app_data_dir>/source3-covers/<vs3_id>.<ext>` and are
//! never overwritten: once a cover exists, later cache calls return it without
//! touching disk or network. The poster URL comes from the server-side source
//! registry (never from the renderer); response bytes are capped and sniffed
//! by magic number (JPEG/PNG/WebP), never by extension/content-type.

use std::future::Future;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::OnceLock;
use std::time::Duration;

use flate2::read::GzDecoder;
use futures_util::StreamExt;
use tauri::Manager;

use super::client::{TransportError, TransportErrorKind, USER_AGENT};
use super::error::{ErrorCode, Source3Error};
pub(crate) use crate::hhpanda::cover::CoverReadError;

pub(crate) const SOURCE3_COVERS_DIR: &str = "source3-covers";
pub(crate) const COVER_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp"];
pub(crate) const MAX_COVER_BYTES: usize = 8 * 1024 * 1024;
const TMP_SUFFIX: &str = ".tmp";
const MAX_POSTER_URL_LEN: usize = 2048;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 5;
const RETRY_MAX: u32 = 2;
const RETRY_BASE_DELAY_MS: u64 = 300;

static SOURCE3_COVERS_ROOT: OnceLock<PathBuf> = OnceLock::new();

#[derive(Debug, Clone)]
pub(crate) struct CoverFetchResponse {
    pub status: u16,
    #[allow(dead_code)]
    pub content_type: Option<String>,
    pub content_length: Option<u64>,
    pub content_encoding: Option<String>,
    pub body: Vec<u8>,
}

pub(crate) trait CoverFetcher: Send + Sync {
    fn fetch(
        &self,
        url: &str,
    ) -> Pin<Box<dyn Future<Output = Result<CoverFetchResponse, TransportError>> + Send + '_>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageKind {
    Jpeg,
    Png,
    Webp,
}

impl ImageKind {
    pub(crate) fn ext(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Webp => "webp",
        }
    }
}

fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

pub(crate) fn sniff_image_kind(bytes: &[u8]) -> Option<ImageKind> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(ImageKind::Jpeg);
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some(ImageKind::Png);
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageKind::Webp);
    }
    None
}

/// Initialized from `lib.rs` setup with `<app_data_dir>/source3-covers`.
pub fn init_source3_covers_root(root: PathBuf) {
    if SOURCE3_COVERS_ROOT.set(root).is_err() {
        log::warn!("[video-source-3] covers root already initialized");
    }
}

fn cover_error(stage: &'static str, detail: impl Into<String>) -> Source3Error {
    Source3Error::new(ErrorCode::CoverFailed, stage, detail)
}

fn invalid_input(stage: &'static str, detail: impl Into<String>) -> Source3Error {
    Source3Error::new(ErrorCode::InvalidInput, stage, detail)
}

fn io_error(stage: &'static str, action: &str, error: &std::io::Error) -> Source3Error {
    cover_error(stage, format!("{action} failed: {error}"))
}

fn validate_cover_id(id: &str) -> Result<(), Source3Error> {
    if crate::source_registry::is_canonical_opaque_id("vs3_", id) {
        Ok(())
    } else {
        Err(invalid_input("cover_id", "invalid cover identifier"))
    }
}

fn validate_poster_url(raw: &str) -> Result<String, Source3Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_POSTER_URL_LEN
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
    {
        return Err(invalid_input("cover_url", "poster must be a non-empty URL"));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| invalid_input("cover_url", "poster URL is invalid"))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(invalid_input(
            "cover_url",
            "poster URL must be http(s) without credentials",
        ));
    }
    if parsed.path().contains("//")
        || parsed
            .path()
            .split('/')
            .any(|segment| segment == "." || segment == "..")
    {
        return Err(invalid_input("cover_url", "poster path is not normalized"));
    }
    Ok(trimmed.to_string())
}

fn existing_cover_path(root: &Path, id: &str) -> Option<PathBuf> {
    let thumb = root.join(format!(
        "{id}{}.{}",
        crate::cover_resize::THUMB_STEM_SUFFIX,
        crate::cover_resize::THUMB_EXT
    ));
    if let Ok(meta) = std::fs::metadata(&thumb) {
        if meta.is_file() {
            return Some(thumb);
        }
    }
    for ext in COVER_EXTS {
        let candidate = root.join(format!("{id}.{ext}"));
        match std::fs::metadata(&candidate) {
            Ok(meta) if meta.is_file() => return Some(candidate),
            _ => {}
        }
    }
    None
}

fn decode_cover_body(
    body: Vec<u8>,
    content_encoding: Option<&str>,
) -> Result<Vec<u8>, Source3Error> {
    let encoding = content_encoding.unwrap_or("").trim().to_ascii_lowercase();
    match encoding.as_str() {
        "" | "identity" => {
            if body.len() > MAX_COVER_BYTES {
                return Err(cover_error(
                    "cover_validate",
                    format!("cover exceeds max size {MAX_COVER_BYTES} bytes"),
                ));
            }
            Ok(body)
        }
        "gzip" | "x-gzip" => {
            let mut out = Vec::new();
            let mut decoder = GzDecoder::new(body.as_slice()).take(MAX_COVER_BYTES as u64 + 1);
            decoder
                .read_to_end(&mut out)
                .map_err(|_| cover_error("cover_decode", "gzip decode failed"))?;
            if out.len() > MAX_COVER_BYTES {
                return Err(cover_error(
                    "cover_validate",
                    format!("cover exceeds max size {MAX_COVER_BYTES} bytes"),
                ));
            }
            Ok(out)
        }
        _ => Err(cover_error("cover_decode", "unsupported content-encoding")),
    }
}

async fn sleep_backoff(attempt: u32) {
    let delay = Duration::from_millis(RETRY_BASE_DELAY_MS) * (1u32 << attempt.min(4));
    tokio::time::sleep(delay).await;
}

async fn fetch_cover_with_retry<F: CoverFetcher>(
    fetcher: &F,
    url: &str,
) -> Result<CoverFetchResponse, Source3Error> {
    let mut attempt: u32 = 0;
    loop {
        match fetcher.fetch(url).await {
            Ok(response) => {
                let retryable = response.status == 429 || (500..600).contains(&response.status);
                if retryable && attempt < RETRY_MAX {
                    log::warn!(
                        "[video-source-3] cover HTTP {} retry {}/{}",
                        response.status,
                        attempt + 1,
                        RETRY_MAX
                    );
                    sleep_backoff(attempt).await;
                    attempt += 1;
                    continue;
                }
                return Ok(response);
            }
            Err(error) => {
                let retryable = matches!(
                    error.kind,
                    TransportErrorKind::Connect | TransportErrorKind::Timeout
                );
                if retryable && attempt < RETRY_MAX {
                    log::warn!(
                        "[video-source-3] cover failed ({}) retry {}/{}",
                        error.class(),
                        attempt + 1,
                        RETRY_MAX
                    );
                    sleep_backoff(attempt).await;
                    attempt += 1;
                    continue;
                }
                return Err(cover_error("cover_fetch", "cover GET failed"));
            }
        }
    }
}

fn write_cover_atomic(
    root: &Path,
    id: &str,
    kind: ImageKind,
    bytes: &[u8],
) -> Result<PathBuf, Source3Error> {
    std::fs::create_dir_all(root).map_err(|error| io_error("cover_write", "create dir", &error))?;
    let ext = kind.ext();
    let dest = root.join(format!("{id}.{ext}"));
    let tmp = root.join(format!("{id}.{ext}{TMP_SUFFIX}"));
    if let Err(error) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(io_error("cover_write", "write", &error));
    }
    if let Err(error) = std::fs::rename(&tmp, &dest) {
        // A concurrent cache call may have won the race: keep its file and
        // drop only our temporary file.
        let _ = std::fs::remove_file(&tmp);
        if dest.is_file() {
            return Ok(dest);
        }
        return Err(io_error("cover_write", "rename", &error));
    }
    Ok(dest)
}

pub(crate) async fn cache_cover_in<F: CoverFetcher>(
    root: &Path,
    fetcher: &F,
    id: &str,
    poster_url: &str,
) -> Result<PathBuf, Source3Error> {
    validate_cover_id(id)?;
    if let Some(existing) = existing_cover_path(root, id) {
        return Ok(existing);
    }
    let url = validate_poster_url(poster_url)?;
    let response = fetch_cover_with_retry(fetcher, &url).await?;
    let CoverFetchResponse {
        status,
        content_type: _,
        content_length,
        content_encoding,
        body,
    } = response;
    if !(200..300).contains(&status) {
        if matches!(status, 404 | 410) {
            log::debug!("[video-source-3] cover missing HTTP {status}");
            return Err(Source3Error::new(
                ErrorCode::CoverNotFound,
                "cover_fetch",
                format!("cover GET HTTP {status}"),
            ));
        }
        return Err(cover_error(
            "cover_fetch",
            format!("cover GET HTTP {status}"),
        ));
    }
    if let Some(length) = content_length {
        if length > MAX_COVER_BYTES as u64 {
            return Err(cover_error(
                "cover_validate",
                format!("cover exceeds max size {MAX_COVER_BYTES} bytes"),
            ));
        }
    }
    let body = decode_cover_body(body, content_encoding.as_deref())?;
    if body.is_empty() {
        return Err(cover_error("cover_validate", "empty cover body"));
    }
    let kind = sniff_image_kind(&body).ok_or_else(|| {
        cover_error(
            "cover_validate",
            "body magic bytes are not a supported image (jpeg/png/webp)",
        )
    })?;
    let root_owned = root.to_path_buf();
    let id_owned = id.to_string();
    let (path, written_ext, byte_len) = tokio::task::spawn_blocking(move || {
        let processed = crate::cover_resize::resize_cover_bytes(&body);
        let written_len = processed.len();
        if processed == body {
            let path = write_cover_atomic(&root_owned, &id_owned, kind, &body)?;
            Ok::<_, Source3Error>((path, kind.ext(), written_len))
        } else {
            let path = crate::cover_resize::write_thumb_atomic(&root_owned, &id_owned, &processed)
                .map_err(|error| io_error("cover_write", "write thumb", &error))?;
            Ok((path, "thumb.jpg", written_len))
        }
    })
    .await
    .map_err(|error| cover_error("cover_write", format!("write task failed: {error}")))??;
    log::info!(
        "[video-source-3] cover cached ext={} bytes={}",
        written_ext,
        byte_len
    );
    Ok(path)
}

pub(crate) async fn cache_cover_command(
    app: &tauri::AppHandle,
    id: &str,
    poster_url: &str,
) -> Result<String, Source3Error> {
    validate_cover_id(id)?;
    let data_dir = app.path().app_data_dir().map_err(|error| {
        Source3Error::new(
            ErrorCode::Internal,
            "cover_dir",
            format!("app_data_dir unavailable: {error}"),
        )
    })?;
    let root = data_dir.join(SOURCE3_COVERS_DIR);
    if let Some(existing) = existing_cover_path(&root, id) {
        return Ok(existing.to_string_lossy().into_owned());
    }
    let fetcher = ReqwestCoverFetcher::new()?;
    let path = cache_cover_in(&root, &fetcher, id, poster_url).await?;
    Ok(path.to_string_lossy().into_owned())
}

pub(crate) fn read_cover_from_root(
    root: &Path,
    path_param: &str,
) -> Result<(Vec<u8>, &'static str), CoverReadError> {
    // Only the file NAME is taken from the renderer-supplied path and joined
    // under the trusted covers root, so `..` or an arbitrary directory can
    // never escape the folder. The name must be `<vs3_id>.<allowed ext>` or
    // `<vs3_id>.thumb.jpg`.
    let file_name = Path::new(path_param)
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or(CoverReadError::BadPath)?;
    let (stem, ext) = file_name.rsplit_once('.').ok_or(CoverReadError::BadPath)?;
    let ext = ext.to_ascii_lowercase();
    if let Some(id) = stem.strip_suffix(crate::cover_resize::THUMB_STEM_SUFFIX) {
        if ext != crate::cover_resize::THUMB_EXT
            || !crate::source_registry::is_canonical_opaque_id("vs3_", id)
        {
            return Err(CoverReadError::BadPath);
        }
        return crate::cover_resize::read_cover_file(
            root,
            id,
            crate::cover_resize::THUMB_EXT,
            crate::cover_resize::THUMB_MIME,
            true,
            "[video-source-3] cover",
        );
    }
    if !crate::source_registry::is_canonical_opaque_id("vs3_", stem) {
        return Err(CoverReadError::BadPath);
    }
    let mime = mime_for_ext(&ext).ok_or(CoverReadError::BadPath)?;
    crate::cover_resize::read_cover_file(
        root,
        stem,
        &ext,
        mime,
        false,
        "[video-source-3] cover",
    )
}

pub(crate) fn read_source3_cover(
    path_param: &str,
) -> Result<(Vec<u8>, &'static str), CoverReadError> {
    let root = SOURCE3_COVERS_ROOT.get().ok_or(CoverReadError::Io)?;
    read_cover_from_root(root, path_param)
}

pub(crate) struct ReqwestCoverFetcher {
    client: reqwest::Client,
}

impl ReqwestCoverFetcher {
    pub(crate) fn new() -> Result<Self, Source3Error> {
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .use_rustls_tls()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
            .build()
            .map_err(|_| cover_error("cover_client", "cover client init failed"))?;
        Ok(Self { client })
    }
}

impl CoverFetcher for ReqwestCoverFetcher {
    fn fetch(
        &self,
        url: &str,
    ) -> Pin<Box<dyn Future<Output = Result<CoverFetchResponse, TransportError>> + Send + '_>> {
        let url = url.to_string();
        Box::pin(async move {
            let response = self
                .client
                .get(&url)
                .header(reqwest::header::ACCEPT_ENCODING, "identity")
                .send()
                .await
                .map_err(classify_reqwest_error)?;
            let status = response.status().as_u16();
            let headers = response.headers();
            let content_type = headers
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let content_encoding = headers
                .get(reqwest::header::CONTENT_ENCODING)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let content_length = headers
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<u64>().ok());
            if let Some(length) = content_length {
                if length > MAX_COVER_BYTES as u64 {
                    return Ok(CoverFetchResponse {
                        status,
                        content_type,
                        content_length,
                        content_encoding,
                        body: Vec::new(),
                    });
                }
            }
            let mut body = Vec::new();
            let mut stream = response.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(classify_reqwest_error)?;
                if body.len() + chunk.len() > MAX_COVER_BYTES {
                    return Err(TransportError::new(
                        TransportErrorKind::Other,
                        "cover exceeds maximum size",
                    ));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(CoverFetchResponse {
                status,
                content_type,
                content_length,
                content_encoding,
                body,
            })
        })
    }
}

fn classify_reqwest_error(error: reqwest::Error) -> TransportError {
    let kind = if error.is_timeout() {
        TransportErrorKind::Timeout
    } else if error.is_connect() {
        TransportErrorKind::Connect
    } else {
        TransportErrorKind::Other
    };
    let class = crate::log_redaction::reqwest_error_class(&error);
    let detail = crate::log_redaction::sanitized_reqwest_error(error);
    TransportError::new(kind, detail).with_class(class)
}
