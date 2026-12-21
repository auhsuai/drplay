//! Archive entry-name validation and output-path containment.

use std::path::Path;

use super::super::error::FallbackError;
use super::super::metadata;

/// Validates a single archive entry path.
///
/// Rejects: empty names, absolute paths (`/x`, `\x`, `C:\x`, `C:x`), any `..`
/// segment, any `.` segment, backslashes (ambiguous separator on Windows), and
/// NUL bytes. Pure function -- no IO, so it is directly testable.
pub fn validate_entry_path(name: &str) -> Result<(), FallbackError> {
    let unsafe_entry = || FallbackError::UnsafeEntry { name: name.to_string() };

    if name.is_empty() || name.contains('\0') {
        return Err(unsafe_entry());
    }
    // A backslash is a separator on Windows but a literal character in the 7z
    // spec (which mandates '/'), so its presence is ambiguous; reject it.
    if name.contains('\\') {
        return Err(unsafe_entry());
    }
    if name.starts_with('/') {
        return Err(unsafe_entry());
    }
    // Drive-relative (`C:foo`) is as dangerous as absolute (`C:\foo`).
    let bytes = name.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return Err(unsafe_entry());
    }
    for segment in name.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(unsafe_entry());
        }
    }
    Ok(())
}

/// Whether `name` is exactly the pinned engine entry at the archive root.
pub(super) fn is_engine_entry(name: &str) -> bool {
    name == metadata::MPV_EXE_ENTRY
}

/// Defence in depth: the computed output path must stay inside `staging`.
pub(super) fn assert_within(staging: &Path, candidate: &Path) -> Result<(), FallbackError> {
    let parent = candidate.parent().unwrap_or(candidate);
    if !parent.starts_with(staging) {
        return Err(FallbackError::UnsafeEntry {
            name: candidate.to_string_lossy().into_owned(),
        });
    }
    if candidate.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err(FallbackError::UnsafeEntry {
            name: candidate.to_string_lossy().into_owned(),
        });
    }
    Ok(())
}
