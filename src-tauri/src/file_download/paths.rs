use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use super::types::FileDownloadError;

// ---------------------------------------------------------------------------
// Download root containment
// ---------------------------------------------------------------------------

/// The directory the user registered for downloads (`register_download_path`).
///
/// `None` until the frontend registers one. The tauri fs scope widened there is
/// consulted only by the fs *plugin*; a plain `std::fs` / `tokio::fs` call in
/// this module never sees it, so every command that creates a path keeps its
/// own containment check against this root.
static DOWNLOAD_ROOT: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn download_root_slot() -> &'static Mutex<Option<PathBuf>> {
    DOWNLOAD_ROOT.get_or_init(|| Mutex::new(None))
}

/// Records the canonical download root the commands must stay inside.
///
/// A poisoned lock still holds the last written root; recovering it is safer
/// than panicking inside a command that is only reading it.
pub(crate) fn set_download_root(root: PathBuf) {
    let mut slot = download_root_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *slot = Some(root);
}

/// Forgets the registered root (tests only: the process-wide root must not
/// leak from one test into another).
#[cfg(test)]
pub(crate) fn clear_download_root() {
    let mut slot = download_root_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *slot = None;
}

/// The download root registered by the frontend, if any.
pub(crate) fn download_root() -> Option<PathBuf> {
    download_root_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Device names Windows maps to something other than a file, with any
/// extension (`CON.mp3` writes to the console). Reserved in every component,
/// not just the last one: `CON\song.mp3` is refused by the OS too.
const RESERVED_DEVICE_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Characters NTFS refuses in a name (`:` also covers the alternate-data-stream
/// syntax) plus the wildcards a Windows API would expand.
const FORBIDDEN_NAME_CHARS: &[char] = &['<', '>', ':', '"', '|', '?', '*'];

/// Why one path component cannot be used as a name, if it cannot.
fn invalid_component_reason(name: &str) -> Option<String> {
    if name.is_empty() {
        return Some("a path component is empty".to_string());
    }
    // Windows silently trims trailing spaces and dots, so "music " and "music"
    // (or ".."-adjacent "..." forms) would collide with another entry.
    if name.ends_with(' ') || name.ends_with('.') {
        return Some(format!(
            "a path component ends with a space or a dot: \"{name}\""
        ));
    }
    if let Some(ch) = name
        .chars()
        .find(|c| FORBIDDEN_NAME_CHARS.contains(c) || c.is_control())
    {
        return Some(format!(
            "a path component contains a reserved character ({ch:?}): \"{name}\""
        ));
    }
    let stem = name.split('.').next().unwrap_or(name);
    let stem = stem.trim_end_matches([' ', '.']);
    if RESERVED_DEVICE_NAMES
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
    {
        return Some(format!(
            "a path component is a reserved device name: \"{name}\""
        ));
    }
    None
}

/// Shape half of the destination checks: absolute, no relative components, no
/// component the OS cannot store. Shared by the file and folder commands so
/// both refuse the same spellings.
fn validate_download_path_shape(raw: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() {
        return Err("the destination path is empty".to_string());
    }
    let path = PathBuf::from(raw);
    // `Path::is_absolute` rejects drive-relative (`C:foo`) and rooted
    // (`\foo`) forms on Windows, and any non-`/`-leading form on Unix.
    if !path.is_absolute() {
        return Err(format!("the destination path is not absolute: \"{raw}\""));
    }
    // `components()` drops interior `.` segments, so scan the raw string too.
    // Backslash is only a separator on Windows: on Unix it is a legal filename
    // character and must not be read as a traversal.
    for segment in raw.split(|c: char| c == '/' || (cfg!(windows) && c == '\\')) {
        if segment == "." || segment == ".." {
            return Err(format!(
                "the destination path contains a relative component: \"{raw}\""
            ));
        }
    }
    for component in path.components() {
        match component {
            Component::CurDir | Component::ParentDir => {
                return Err(format!(
                    "the destination path contains a relative component: \"{raw}\""
                ))
            }
            Component::Normal(name) => {
                if let Some(reason) = invalid_component_reason(&name.to_string_lossy()) {
                    return Err(format!("{reason} (in \"{raw}\")"));
                }
            }
            // A drive/UNC prefix and the root marker are structure, not names.
            Component::Prefix(_) | Component::RootDir => {}
        }
    }
    Ok(path)
}

/// The closest ancestor of `target` that exists, so a not-yet-created folder
/// can still be resolved through symlinks/junctions before it is made.
fn nearest_existing_ancestor(target: &Path) -> Option<PathBuf> {
    let mut candidate = target;
    loop {
        if candidate.exists() {
            return Some(candidate.to_path_buf());
        }
        candidate = candidate.parent()?;
    }
}

/// Canonical form of the root the caller must stay inside.
fn canonical_download_root(root: &Path) -> Result<PathBuf, String> {
    std::fs::canonicalize(root).map_err(|e| {
        format!(
            "the download folder is not reachable: \"{}\": {e}",
            root.display()
        )
    })
}

/// Refuses a target whose closest existing ancestor resolves outside `root`,
/// and returns the canonical root the caller must re-check against after it
/// creates the missing part of the tree.
fn require_inside_root(target: &Path, root: &Path, raw: &str) -> Result<PathBuf, String> {
    let canonical_root = canonical_download_root(root)?;
    let ancestor = nearest_existing_ancestor(target)
        .ok_or_else(|| format!("the destination has no existing parent folder: \"{raw}\""))?;
    let canonical_ancestor = std::fs::canonicalize(&ancestor)
        .map_err(|e| format!("the destination folder is not reachable: \"{raw}\": {e}"))?;
    if !crate::path_scope::path_starts_with_ci(&canonical_ancestor, &canonical_root) {
        return Err(format!(
            "the destination folder is outside the download folder: \"{raw}\""
        ));
    }
    Ok(canonical_root)
}

/// Validates the canonical folder a download writes into. Inside a registered
/// root that folder may be the root itself, even when parentless (drive root
/// `D:\` or UNC share root), which the fs-scope validator refuses; blocked
/// system directories stay rejected either way.
fn validate_download_folder(canonical: &Path, canonical_root: &Path) -> Result<(), String> {
    let as_str = canonical.to_string_lossy();
    if canonical == canonical_root {
        crate::path_scope::validate_download_path(&as_str)?;
    } else {
        crate::path_scope::validate_path_for_scope(&as_str)?;
    }
    Ok(())
}

/// Validates a webview-supplied destination file against the registered root.
///
/// The parent folder is created here (after the containment check) because the
/// destination is validated once, at the command boundary, before
/// [`download_file`] writes anything. `root == None` is the legacy fallback for
/// a process where the frontend never registered a folder: only the
/// system-directory rules of [`crate::path_scope::validate_path_for_scope`]
/// apply.
pub(crate) fn validate_download_destination(
    raw: &str,
    root: Option<&Path>,
) -> Result<PathBuf, FileDownloadError> {
    let dest = validate_download_path_shape(raw)
        .map_err(|detail| FileDownloadError::InvalidPath { detail })?;
    let Some(file_name) = dest.file_name().map(|name| name.to_os_string()) else {
        return Err(FileDownloadError::InvalidPath {
            detail: "the destination has no file name".to_string(),
        });
    };
    let parent = dest
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| FileDownloadError::InvalidPath {
            detail: "the destination has no parent directory".to_string(),
        })?;
    let invalid = |detail: String| FileDownloadError::InvalidPath { detail };
    match root {
        Some(root) => {
            let canonical_root = require_inside_root(parent, root, raw).map_err(invalid)?;
            std::fs::create_dir_all(parent).map_err(|e| FileDownloadError::Io {
                detail: format!("create the destination folder: {e}"),
            })?;
            let canonical_parent = std::fs::canonicalize(parent).map_err(|e| {
                invalid(format!(
                    "the destination folder is not reachable: \"{raw}\": {e}"
                ))
            })?;
            // Re-check after creating the tree: a symlink or junction inside it
            // could otherwise point the write outside the root.
            if !crate::path_scope::path_starts_with_ci(&canonical_parent, &canonical_root) {
                return Err(invalid(format!(
                    "the destination folder is outside the download folder: \"{raw}\""
                )));
            }
            // Refuses system directories as well; it runs after `create_dir_all`
            // because its canonicalize is the existence check, and before any
            // file byte is written. The registered root itself may be a
            // filesystem root, which the fs-scope validator would refuse.
            validate_download_folder(&canonical_parent, &canonical_root).map_err(invalid)?;
            Ok(canonical_parent.join(file_name))
        }
        None => {
            log::warn!(
                "no download folder is registered; validating \"{raw}\" against system-directory rules only"
            );
            std::fs::create_dir_all(parent).map_err(|e| FileDownloadError::Io {
                detail: format!("create the destination folder: {e}"),
            })?;
            let canonical_parent =
                crate::path_scope::validate_path_for_scope(&parent.to_string_lossy())
                    .map_err(invalid)?;
            if !canonical_parent.is_dir() {
                return Err(invalid(
                    "the destination parent is not a directory".to_string(),
                ));
            }
            Ok(canonical_parent.join(file_name))
        }
    }
}

/// Validates a webview-supplied folder against the registered root, creating
/// it (nested, like the command it serves) only after the containment check.
pub(crate) fn validate_download_directory(
    raw: &str,
    root: Option<&Path>,
) -> Result<PathBuf, String> {
    let dir = validate_download_path_shape(raw)?;
    match root {
        Some(root) => {
            let canonical_root = require_inside_root(&dir, root, raw)?;
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("could not create the destination folder: {e}"))?;
            let canonical = std::fs::canonicalize(&dir)
                .map_err(|e| format!("could not resolve the destination folder: \"{raw}\": {e}"))?;
            if !crate::path_scope::path_starts_with_ci(&canonical, &canonical_root) {
                return Err(format!(
                    "the destination folder is outside the download folder: \"{raw}\""
                ));
            }
            if !canonical.is_dir() {
                return Err(format!("the destination is not a directory: \"{raw}\""));
            }
            validate_download_folder(&canonical, &canonical_root)?;
            Ok(canonical)
        }
        None => {
            log::warn!(
                "no download folder is registered; validating \"{raw}\" against system-directory rules only"
            );
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("could not create the destination folder: {e}"))?;
            let canonical = crate::path_scope::validate_path_for_scope(&dir.to_string_lossy())?;
            if !canonical.is_dir() {
                return Err(format!("the destination is not a directory: \"{raw}\""));
            }
            Ok(canonical)
        }
    }
}
