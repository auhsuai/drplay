//! Sports team badge/flag relay: the frontend only sees an opaque token from
//! `sports_list_matches`; the protocol route `/sports-logo?team=<token>` maps
//! it through the Rust registry, fetches the remote image once and caches it
//! on disk so 60-second fixture refreshes never re-download unchanged badges.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use futures_util::StreamExt;

use crate::source_registry;

pub(crate) const SPORTS_LOGOS_DIR: &str = "sports-logos";
const MAX_LOGO_BYTES: usize = 4 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(6);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_REDIRECTS: usize = 3;
const LOGO_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "avif"];

static SPORTS_LOGOS_ROOT: OnceLock<PathBuf> = OnceLock::new();

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LogoError {
    BadToken,
    NotFound,
    Upstream,
}

pub fn init_sports_logos_root(root: PathBuf) {
    if SPORTS_LOGOS_ROOT.set(root).is_err() {
        log::warn!("[sports] logo root already initialized");
    }
}

fn host_allowed(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == "a.espncdn.com" || host.ends_with(".espncdn.com") || host == "storage.livescore.com"
}

fn allowed_logo_url(raw: &str) -> Option<url::Url> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?;
    if !host_allowed(host) {
        return None;
    }
    Some(parsed)
}

fn sniff_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpg");
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("png");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && matches!(&bytes[8..12], b"avif" | b"avis" | b"mif1" | b"heic")
    {
        return Some("avif");
    }
    None
}

fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

fn existing_logo(root: &Path, token: &str) -> Option<(PathBuf, &'static str, &'static str)> {
    for ext in LOGO_EXTS {
        let mime = mime_for_ext(ext)?;
        let path = root.join(format!("{token}.{ext}"));
        if path.is_file() {
            return Some((path, ext, mime));
        }
    }
    None
}

fn write_logo_atomic(root: &Path, token: &str, ext: &str, bytes: &[u8]) -> Option<PathBuf> {
    if let Err(error) = std::fs::create_dir_all(root) {
        log::warn!("[sports] failed to create logo cache dir: {error}");
        return None;
    }
    let dest = root.join(format!("{token}.{ext}"));
    let tmp = root.join(format!("{token}.{ext}.tmp"));
    if let Err(error) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        log::warn!("[sports] failed to write logo cache file: {error}");
        return None;
    }
    if let Err(error) = std::fs::rename(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        if dest.is_file() {
            return Some(dest);
        }
        log::warn!("[sports] failed to publish logo cache file: {error}");
        return None;
    }
    Some(dest)
}

async fn fetch_logo(url: &str) -> Result<Vec<u8>, LogoError> {
    let parsed = allowed_logo_url(url).ok_or(LogoError::Upstream)?;
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= MAX_REDIRECTS {
                return attempt.error("too many redirects");
            }
            let Some(host) = attempt.url().host_str() else {
                return attempt.error("missing host");
            };
            if !host_allowed(host) || attempt.url().scheme() != "https" {
                return attempt.error("redirect host not allowed");
            }
            attempt.follow()
        }))
        .build()
        .map_err(|_| LogoError::Upstream)?;
    let response = client
        .get(parsed)
        .header(
            "Accept",
            "image/avif,image/webp,image/png,image/*;q=0.8,*/*;q=0.5",
        )
        .send()
        .await
        .map_err(|error| {
            log::debug!(
                "[sports] logo fetch failed: {}",
                crate::log_redaction::sanitized_reqwest_error(error)
            );
            LogoError::Upstream
        })?;
    if !response.status().is_success() {
        return Err(LogoError::Upstream);
    }
    if let Some(length) = response.content_length() {
        if length > MAX_LOGO_BYTES as u64 {
            return Err(LogoError::Upstream);
        }
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| LogoError::Upstream)?;
        if bytes.len() + chunk.len() > MAX_LOGO_BYTES {
            return Err(LogoError::Upstream);
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err(LogoError::Upstream);
    }
    Ok(bytes)
}

pub(crate) async fn read_sports_logo(token: &str) -> Result<(Vec<u8>, &'static str), LogoError> {
    if !source_registry::is_safe_name(token) || !token.starts_with("sl_") {
        return Err(LogoError::BadToken);
    }
    let root = SPORTS_LOGOS_ROOT.get().ok_or(LogoError::Upstream)?;
    if let Some((path, _, mime)) = existing_logo(root, token) {
        return std::fs::read(&path)
            .map(|bytes| (bytes, mime))
            .map_err(|_| LogoError::Upstream);
    }
    let url = source_registry::sports_logo(token).ok_or(LogoError::NotFound)?;
    if allowed_logo_url(&url).is_none() {
        return Err(LogoError::NotFound);
    }
    let bytes = fetch_logo(&url).await?;
    let ext = sniff_ext(&bytes).ok_or(LogoError::Upstream)?;
    let mime = mime_for_ext(ext).ok_or(LogoError::Upstream)?;
    let _ = write_logo_atomic(root, token, ext, &bytes);
    Ok((bytes, mime))
}

/// Protocol handler helper: resolves `<token>` via registry, serves the cached
/// file or downloads it once. Returns a Tauri response.
pub(crate) async fn handle_sports_logo(token: &str) -> tauri::http::Response<Vec<u8>> {
    let builder = || tauri::http::Response::builder().header("Access-Control-Allow-Origin", "*");
    if !source_registry::is_safe_name(token) || !token.starts_with("sl_") {
        return builder()
            .status(tauri::http::StatusCode::BAD_REQUEST)
            .body(Vec::new())
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()));
    }
    match read_sports_logo(token).await {
        Ok((bytes, mime)) => builder()
            .status(tauri::http::StatusCode::OK)
            .header("Content-Type", mime)
            .header("Cache-Control", "public, max-age=31536000, immutable")
            .body(bytes)
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new())),
        Err(LogoError::BadToken | LogoError::NotFound) => builder()
            .status(tauri::http::StatusCode::NOT_FOUND)
            .body(Vec::new())
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new())),
        Err(LogoError::Upstream) => builder()
            .status(tauri::http::StatusCode::BAD_GATEWAY)
            .body(Vec::new())
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logo_host_allowlist_rejects_unrelated_and_non_https() {
        assert!(host_allowed("a.espncdn.com"));
        assert!(host_allowed("storage.livescore.com"));
        assert!(!host_allowed("evil.example"));
        assert!(allowed_logo_url("https://evil.example/logo.png").is_none());
        assert!(allowed_logo_url("http://a.espncdn.com/logo.png").is_none());
        assert!(allowed_logo_url("https://a.espncdn.com/logo.png").is_some());
    }

    #[test]
    fn image_sniffing_accepts_raster_magic_only() {
        assert_eq!(sniff_ext(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        assert_eq!(
            sniff_ext(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
            Some("png")
        );
        assert_eq!(sniff_ext(b"<svg></svg>"), None);
        assert_eq!(sniff_ext(b"<html>"), None);
    }
}
