//! Permanent HHPanda show covers on disk.
//!
//! Covers live under `<app_data_dir>/v1-covers/<slug>.<ext>` and are
//! NEVER deleted or overwritten: once a show has a cover file, every later
//! cache call returns the existing path without touching disk or network.
//! (Unlike the app's `covers` cache under app_cache_dir, which the GC and
//! `clear_thumbnail_dir` manage.)
//!
//! Security: the renderer supplies both slug and URL, so the slug must match
//! `[A-Za-z0-9_-]{1,200}` (no path separators / traversal), the URL must be
//! HTTPS on the hhpanda.st allowlist (no SSRF to localhost/LAN/file), redirects
//! are re-checked against the same allowlist, the response body is capped at
//! [`MAX_COVER_BYTES`] while streaming, and the bytes must sniff as a real
//! raster image (magic JPEG/PNG/WebP/AVIF/GIF, never SVG/HTML).

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::OnceLock;
use std::time::Duration;

use futures_util::StreamExt;
use tauri::Manager;

use super::client::{TransportError, TransportErrorKind, USER_AGENT};
use super::error::{ErrorCode, HhpandaError};
use super::parse::{normalize_thumbnail_url, validate_slug};

pub(crate) const HHPANDA_COVERS_DIR: &str = "hhpanda-covers";
pub(crate) const COVER_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "avif", "gif"];
pub(crate) const MAX_COVER_BYTES: usize = 8 * 1024 * 1024;
const TMP_SUFFIX: &str = ".tmp";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 5;
const RETRY_MAX: u32 = 2;
const RETRY_BASE_DELAY_MS: u64 = 300;

static HHPANDA_COVERS_ROOT: OnceLock<PathBuf> = OnceLock::new();

#[derive(Debug, Clone)]
pub(crate) struct CoverFetchResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub content_length: Option<u64>,
    pub body: Vec<u8>,
}

pub(crate) trait CoverFetcher: Send + Sync {
    fn fetch(
        &self,
        url: &str,
    ) -> Pin<Box<dyn Future<Output = Result<CoverFetchResponse, TransportError>> + Send + '_>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CoverReadError {
    BadPath,
    NotFound,
    Io,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImageKind {
    Jpeg,
    Png,
    Webp,
    Avif,
    Gif,
}

impl ImageKind {
    fn ext(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Webp => "webp",
            Self::Avif => "avif",
            Self::Gif => "gif",
        }
    }
}

/// Initialized from `lib.rs` `setup` with `<app_data_dir>/v1-covers`.
pub fn init_hhpanda_covers_root(root: PathBuf) {
    if HHPANDA_COVERS_ROOT.set(root).is_err() {
        log::warn!("[video-source-1] covers root already initialized");
    }
}

fn cover_error(stage: &'static str, detail: impl Into<String>) -> HhpandaError {
    HhpandaError::new(ErrorCode::CoverFailed, stage, detail)
}

fn io_error(
    stage: &'static str,
    action: &str,
    _path: &Path,
    error: &std::io::Error,
) -> HhpandaError {
    cover_error(stage, format!("{action} failed: {error}"))
}

fn sniff_image_kind(bytes: &[u8]) -> Option<ImageKind> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(ImageKind::Jpeg);
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some(ImageKind::Png);
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(ImageKind::Gif);
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageKind::Webp);
    }
    // ISO-BMFF `ftyp` box: accept the AVIF/HEIF still-image brands only.
    if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && matches!(&bytes[8..12], b"avif" | b"avis" | b"mif1" | b"heic")
    {
        return Some(ImageKind::Avif);
    }
    None
}

fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

/// Existing cover for `slug`: prefer the resized thumb, then any allowed
/// original extension. Never overwrites: the first file found wins even if it
/// came from an older URL.
fn existing_cover_path(root: &Path, slug: &str) -> Option<PathBuf> {
    let thumb = root.join(format!(
        "{slug}{}.{}",
        crate::cover_resize::THUMB_STEM_SUFFIX,
        crate::cover_resize::THUMB_EXT
    ));
    if let Ok(meta) = std::fs::metadata(&thumb) {
        if meta.is_file() {
            return Some(thumb);
        }
    }
    for ext in COVER_EXTS {
        let candidate = root.join(format!("{slug}.{ext}"));
        match std::fs::metadata(&candidate) {
            Ok(meta) if meta.is_file() => return Some(candidate),
            _ => {}
        }
    }
    None
}

