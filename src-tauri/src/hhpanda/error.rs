//! Error classification for the HHPanda resolver.
//!
//! Every failure carries a stable machine-readable `code`, the pipeline stage
//! that produced it, and a short human-readable detail. Details never include
//! the Secure Player `pass`, derived keys, report plaintext or ciphertext.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ErrorCode {
    InvalidInput,
    Network,
    SearchFailed,
    ShowFetchFailed,
    ListFailed,
    CoverFailed,
    CoverNotFound,
    PlayerFailed,
    EmbedFailed,
    PlaybackFailed,
    DecryptFailed,
    ParseFailed,
    QualityUnavailable,
    Internal,
}

impl ErrorCode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::InvalidInput => "invalid_input",
            Self::Network => "network_error",
            Self::SearchFailed => "search_failed",
            Self::ShowFetchFailed => "show_fetch_failed",
            Self::ListFailed => "list_failed",
            Self::CoverFailed => "cover_failed",
            Self::CoverNotFound => "cover_not_found",
            Self::PlayerFailed => "player_failed",
            Self::EmbedFailed => "embed_failed",
            Self::PlaybackFailed => "playback_failed",
            Self::DecryptFailed => "decrypt_failed",
            Self::ParseFailed => "parse_failed",
            Self::QualityUnavailable => "quality_unavailable",
            Self::Internal => "internal_error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HhpandaError {
    pub code: ErrorCode,
    pub stage: &'static str,
    pub detail: String,
}

impl HhpandaError {
    pub(crate) fn new(code: ErrorCode, stage: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            stage,
            detail: crate::log_redaction::redact_text(&detail.into()),
        }
    }
}

impl fmt::Display for HhpandaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} [{}]: {}",
            self.code.as_str(),
            crate::log_redaction::redact_text(self.stage),
            crate::log_redaction::redact_text(&self.detail)
        )
    }
}

impl std::error::Error for HhpandaError {}
