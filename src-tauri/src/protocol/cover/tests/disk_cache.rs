use super::*;

// ========================= S3 disk cache tests =========================

/// A fresh covers root per test (the `covers/` dir itself is created by
/// the code under test). Tagged with pid so parallel tests never collide.
fn s3_temp_root(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "drplay_s3_covers_{}_{}",
        std::process::id(),
        tag
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("test fixture dir must be creatable");
    dir
}

fn s3_shard_path(root: &std::path::Path, raw_id: &str, thumb: bool) -> std::path::PathBuf {
    super::super::cover_disk_path(root, raw_id, thumb).expect("valid id must map to a path")
}

#[test]
fn s3_roundtrip_post_then_get_returns_exact_bytes() {
    let root = s3_temp_root("roundtrip");
    let id = "file_abc123";
    let payload: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
    let etag = write_cover_to_disk(&root, id, true, &payload).expect("post must succeed");
    let (got_etag, got) = read_cover_from_disk(&root, id, true).expect("get must succeed");
    assert_eq!(got.to_vec(), payload, "bytes must roundtrip exactly");
    assert_eq!(got_etag, etag, "etag must be stable across read");
    assert!(etag.starts_with('"') && etag.ends_with('"'), "etag must be quoted");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_roundtrip_full_variant_uses_f_subtree() {
    let root = s3_temp_root("roundtrip_full");
    let id = "file_xyz789";
    let payload = vec![0xABu8; 2048];
    write_cover_to_disk(&root, id, false, &payload).expect("full post must succeed");
    let (_, got) = read_cover_from_disk(&root, id, false).expect("full get must succeed");
    assert_eq!(got.to_vec(), payload);
    assert!(
        s3_shard_path(&root, id, false).starts_with(root.join("covers").join("f")),
        "full variant must live under covers/f"
    );
    assert!(
        !s3_shard_path(&root, id, true).exists(),
        "thumb variant must not be created by a full post"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_second_post_same_id_overwrites() {
    let root = s3_temp_root("overwrite");
    let id = "file_overwrite";
    write_cover_to_disk(&root, id, true, b"first-payload").expect("first post must succeed");
    write_cover_to_disk(&root, id, true, b"second-payload").expect("second post must succeed");
    let (_, got) = read_cover_from_disk(&root, id, true).expect("get must succeed");
    assert_eq!(
        got.to_vec(),
        b"second-payload",
        "atomic_write must replace the previous cover (std::fs::rename \
         MOVEFILE_REPLACE_EXISTING on Windows — verified by this test)"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_get_missing_file_is_nocover() {
    let root = s3_temp_root("missing");
    let err = read_cover_from_disk(&root, "file_never_posted", true).unwrap_err();
    assert!(
        matches!(err, CoverError::NoCover),
        "missing cover must map to NoCover, got {err:?}"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_get_missing_root_dir_is_nocover() {
    let root = std::env::temp_dir().join(format!(
        "drplay_s3_covers_never_created_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    let err = read_cover_from_disk(&root, "file_any", true).unwrap_err();
    assert!(
        matches!(err, CoverError::NoCover),
        "missing covers root must map to NoCover, got {err:?}"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_build_path_uses_sharded_layout() {
    let root = std::path::Path::new("C:\\fake\\covers_root");
    let p = cover_disk_path(root, "AbCdEf123456", true).expect("valid id must map");
    assert_eq!(p, root.join("covers").join("t").join("Ab").join("Cd").join("AbCdEf123456.jpg"));
    let p_full = cover_disk_path(root, "AbCdEf123456", false).expect("valid id must map");
    assert_eq!(p_full, root.join("covers").join("f").join("Ab").join("Cd").join("AbCdEf123456.jpg"));
}

#[test]
fn s3_build_path_short_ids_use_xx_pad() {
    let root = std::path::Path::new("C:\\fake\\covers_root");
    let p = cover_disk_path(root, "Ab", true).expect("2-char id must map");
    assert_eq!(p, root.join("covers").join("t").join("Ab").join("xx").join("Ab.jpg"));
    let p_single = cover_disk_path(root, "Z", true).expect("1-char id must map");
    assert_eq!(p_single, root.join("covers").join("t").join("Z").join("xx").join("Z.jpg"));
}

#[test]
fn s3_build_path_rejects_invalid_ids() {
    let root = std::path::Path::new("C:\\fake\\covers_root");
    for bad in ["", "..\\evil", "a/b", "a b", "x".repeat(129).as_str(), "héllo"] {
        assert!(
            cover_disk_path(root, bad, true).is_err(),
            "id {bad:?} must be rejected by the path builder"
        );
    }
}

#[test]
fn s3_containment_rejects_path_outside_root() {
    let root = s3_temp_root("containment");
    let outside = std::env::temp_dir().join(format!(
        "drplay_s3_outside_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&outside);
    std::fs::create_dir_all(&outside).expect("outside fixture dir must be creatable");
    let outside_file = outside.join("secret.jpg");
    std::fs::write(&outside_file, b"secret").expect("outside file must be writable");
    let canon_outside = std::fs::canonicalize(&outside_file).expect("outside file must canonicalize");
    let canon_root = std::fs::canonicalize(&root).expect("root must canonicalize");
    assert!(
        !is_within_covers_root(&canon_outside, &canon_root),
        "path outside covers root must be refused"
    );
    // The direct builder must never produce a path outside root for any
    // valid id — traversal is blocked at validate_file_id.
    let crafted = cover_disk_path(&root, "..", true);
    assert!(crafted.is_err(), "'..' must fail validation before path building");
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&outside);
}

#[cfg(windows)]
#[test]
fn s3_containment_rejects_symlink_escape() {
    let root = s3_temp_root("symlink_escape");
    let outside = std::env::temp_dir().join(format!(
        "drplay_s3_symlink_target_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&outside);
    std::fs::create_dir_all(&outside).expect("outside fixture dir must be creatable");
    let outside_file = outside.join("secret.jpg");
    std::fs::write(&outside_file, b"TOP-SECRET").expect("outside file must be writable");
    // Plant a symlink at exactly the path a real cover would occupy,
    // pointing outside the root.
    let link = s3_shard_path(&root, "file_symlink", true);
    std::fs::create_dir_all(link.parent().expect("shard dir")).expect("shard dirs");
    match std::os::windows::fs::symlink_file(&outside_file, &link) {
        Ok(()) => {
            let err = read_cover_from_disk(&root, "file_symlink", true).unwrap_err();
            assert!(
                matches!(err, CoverError::DiskRead(_)),
                "symlink escaping the root must be refused, got {err:?}"
            );
        }
        Err(e) => eprintln!("skipping symlink test (no privilege): {e}"),
    }
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&outside);
}

#[cfg(not(windows))]
#[test]
fn s3_containment_rejects_symlink_escape() {
    let root = s3_temp_root("symlink_escape");
    let outside = std::env::temp_dir().join(format!(
        "drplay_s3_symlink_target_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&outside);
    std::fs::create_dir_all(&outside).expect("outside fixture dir must be creatable");
    let outside_file = outside.join("secret.jpg");
    std::fs::write(&outside_file, b"TOP-SECRET").expect("outside file must be writable");
    let link = s3_shard_path(&root, "file_symlink", true);
    std::fs::create_dir_all(link.parent().expect("shard dir")).expect("shard dirs");
    match std::os::unix::fs::symlink(&outside_file, &link) {
        Ok(()) => {
            let err = read_cover_from_disk(&root, "file_symlink", true).unwrap_err();
            assert!(
                matches!(err, CoverError::DiskRead(_)),
                "symlink escaping the root must be refused, got {err:?}"
            );
        }
        Err(e) => eprintln!("skipping symlink test (no privilege): {e}"),
    }
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&outside);
}

#[test]
fn s3_gc_deletes_size_zero_corrupt_files() {
    let root = s3_temp_root("gc_zero");
    let id = "file_corrupt";
    let path = s3_shard_path(&root, id, true);
    std::fs::create_dir_all(path.parent().expect("shard dir")).expect("shard dirs");
    std::fs::write(&path, b"").expect("0-byte file must be writable");
    gc_covers(&root).expect("gc must succeed");
    assert!(!path.exists(), "0-byte corrupt cover must be deleted");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_gc_keeps_files_under_budget() {
    let root = s3_temp_root("gc_keep");
    let id = "file_keep";
    write_cover_to_disk(&root, id, true, &vec![0x01u8; 512]).expect("post must succeed");
    gc_covers(&root).expect("gc must succeed");
    let (_, got) = read_cover_from_disk(&root, id, true).expect("cover must survive");
    assert_eq!(got.len(), 512, "under-budget covers must survive gc");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_gc_enforces_budget_across_deep_dirs() {
    let root = s3_temp_root("gc_budget");
    // 8 covers × 100 B = 800 B total in the t subtree, 2 levels deep
    // ({s1}/{s2}) — GC must descend and evict oldest-first until the
    // 250 B budget is satisfied (≤ 3 files remain).
    for i in 0..8u32 {
        let id = format!("file_b{i:02}");
        write_cover_to_disk(&root, &id, true, &[i as u8; 100]).expect("post must succeed");
        std::thread::sleep(Duration::from_millis(15)); // distinct mtimes
    }
    gc_covers_with_budgets(&root, 250, u64::MAX).expect("gc must succeed");
    let mut sizes: Vec<(PathBuf, u64, u64)> = Vec::new();
    collect_cover_files(&root.join("covers").join("t"), &mut sizes);
    let total: u64 = sizes.iter().map(|(_, s, _)| s).sum();
    assert!(total <= 250, "thumb budget must be enforced, total was {total}");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_gc_removes_empty_shard_dirs() {
    let root = s3_temp_root("gc_dirs");
    let id = "file_dirprune";
    write_cover_to_disk(&root, id, true, &[0x04u8; 64]).expect("post must succeed");
    let path = s3_shard_path(&root, id, true);
    std::fs::remove_file(&path).expect("fixture file must be removable");
    gc_covers(&root).expect("gc must succeed");
    let shard_dir = path.parent().expect("shard dir");
    assert!(
        !shard_dir.exists(),
        "empty shard dir must be pruned after gc"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_directory_size_reflects_disk_after_post() {
    let root = s3_temp_root("sizeinfo");
    write_cover_to_disk(&root, "file_size_a", true, &[0x05u8; 100]).expect("post must succeed");
    write_cover_to_disk(&root, "file_size_b", false, &vec![0x06u8; 250]).expect("post must succeed");
    let size = directory_size(&root);
    assert_eq!(size, 350, "directory_size must sum both variants (100+250)");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_clear_removes_contents_keeps_root_dir() {
    let root = s3_temp_root("clear");
    write_cover_to_disk(&root, "file_clr_a", true, b"data-a").expect("post must succeed");
    write_cover_to_disk(&root, "file_clr_b", false, b"data-b").expect("post must succeed");
    let covers_dir = root.join("covers");
    remove_dir_contents(&covers_dir).expect("clearing must succeed");
    assert!(covers_dir.is_dir(), "covers dir itself must survive");
    assert_eq!(
        std::fs::read_dir(&covers_dir).expect("covers dir must be readable").count(),
        0,
        "no cover entries may remain"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_get_cache_info_size_matches_disk() {
    let root = s3_temp_root("cacheinfo");
    write_cover_to_disk(&root, "file_ci", true, &vec![0x07u8; 777]).expect("post must succeed");
    assert_eq!(directory_size(&root.join("covers")), 777, "covers dir must reflect the post");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn s3_etag_changes_when_cover_rewritten() {
    let root = s3_temp_root("etag");
    let id = "file_etag";
    let etag1 = write_cover_to_disk(&root, id, true, b"v1").expect("post must succeed");
    std::thread::sleep(Duration::from_millis(1100)); // mtime granularity is seconds
    let etag2 = write_cover_to_disk(&root, id, true, b"v2").expect("post must succeed");
    assert_ne!(etag1, etag2, "rewritten cover must get a fresh etag");
    let _ = std::fs::remove_dir_all(&root);
}

/// Creates a directory link (symlink, with an NTFS junction fallback on
/// Windows where `symlink_dir` needs a privilege that is often absent) at
/// `link` pointing to `target`. Returns false when the platform refuses —
/// callers skip, same policy as the existing symlink tests.
#[cfg(windows)]
fn create_dir_link(target: &std::path::Path, link: &std::path::Path) -> bool {
    if std::os::windows::fs::symlink_dir(target, link).is_ok() {
        return true;
    }
    std::process::Command::new("cmd")
        .args(["/c", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn create_dir_link(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

// R03-1: canonicalize can fail for reasons other than a clean miss
// (reparse loops, permission denied, transient sharing violations). Only
// NotFound means "no cover"; every other IO error must surface as
// DiskRead (HTTP 500, logged + retried) instead of being cached as a
// 1-hour NoCover marker.
#[test]
fn s3_canonicalize_loop_error_is_diskread_not_nocover() {
    let root = s3_temp_root("canon_loop");
    let shard_dir = root.join("covers").join("t");
    std::fs::create_dir_all(root.join("covers")).expect("covers dir must be creatable");
    // A self-referential directory link makes canonicalize fail with a
    // reparse-loop IO error (FilesystemLoop), NOT NotFound.
    if !create_dir_link(&shard_dir, &shard_dir) {
        eprintln!("skipping: cannot create a directory link on this machine");
        let _ = std::fs::remove_dir_all(&root);
        return;
    }
    let err = read_cover_from_disk(&root, "file_loop", true)
        .expect_err("a reparse-loop failure must not be reported as NoCover");
    assert!(
        matches!(err, CoverError::DiskRead(_)),
        "non-NotFound canonicalize failure must map to DiskRead, got {err:?}"
    );
    let _ = std::fs::remove_dir(&shard_dir);
    let _ = std::fs::remove_dir_all(&root);
}

// R03-2: GC/prune must never follow directory links out of the covers
// tree (same "never follow" invariant as `directory_size` and
// `remove_dir_contents`). A link squatting on a shard dir is skipped
// entirely: nothing behind it is evicted or pruned, however tight the
// budget.
#[test]
fn s3_gc_does_not_follow_dir_links_in_shard_dir() {
    let root = s3_temp_root("gc_dirlink");
    let target = temp_dir("gc_dirlink_target");
    std::fs::write(target.join("keep.jpg"), vec![0x11u8; 4096])
        .expect("target cover file must be writable");
    let keep_dir = target.join("keep_dir");
    std::fs::create_dir_all(&keep_dir).expect("target subdir must be creatable");

    let shard_dir = root.join("covers").join("t");
    std::fs::create_dir_all(root.join("covers")).expect("covers dir must be creatable");
    if !create_dir_link(&target, &shard_dir) {
        eprintln!("skipping: cannot create a directory link on this machine");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&target);
        return;
    }

    // A 1-byte budget forces eviction if (and only if) the walk follows
    // the link and counts the target's files as covers to police.
    gc_covers_with_budgets(&root, 1, u64::MAX).expect("gc must succeed");

    assert!(
        target.join("keep.jpg").exists(),
        "GC must not evict files behind a directory link squatting on a shard dir"
    );
    assert!(
        keep_dir.exists(),
        "prune must not descend through a directory link into the target"
    );
    let _ = std::fs::remove_dir(&shard_dir);
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&target);
}
