//! P12a: the folder scan against real trees on disk.
//!
//! Every test builds its own directory under `std::env::temp_dir()` (tagged with
//! the process id, so a stale run from a killed process cannot be picked up) and
//! removes it at the end. No `tempfile` dependency: it is not in the manifest and
//! `std::fs` is enough for a handful of files.

use std::path::{Path, PathBuf};

use super::{scan_with_limits, TreeLimits, UploadTree, UploadTreeFile};

// --- fixtures ---------------------------------------------------------------

fn temp_root(tag: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "drplay_upload_tree_{}_{}",
        std::process::id(),
        tag
    ));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("test fixture root must be creatable");
    root
}

/// Writes `rel` (a `/`-separated relative path) with exactly `len` bytes.
fn write_file(root: &Path, rel: &str, len: usize) -> PathBuf {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("test fixture parent must be creatable");
    }
    std::fs::write(&path, vec![0x5Au8; len]).expect("test fixture file must be writable");
    path
}

fn scan(root: &Path) -> UploadTree {
    scan_with_limits(root.to_str().unwrap(), TreeLimits::default())
        .expect("a real directory must scan")
}

fn sorted(mut values: Vec<String>) -> Vec<String> {
    values.sort();
    values
}

// --- the happy path ---------------------------------------------------------

