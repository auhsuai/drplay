use std::fs;
use std::path::{Component, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use super::cache::{
    ByteRange, CachedFile, SparseCacheError, SparseChunkCache, SPARSE_CHUNK_SIZE_BYTES,
};
use super::plan::{BULK_PART_SIZE_BYTES, STREAM_PART_SIZE_BYTES};

const KIB: u64 = 1024;
const CHUNK: u64 = 128 * KIB;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut dir = std::env::temp_dir();
    dir.push(format!(
        "drplay-tg-cache-{name}-{}-{}-{}",
        std::process::id(),
        nanos,
        TEMP_COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn pattern_bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| ((i as u64 * 31 + seed as u64 * 7) % 251) as u8)
        .collect()
}

fn read_all_chunks(file: &CachedFile) -> Vec<u8> {
    let mut out = Vec::new();
    for index in 0..file.chunk_count() {
        out.extend(file.read_chunk(index).unwrap().expect("cached chunk"));
    }
    out
}

#[test]
fn sparse_cache_hashes_file_key_and_never_escapes_root() {
    assert_eq!(SPARSE_CHUNK_SIZE_BYTES, CHUNK);
    assert_eq!(SPARSE_CHUNK_SIZE_BYTES, STREAM_PART_SIZE_BYTES);
    assert_eq!(BULK_PART_SIZE_BYTES, 4 * SPARSE_CHUNK_SIZE_BYTES);

    let dir = temp_dir("key");
    let cache = SparseChunkCache::new(&dir);
    let key = "../../evil/../track";
    let file = cache.open_file(key, 1024).unwrap();
    file.write_chunk(0, &vec![7u8; 1024]).unwrap();

    let file_dir = cache.file_dir(key);
    assert_eq!(file_dir.parent(), Some(dir.as_path()));
    assert!(file_dir
        .strip_prefix(&dir)
        .unwrap()
        .components()
        .all(|component| matches!(component, Component::Normal(_))));
    let name = file_dir.file_name().unwrap().to_str().unwrap();
    assert_eq!(name.len(), 64);
    assert!(name
        .chars()
        .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)));
    assert_ne!(cache.file_dir("track-a"), cache.file_dir("track-b"));

    let entries: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(entries.len(), 1);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn sparse_cache_roundtrip_supports_short_last_chunk_and_missing_ranges() {
    let dir = temp_dir("roundtrip");
    let cache = SparseChunkCache::new(&dir);
    let file_size = 2 * CHUNK + 1000;
    let file = cache.open_file("track:roundtrip", file_size).unwrap();
    assert_eq!(file.file_size(), file_size);
    assert_eq!(file.chunk_count(), 3);
    assert_eq!(file.chunk_len(0), Some(CHUNK as usize));
    assert_eq!(file.chunk_len(1), Some(CHUNK as usize));
    assert_eq!(file.chunk_len(2), Some(1000));
    assert_eq!(file.chunk_len(3), None);
    assert_eq!(file.bitmap(), vec![false, false, false]);

    assert_eq!(
        file.missing_ranges(0, file_size).unwrap(),
        vec![ByteRange {
            start: 0,
            end_exclusive: file_size
        }]
    );
    assert_eq!(
        file.missing_ranges(5_000, 200_000).unwrap(),
        vec![ByteRange {
            start: 0,
            end_exclusive: 2 * CHUNK
        }]
    );

    let d0 = pattern_bytes(CHUNK as usize, 1);
    let d1 = pattern_bytes(CHUNK as usize, 2);
    let d2 = pattern_bytes(1000, 3);

    assert_eq!(
        file.write_chunk(0, &d0[..100]).unwrap_err(),
        SparseCacheError::InvalidChunkLength {
            index: 0,
            expected: CHUNK as usize,
            actual: 100
        }
    );
    let mut too_long = d1.clone();
    too_long.push(0);
    assert_eq!(
        file.write_chunk(1, &too_long).unwrap_err(),
        SparseCacheError::InvalidChunkLength {
            index: 1,
            expected: CHUNK as usize,
            actual: CHUNK as usize + 1
        }
    );
    assert_eq!(
        file.write_chunk(3, &d2).unwrap_err(),
        SparseCacheError::InvalidChunkIndex {
            index: 3,
            chunk_count: 3
        }
    );

    file.write_chunk(0, &d0).unwrap();
    file.write_chunk(2, &d2).unwrap();
    assert_eq!(file.bitmap(), vec![true, false, true]);
    assert!(file.is_chunk_cached(0));
    assert!(!file.is_chunk_cached(1));
    assert!(file.is_chunk_cached(2));
    assert!(!file.is_chunk_cached(99));
    assert_eq!(file.read_chunk(0).unwrap(), Some(d0.clone()));
    assert_eq!(file.read_chunk(1).unwrap(), None);
    assert_eq!(file.read_chunk(2).unwrap(), Some(d2.clone()));

    assert_eq!(
        file.missing_ranges(0, file_size).unwrap(),
        vec![ByteRange {
            start: CHUNK,
            end_exclusive: 2 * CHUNK
        }]
    );
    assert!(file.missing_ranges(0, CHUNK).unwrap().is_empty());
    assert_eq!(
        file.missing_ranges(100, CHUNK + 50).unwrap(),
        vec![ByteRange {
            start: CHUNK,
            end_exclusive: 2 * CHUNK
        }]
    );
    assert!(file
        .missing_ranges(2 * CHUNK + 500, file_size + 5000)
        .unwrap()
        .is_empty());
    assert_eq!(
        file.missing_ranges(100, 50).unwrap_err(),
        SparseCacheError::InvalidRange {
            start: 100,
            end_exclusive: 50
        }
    );

    file.write_chunk(1, &d1).unwrap();
    assert_eq!(file.bitmap(), vec![true, true, true]);
    assert!(file.missing_ranges(0, file_size).unwrap().is_empty());

    let mut expected = Vec::new();
    expected.extend_from_slice(&d0);
    expected.extend_from_slice(&d1);
    expected.extend_from_slice(&d2);
    assert_eq!(read_all_chunks(&file), expected);

    let empty = cache.open_file("empty", 0).unwrap();
    assert_eq!(empty.chunk_count(), 0);
    assert!(empty.bitmap().is_empty());
    assert!(empty.missing_ranges(0, 100).unwrap().is_empty());
    assert_eq!(
        empty.write_chunk(0, &[]).unwrap_err(),
        SparseCacheError::InvalidChunkIndex {
            index: 0,
            chunk_count: 0
        }
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn sparse_cache_persists_bitmap_and_resumes_after_reopen() {
    let dir = temp_dir("persist");
    let file_size = 3 * CHUNK;
    let d0 = pattern_bytes(CHUNK as usize, 4);
    let d1 = pattern_bytes(CHUNK as usize, 5);
    let d2 = pattern_bytes(CHUNK as usize, 6);

    {
        let cache = SparseChunkCache::new(&dir);
        let file = cache.open_file("resume-key", file_size).unwrap();
        file.write_chunk(0, &d0).unwrap();
        file.write_chunk(2, &d2).unwrap();
    }

    let cache2 = SparseChunkCache::new(&dir);
    assert_eq!(
        cache2.open_file("resume-key", CHUNK).err(),
        Some(SparseCacheError::FileSizeMismatch {
            existing: file_size,
            requested: CHUNK
        })
    );
    let reopened = cache2.open_file("resume-key", file_size).unwrap();
    assert_eq!(reopened.bitmap(), vec![true, false, true]);
    assert_eq!(reopened.read_chunk(0).unwrap(), Some(d0.clone()));
    assert_eq!(reopened.read_chunk(1).unwrap(), None);
    assert_eq!(reopened.read_chunk(2).unwrap(), Some(d2.clone()));
    assert_eq!(
        reopened.missing_ranges(0, file_size).unwrap(),
        vec![ByteRange {
            start: CHUNK,
            end_exclusive: 2 * CHUNK
        }]
    );

    reopened.write_chunk(1, &d1).unwrap();

    let cache3 = SparseChunkCache::new(&dir);
    let reopened_again = cache3.open_file("resume-key", file_size).unwrap();
    assert_eq!(reopened_again.bitmap(), vec![true, true, true]);
    let mut expected = Vec::new();
    expected.extend_from_slice(&d0);
    expected.extend_from_slice(&d1);
    expected.extend_from_slice(&d2);
    assert_eq!(read_all_chunks(&reopened_again), expected);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn sparse_cache_corrupt_bitmap_is_reported() {
    let dir = temp_dir("corrupt");
    let cache = SparseChunkCache::new(&dir);
    let file_size = 2 * CHUNK;
    let file = cache.open_file("corrupt-key", file_size).unwrap();
    file.write_chunk(0, &vec![1u8; CHUNK as usize]).unwrap();

    let bitmap_path = cache.file_dir("corrupt-key").join("bitmap.bin");
    assert!(bitmap_path.exists());
    assert!(cache.file_dir("corrupt-key").join("data.bin").exists());

    let wrong_size_cache = SparseChunkCache::new(&dir);
    assert_eq!(
        wrong_size_cache.open_file("corrupt-key", CHUNK).err(),
        Some(SparseCacheError::FileSizeMismatch {
            existing: file_size,
            requested: CHUNK
        })
    );

    fs::write(&bitmap_path, b"garbage").unwrap();
    let broken_cache = SparseChunkCache::new(&dir);
    let err = broken_cache.open_file("corrupt-key", file_size).err();
    assert!(matches!(err, Some(SparseCacheError::BitmapCorrupt(_))));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn stream_chunks_are_reused_by_download_of_same_track() {
    let dir = temp_dir("stream-reuse");
    let cache = SparseChunkCache::new(&dir);
    let file_size = 4 * CHUNK + 777;
    let full = pattern_bytes(file_size as usize, 9);

    let stream_file = cache.open_file("stream-track", file_size).unwrap();
    stream_file.write_chunk(0, &full[..CHUNK as usize]).unwrap();
    stream_file
        .write_chunk(1, &full[CHUNK as usize..2 * CHUNK as usize])
        .unwrap();
    assert_eq!(
        stream_file.read_chunk(0).unwrap().unwrap().as_slice(),
        &full[..CHUNK as usize]
    );

    let download_file = cache.open_file("stream-track", file_size).unwrap();
    let missing = download_file.missing_ranges(0, file_size).unwrap();
    assert_eq!(
        missing,
        vec![ByteRange {
            start: 2 * CHUNK,
            end_exclusive: file_size
        }]
    );
    let missing_indices: Vec<u64> = (0..download_file.chunk_count())
        .filter(|index| !download_file.is_chunk_cached(*index))
        .collect();
    assert_eq!(missing_indices, vec![2, 3, 4]);

    for index in missing_indices {
        let start = (index * CHUNK) as usize;
        let end = ((index + 1) * CHUNK).min(file_size) as usize;
        download_file.write_chunk(index, &full[start..end]).unwrap();
    }
    assert_eq!(read_all_chunks(&download_file), full);
    assert!(download_file
        .missing_ranges(0, file_size)
        .unwrap()
        .is_empty());

    let reopened_cache = SparseChunkCache::new(&dir);
    let reopened = reopened_cache.open_file("stream-track", file_size).unwrap();
    assert_eq!(reopened.bitmap(), vec![true; 5]);
    assert_eq!(read_all_chunks(&reopened), full);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn sparse_cache_concurrent_chunk_writes_are_serialized() {
    let dir = temp_dir("concurrent");
    let cache = SparseChunkCache::new(&dir);
    let file_size = 8 * CHUNK;
    let file = cache.open_file("concurrent-key", file_size).unwrap();
    let data: Vec<Vec<u8>> = (0..8)
        .map(|index| pattern_bytes(CHUNK as usize, index as u8 + 1))
        .collect();

    let handles: Vec<_> = (0..8)
        .map(|index| {
            let file = file.clone();
            let chunk = data[index].clone();
            std::thread::spawn(move || {
                file.write_chunk(index as u64, &chunk).unwrap();
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }

    assert_eq!(file.bitmap(), vec![true; 8]);
    let mut expected = Vec::new();
    for (index, chunk) in data.iter().enumerate() {
        assert_eq!(file.read_chunk(index as u64).unwrap().as_ref(), Some(chunk));
        expected.extend_from_slice(chunk);
    }
    assert_eq!(read_all_chunks(&file), expected);

    let reopened_cache = SparseChunkCache::new(&dir);
    let reopened = reopened_cache
        .open_file("concurrent-key", file_size)
        .unwrap();
    assert_eq!(reopened.bitmap(), vec![true; 8]);
    assert_eq!(read_all_chunks(&reopened), expected);

    let _ = fs::remove_dir_all(&dir);
}
