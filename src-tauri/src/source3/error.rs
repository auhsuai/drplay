//! Error classification for the Video source 3 metadata resolver.
//!
//! Every failure carries a stable machine-readable code, the pipeline stage,
//! and a short detail string. Details never contain raw URLs, hosts, slugs or
//! credentials; `Source3Error::new` runs the shared log redactor as a final
//! defense.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ErrorCode {
    InvalidInput,
    InvalidIdFormat,
    UnknownShowId,
    RegistryUnavailable,
    Network,
    ListFailed,
    SearchFailed,
    ShowFetchFailed,
    CoverFailed,
    CoverNotFound,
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
            Self::ListFailed => "list_failed",
            Self::SearchFailed => "search_failed",
            Self::ShowFetchFailed => "show_fetch_failed",
            Self::CoverFailed => "cover_failed",
            Self::CoverNotFound => "cover_not_found",
            Self::ParseFailed => "parse_failed",
            Self::Internal => "internal_error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Source3Error {
    pub code: ErrorCode,
    pub stage: &'static str,
    pub detail: String,
}

impl Source3Error {
    pub(crate) fn new(code: ErrorCode, stage: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            stage,
            detail: crate::log_redaction::redact_text(&detail.into()),
        }
    }
}

impl fmt::Display for Source3Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} [{}]: {}",
            self.code.as_str(),
            self.stage,
            self.detail
        )
    }
}

impl std::error::Error for Source3Error {}
