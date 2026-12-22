use super::*;
use crate::file_download::paths::{
    clear_download_root, validate_download_destination, validate_download_directory,
};
use crate::file_download::{ensure_download_directory, set_download_root};

/// Serialises the tests that touch the process-wide download root: it is
/// shared state, so a root set by one test would otherwise change what
/// another test's command call is allowed to do.
fn download_root_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[test]
fn ensure_download_directory_refuses_a_path_that_escapes_the_registered_root() {
    let _guard = download_root_lock();
    let root = temp_dir("ensure_dir_escape_root");
    let escape = root.join("..").join("ensure_dir_escape_target");
    let _ = std::fs::remove_dir_all(&escape);
    set_download_root(root.clone());
    let result = ensure_download_directory(escape.to_string_lossy().into_owned());
    // The root is process-wide: put it back before another test reads it.
    clear_download_root();
    assert!(
        result.is_err(),
        "a destination outside the registered download root must be refused"
    );
    assert!(
        !escape.exists(),
        "a refused destination must not be created on disk"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn ensure_download_directory_creates_nested_tree() {
    let _guard = download_root_lock();
    let dir = temp_dir("ensure_dir");
    let nested = dir.join("Root").join("Sub").join("Deep");
    ensure_download_directory(nested.to_string_lossy().into_owned())
        .expect("nested folders must be created");
    assert!(nested.is_dir());
    // Idempotent: creating an existing tree is a no-op, not an error.
    ensure_download_directory(nested.to_string_lossy().into_owned())
        .expect("re-creating an existing folder must succeed");
    assert!(ensure_download_directory(String::new()).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

// --- download root containment ------------------------------------------

#[test]
fn validate_download_destination_accepts_a_path_inside_the_root() {
    let root = temp_dir("validate_dest_ok");
    let target = root.join("sub").join("name.mp3");
    let validated = validate_download_destination(&target.to_string_lossy(), Some(&root))
        .expect("a path inside the registered root must be accepted");
    let canonical_root = std::fs::canonicalize(&root).expect("root must canonicalize");
    assert_eq!(validated.file_name().unwrap(), "name.mp3");
    assert!(
        validated.starts_with(&canonical_root),
        "the validated destination must stay inside the root: {}",
        validated.display()
    );
    assert!(
        validated
            .parent()
            .expect("destination has a parent")
            .is_dir(),
        "the parent folder is created before the write"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn validate_download_destination_rejects_a_traversal() {
    let root = temp_dir("validate_dest_traversal");
    let target = root.join("..").join("escape.mp3");
    let error = validate_download_destination(&target.to_string_lossy(), Some(&root))
        .expect_err("a `..` component must be refused");
    assert_eq!(error.code(), "invalid_path");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn validate_download_destination_rejects_a_path_outside_the_root() {
    let root = temp_dir("validate_dest_root");
    let other = temp_dir("validate_dest_outside");
    let target = other.join("song.mp3");
    let error = validate_download_destination(&target.to_string_lossy(), Some(&root))
        .expect_err("an absolute path outside the root must be refused");
    assert_eq!(error.code(), "invalid_path");
    assert!(
        !other.join("song.mp3").exists(),
        "a refused destination must not be created"
    );
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&other);
}

#[test]
fn validate_download_destination_rejects_a_destination_without_a_file_name() {
    let root = temp_dir("validate_dest_noname");
    let canonical_root = std::fs::canonicalize(&root).expect("root must canonicalize");
    // A volume root has no file name at all: "the downloads folder" itself
    // is never a file destination.
    let volume_root = canonical_root
        .ancestors()
        .last()
        .expect("a canonical path has a root")
        .to_path_buf();
    assert_eq!(volume_root.file_name(), None);
    let error = validate_download_destination(&volume_root.to_string_lossy(), Some(&root))
        .expect_err("a destination without a file name must be refused");
    assert_eq!(error.code(), "invalid_path");
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn validate_download_destination_rejects_a_reserved_device_name() {
    let root = temp_dir("validate_dest_con");
    let target = root.join("CON.mp3");
    let error = validate_download_destination(&target.to_string_lossy(), Some(&root))
        .expect_err("a reserved device name must be refused");
    assert_eq!(error.code(), "invalid_path");
    assert!(!target.exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn validate_download_directory_confines_the_target_to_the_root() {
    let root = temp_dir("validate_dir_root");
    let other = temp_dir("validate_dir_outside");

    let inside = root.join("sub").join("dir");
    let validated = validate_download_directory(&inside.to_string_lossy(), Some(&root))
        .expect("a folder inside the root must be accepted");
    assert!(validated.is_dir());

    let traversal = root.join("..").join("escape-dir");
    let error = validate_download_directory(&traversal.to_string_lossy(), Some(&root))
        .expect_err("a `..` component must be refused");
    assert!(error.contains("relative component"), "unexpected: {error}");
    assert!(!traversal.exists(), "a refused folder must not be created");

    let outside = other.join("dir");
    let error = validate_download_directory(&outside.to_string_lossy(), Some(&root))
        .expect_err("a folder outside the root must be refused");
    assert!(
        error.contains("outside the download folder"),
        "unexpected: {error}"
    );
    assert!(!outside.exists(), "a refused folder must not be created");

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&other);
}

#[cfg(windows)]
fn drive_root_string() -> String {
    format!(
        "{}\\",
        std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into())
    )
}

#[cfg(windows)]
#[test]
fn validate_download_destination_accepts_a_file_directly_under_the_drive_root() {
    let _guard = download_root_lock();
    let drive_root = drive_root_string();
    let root = std::path::PathBuf::from(&drive_root);
    let name = format!("drplay_dest_probe_{}.mp3", std::process::id());
    let target = root.join(&name);
    let validated = validate_download_destination(&target.to_string_lossy(), Some(&root))
        .expect("a file directly under the registered drive root must be accepted");
    assert_eq!(validated.file_name().unwrap(), name.as_str());
    assert_eq!(
        validated.parent().unwrap(),
        std::fs::canonicalize(&root).expect("drive root must canonicalize")
    );
    assert!(
        !validated.exists(),
        "validation must not write the destination file"
    );
}

#[cfg(windows)]
#[test]
fn validate_download_directory_accepts_a_folder_directly_under_the_drive_root() {
    let _guard = download_root_lock();
    let drive_root = drive_root_string();
    let root = std::path::PathBuf::from(&drive_root);
    let root_itself = validate_download_directory(&drive_root, Some(&root))
        .expect("the registered drive root itself must be accepted as a folder destination");
    assert!(root_itself.is_dir());
    let dir = root.join(format!("drplay_dir_probe_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let validated = validate_download_directory(&dir.to_string_lossy(), Some(&root))
        .expect("a folder directly under the registered drive root must be accepted");
    assert!(validated.is_dir());
    assert!(
        validated.starts_with(std::fs::canonicalize(&root).expect("drive root must canonicalize"))
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[test]
fn validate_download_destination_rejects_a_traversal_under_the_drive_root() {
    let _guard = download_root_lock();
    let root = std::path::PathBuf::from(drive_root_string());
    let target = root.join("..").join("drplay_escape_probe.mp3");
    let error = validate_download_destination(&target.to_string_lossy(), Some(&root))
        .expect_err("a `..` component must still be refused under a drive root");
    assert_eq!(error.code(), "invalid_path");
}

#[cfg(windows)]
#[test]
fn validate_download_destination_without_a_root_stays_fail_closed_for_a_drive_root() {
    let _guard = download_root_lock();
    let target = format!(
        "{}drplay_no_root_probe_{}.mp3",
        drive_root_string(),
        std::process::id()
    );
    let error = validate_download_destination(&target, None)
        .expect_err("the root == None fallback must still refuse a filesystem root");
    assert_eq!(error.code(), "invalid_path");
    assert!(!std::path::Path::new(&target).exists());
}
