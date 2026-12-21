//! Staging-directory guard and stale-staging cleanup.

use std::path::{Path, PathBuf};

use super::super::metadata;
use super::super::status::staging_root;

/// Removes the staging directory when dropped: the "never leak" invariant.
pub(super) struct StagingDirGuard {
    pub(super) path: PathBuf,
}

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        if self.path.exists() {
            if let Err(err) = std::fs::remove_dir_all(&self.path) {
                log::warn!(
                    "[playback_runtime] could not remove staging dir {}: {err}",
                    self.path.display()
                );
            }
        }
    }
}

/// Removes staging directories older than [`metadata::STAGING_MAX_AGE`].
///
/// Exposed for Slice 3 to call at startup (a crashed install leaves one behind)
/// and called at the start of every install.
pub fn cleanup_stale_staging(local_data_root: &Path) -> usize {
    cleanup_stale_staging_older_than(local_data_root, metadata::STAGING_MAX_AGE)
}

/// [`cleanup_stale_staging`] with an explicit age threshold.
///
/// Split out so the age rule is testable without back-dating a directory's
/// timestamp (not portable with plain `std` on Windows). Returns the number of
/// directories removed; a missing staging root is a no-op, not an error.
pub fn cleanup_stale_staging_older_than(
    local_data_root: &Path,
    max_age: std::time::Duration,
) -> usize {
    let root = staging_root(local_data_root);
    let entries = match std::fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return 0,
        Err(err) => {
            log::warn!(
                "[playback_runtime] could not list staging root {}: {err}",
                root.display()
            );
            return 0;
        }
    };

    let now = std::time::SystemTime::now();
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let age = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok());
        match age {
            Some(age) if age >= max_age => {
                if std::fs::remove_dir_all(&path).is_ok() {
                    removed += 1;
                } else {
                    log::warn!(
                        "[playback_runtime] could not remove stale staging dir {}",
                        path.display()
                    );
                }
            }
            _ => {}
        }
    }
    removed
}

pub(super) fn new_staging_name() -> String {
    format!("{}-{}", std::process::id(), uuid::Uuid::new_v4())
}
