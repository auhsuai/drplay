//! Error classification for the sieutamphim resolver.
//!
//! Every failure carries a stable machine-readable `code`, the pipeline stage
//! that produced it, and a short human-readable detail. Details never include
//! player tokens, derived keys or full remote URLs with query strings.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ErrorCode {
    InvalidInput,
    InvalidIdFormat,
    UnknownShowId,
    RegistryUnavailable,
    Network,
    BaseUrlUnavailable,
    ShowFetchFailed,
    ListFailed,
    SearchFailed,
    CoverFailed,
    CoverNotFound,
    ResolveFailed,
    ServerUnavailable,
    QualityUnavailable,
    DecryptFailed,
    ParseFailed,
    Internal,
}

impl ErrorCode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::InvalidInput => "invalid_input",
            Self::InvalidIdFormat => "invalid_id_format",
            Self::UnknownShowId => "unknown_show_id",
            Self::RegistryUnavailable => "registry_unavailable",
            Self::Network => "network_error",
            Self::BaseUrlUnavailable => "base_url_unavailable",
            Self::ShowFetchFailed => "show_fetch_failed",
            Self::ListFailed => "list_failed",
            Self::SearchFailed => "search_failed",
            Self::CoverFailed => "cover_failed",
            Self::CoverNotFound => "cover_not_found",
            Self::ResolveFailed => "resolve_failed",
            Self::ServerUnavailable => "server_unavailable",
            Self::QualityUnavailable => "quality_unavailable",
            Self::DecryptFailed => "decrypt_failed",
            Self::ParseFailed => "parse_failed",
            Self::Internal => "internal_error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StpError {
    pub code: ErrorCode,
    pub stage: &'static str,
    pub detail: String,
}

impl StpError {
    pub(crate) fn new(code: ErrorCode, stage: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            stage,
            detail: crate::log_redaction::redact_text(&detail.into()),
        }
    }
}

impl fmt::Display for StpError {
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

impl std::error::Error for StpError {}
