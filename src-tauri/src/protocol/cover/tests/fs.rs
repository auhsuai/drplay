use super::*;

#[test]
fn directory_size_missing_path_is_zero() {
    let missing = std::env::temp_dir().join("drplay_cache_info_does_not_exist_anything");
    let _ = std::fs::remove_dir_all(&missing);
    assert_eq!(directory_size(&missing), 0, "nonexistent path must report 0");
    assert_eq!(directory_size(std::path::Path::new("Z:\\definitely\\no\\such\\path")), 0);
}

#[test]
fn directory_size_empty_dir_is_zero() {
    let dir = temp_dir("empty");
    assert_eq!(directory_size(&dir), 0, "empty dir must report 0");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn directory_size_sums_files_and_nested_dirs() {
    let dir = temp_dir("nested");
    let sub = dir.join("sub");
    std::fs::create_dir_all(&sub).expect("subdir must be creatable");
    std::fs::write(dir.join("a.bin"), vec![0u8; 100]).expect("file a must be writable");
    std::fs::write(dir.join("b.bin"), vec![0u8; 250]).expect("file b must be writable");
    std::fs::write(sub.join("c.bin"), vec![0u8; 50]).expect("file c must be writable");
    assert_eq!(directory_size(&dir), 400, "must sum all files recursively (100+250+50)");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn remove_dir_contents_clears_files_and_subdirs_keeps_dir() {
    let dir = temp_dir("clear");
    let sub = dir.join("sub");
    std::fs::create_dir_all(&sub).expect("subdir must be creatable");
    std::fs::write(dir.join("a.bin"), vec![0u8; 10]).expect("file a must be writable");
    std::fs::write(sub.join("b.bin"), vec![0u8; 20]).expect("file b must be writable");
    remove_dir_contents(&dir).expect("clearing must succeed");
    assert!(dir.is_dir(), "the directory itself must survive");
    assert!(!sub.exists(), "nested subdir must be removed");
    assert_eq!(
        std::fs::read_dir(&dir).expect("cleared dir must be readable").count(),
        0,
        "no entries may remain"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn remove_dir_contents_missing_path_is_ok() {
    let missing = std::env::temp_dir().join(format!(
        "drplay_cache_info_missing_clear_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&missing);
    assert!(remove_dir_contents(&missing).is_ok(), "nonexistent path must be Ok(())");
}

#[test]
fn remove_dir_contents_empty_dir_is_ok() {
    let dir = temp_dir("clear_empty");
    assert!(remove_dir_contents(&dir).is_ok(), "empty dir must be Ok(())");
    assert!(dir.is_dir(), "empty dir must survive");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn remove_dir_contents_file_path_removes_the_file() {
    let dir = temp_dir("clear_file");
    let file = dir.join("squatter.bin");
    std::fs::write(&file, vec![0u8; 5]).expect("file must be writable");
    remove_dir_contents(&file).expect("a regular file at the path must be removed");
    assert!(!file.exists(), "file squatting on the cache dir path must be gone");
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[test]
fn remove_dir_contents_does_not_follow_dir_symlinks() {
    let target = temp_dir("clear_symlink_target");
    let dir = temp_dir("clear_symlink");
    let link = dir.join("to_target");
    match std::os::windows::fs::symlink_dir(&target, &link) {
        Ok(()) => {
            remove_dir_contents(&dir).expect("clearing must succeed");
            assert!(!link.exists(), "the symlink itself must be removed");
            assert!(
                std::fs::read_dir(&target).expect("target must be readable").count() == 0,
                "target dir must exist untouched"
            );
        }
        Err(e) => eprintln!("skipping symlink test (no privilege): {e}"),
    }
    let _ = std::fs::remove_dir_all(&target);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(not(windows))]
#[test]
fn remove_dir_contents_does_not_follow_dir_symlinks() {
    let target = temp_dir("clear_symlink_target");
    std::fs::write(target.join("keep.bin"), vec![0u8; 7]).expect("target file must be writable");
    let dir = temp_dir("clear_symlink");
    let link = dir.join("to_target");
    match std::os::unix::fs::symlink(&target, &link) {
        Ok(()) => {
            remove_dir_contents(&dir).expect("clearing must succeed");
            assert!(!link.exists(), "the symlink itself must be removed");
            assert!(
                target.join("keep.bin").exists(),
                "content behind the symlink must NOT be removed"
            );
        }
        Err(e) => eprintln!("skipping symlink test (no privilege): {e}"),
    }
    let _ = std::fs::remove_dir_all(&target);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn weighted_size_reports_zero_when_cache_empty() {
    let cache: Cache<String, (String, Bytes)> = Cache::builder()
        .max_capacity(10_000)
        .weigher(|_k: &String, v: &(String, Bytes)| v.1.len() as u32)
        .build();
    cache.run_pending_tasks().await;
    assert_eq!(cache.weighted_size(), 0, "empty cache must report 0 bytes");
    assert_eq!(cache.entry_count(), 0, "empty cache must report 0 entries");
}

#[tokio::test]
async fn weighted_size_tracks_inserted_bytes() {
    let cache: Cache<String, (String, Bytes)> = Cache::builder()
        .max_capacity(10_000)
        .weigher(|_k: &String, v: &(String, Bytes)| v.1.len() as u32)
        .build();
    cache.insert("a".to_string(), ("\"e\"".to_string(), Bytes::from(vec![0u8; 64]))).await;
    cache.insert("b".to_string(), ("\"e\"".to_string(), Bytes::from(vec![0u8; 36]))).await;
    cache.run_pending_tasks().await;
    assert_eq!(cache.weighted_size(), 100, "weighted_size must equal summed weigher weights (64+36)");
    cache.invalidate_all();
    cache.run_pending_tasks().await;
    assert_eq!(cache.weighted_size(), 0, "invalidate_all must drain weight to 0");
}
