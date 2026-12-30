//! P12a: scanning a picked folder into the list a Drive folder upload needs.
//!
//! This module touches the local disk only — no Drive call, no UI. The caller
//! takes [`UploadTree::dirs`], creates that structure on Drive, then sends each
//! [`UploadTreeFile`] through the single-file engine.
//!
//! Rules that shape the walk:
//!
//! * `dirs` is emitted **parent before child** (breadth-first, in discovery
//!   order), so a consumer can create each folder right after its parent
//!   without re-sorting by depth.
//! * `relative_path` always uses `/`, on every OS: it is a Drive-side path, not
//!   a local one. The caller joins it onto the picked root with its own
//!   separator.
//! * Symlinks are never followed — file or directory. Following them could
//!   leave the picked tree, and a self-referencing link would loop forever.
//! * Only regular files and directories are reported; sockets, FIFOs and
//!   devices are skipped and counted.
//! * An unreadable branch (permissions) or an entry whose metadata cannot be
//!   read is skipped, not fatal: a folder upload that dies because one subfolder
//!   is unreadable would upload nothing at all.
//! * No file content is read: only `metadata().len()`.
//!
//! Every skip is counted in [`UploadTree::skipped`] so the UI can say "12 entries
//! skipped" instead of silently uploading less than the user picked.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::constants::{MAX_TREE_DEPTH, MAX_TREE_ENTRIES};
use crate::path_scope::validate_path_for_scope;

/// Always `/`: the path is a Drive-side path even though it is built from a
/// local walk (`std::path::MAIN_SEPARATOR` would put `\` in it on Windows).
const TREE_SEPARATOR: char = '/';

/// One file to upload.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UploadTreeFile {
    /// Relative to the picked root, `/`-separated on every OS.
    pub relative_path: String,
    pub size: u64,
}

/// The result of one scan.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UploadTree {
    /// Every subdirectory (empty ones included), relative, `/`-separated,
    /// parent before child. Never contains the root itself.
    pub dirs: Vec<String>,
    pub files: Vec<UploadTreeFile>,
    /// `true` when the walk stopped early on a limit, so the caller must tell
    /// the user the upload is partial.
    pub truncated: bool,
    /// Entries deliberately left out of the tree: symlinks, special files,
    /// unreadable branches, entries whose metadata failed, and names that are
    /// not valid UTF-8 (they cannot be expressed as a `relativePath`).
    pub skipped: u64,
}

/// The two limits, injectable so tests can exercise truncation with a handful
/// of entries instead of creating twenty thousand.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TreeLimits {
    /// Deepest allowed subdirectory, counted from the root (root is depth 0).
    pub max_depth: usize,
    /// Cap on files + directories in one scan.
    pub max_entries: usize,
}

impl Default for TreeLimits {
    fn default() -> Self {
        Self {
            max_depth: MAX_TREE_DEPTH,
            max_entries: MAX_TREE_ENTRIES,
        }
    }
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

/// Validates `path` and walks it with the default limits.
///
/// Split from the command so every rejection rule and the truncation paths stay
/// testable without an `AppHandle`. `pub(crate)`: the command in
/// [`super::commands`] is the only production caller.
pub(crate) fn scan_with_limits(path: &str, limits: TreeLimits) -> Result<UploadTree, String> {
    // Same validation `register_upload_path` uses: existence is checked by the
    // canonicalize, and roots / system directories are refused.
    let root = validate_path_for_scope(path)?;
    if !root.is_dir() {
        return Err(format!(
            "cannot scan upload tree: \"{path}\" is not a directory"
        ));
    }
    Ok(walk(&root, limits))
}

/// Breadth-first walk. BFS is what makes `dirs` parent-before-child for free:
/// a directory is pushed into `dirs` when its parent is expanded, and its own
/// children are only expanded after every directory of the same depth.
fn walk(root: &Path, limits: TreeLimits) -> UploadTree {
    let mut dirs: Vec<String> = Vec::new();
    let mut files: Vec<UploadTreeFile> = Vec::new();
    let mut truncated = false;
    let mut skipped: u64 = 0;
    let mut entries: usize = 0;
    // One queue of (absolute path to list, relative path, depth).
    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((root.to_path_buf(), String::new(), 0));
    // A per-entry log line would bury the log when a whole subtree is past the
    // limit; one line per limit is enough to explain a truncated scan.
    let mut depth_limit_logged = false;

    'walk: while let Some((abs, rel, depth)) = queue.pop_front() {
        let reader = match std::fs::read_dir(&abs) {
            Ok(reader) => reader,
            Err(error) => {
                // Unreadable branch: count it, keep the rest of the tree.
                skipped += 1;
                log_scan(&format!(
                    "cannot list \"{}\": {:?}",
                    display_rel(&rel),
                    error.kind()
                ));
                continue;
            }
        };

        for entry in reader {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    // The directory changed under us (unlinked entry, transient
                    // I/O). Not fatal either.
                    skipped += 1;
                    log_scan(&format!(
                        "cannot read an entry of \"{}\": {:?}",
                        display_rel(&rel),
                        error.kind()
                    ));
                    continue;
                }
            };

