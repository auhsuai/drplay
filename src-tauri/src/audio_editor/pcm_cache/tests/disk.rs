use std::fs;

use super::{chunk, temp_dir};
use crate::audio_editor::pcm_cache::chunk_file::{PCM_CHUNK_MAGIC, PCM_CHUNK_VERSION};
use crate::audio_editor::pcm_cache::{encode_peaks, DiskCache, PeakBucket};

    #[test]
    fn disk_chunk_cache_round_trip_and_invalidates_on_mismatch() {
        let dir = temp_dir("disk");
        let cache = DiskCache::new(dir.clone());
        let c = chunk(44100, 2, 128, 0, 0.25);
        cache.write_chunk("src", 1000, "abc", 0, &c).unwrap();
        let loaded = cache
            .read_chunk("src", 1000, "abc", 0, 44100, 2)
            .unwrap();
        assert_eq!(loaded.frames, 128);
        assert!((loaded.data[0][0] - 0.25).abs() < 1e-6);
        // Wrong sr/channels/size/md5 -> discarded & removed.
        assert!(cache.read_chunk("src", 1000, "abc", 0, 48000, 2).is_none());
        cache.write_chunk("src", 1000, "abc", 1, &c).unwrap();
        assert!(cache.read_chunk("src", 1000, "def", 1, 44100, 2).is_none());
        assert!(!cache.chunk_path("src", 1000, "def", 1).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_pcm_cache_enforces_budget_lru_and_skips_pinned_entries() {
        let dir = temp_dir("disk_lru");
        // Each 100-frame stereo chunk encodes to ~840 bytes on disk.
        let cache = DiskCache::with_budgets(dir.clone(), 1800, 10_000, 10_000);
        let c = chunk(48000, 2, 100, 0, 0.1);
        cache.write_chunk("src", 1000, "md5", 0, &c).unwrap();
        cache.write_chunk("src", 1000, "md5", 1, &c).unwrap();
        let p0 = cache.chunk_path("src", 1000, "md5", 0);
        let p1 = cache.chunk_path("src", 1000, "md5", 1);
        assert!(p0.exists() && p1.exists());
        assert!(cache.pin_file(&p0));
        cache.write_chunk("src", 1000, "md5", 2, &c).unwrap();
        // Oldest unpinned chunk 1 is evicted; pinned chunk 0 stays.
        assert!(p0.exists());
        let p2 = cache.chunk_path("src", 1000, "md5", 2);
        assert!(p2.exists());
        cache.unpin_file(&p0);
        cache.write_chunk("src", 1000, "md5", 3, &c).unwrap();
        assert!(!p0.exists(), "unpinned oldest chunk should be evicted");
        assert!(cache.total_bytes("pcm") <= 1800);
        // Reopen rebuilds the index from disk.
        let reopened = DiskCache::with_budgets(dir.clone(), 1800, 10_000, 10_000);
        assert!(reopened.entry_count("pcm") >= 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_peaks_cache_enforces_budget_and_skips_pinned() {
        let dir = temp_dir("peaks_lru");
        let mut buckets = Vec::with_capacity(2000);
        let mut seed: u32 = 0x1234_5678;
        for _ in 0..2000 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let r = (seed >> 8) as i16;
            buckets.push(PeakBucket {
                min: r.min(0),
                max: r.max(0),
                rms: (seed & 0xFFFF) as u16,
            });
        }
        let peaks = encode_peaks(48000, 256, &[buckets]);
        let measure_dir = temp_dir("peaks_measure");
        let measure = DiskCache::with_budgets(measure_dir.clone(), 10_000_000, 10_000_000, 10_000);
        measure.write_peaks("a", 1000, "m1", &peaks).unwrap();
        let one = measure.total_bytes("peaks");
        assert!(one > 1000, "peaks compressed size too small for test: {one}");
        let _ = fs::remove_dir_all(&measure_dir);

        let cache = DiskCache::with_budgets(dir.clone(), 10_000_000, one * 2, 10_000);
        cache.write_peaks("a", 1000, "m1", &peaks).unwrap();
        cache.write_peaks("b", 1000, "m2", &peaks).unwrap();
        let pa = cache.peaks_path("a", 1000, "m1");
        let pb = cache.peaks_path("b", 1000, "m2");
        assert!(cache.pin_file(&pa));
        cache.write_peaks("c", 1000, "m3", &peaks).unwrap();
        assert!(pa.exists());
        assert!(!pb.exists(), "oldest unpinned peaks entry evicted");
        assert!(cache.peaks_path("c", 1000, "m3").exists());
        assert!(cache.total_bytes("peaks") <= one * 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_chunk_rejects_truncated_and_wrong_chunk_index_without_panic() {
        let dir = temp_dir("corrupt_chunk");
        let cache = DiskCache::new(dir.clone());
        // Truncated header (28..33 bytes) must be discarded, never panic.
        let path = cache.chunk_path("src", 1000, "md5", 0);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut truncated = vec![0u8; 30];
        truncated[0..4].copy_from_slice(PCM_CHUNK_MAGIC);
        truncated[4..6].copy_from_slice(&PCM_CHUNK_VERSION.to_le_bytes());
        truncated[6..8].copy_from_slice(&2u16.to_le_bytes());
        truncated[8..12].copy_from_slice(&44100u32.to_le_bytes());
        truncated[12..16].copy_from_slice(&128u32.to_le_bytes());
        fs::write(&path, &truncated).unwrap();
        assert!(cache.read_chunk("src", 1000, "md5", 0, 44100, 2).is_none());
        assert!(!path.exists());

        // A chunk encoded with start_frame 0 must not be served as chunk 5.
        let c = chunk(44100, 2, 128, 0, 0.25);
        cache.write_chunk("src", 1000, "md5", 5, &c).unwrap();
        assert!(cache.read_chunk("src", 1000, "md5", 5, 44100, 2).is_none());
        assert!(!cache.chunk_path("src", 1000, "md5", 5).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_cache_startup_removes_tmp_and_malformed_entries() {
        let dir = temp_dir("orphans");
        fs::create_dir_all(dir.join("pcm/stray")).unwrap();
        fs::create_dir_all(dir.join("peaks/stray/badkey")).unwrap();
        fs::write(dir.join("pcm/stray/leftover.pcm.tmp-999"), b"1234").unwrap();
        fs::write(dir.join("pcm/stray/notachunk.pcm"), b"1234").unwrap();
        fs::write(dir.join("peaks/stray/badkey/base.peaks.gz"), b"1234").unwrap();
        fs::write(dir.join("cache_index.json.tmp-999"), b"{}").unwrap();
        // Valid entry written through the cache API must survive reopen.
        let cache = DiskCache::with_budgets(dir.clone(), 100_000, 100_000, 100_000);
        let c = chunk(44100, 2, 128, 0, 0.1);
        cache.write_chunk("good", 1000, "md5", 0, &c).unwrap();
        let valid = cache.chunk_path("good", 1000, "md5", 0);
        assert!(valid.exists());

        let reopened = DiskCache::with_budgets(dir.clone(), 100_000, 100_000, 100_000);
        assert!(valid.exists(), "valid cache entry must survive startup");
        assert!(!dir.join("pcm/stray/leftover.pcm.tmp-999").exists());
        assert!(!dir.join("pcm/stray/notachunk.pcm").exists());
        assert!(!dir.join("peaks/stray/badkey/base.peaks.gz").exists());
        assert!(!dir.join("cache_index.json.tmp-999").exists());
        assert_eq!(reopened.entry_count("pcm"), 1);
        assert_eq!(reopened.entry_count("peaks"), 0);
        assert!(reopened.total_bytes("pcm") <= 100_000);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_cache_unpin_restores_budget_and_oversized_entry_is_not_kept() {
        let dir = temp_dir("budget");
        // Two chunks (~840 bytes each) fit in 1700; a third fits only once a
        // pinned entry is released and enforcement runs on unpin.
        let cache = DiskCache::with_budgets(dir.clone(), 1700, 100_000, 100_000);
        let c = chunk(48000, 2, 100, 0, 0.1);
        cache.write_chunk("src", 1000, "md5", 0, &c).unwrap();
        cache.write_chunk("src", 1000, "md5", 1, &c).unwrap();
        let p0 = cache.chunk_path("src", 1000, "md5", 0);
        let p1 = cache.chunk_path("src", 1000, "md5", 1);
        assert!(cache.pin_file(&p0) && cache.pin_file(&p1));
        cache.write_chunk("src", 1000, "md5", 2, &c).unwrap();
        let p2 = cache.chunk_path("src", 1000, "md5", 2);
        assert!(p2.exists());
        assert!(cache.total_bytes("pcm") > 1700, "all live entries pinned");
        cache.unpin_file(&p0);
        assert!(
            cache.total_bytes("pcm") <= 1700,
            "unpinning must enforce the budget, got {}",
            cache.total_bytes("pcm")
        );
        assert!(!p0.exists());
        cache.unpin_file(&p1);
        assert!(cache.total_bytes("pcm") <= 1700);

        // A single entry larger than the budget is never kept long-term.
        let small_dir = temp_dir("oversized");
        let small = DiskCache::with_budgets(small_dir.clone(), 500, 100_000, 100_000);
        small.write_chunk("src", 1000, "md5", 0, &c).unwrap();
        assert!(small.total_bytes("pcm") <= 500);
        assert!(!small.chunk_path("src", 1000, "md5", 0).exists());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&small_dir);
    }

    #[test]
    fn disk_cache_purge_other_versions_removes_stale_key_artifacts() {
        let dir = temp_dir("purge_versions");
        let cache = DiskCache::with_budgets(dir.clone(), 100_000, 100_000, 100_000);
        let c = chunk(48000, 2, 100, 0, 0.1);
        cache.write_chunk("src", 1000, "old", 0, &c).unwrap();
        let peaks = encode_peaks(
            48000,
            256,
            &[vec![PeakBucket { min: 0, max: 10, rms: 100 }; 8]],
        );
        cache.write_peaks("src", 1000, "old", &peaks).unwrap();
        cache.write_chunk("src", 1000, "new", 0, &c).unwrap();
        cache.write_peaks("src", 1000, "new", &peaks).unwrap();
        let old_chunk = cache.chunk_path("src", 1000, "old", 0);
        let old_peaks = cache.peaks_path("src", 1000, "old");
        let new_chunk = cache.chunk_path("src", 1000, "new", 0);
        let new_peaks = cache.peaks_path("src", 1000, "new");
        cache.purge_other_versions("src", 1000, "new");
        assert!(!old_chunk.exists());
        assert!(!old_peaks.exists());
        assert!(new_chunk.exists());
        assert!(new_peaks.exists());
        assert_eq!(cache.entry_count("pcm"), 1);
        assert_eq!(cache.entry_count("peaks"), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn peaks_cache_disk_write_is_validated_by_metadata() {
        let dir = temp_dir("peaks");
        let cache = DiskCache::new(dir.clone());
        let peaks = encode_peaks(
            48000,
            256,
            &[vec![PeakBucket { min: -10, max: 20, rms: 100 }; 1024]],
        );
        cache.write_peaks("src", 1000, "md5a", &peaks).unwrap();
        assert_eq!(cache.read_peaks("src", 1000, "md5a").unwrap(), peaks);
        assert!(cache.read_peaks("src", 1000, "md5b").is_none());
        // Gzip-compressed cache stays below 1% of a same-length 16-bit mono WAV
        // payload (1024 buckets * 6 bytes = 6 KiB vs 256*1024 samples * 2 bytes).
        let compressed_len = fs::metadata(cache.peaks_path("src", 1000, "md5a"))
            .unwrap()
            .len();
        assert!(compressed_len < 256 * 1024 * 2 / 100);
        // Corrupt gzip is discarded on read.
        fs::write(cache.peaks_path("src", 1000, "md5a"), b"corrupt").unwrap();
        assert!(cache.read_peaks("src", 1000, "md5a").is_none());
        assert!(!cache.peaks_path("src", 1000, "md5a").exists());
        let _ = fs::remove_dir_all(&dir);
    }
