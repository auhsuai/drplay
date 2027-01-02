//! Wire types and errors for the HHPanda / SieuTamPhim / Rophim downloader.
//!
//! Serialized shapes mirror `file_download`'s wire contract (camelCase fields,
//! `stage`-tagged progress events) so the existing DownloadDialog/Channel
//! plumbing works unchanged.

use serde::{Deserialize, Serialize};

/// User-selected download speed. Paced modes simulate watching at `k` times
/// speed (`slow` k=8, `medium` k=12); `fast` removes every pacing sleep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DownloadSpeed {
    Slow,
    #[default]
    Medium,
    Fast,
}

impl DownloadSpeed {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Slow => "slow",
            Self::Medium => "medium",
            Self::Fast => "fast",
        }
    }

    /// Watch-speed multiplier for paced modes; `None` means unlimited.
    pub(crate) const fn compression(self) -> Option<f64> {
        match self {
            Self::Slow => Some(8.0),
            Self::Medium => Some(12.0),
            Self::Fast => None,
        }
    }
}

/// One ordered resolve attempt for an HHPanda episode (the frontend sends the
/// same preference/fallback chain playback uses: stored source+quality first,
/// then 4K/1080 across sv1/sv2).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaDownloadCandidate {
    pub episode_id: String,
    pub quality: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HhpandaDownloadRequest {
    pub download_id: String,
    /// Destination base path (the command picks `.ts` / `.mp4` / `.partNN.mp4`).
    pub dest_path: String,
    pub candidates: Vec<HhpandaDownloadCandidate>,
    /// Missing/legacy payload falls back to the default `medium` speed.
    #[serde(default)]
    pub speed: DownloadSpeed,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StpDownloadRequest {
    pub download_id: String,
    /// Destination base path (the command picks `.mp4` / `.ts`).
    pub dest_path: String,
    pub show_id: String,
    pub ep: String,
    /// `None` lets the Rust resolver pick the best server (hx → kp fallback).
    #[serde(default)]
    pub server: Option<String>,
    /// `None` lets the Rust resolver pick the best quality (1080 → 720 → 360).
    #[serde(default)]
    pub quality: Option<String>,
    /// Missing/legacy payload falls back to the default `medium` speed.
    #[serde(default)]
    pub speed: DownloadSpeed,
}

/// Video source 3 (Rophim) episode download request. An empty/omitted
/// `destPath` selects the backend default `Tập N - Tên phim - Rophim` under the
/// registered download root; a non-empty `destPath` overrides the base path.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source3DownloadRequest {
    pub download_id: String,
    #[serde(default)]
    pub dest_path: String,
    pub episode_id: String,
    /// Show title used only by the default file name.
    #[serde(default)]
    pub show_title: Option<String>,
    /// Missing/legacy payload falls back to the default `medium` speed.
    #[serde(default)]
    pub speed: DownloadSpeed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDownloadResult {
    pub path: String,
    pub size: u64,
    #[serde(default)]
    pub resumed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub enum MediaDownloadProgress {
    #[serde(rename_all = "camelCase")]
    Downloading {
        download_id: String,
        downloaded: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        total: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        percent: Option<u8>,
        #[serde(skip_serializing_if = "Option::is_none")]
        speed_bytes_per_sec: Option<u64>,
        paused: bool,
    },
    #[serde(rename_all = "camelCase")]
    Verifying {
        download_id: String,
        downloaded: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        total: Option<u64>,
    },
}

/// Downloader failure with a stable snake_case `code` prefix the frontend
/// classifies on (same `<code>: <detail>` contract as `file_download`).
/// Details never carry the local relay URL (which embeds the proxy path
/// capability) or any upstream token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MediaDownloadError {
    pub code: &'static str,
    pub detail: String,
    /// HTTP status when the failure came from a relay/upstream response; used
    /// to classify session/token failures for source3 recovery without parsing
    /// human-readable detail strings.
    pub status: Option<u16>,
}

impl MediaDownloadError {
    pub(crate) fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: crate::log_redaction::redact_text(&detail.into()),
            status: None,
        }
    }

    pub(crate) fn with_http_status(
        code: &'static str,
        detail: impl Into<String>,
        status: u16,
    ) -> Self {
        let mut error = Self::new(code, detail);
        error.status = Some(status);
        error
    }

    pub(crate) fn cancelled() -> Self {
        Self::new("cancelled", "the download was cancelled")
    }

    pub(crate) fn already_exists() -> Self {
        Self::new(
            "already_exists",
            "a file with this name already exists in the destination folder",
        )
    }

    pub(crate) fn unsupported(detail: impl Into<String>) -> Self {
        Self::new("unsupported_format", detail)
    }

    pub(crate) fn media_unavailable(detail: impl Into<String>) -> Self {
        Self::new("media_unavailable", detail)
    }

    pub(crate) fn io(detail: impl Into<String>) -> Self {
        Self::new("io", detail)
    }

    /// Wire form sent to the WebView: `<code>: <detail>`.
    pub(crate) fn to_wire(&self) -> String {
        crate::log_redaction::redact_text(&format!("{}: {}", self.code, self.detail))
    }
}

impl std::fmt::Display for MediaDownloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{}: {}",
            self.code,
            crate::log_redaction::redact_text(&self.detail)
        )
    }
}
