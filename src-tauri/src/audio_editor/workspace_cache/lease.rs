use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// 700 MiB (binary megabytes): 700 * 1024 * 1024 = 734,003,200 bytes.
pub const DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES: u64 = 700 * 1024 * 1024;
pub(super) const TEMP_FILE_PREFIX: &str = "ws-";
pub(super) const COPY_BUFFER_BYTES: usize = 64 * 1024;
pub const DEFAULT_WORKSPACE_ID: &str = "default";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceTier {
    Ram,
    Temp,
}

/// Safe per-workspace directory name (no path separators or traversal).
pub fn sanitize_workspace_id(workspace_id: &str) -> String {
    let cleaned: String = workspace_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.').to_string();
    if trimmed.is_empty() {
        "workspace".to_string()
    } else {
        trimmed
    }
}

/// Temp directory owner mapping: the legacy/unnamed workspace keeps the 05a
/// root layout; every named workspace owns `<root>/workspaces/<safe-id>`.
pub fn workspace_dir_for_root(root: &Path, workspace_id: &str) -> PathBuf {
    if workspace_id == DEFAULT_WORKSPACE_ID {
        root.to_path_buf()
    } else {
        root.join("workspaces")
            .join(sanitize_workspace_id(workspace_id))
    }
}

pub(super) enum EntryData {
    Ram(Arc<Mutex<Vec<u8>>>),
    Temp(PathBuf),
}

pub(super) struct WorkspaceEntry {
    pub(super) name: String,
    pub(super) size: u64,
    pub(super) workspace: String,
    pub(super) data: EntryData,
    pub(super) last_used: u64,
}

pub(super) struct WorkspaceInner {
    pub(super) entries: HashMap<String, WorkspaceEntry>,
    pub(super) next_tick: u64,
    pub(super) ram_bytes: u64,
    pub(super) temp_bytes: u64,
}

#[derive(Clone)]
pub(super) enum WorkspaceFileData {
    Ram(Arc<Mutex<Vec<u8>>>),
    Temp(PathBuf),
}

/// Active reader/writer leases keep temp files alive until the final handle
/// drops (Windows cannot unlink an open file; deletion is deferred instead).
#[derive(Default)]
pub(super) struct LeaseTracker {
    counts: Mutex<HashMap<String, usize>>,
    pending_files: Mutex<HashMap<String, Vec<PathBuf>>>,
    pending_dirs: Mutex<Vec<PathBuf>>,
}

pub(super) struct WorkspaceLease {
    key: String,
    tracker: Arc<LeaseTracker>,
}

impl LeaseTracker {
    pub(super) fn acquire(self: &Arc<Self>, key: &str) -> Arc<WorkspaceLease> {
        {
            let mut counts = self.counts.lock().unwrap_or_else(|e| e.into_inner());
            *counts.entry(key.to_string()).or_insert(0) += 1;
        }
        Arc::new(WorkspaceLease {
            key: key.to_string(),
            tracker: self.clone(),
        })
    }

    pub(super) fn active_count(&self, key: &str) -> usize {
        self.counts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .copied()
            .unwrap_or(0)
    }

    pub(super) fn defer_file(&self, key: &str, path: &Path, dir: Option<&Path>) {
        {
            let mut pending = self
                .pending_files
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let entries = pending.entry(key.to_string()).or_default();
            if !entries.iter().any(|p| p == path) {
                entries.push(path.to_path_buf());
            }
        }
        if let Some(dir) = dir {
            self.defer_dir(dir);
        }
    }

    pub(super) fn defer_dir(&self, dir: &Path) {
        let mut dirs = self
            .pending_dirs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !dirs.iter().any(|d| d == dir) {
            dirs.push(dir.to_path_buf());
        }
    }

    pub(super) fn is_dir_pending(&self, dir: &Path) -> bool {
        self.pending_dirs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .any(|d| d == dir)
    }

    pub(super) fn pending_file_under(&self, dir: &Path) -> bool {
        self.pending_files
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .flatten()
            .any(|path| path.parent() == Some(dir))
    }

    pub(super) fn retry(&self) {
        // Delete pending files whose last lease has dropped.
        let ready: Vec<(String, Vec<PathBuf>)> = {
            let mut pending = self
                .pending_files
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let active_keys: Vec<String> = pending
                .keys()
                .filter(|key| self.active_count(key) == 0)
                .cloned()
                .collect();
            let mut out = Vec::new();
            for key in active_keys {
                if let Some(paths) = pending.remove(&key) {
                    out.push((key, paths));
                }
            }
            out
        };
        for (key, paths) in ready {
            for path in paths {
                match fs::remove_file(&path) {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => {
                        log::warn!(
                            "[audio_editor] deferred workspace temp delete failed (key={}, path={}): {err}",
                            key,
                            path.display()
                        );
                        self.defer_file(&key, &path, None);
                    }
                }
            }
        }
        // Remove directories after their last deferred file is gone.
        let dirs: Vec<PathBuf> = {
            let mut guard = self
                .pending_dirs
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        for dir in dirs {
            if self.pending_file_under(&dir) {
                self.defer_dir(&dir);
                continue;
            }
            match fs::remove_dir_all(&dir) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    log::warn!(
                        "[audio_editor] deferred workspace dir delete failed ({}): {err}",
                        dir.display()
                    );
                    self.defer_dir(&dir);
                }
            }
        }
    }
}

impl Drop for WorkspaceLease {
    fn drop(&mut self) {
        let released = {
            let mut counts = self
                .tracker
                .counts
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match counts.get_mut(&self.key) {
                Some(count) => {
                    *count = count.saturating_sub(1);
                    if *count == 0 {
                        counts.remove(&self.key);
                        true
                    } else {
                        false
                    }
                }
                None => false,
            }
        };
        if released {
            self.tracker.retry();
        }
    }
}
