//! Public option types for the fallback-engine installer.

use super::super::download::ExpectedAsset;
use super::super::extract::ExtractLimits;

/// Install options: the expected asset digest/size and the size window.
///
/// Production MUST use [`InstallOptions::pinned`]. The fields exist so tests can
/// drive the whole pipeline with a small synthetic archive; they are NOT a
/// policy seam and must never be exposed to the frontend. Loosening `expected`
/// would bypass the integrity check, and loosening `limits` would accept a stub
/// binary.
#[derive(Debug, Clone, Copy)]
pub struct InstallOptions {
    pub expected: ExpectedAsset,
    pub limits: ExtractLimits,
}

impl InstallOptions {
    pub const fn pinned() -> Self {
        Self { expected: ExpectedAsset::pinned(), limits: ExtractLimits::pinned() }
    }
}
