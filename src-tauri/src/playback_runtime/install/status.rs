//! Settled install-status evaluation and removal of the installed version.

use std::path::Path;

use super::super::error::FallbackError;
use super::super::extract::ExtractLimits;
use super::super::metadata;
use super::super::status::{engine_exe_path, engine_version_dir, FallbackStatus};
use super::super::win_version;
use super::describe_io;

/// Evaluates an already-built engine path and reports the settled status,
/// against the production size window.
///
/// "File exists" is deliberately not enough: the status is `Installed` only
/// when the size gate passes AND a Windows version resource reads back.
pub fn evaluate_exe(path: &Path) -> FallbackStatus {
    evaluate_exe_with_limits(path, ExtractLimits::pinned())
}

/// [`evaluate_exe`] with an injected size window. The install pipeline uses the
/// caller's `InstallOptions` so an injected (test) window is applied
/// consistently to the pre-flight check, the publish step and the status.
pub fn evaluate_exe_with_limits(path: &Path, limits: ExtractLimits) -> FallbackStatus {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return FallbackStatus::NotInstalled,
        Err(err) => {
            return FallbackStatus::Invalid {
                reason: format!("the engine file could not be inspected: {}", describe_io("stat", &err)),
            }
        }
    };
    if !metadata.is_file() {
        return FallbackStatus::Invalid { reason: "the engine path is not a file".to_string() };
    }
    let size = metadata.len();
    if size < limits.floor {
        return FallbackStatus::Invalid {
            reason: format!(
                "the engine file is only {size} bytes, below the {} byte minimum",
                limits.floor
            ),
        };
    }
    if size > limits.ceiling {
        return FallbackStatus::Invalid {
            reason: format!("the engine file is implausibly large ({size} bytes)"),
        };
    }
    match win_version::read_file_version(path) {
        Ok(version) if version.is_meaningful() => FallbackStatus::Installed {
            version: version.to_display(),
            path: path.to_string_lossy().into_owned(),
            size,
        },
        Ok(_) => FallbackStatus::Invalid {
            reason: "the engine file has an empty version resource".to_string(),
        },
        Err(detail) => FallbackStatus::Invalid {
            reason: format!("the engine file has no readable version: {detail}"),
        },
    }
}

/// Status of the pinned version under `local_data_root`.
pub fn status_for(local_data_root: &Path) -> FallbackStatus {
    evaluate_exe(&engine_exe_path(local_data_root, metadata::MPV_VERSION))
}

/// Removes the pinned version directory and reports the settled status.
///
/// Deletes `<local_data>/engines/mpv/<MPV_VERSION>/` -- the whole directory,
/// not just `mpv.exe` -- so no half-written install (leftover temp files from
/// an interrupted publish, an unexpected sibling file) survives a removal.
///
/// Invariants, mirroring the install pipeline:
///
/// * **Idempotent.** A missing version directory is success, not an error;
///   the caller gets the re-derived status either way.
/// * **Never touches anything else.** The `.staging` root, other version
///   directories and `<local_data>/engines/mpv` itself are left alone: staging
///   is reclaimed separately at startup, and other versions may be a previous
///   working install.
/// * **Never races an install.** Callers hold the install slot; this function
///   assumes the slot is held and does not acquire it itself (so it stays
///   usable from tests and from a caller that already owns the guard).
///
/// The returned status is re-derived from disk, never assumed.
pub fn remove_installed(local_data_root: &Path) -> Result<FallbackStatus, FallbackError> {
    let version_dir = engine_version_dir(local_data_root, metadata::MPV_VERSION);

    match std::fs::remove_dir_all(&version_dir) {
        Ok(()) => {}
        // Already gone (or never installed): the requested end state holds.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            log::warn!(
                "[playback_runtime] could not remove the engine dir {}: {err}",
                version_dir.display()
            );
            return Err(FallbackError::RemoveFailed {
                detail: describe_io("remove the engine folder", &err),
            });
        }
    }

    Ok(status_for(local_data_root))
}
