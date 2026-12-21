//! Candidate validation, atomic publish, and Mark-of-the-Web cleanup.

use std::path::Path;

use super::super::error::FallbackError;
use super::super::extract::ExtractLimits;
use super::super::status::FallbackStatus;
use super::super::win_version;
use super::describe_io;
use super::evaluate_exe;

/// Result of a successful validation of a candidate binary.
pub(super) fn validate_candidate(
    path: &Path,
    size: u64,
    limits: ExtractLimits,
) -> Result<String, FallbackError> {
    if size < limits.floor {
        return Err(FallbackError::ExeTooSmall { actual: size, floor: limits.floor });
    }
    if size > limits.ceiling {
        return Err(FallbackError::ExeTooLarge { actual: size, ceiling: limits.ceiling });
    }
    let version = win_version::read_file_version(path)
        .map_err(|detail| FallbackError::VersionUnreadable { detail })?;
    if !version.is_meaningful() {
        return Err(FallbackError::VersionUnreadable {
            detail: "the version resource is empty".to_string(),
        });
    }
    Ok(version.to_display())
}

/// Moves a validated binary into its final place atomically.
///
/// A pre-existing valid destination wins (idempotent); an invalid one is
/// replaced. The temp name lives in the destination directory so the final
/// `rename` is a same-directory, same-volume operation that cannot leave a
/// partially written file at the target path.
pub(super) fn publish(staged_exe: &Path, target: &Path) -> Result<(), FallbackError> {
    let dir = target
        .parent()
        .ok_or_else(|| FallbackError::PublishFailed { detail: "the target path has no parent".into() })?;
    std::fs::create_dir_all(dir)
        .map_err(|err| FallbackError::PublishFailed { detail: describe_io("create the engine folder", &err) })?;

    if target.exists() {
        match evaluate_exe(target) {
            FallbackStatus::Installed { .. } => return Ok(()),
            _ => {
                // Not usable, so replacing it destroys nothing.
                std::fs::remove_file(target).map_err(|err| {
                    FallbackError::PublishFailed {
                        detail: describe_io("remove the unusable previous binary", &err),
                    }
                })?;
            }
        }
    }

    let temp = dir.join(format!(".mpv.exe.{}.{}.tmp", std::process::id(), uuid::Uuid::new_v4()));
    std::fs::rename(staged_exe, &temp).map_err(|err| {
        FallbackError::PublishFailed { detail: describe_io("stage the binary for publishing", &err) }
    })?;

    if let Err(err) = std::fs::rename(&temp, target) {
        let _ = std::fs::remove_file(&temp);
        return Err(FallbackError::PublishFailed {
            detail: describe_io("move the binary into place", &err),
        });
    }
    Ok(())
}

/// Removes the `Zone.Identifier` alternate data stream from a published binary.
///
/// This is the Mark-of-the-Web: a `file:ZoneId=3` stream Windows attaches to
/// files that came from the internet. Leaving it on the engine makes SmartScreen
/// and some AV products treat a verified DrPlay component as untrusted, and it
/// can block execution outright under stricter policies.
///
/// Best-effort by design: the binary is already hash-verified and validated, so
/// a failure here degrades a heuristic, it does not weaken the trust chain.
/// Logged at `warn` because the *next* symptom (a SmartScreen prompt) is
/// otherwise unexplained.
#[cfg(windows)]
pub(super) fn strip_zone_identifier(published: &Path) {
    use std::os::windows::ffi::OsStrExt;

    const ZONE_IDENTIFIER: &str = ":Zone.Identifier";

    let mut stream_path: Vec<u16> = published.as_os_str().encode_wide().collect();
    stream_path.extend(ZONE_IDENTIFIER.encode_utf16());
    stream_path.push(0);

    // SAFETY: `stream_path` is a NUL-terminated UTF-16 buffer owned by this
    // frame. Deleting a non-existent ADS returns ERROR_FILE_NOT_FOUND, which is
    // the normal case for a local build and not an error worth reporting.
    let deleted = unsafe {
        windows::Win32::Storage::FileSystem::DeleteFileW(windows::core::PCWSTR(stream_path.as_ptr()))
    };
    if let Err(err) = deleted {
        use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND};
        if err.code() != ERROR_FILE_NOT_FOUND.to_hresult() && err.code() != ERROR_PATH_NOT_FOUND.to_hresult()
        {
            log::warn!(
                "[playback_runtime] could not strip Zone.Identifier from {}: {err}",
                published.display()
            );
        }
    }
}

#[cfg(not(windows))]
pub(super) fn strip_zone_identifier(_published: &Path) {}