#[test]
fn small_tree_lists_two_root_files_and_one_subdir() {
    let root = temp_root("small");
    write_file(&root, "a.mp3", 3);
    write_file(&root, "c.mp3", 4);
    write_file(&root, "sub/b.mp3", 5);

    let tree = scan(&root);

    assert_eq!(tree.dirs, vec!["sub".to_string()], "root itself is not a dir entry");
    assert_eq!(
        sorted(tree.files.iter().map(|f| f.relative_path.clone()).collect()),
        vec![
            "a.mp3".to_string(),
            "c.mp3".to_string(),
            "sub/b.mp3".to_string()
        ]
    );
    assert!(!tree.truncated);
    assert_eq!(tree.skipped, 0);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn empty_directory_in_the_middle_is_still_reported() {
    let root = temp_root("empty_dir");
    std::fs::create_dir_all(root.join("empty")).expect("empty dir must be creatable");
    write_file(&root, "filled/b.mp3", 1);

    let tree = scan(&root);

    // The user asked for the structure, so an empty album folder must survive:
    // it becomes an empty folder on Drive.
    assert_eq!(
        sorted(tree.dirs.clone()),
        vec!["empty".to_string(), "filled".to_string()]
    );
    assert_eq!(tree.files.len(), 1);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn dirs_are_emitted_parent_before_child() {
    let root = temp_root("depth_order");
    write_file(&root, "a/b/c/d.mp3", 1);

    let tree = scan(&root);

    // Breadth-first: "a" is expanded before "a/b" is even queued.
    assert_eq!(
        tree.dirs,
        vec!["a".to_string(), "a/b".to_string(), "a/b/c".to_string()]
    );
    // The invariant a folder-creating consumer relies on, asserted independently
    // of the exact order: every parent is listed before its child.
    for (index, dir) in tree.dirs.iter().enumerate() {
        if let Some(cut) = dir.rfind('/') {
            let parent = &dir[..cut];
            assert!(
                tree.dirs[..index].iter().any(|earlier| earlier == parent),
                "parent {parent} must appear before {dir}"
            );
        }
    }
    assert_eq!(tree.files[0].relative_path, "a/b/c/d.mp3");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn relative_paths_use_forward_slashes_on_every_os() {
    let root = temp_root("separator");
    write_file(&root, "Disc 1/Track 1.mp3", 1);

    let tree = scan(&root);

    assert_eq!(tree.dirs, vec!["Disc 1".to_string()]);
    // A `\` here would become a literal backslash in a Drive folder name.
    assert!(tree.files.iter().all(|f| !f.relative_path.contains('\\')));
    assert!(tree.dirs.iter().all(|d| !d.contains('\\')));
    assert_eq!(tree.files[0].relative_path, "Disc 1/Track 1.mp3");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn size_comes_from_metadata_not_from_reading_the_file() {
    let root = temp_root("size");
    write_file(&root, "ten.bin", 10);

    let tree = scan(&root);

    assert_eq!(tree.files.len(), 1);
    assert_eq!(tree.files[0].size, 10);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn vietnamese_names_with_spaces_are_preserved_verbatim() {
    let root = temp_root("unicode");
    write_file(&root, "Bài hát hay/01 - Tình yêu.mp3", 1);

    let tree = scan(&root);

    assert_eq!(tree.dirs, vec!["Bài hát hay".to_string()]);
    assert_eq!(
        tree.files[0].relative_path,
        "Bài hát hay/01 - Tình yêu.mp3"
    );
    assert_eq!(tree.skipped, 0);
    let _ = std::fs::remove_dir_all(&root);
}

// --- rejections -------------------------------------------------------------

#[test]
fn missing_root_is_an_error() {
    let root = temp_root("missing");
    let missing = root.join("does-not-exist");

    let error = scan_with_limits(missing.to_str().unwrap(), TreeLimits::default())
        .expect_err("a missing root must be rejected");

    assert!(error.contains("does not exist"), "{error}");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn file_root_is_not_a_directory() {
    let root = temp_root("file_root");
    let file = write_file(&root, "only.mp3", 1);

    let error = scan_with_limits(file.to_str().unwrap(), TreeLimits::default())
        .expect_err("a file root must be rejected");

    assert!(error.contains("not a directory"), "{error}");
    let _ = std::fs::remove_dir_all(&root);
}

// --- limits -----------------------------------------------------------------

#[test]
fn entry_limit_truncates_the_scan() {
    let root = temp_root("entry_limit");
    for index in 0..6 {
        write_file(&root, &format!("t{index}.mp3"), 1);
    }

    // The injectable limit is what makes this cheap: 20 000 entries would mean
    // 20 000 syscalls for one assertion.
    let tree = scan_with_limits(
        root.to_str().unwrap(),
        TreeLimits {
            max_depth: 64,
            max_entries: 2,
        },
    )
    .expect("a real directory must scan");

    assert!(tree.truncated, "the scan must say it is partial");
    assert_eq!(tree.files.len() + tree.dirs.len(), 2);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn depth_limit_truncates_the_scan() {
    let root = temp_root("depth_limit");
    write_file(&root, "a/b/c/d.mp3", 1);

    let tree = scan_with_limits(
        root.to_str().unwrap(),
        TreeLimits {
            max_depth: 2,
            max_entries: 20_000,
        },
    )
    .expect("a real directory must scan");

    assert!(tree.truncated);
    assert_eq!(tree.dirs, vec!["a".to_string(), "a/b".to_string()]);
    assert!(
        tree.files.is_empty(),
        "the only file sits deeper than the limit"
    );
    // Being past the limit is a truncation, not a skip: nothing was refused.
    assert_eq!(tree.skipped, 0);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn default_limits_do_not_truncate_a_normal_tree() {
    let root = temp_root("no_truncate");
    write_file(&root, "Album/01.mp3", 1);
    write_file(&root, "Album/02.mp3", 1);

    let tree = scan(&root);

    assert!(!tree.truncated);
    assert_eq!(tree.files.len(), 2);
    let _ = std::fs::remove_dir_all(&root);
}

// --- the TS contract --------------------------------------------------------

#[test]
fn tree_serialises_with_camel_case_fields() {
    let tree = UploadTree {
        dirs: vec!["sub".to_string()],
        files: vec![UploadTreeFile {
            relative_path: "sub/a.mp3".to_string(),
            size: 3,
        }],
        truncated: true,
        skipped: 2,
    };

    let json = serde_json::to_value(&tree).expect("the tree must serialise");

    // The frontend reads `relativePath`; a snake_case key would silently be
    // `undefined` in TS instead of a type error.
    assert_eq!(json["files"][0]["relativePath"], "sub/a.mp3");
    assert_eq!(json["files"][0]["size"], 3);
    assert!(json["files"][0].get("relative_path").is_none());
    assert_eq!(json["dirs"][0], "sub");
    assert_eq!(json["truncated"], true);
    assert_eq!(json["skipped"], 2);
}

// --- links ------------------------------------------------------------------

#[cfg(windows)]
#[test]
fn symlinked_directory_is_skipped_not_followed() {
    let root = temp_root("symlink");
    write_file(&root, "real/in.mp3", 1);
    let link = root.join("link");
    match std::os::windows::fs::symlink_dir(root.join("real"), &link) {
        Ok(()) => {
            let tree = scan(&root);
            assert_eq!(tree.dirs, vec!["real".to_string()]);
            assert_eq!(tree.files.len(), 1);
            assert_eq!(tree.skipped, 1, "the link is counted, not silently dropped");
        }
        // Creating a symlink needs Developer Mode or SeCreateSymbolicLink.
        Err(error) => eprintln!("skipping symlink test (no privilege): {error}"),
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(not(windows))]
#[test]
fn symlinked_directory_is_skipped_not_followed() {
    let root = temp_root("symlink");
    write_file(&root, "real/in.mp3", 1);
    let link = root.join("link");
    match std::os::unix::fs::symlink(root.join("real"), &link) {
        Ok(()) => {
            let tree = scan(&root);
            assert_eq!(tree.dirs, vec!["real".to_string()]);
            assert_eq!(tree.files.len(), 1);
            assert_eq!(tree.skipped, 1, "the link is counted, not silently dropped");
        }
        Err(error) => eprintln!("skipping symlink test (no privilege): {error}"),
    }
    let _ = std::fs::remove_dir_all(&root);
}