fn validate_image_kind(response: &CoverFetchResponse) -> Result<ImageKind, HhpandaError> {
    if let Some(content_type) = response.content_type.as_deref() {
        if !content_type
            .trim()
            .to_ascii_lowercase()
            .starts_with("image/")
        {
            return Err(cover_error(
                "cover_validate",
                format!("unsupported content-type {}", content_type.trim()),
            ));
        }
    }
    if response.body.is_empty() {
        return Err(cover_error("cover_validate", "empty cover body"));
    }
    if response.body.len() > MAX_COVER_BYTES {
        return Err(cover_error(
            "cover_validate",
            format!("cover exceeds max size {} bytes", MAX_COVER_BYTES),
        ));
    }
    sniff_image_kind(&response.body).ok_or_else(|| {
        cover_error(
            "cover_validate",
            "body magic bytes are not a supported image (jpeg/png/webp/avif/gif)",
        )
    })
}

async fn sleep_backoff(attempt: u32) {
    let delay = Duration::from_millis(RETRY_BASE_DELAY_MS) * (1u32 << attempt.min(4));
    tokio::time::sleep(delay).await;
}

async fn fetch_cover_with_retry<F: CoverFetcher>(
    fetcher: &F,
    url: &str,
) -> Result<CoverFetchResponse, HhpandaError> {
    let mut attempt: u32 = 0;
    loop {
        match fetcher.fetch(url).await {
            Ok(response) => {
                let retryable = response.status == 429 || (500..600).contains(&response.status);
                if retryable && attempt < RETRY_MAX {
                    let class = if response.status == 429 {
                        "rate-limited"
                    } else {
                        "http-status"
                    };
                    log::warn!(
                        "[video-source-1] cover HTTP {} ({class}) retry {}/{}",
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
                        "[video-source-1] cover failed ({}) retry {}/{}: {error}",
                        error.class(),
                        attempt + 1,
                        RETRY_MAX
                    );
                    sleep_backoff(attempt).await;
                    attempt += 1;
                    continue;
                }
                return Err(cover_error(
                    "cover_fetch",
                    format!("cover GET failed: {error}"),
                ));
            }
        }
    }
}

fn write_cover_atomic(
    root: &Path,
    slug: &str,
    kind: ImageKind,
    bytes: &[u8],
) -> Result<PathBuf, HhpandaError> {
    std::fs::create_dir_all(root)
        .map_err(|error| io_error("cover_write", "create dir for", root, &error))?;
    let ext = kind.ext();
    let dest = root.join(format!("{slug}.{ext}"));
    let tmp = root.join(format!("{slug}.{ext}{TMP_SUFFIX}"));
    if let Err(error) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(io_error("cover_write", "write", &tmp, &error));
    }
    if let Err(error) = std::fs::rename(&tmp, &dest) {
        // A concurrent cache call may have won the race: keep its file and
        // drop only our temporary file.
        let _ = std::fs::remove_file(&tmp);
        if dest.is_file() {
            return Ok(dest);
        }
        return Err(io_error("cover_write", "rename", &dest, &error));
    }
    Ok(dest)
}

pub(crate) async fn cache_cover_in<F: CoverFetcher>(
    root: &Path,
    fetcher: &F,
    slug: &str,
    url: &str,
) -> Result<PathBuf, HhpandaError> {
    let slug = validate_slug(slug)?;
    let url = normalize_thumbnail_url(url).ok_or_else(|| {
        HhpandaError::new(
            ErrorCode::InvalidInput,
            "cover_url",
            "cover URL must use the allowed HTTPS source",
        )
    })?;
    if let Some(existing) = existing_cover_path(root, &slug) {
        return Ok(existing);
    }
    let response = fetch_cover_with_retry(fetcher, &url).await?;
    if !(200..300).contains(&response.status) {
        if matches!(response.status, 404 | 410) {
            log::debug!("[video-source-1] cover missing HTTP {}", response.status);
            return Err(HhpandaError::new(
                ErrorCode::CoverNotFound,
                "cover_fetch",
                format!("cover GET HTTP {}", response.status),
            ));
        }
        return Err(cover_error(
            "cover_fetch",
            format!("cover GET HTTP {}", response.status),
        ));
    }
    if let Some(length) = response.content_length {
        if length > MAX_COVER_BYTES as u64 {
            return Err(cover_error(
                "cover_validate",
                format!("cover exceeds max size {} bytes", MAX_COVER_BYTES),
            ));
        }
    }
    let kind = validate_image_kind(&response)?;
    let root_owned = root.to_path_buf();
    let slug_owned = slug.clone();
    let body = response.body;
    let (path, written_ext, byte_len) = tokio::task::spawn_blocking(move || {
        let processed = crate::cover_resize::resize_cover_bytes(&body);
        let written_len = processed.len();
        if processed == body {
            let path = write_cover_atomic(&root_owned, &slug_owned, kind, &body)?;
            Ok::<_, HhpandaError>((path, kind.ext(), written_len))
        } else {
            let path = crate::cover_resize::write_thumb_atomic(&root_owned, &slug_owned, &processed)
                .map_err(|error| {
                    cover_error("cover_write", format!("write thumb failed: {error}"))
                })?;
            Ok((path, "thumb.jpg", written_len))
        }
    })
    .await
    .map_err(|error| cover_error("cover_write", format!("write task failed: {error}")))??;
    log::info!(
        "[video-source-1] cover cached ext={} bytes={}",
        written_ext,
        byte_len
    );
    Ok(path)
}

