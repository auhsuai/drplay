//! Permanent SieuTamPhim show posters on disk (Slice S5a).
//!
//! Posters live under `<app_data_dir>/v2-covers/<slug>.<ext>` and are NEVER
//! deleted or overwritten: once a show has a poster file, every later cache
//! call returns the existing path without touching disk or network.
//!
//! Security: the renderer supplies both slug and poster path/URL, so the slug
//! must match `[A-Za-z0-9_-]{1,200}`, the poster must stay on the currently
//! resolved base origin (no other host/port/credentials; redirects are
//! re-checked against the same origin), the response body is capped at
//! [`MAX_COVER_BYTES`] while streaming, and the bytes must sniff as WebP/JPEG/
//! PNG magic.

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
use super::error::{ErrorCode, StpError};
use super::parse::validate_slug;
pub(crate) use crate::hhpanda::cover::CoverReadError;

pub(crate) const STP_COVERS_DIR: &str = "stp-covers";
pub(crate) const COVER_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp"];
pub(crate) const MAX_COVER_BYTES: usize = 8 * 1024 * 1024;
const TMP_SUFFIX: &str = ".tmp";
const MAX_POSTER_INPUT_LEN: usize = 2048;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 5;
const RETRY_MAX: u32 = 2;
const RETRY_BASE_DELAY_MS: u64 = 300;

static STP_COVERS_ROOT: OnceLock<PathBuf> = OnceLock::new();

#[derive(Debug, Clone)]
pub(crate) struct CoverFetchResponse {
    pub status: u16,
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
enum ImageKind {
    Jpeg,
    Png,
    Webp,
}

impl ImageKind {
    fn ext(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Webp => "webp",
        }
    }
}

/// Initialized from `lib.rs` `setup` with `<app_data_dir>/v2-covers`.
pub fn init_stp_covers_root(root: PathBuf) {
    if STP_COVERS_ROOT.set(root).is_err() {
        log::warn!("[video-source-2] covers root already initialized");
    }
}

fn cover_error(stage: &'static str, detail: impl Into<String>) -> StpError {
    StpError::new(ErrorCode::CoverFailed, stage, detail)
}

fn invalid_input(stage: &'static str, detail: impl Into<String>) -> StpError {
    StpError::new(ErrorCode::InvalidInput, stage, detail)
}

fn io_error(stage: &'static str, action: &str, _path: &Path, error: &std::io::Error) -> StpError {
    cover_error(stage, format!("{action} failed: {error}"))
}

fn sniff_image_kind(bytes: &[u8]) -> Option<ImageKind> {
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

fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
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

fn raw_path_has_dot_or_empty_segment(raw: &str) -> bool {
    let after_scheme = raw.split_once("://").map(|(_, rest)| rest).unwrap_or(raw);
    let Some(slash) = after_scheme.find('/') else {
        return false;
    };
    let path = &after_scheme[slash..];
    let path = path.split(['?', '#']).next().unwrap_or(path);
    if path.contains("//") {
        return true;
    }
    path.split('/')
        .any(|segment| segment == "." || segment == "..")
}

fn same_origin(left: &url::Url, right: &url::Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str().map(str::to_ascii_lowercase)
            == right.host_str().map(str::to_ascii_lowercase)
        && left.port_or_known_default() == right.port_or_known_default()
}

/// Resolves a relative poster path or an absolute URL against the currently
/// resolved base origin. Anything off that origin, credentialed, or with odd
/// path segments is rejected before any network request.
pub(crate) fn resolve_poster_url(base: &str, raw: &str) -> Result<String, StpError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_POSTER_INPUT_LEN
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
    {
        return Err(invalid_input("cover_url", "poster must be a non-empty URL"));
    }
    let base_url =
        url::Url::parse(base).map_err(|_| invalid_input("cover_url", "base url is invalid"))?;
    if (base_url.scheme() != "https" && base_url.scheme() != "http")
        || !base_url.username().is_empty()
        || base_url.password().is_some()
        || base_url.host_str().is_none()
    {
        return Err(invalid_input("cover_url", "base url is not http(s)"));
    }
    if raw_path_has_dot_or_empty_segment(trimmed) {
        return Err(invalid_input("cover_url", "poster path is not normalized"));
    }
    let candidate = if trimmed.starts_with('/') {
        base_url
            .join(trimmed)
            .map_err(|_| invalid_input("cover_url", "poster path is invalid"))?
    } else if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        let parsed = url::Url::parse(trimmed)
            .map_err(|_| invalid_input("cover_url", "poster URL is invalid"))?;
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(invalid_input(
                "cover_url",
                "poster URL credentials are not allowed",
            ));
        }
        if !same_origin(&parsed, &base_url) {
            return Err(invalid_input(
                "cover_url",
                "poster URL must match the current base origin",
            ));
        }
        parsed
    } else {
        return Err(invalid_input(
            "cover_url",
            "poster must be a site-relative path or same-origin URL",
        ));
    };
    if !same_origin(&candidate, &base_url)
        || (candidate.scheme() != "https" && candidate.scheme() != "http")
        || candidate.host_str().is_none()
        || !candidate.path().starts_with('/')
        || candidate.path().contains("//")
        || candidate
            .path()
            .split('/')
            .any(|seg| seg == "." || seg == "..")
    {
        return Err(invalid_input(
            "cover_url",
            "poster URL must stay on the current base origin",
        ));
    }
    Ok(candidate.to_string())
}

