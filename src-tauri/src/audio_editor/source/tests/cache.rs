use std::fs;

use super::super::types::{atomic_write, write_bitmap, ChunkBitmap};
use super::temp_root;
use crate::audio_editor::source::{
    SourceCache, SourceMeta, DEFAULT_CHUNK_SIZE, DEFAULT_SOURCE_DISK_BUDGET_BYTES,
};

#[test]
fn prepare_source_creates_keyed_sparse_file_and_resumes_bitmap() {
    let root = temp_root("prep");
    let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
    let meta = SourceMeta {
        file_id: "file_1".into(),
        name: "271.flac".into(),
        size_bytes: 13 * 1024 * 1024,
        md5: "abc".into(),
    };
    let rec = cache.prepare(&meta, DEFAULT_CHUNK_SIZE).unwrap();
    assert_eq!(rec.chunk_size, DEFAULT_CHUNK_SIZE);
    assert_eq!(rec.chunk_count, 3);
    assert_eq!(fs::metadata(&rec.path).unwrap().len(), meta.size_bytes);
    // Cache path is keyed by (file id, size, md5), never id/name alone.
    assert!(rec
        .path
        .to_string_lossy()
        .replace('\\', "/")
        .contains("sources/file_1/13631488-abc/271.flac"));

    let bitmap = ChunkBitmap {
        version: 1,
        chunk_size: rec.chunk_size,
        chunk_count: rec.chunk_count,
        size_bytes: meta.size_bytes,
        md5: meta.md5.clone(),
        done: vec![0, 2],
    };
    write_bitmap(&rec.path, &bitmap).unwrap();
    let again = cache.prepare(&meta, DEFAULT_CHUNK_SIZE).unwrap();
    assert_eq!(again.done, vec![0, 2]);

    let other = SourceMeta {
        md5: "changed".into(),
        ..meta
    };
    let reset = cache.prepare(&other, DEFAULT_CHUNK_SIZE).unwrap();
    assert!(reset.done.is_empty());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn source_cache_budget_lru_skips_pinned_and_verify_discards_bad_md5() {
    let root = temp_root("lru");
    let cache = SourceCache::new(root.clone(), 4096);
    let small = |id: &str, md5: &str| SourceMeta {
        file_id: id.into(),
        name: format!("{id}.wav"),
        size_bytes: 2048,
        md5: md5.into(),
    };
    let a = small("a", "ma");
    let b = small("b", "mb");
    let c = small("c", "mc");
    cache.prepare(&a, DEFAULT_CHUNK_SIZE).unwrap();
    cache.prepare(&b, DEFAULT_CHUNK_SIZE).unwrap();
    assert_eq!(cache.entry_count(), 2);
    assert_eq!(cache.add_ref(&a), 1);
    // Third 2 KiB source exceeds the 4 KiB budget: oldest unreferenced b
    // is evicted, referenced a stays.
    let rec_c = cache.prepare(&c, DEFAULT_CHUNK_SIZE).unwrap();
    assert!(cache.source_path(&a).exists());
    assert!(!cache.source_path(&b).exists());
    assert!(rec_c.path.exists());
    assert!(cache.total_bytes() <= 4096);

    // Complete file with wrong md5 must be discarded on reopen.
    let good = small("d", "md5ok");
    let rec_d = cache.prepare(&good, DEFAULT_CHUNK_SIZE).unwrap();
    fs::write(&rec_d.path, vec![7u8; small("d", "md5ok").size_bytes as usize]).unwrap();
    let bitmap = ChunkBitmap {
        version: 1,
        chunk_size: rec_d.chunk_size,
        chunk_count: rec_d.chunk_count,
        size_bytes: good.size_bytes,
        md5: good.md5.clone(),
        done: (0..rec_d.chunk_count).collect(),
    };
    write_bitmap(&rec_d.path, &bitmap).unwrap();
    let reopened = cache.prepare(&good, DEFAULT_CHUNK_SIZE).unwrap();
    assert!(reopened.done.is_empty());
    assert_eq!(fs::metadata(&reopened.path).unwrap().len(), good.size_bytes);
    cache.clear_refs();
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn source_cache_refcounts_keep_entry_until_last_reference_released() {
    let root = temp_root("refs");
    let cache = SourceCache::new(root.clone(), 4096);
    let meta = |id: &str| SourceMeta {
        file_id: id.into(),
        name: format!("{id}.wav"),
        size_bytes: 2048,
        md5: format!("m{id}"),
    };
    let a = meta("a");
    let b = meta("b");
    cache.prepare(&a, DEFAULT_CHUNK_SIZE).unwrap();
    cache.prepare(&b, DEFAULT_CHUNK_SIZE).unwrap();
    assert_eq!(cache.add_ref(&a), 1);
    assert_eq!(cache.add_ref(&a), 2);
    assert_eq!(cache.ref_count(&a), 2);
    // Releasing one of two clip references keeps the source pinned.
    assert_eq!(cache.release_ref(&a), 1);
    let c = meta("c");
    cache.prepare(&c, DEFAULT_CHUNK_SIZE).unwrap();
    assert!(cache.source_path(&a).exists());
    assert!(!cache.source_path(&b).exists());
    assert!(cache.total_bytes() <= 4096);
    // Last reference released -> refcount 0 (evictable / deletable).
    assert_eq!(cache.release_ref(&a), 0);
    // Same semantics through absolute sync.
    cache.prepare(&a, DEFAULT_CHUNK_SIZE).unwrap();
    assert!(cache.set_ref_count(&a, 2));
    assert_eq!(cache.ref_count(&a), 2);
    cache.set_ref_count(&a, 0);
    assert_eq!(cache.ref_count(&a), 0);
    // Explicit removal deletes the cached directory.
    let a_path = cache.source_path(&a);
    let a_dir = a_path.parent().unwrap().to_path_buf();
    cache.discard(&a);
    assert!(!a_dir.exists());
    assert!(!cache.source_path(&a).exists());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn source_cache_changed_version_removes_old_key_dir() {
    let root = temp_root("version");
    let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
    let old = SourceMeta {
        file_id: "same".into(),
        name: "a.flac".into(),
        size_bytes: 1024,
        md5: "oldmd5".into(),
    };
    let old_rec = cache.prepare(&old, DEFAULT_CHUNK_SIZE).unwrap();
    let old_dir = old_rec.path.parent().unwrap().to_path_buf();
    assert!(old_dir.exists());
    let new = SourceMeta {
        md5: "newmd5".into(),
        ..old
    };
    let _ = cache.prepare(&new, DEFAULT_CHUNK_SIZE).unwrap();
    assert!(!old_dir.exists(), "stale cache version must be purged");
    assert_eq!(cache.entry_count(), 1);
    assert!(cache.total_bytes() <= 2 * 1024);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn source_cache_startup_removes_orphans_and_temp_index_files() {
    let root = temp_root("orphans");
    let sources = root.join("sources");
    fs::create_dir_all(sources.join("id_1/1024-md5")).unwrap();
    fs::write(sources.join("id_1/1024-md5/a.wav"), b"payload").unwrap();
    fs::create_dir_all(sources.join("id_1/badkey")).unwrap();
    fs::write(sources.join("id_1/badkey/junk.wav"), b"junk").unwrap();
    fs::write(sources.join("index.json.tmp-999"), b"{}").unwrap();
    let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
    assert!(!sources.join("id_1/badkey").exists());
    assert!(!sources.join("index.json.tmp-999").exists());
    assert!(sources.join("id_1/1024-md5/a.wav").exists());
    assert_eq!(cache.entry_count(), 1);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn atomic_write_replaces_existing_sidecar() {
    let root = temp_root("atomic");
    let target = root.join("x.chunks");
    atomic_write(&target, b"first").unwrap();
    atomic_write(&target, b"second").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"second");
    let _ = fs::remove_dir_all(&root);
}
