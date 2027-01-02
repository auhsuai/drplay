//! Video source 3 (Rophim) download helpers: Windows-safe default file names
//! and classification of retryable session/token failures for the relay.

use super::types::MediaDownloadError;

pub(crate) const SOURCE3_SOURCE_LABEL: &str = "Rophim";
const FALLBACK_FILE_NAME: &str = "video";
const MAX_FILE_COMPONENT_CHARS: usize = 120;
/// Characters Windows refuses in a file name (plus path separators).
const INVALID_NAME_CHARS: &[char] = &['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
/// Device names Windows maps to something other than a file.
const RESERVED_DEVICE_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];
/// Relay/upstream statuses that can mean the source3 session or media token
/// died (the relay maps upstream auth/expiry failures to 502/503).
const RETRYABLE_HTTP_STATUSES: &[u16] = &[401, 403, 404, 410, 502, 503];

/// Sanitises one Windows file-name component while keeping Vietnamese UTF-8
/// characters intact.
pub(crate) fn sanitize_windows_file_component(raw: &str) -> String {
    let mut replaced = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_control() || INVALID_NAME_CHARS.contains(&ch) {
            replaced.push(' ');
        } else {
            replaced.push(ch);
        }
    }
    let collapsed = replaced.split_whitespace().collect::<Vec<_>>().join(" ");
    let limited: String = collapsed
        .trim_end_matches([' ', '.'])
        .chars()
        .take(MAX_FILE_COMPONENT_CHARS)
        .collect();
    let mut name = limited.trim_end_matches([' ', '.']).to_string();
    if name.is_empty() {
        return FALLBACK_FILE_NAME.to_string();
    }
    let stem = name.split('.').next().unwrap_or(&name).trim_end_matches([' ', '.']);
    if RESERVED_DEVICE_NAMES
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
    {
        name.insert(0, '_');
    }
    name
}

fn episode_part(episode_key: &str, episode_label: &str) -> Option<String> {
    let key = episode_key.trim();
    if !key.is_empty() {
        return Some(format!("Tập {key}"));
    }
    let label = episode_label.trim();
    (!label.is_empty()).then(|| label.to_string())
}

/// Canonical default base name: `Tập N - Tên phim - Rophim`. Missing title or
/// episode metadata drops that part instead of panicking.
pub(crate) fn default_source3_file_base(
    show_title: Option<&str>,
    episode_key: &str,
    episode_label: &str,
) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(3);
    if let Some(episode) = episode_part(episode_key, episode_label) {
        parts.push(episode);
    }
    if let Some(title) = show_title.map(str::trim).filter(|value| !value.is_empty()) {
        parts.push(title.to_string());
    }
    parts.push(SOURCE3_SOURCE_LABEL.to_string());
    sanitize_windows_file_component(&parts.join(" - "))
}

/// Only session/token/transient relay failures justify a bounded re-resolve;
/// IO, disk, cancellation, format and validation failures never do.
pub(crate) fn source3_recovery_retryable(error: &MediaDownloadError) -> bool {
    if matches!(error.code, "network" | "idle_timeout") {
        return true;
    }
    matches!(error.status, Some(status) if RETRYABLE_HTTP_STATUSES.contains(&status))
}