fn validate_image_kind(content_type: Option<&str>, body: &[u8]) -> Result<ImageKind, StpError> {
    let Some(content_type) = content_type else {
        return Err(cover_error("cover_validate", "missing content-type"));
    };
    let normalized = content_type.trim().to_ascii_lowercase();
    if !normalized.starts_with("image/") {
        return Err(cover_error(
            "cover_validate",
            format!("unsupported content-type {}", content_type.trim()),
        ));
    }
    if body.is_empty() {
        return Err(cover_error("cover_validate", "empty cover body"));
    }
    if body.len() > MAX_COVER_BYTES {
        return Err(cover_error(
            "cover_validate",
            format!("cover exceeds max size {} bytes", MAX_COVER_BYTES),
        ));
    }
    sniff_image_kind(body).ok_or_else(|| {
        cover_error(
            "cover_validate",
            "body magic bytes are not a supported image (jpeg/png/webp)",
        )
    })
}

fn decode_cover_body(body: Vec<u8>, content_encoding: Option<&str>) -> Result<Vec<u8>, StpError> {
    let encoding = content_encoding.unwrap_or("").trim().to_ascii_lowercase();
    match encoding.as_str() {
        "" | "identity" => {
            if body.len() > MAX_COVER_BYTES {
                return Err(cover_error(
                    "cover_validate",
                    format!("cover exceeds max size {} bytes", MAX_COVER_BYTES),
                ));
            }
            Ok(body)
        }
        "gzip" | "x-gzip" => {
            let mut out = Vec::new();
            let mut decoder = GzDecoder::new(body.as_slice()).take(MAX_COVER_BYTES as u64 + 1);
            decoder.read_to_end(&mut out).map_err(|error| {
                cover_error("cover_decode", format!("gzip decode failed: {error}"))
            })?;
            if out.len() > MAX_COVER_BYTES {
                return Err(cover_error(
                    "cover_validate",
                    format!("cover exceeds max size {} bytes", MAX_COVER_BYTES),
                ));
            }
            Ok(out)
        }
        other => Err(cover_error(
            "cover_decode",
            format!("unsupported content-encoding {other}"),
        )),
    }
}

async fn sleep_backoff(attempt: u32) {
    let delay = Duration::from_millis(RETRY_BASE_DELAY_MS) * (1u32 << attempt.min(4));
    tokio::time::sleep(delay).await;
}