            let name = entry.file_name();
            let Some(name) = name.to_str().map(str::to_owned) else {
                // A name that is not valid UTF-8 cannot become a `relativePath`;
                // dropping it silently would lose a file, so it is counted.
                skipped += 1;
                log_scan(&format!(
                    "skipping a name that is not valid UTF-8 inside \"{}\"",
                    display_rel(&rel)
                ));
                continue;
            };
            let child_rel = if rel.is_empty() {
                name
            } else {
                format!("{rel}{TREE_SEPARATOR}{name}")
            };

            // `file_type()` is the lstat view: it does NOT follow a symlink, so
            // a link is recognised here instead of being descended into.
            let file_type = match entry.file_type() {
                Ok(file_type) => file_type,
                Err(error) => {
                    skipped += 1;
                    log_scan(&format!(
                        "cannot stat \"{child_rel}\": {:?}",
                        error.kind()
                    ));
                    continue;
                }
            };

            if file_type.is_symlink() {
                skipped += 1;
                log_scan(&format!("skipping symlink \"{child_rel}\""));
                continue;
            }

            if file_type.is_dir() {
                if depth + 1 > limits.max_depth {
                    truncated = true;
                    if !depth_limit_logged {
                        depth_limit_logged = true;
                        log_scan(&format!(
                            "depth limit {limit} reached at \"{child_rel}\"; deeper directories are left out",
                            limit = limits.max_depth
                        ));
                    }
                    continue;
                }
            } else if !file_type.is_file() {
                // Socket, FIFO, device: not something Drive can hold.
                skipped += 1;
                log_scan(&format!("skipping special file \"{child_rel}\""));
                continue;
            }

            // A directory and a regular file each occupy one entry, so the cap
            // is checked once, after every branch that can *reject* an entry.
            if entries >= limits.max_entries {
                truncated = true;
                log_scan(&format!(
                    "entry limit {limit} reached at \"{child_rel}\"; the scan is partial",
                    limit = limits.max_entries
                ));
                break 'walk;
            }
            entries += 1;

            if file_type.is_dir() {
                dirs.push(child_rel.clone());
                queue.push_back((entry.path(), child_rel, depth + 1));
                continue;
            }

            let metadata = match entry.metadata() {
                Ok(metadata) => metadata,
                Err(error) => {
                    // Give the slot back: the entry is not in the tree, so it
                    // must not count against the cap (it is a *skip*, and
                    // `skipped` is what the UI reports).
                    entries -= 1;
                    skipped += 1;
                    log_scan(&format!(
                        "cannot read metadata of \"{child_rel}\": {:?}",
                        error.kind()
                    ));
                    continue;
                }
            };
            files.push(UploadTreeFile {
                relative_path: child_rel,
                size: metadata.len(),
            });
        }
    }

    UploadTree {
        dirs,
        files,
        truncated,
        skipped,
    }
}

/// The root has no relative path of its own; naming it `<root>` keeps every log
/// line free of the user's absolute path (the repo's redaction rule).
fn display_rel(rel: &str) -> &str {
    if rel.is_empty() {
        "<root>"
    } else {
        rel
    }
}

/// One line, module tag, relative paths only — no absolute path, no file name
/// of a file the user did not pick for logging.
fn log_scan(message: &str) {
    crate::redacted_eprintln!("[drplay][upload-tree] {message}");
}

#[cfg(test)]
mod tests;
