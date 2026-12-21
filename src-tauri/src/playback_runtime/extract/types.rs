//! Extraction limits and result types.

use std::path::PathBuf;

use super::super::metadata;

/// Size window the extracted executable must fall into.
#[derive(Debug, Clone, Copy)]
pub struct ExtractLimits {
    pub floor: u64,
    pub ceiling: u64,
}

impl ExtractLimits {
    /// The production window (100 MiB floor, 300 MiB decompression-bomb guard).
    pub const fn pinned() -> Self {
        Self { floor: metadata::MPV_EXE_BYTE_FLOOR, ceiling: metadata::MPV_EXE_BYTE_CEILING }
    }
}

/// Result of a successful extraction.
#[derive(Debug)]
pub struct ExtractedExe {
    pub path: PathBuf,
    pub size: u64,
}
