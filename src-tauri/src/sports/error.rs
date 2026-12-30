//! Error classification for the sports data layer.
//!
//! Every failure carries a stable machine-readable `code`, the stage that
//! produced it, and a short detail. Details never include tokens or full
//! remote URLs with query strings.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ErrorCode {
    InvalidInput,
    Network,
    ProviderFailed,
    AllProvidersFailed,
}

impl ErrorCode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::InvalidInput => "invalid_input",
            Self::Network => "network_error",
            Self::ProviderFailed => "provider_failed",
            Self::AllProvidersFailed => "all_providers_failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SportsError {
    pub code: ErrorCode,
    pub stage: &'static str,
    pub detail: String,
}

impl SportsError {
    pub(crate) fn new(code: ErrorCode, stage: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            stage,
            detail: crate::log_redaction::redact_text(&detail.into()),
        }
    }
}

impl fmt::Display for SportsError {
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

impl std::error::Error for SportsError {}