async fn fetch_cover_with_retry<F: CoverFetcher>(
    fetcher: &F,
    url: &str,
) -> Result<CoverFetchResponse, StpError> {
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
                        "[video-source-2] cover HTTP {} ({class}) retry {}/{}",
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
                        "[video-source-2] cover failed ({}) retry {}/{}: {error}",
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
) -> Result<PathBuf, StpError> {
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
    poster: &str,
    base: &str,
) -> Result<PathBuf, StpError> {
    let slug = validate_slug(slug)?;
    if let Some(existing) = existing_cover_path(root, &slug) {
        return Ok(existing);
    }
    let url = resolve_poster_url(base, poster)?;
    let response = fetch_cover_with_retry(fetcher, &url).await?;
    let CoverFetchResponse {
        status,
        content_type,
        content_length,
        content_encoding,
        body,
    } = response;
    if !(200..300).contains(&status) {
        if matches!(status, 404 | 410) {
            log::debug!("[video-source-2] cover missing HTTP {status}");
            return Err(StpError::new(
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
                format!("cover exceeds max size {} bytes", MAX_COVER_BYTES),
            ));
        }
    }
    let body = decode_cover_body(body, content_encoding.as_deref())?;
    let kind = validate_image_kind(content_type.as_deref(), &body)?;
    let root_owned = root.to_path_buf();
    let slug_owned = slug.clone();
    let (path, written_ext, byte_len) = tokio::task::spawn_blocking(move || {
        let processed = crate::cover_resize::resize_cover_bytes(&body);
        let written_len = processed.len();
        if processed == body {
            let path = write_cover_atomic(&root_owned, &slug_owned, kind, &body)?;
            Ok::<_, StpError>((path, kind.ext(), written_len))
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
        "[video-source-2] cover cached ext={} bytes={}",
        written_ext,
        byte_len
    );
    Ok(path)
}

pub(crate) async fn cache_cover_command(
    app: &tauri::AppHandle,
    slug: &str,
    poster: &str,
    base_override: Option<&str>,
) -> Result<String, StpError> {
    // Validate input before resolving paths or hitting the network.
    let slug = validate_slug(slug)?;
    let data_dir = app.path().app_data_dir().map_err(|error| {
        StpError::new(
            ErrorCode::Internal,
            "cover_dir",
            format!("app_data_dir unavailable: {error}"),
        )
    })?;
    let root = data_dir.join(STP_COVERS_DIR);
    if let Some(existing) = existing_cover_path(&root, &slug) {
        return Ok(existing.to_string_lossy().into_owned());
    }
    let base = super::resolve::get_base_url(base_override).await?;
    let fetcher = ReqwestCoverFetcher::new(&base)?;
    let path = cache_cover_in(&root, &fetcher, &slug, poster, &base).await?;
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
            "[video-source-2] cover",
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
        "[video-source-2] cover",
    )
}

pub(crate) fn read_stp_cover(path_param: &str) -> Result<(Vec<u8>, &'static str), CoverReadError> {
    let root = STP_COVERS_ROOT.get().ok_or(CoverReadError::Io)?;
    read_cover_from_root(root, path_param)
}

pub(crate) struct ReqwestCoverFetcher {
    client: reqwest::Client,
    base: String,
}

impl ReqwestCoverFetcher {
    pub(crate) fn new(base: &str) -> Result<Self, StpError> {
        let base_owned = base.trim_end_matches('/').to_string();
        let base_for_redirect = base_owned.clone();
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .use_rustls_tls()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() >= MAX_REDIRECTS {
                    return attempt.error("too many redirects");
                }
                if resolve_poster_url(&base_for_redirect, attempt.url().as_str()).is_err() {
                    return attempt.error("redirect to disallowed origin");
                }
                attempt.follow()
            }))
            .build()
            .map_err(|error| {
                StpError::new(
                    ErrorCode::Network,
                    "cover_client",
                    error.without_url().to_string(),
                )
            })?;
        Ok(Self {
            client,
            base: base_owned,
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
                .header("Accept", "image/webp,image/png,image/jpeg,image/*;q=0.8")
                .header("Accept-Encoding", "identity")
                .header("Referer", format!("{}/", self.base))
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
            let content_encoding = response
                .headers()
                .get("content-encoding")
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            if !(200..300).contains(&status) {
                return Ok(CoverFetchResponse {
                    status,
                    content_type,
                    content_length,
                    content_encoding,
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
                content_encoding,
                body,
            })
        })
    }
}