pub(crate) async fn cache_cover_command(
    app: &tauri::AppHandle,
    slug: &str,
    url: &str,
) -> Result<String, HhpandaError> {
    // Validate input before resolving paths or creating the HTTP client so a
    // bad renderer request never reaches the network.
    validate_slug(slug)?;
    if normalize_thumbnail_url(url).is_none() {
        return Err(HhpandaError::new(
            ErrorCode::InvalidInput,
            "cover_url",
            "cover URL must use the allowed HTTPS source",
        ));
    }
    let data_dir = app.path().app_data_dir().map_err(|error| {
        HhpandaError::new(
            ErrorCode::Internal,
            "cover_dir",
            format!("app_data_dir unavailable: {error}"),
        )
    })?;
    let root = data_dir.join(HHPANDA_COVERS_DIR);
    let fetcher = ReqwestCoverFetcher::new()?;
    let path = cache_cover_in(&root, &fetcher, slug, url).await?;
    Ok(path.to_string_lossy().into_owned())
}

pub(crate) fn read_cover_from_root(
    root: &Path,
    path_param: &str,
) -> Result<(Vec<u8>, &'static str), CoverReadError> {
    // Only the file NAME is taken from the renderer-supplied path and joined
    // under the trusted covers root, so `..` or an arbitrary directory can
    // never escape the folder. The name must be `<valid slug>.<allowed ext>`
    // or `<valid slug>.thumb.jpg`.
    let file_name = Path::new(path_param)
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or(CoverReadError::BadPath)?;
    let (stem, ext) = file_name.rsplit_once('.').ok_or(CoverReadError::BadPath)?;
    let ext = ext.to_ascii_lowercase();
    if let Some(slug) = stem.strip_suffix(crate::cover_resize::THUMB_STEM_SUFFIX) {
        if ext != crate::cover_resize::THUMB_EXT || validate_slug(slug).is_err() {
            return Err(CoverReadError::BadPath);
        }
        return crate::cover_resize::read_cover_file(
            root,
            slug,
            crate::cover_resize::THUMB_EXT,
            crate::cover_resize::THUMB_MIME,
            true,
            "[video-source-1] cover",
        );
    }
    if validate_slug(stem).is_err() {
        return Err(CoverReadError::BadPath);
    }
    let mime = mime_for_ext(&ext).ok_or(CoverReadError::BadPath)?;
    crate::cover_resize::read_cover_file(
        root,
        stem,
        &ext,
        mime,
        false,
        "[video-source-1] cover",
    )
}

pub(crate) fn read_hhpanda_cover(
    path_param: &str,
) -> Result<(Vec<u8>, &'static str), CoverReadError> {
    let root = HHPANDA_COVERS_ROOT.get().ok_or(CoverReadError::Io)?;
    read_cover_from_root(root, path_param)
}

pub(crate) struct ReqwestCoverFetcher {
    client: reqwest::Client,
}

impl ReqwestCoverFetcher {
    pub(crate) fn new() -> Result<Self, HhpandaError> {
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= MAX_REDIRECTS {
                    return attempt.error("too many redirects");
                }
                if normalize_thumbnail_url(attempt.url().as_str()).is_none() {
                    return attempt.error("redirect to disallowed host");
                }
                attempt.follow()
            }))
            .build()
            .map_err(|error| {
                HhpandaError::new(
                    ErrorCode::Network,
                    "cover_client",
                    error.without_url().to_string(),
                )
            })?;
        Ok(Self { client })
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
                .header("Accept", "image/avif,image/webp,image/*,*/*;q=0.8")
                .header("Referer", "https://hhpanda.st/")
                .send()
                .await
                .map_err(classify_reqwest_error)?;
            let status = response.status().as_u16();
            let content_type = response
                .headers()
                .get("content-type")
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let content_length = response
                .headers()
                .get("content-length")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<u64>().ok());
            if !(200..300).contains(&status) {
                return Ok(CoverFetchResponse {
                    status,
                    content_type,
                    content_length,
                    body: Vec::new(),
                });
            }
            if let Some(length) = content_length {
                if length > MAX_COVER_BYTES as u64 {
                    return Err(TransportError::new(
                        TransportErrorKind::Other,
                        "cover exceeds max size",
                    ));
                }
            }
            let mut body = Vec::new();
            let mut stream = response.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(classify_reqwest_error)?;
                if body.len() + chunk.len() > MAX_COVER_BYTES {
                    return Err(TransportError::new(
                        TransportErrorKind::Other,
                        "cover exceeds max size",
                    ));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(CoverFetchResponse {
                status,
                content_type,
                content_length,
                body,
            })
        })
    }
}
