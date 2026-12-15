//! Slice 2: the local MD5 command. The hashing itself is the same reader the
//! download verifier uses; these tests pin the command boundary (validation,
//! lowercase hex, empty/small/multi-chunk files, controlled errors).

use super::*;
use crate::file_upload::commands::hash_upload_file_for;
use md5::{Digest, Md5};

fn md5_hex(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

#[tokio::test]
async fn hashes_small_and_empty_files_to_lowercase_hex() {
    let dir = temp_dir("hash-small");
    let small = fixture(&dir, "small.bin", 0);
    std::fs::write(&small, b"hello").expect("fixture must be writable");

    assert_eq!(
        hash_upload_file_for(&small.to_string_lossy())
            .await
            .expect("a small file must hash"),
        "5d41402abc4b2a76b9719d911017c592"
    );

    let empty = fixture(&dir, "empty.bin", 0);
    assert_eq!(
        hash_upload_file_for(&empty.to_string_lossy())
            .await
            .expect("an empty file must hash"),
        "d41d8cd98f00b204e9800998ecf8427e"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn hashes_a_multi_chunk_file_across_the_read_buffer_boundary() {
    let dir = temp_dir("hash-multi");
    let size = 2 * 1024 * 1024 + 123;
    let path = fixture(&dir, "large.bin", size as u64);
    let expected = md5_hex(&pattern(size));

    let actual = hash_upload_file_for(&path.to_string_lossy())
        .await
        .expect("a multi-chunk file must hash");
    assert_eq!(actual, expected);
    assert_eq!(actual.len(), 32);
    assert_eq!(actual, actual.to_lowercase());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn rejects_missing_paths_and_directories_without_panicking() {
    let dir = temp_dir("hash-errors");
    let missing = dir.join("missing.bin");
    let error = hash_upload_file_for(&missing.to_string_lossy())
        .await
        .expect_err("a missing path must be rejected");
    assert!(
        error.to_lowercase().contains("does not exist") || error.to_lowercase().contains("not accessible"),
        "missing path error must be clear: {error}"
    );

    let error = hash_upload_file_for(&dir.to_string_lossy())
        .await
        .expect_err("a directory cannot be hashed as an upload file");
    assert!(
        error.to_lowercase().contains("not a file") || error.to_lowercase().contains("directory"),
        "directory error must be clear: {error}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
