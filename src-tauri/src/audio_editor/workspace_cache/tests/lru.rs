use std::fs;

use super::super::cache::next_ram_victim;
use super::super::{WorkspaceFileCache, WorkspaceTier};
use super::{pattern, temp_files, temp_root, tree_bytes};

    #[test]
    fn pure_lru_victim_is_oldest_ram_entry_with_key_tiebreak() {
        let entries = vec![
            ("a".to_string(), true, 30u64, 5u64),
            ("b".to_string(), false, 30, 1),
            ("c".to_string(), true, 30, 2),
            ("d".to_string(), true, 30, 2),
        ];
        assert_eq!(next_ram_victim(&entries, "a").as_deref(), Some("c"));
        assert_eq!(next_ram_victim(&entries, "c").as_deref(), Some("d"));
        assert_eq!(next_ram_victim(&entries[1..2], ""), None);
    }

    #[test]
    fn small_files_stay_ram_and_lru_overflow_spills_contiguous_temp() {
        let root = temp_root("lru");
        let temp_dir = root.join("workspace");
        let cache = WorkspaceFileCache::new(temp_dir.clone(), 100);
        let a = pattern(60, 1);
        let b = pattern(60, 90);
        cache.insert_bytes("a", "a.wav", a.clone()).unwrap();
        assert_eq!(cache.tier_of("a"), Some(WorkspaceTier::Ram));
        cache.insert_bytes("b", "b.wav", b.clone()).unwrap();
        assert_eq!(cache.tier_of("a"), Some(WorkspaceTier::Temp));
        assert_eq!(cache.tier_of("b"), Some(WorkspaceTier::Ram));
        assert_eq!(cache.ram_used_bytes(), 60);
        assert!(cache.ram_used_bytes() <= cache.ram_budget_bytes());
        assert_eq!(cache.temp_used_bytes(), 60);
        assert_eq!(cache.temp_file_count(), 1);
        assert_eq!(temp_files(&temp_dir), 1);
        assert_eq!(tree_bytes(&temp_dir), 60);
        assert_eq!(cache.read_all("a").unwrap(), a);
        assert_eq!(cache.read_range("a", 10, 20).unwrap(), a[10..30]);
        assert_eq!(cache.read_all("b").unwrap(), b);
        // Reading the temp entry is transparent and does not change its tier.
        assert_eq!(cache.tier_of("a"), Some(WorkspaceTier::Temp));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reads_refresh_lru_so_oldest_ram_entry_spills_first() {
        let root = temp_root("touch");
        let cache = WorkspaceFileCache::new(root.join("workspace"), 100);
        let a = pattern(50, 1);
        let b = pattern(50, 2);
        let c = pattern(50, 3);
        cache.insert_bytes("a", "a.wav", a.clone()).unwrap();
        cache.insert_bytes("b", "b.wav", b.clone()).unwrap();
        assert_eq!(cache.tier_of("a"), Some(WorkspaceTier::Ram));
        assert_eq!(cache.tier_of("b"), Some(WorkspaceTier::Ram));
        // Touch a so b becomes the least recently used RAM entry.
        assert_eq!(cache.read_all("a").unwrap(), a);
        cache.insert_bytes("c", "c.wav", c.clone()).unwrap();
        assert_eq!(cache.tier_of("b"), Some(WorkspaceTier::Temp));
        assert_eq!(cache.tier_of("a"), Some(WorkspaceTier::Ram));
        assert_eq!(cache.tier_of("c"), Some(WorkspaceTier::Ram));
        assert_eq!(cache.ram_used_bytes(), 100);
        assert_eq!(cache.read_all("b").unwrap(), b);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn oversized_file_goes_directly_to_temp_without_ram() {
        let root = temp_root("oversized");
        let temp_dir = root.join("workspace");
        let cache = WorkspaceFileCache::new(temp_dir.clone(), 100);
        let big = pattern(250, 7);
        cache.insert_bytes("big", "big.wav", big.clone()).unwrap();
        assert_eq!(cache.tier_of("big"), Some(WorkspaceTier::Temp));
        assert_eq!(cache.ram_used_bytes(), 0);
        assert_eq!(cache.temp_used_bytes(), 250);
        assert_eq!(tree_bytes(&temp_dir), 250);
        assert_eq!(cache.read_all("big").unwrap(), big);
        assert_eq!(cache.read_range("big", 200, 25).unwrap(), big[200..225]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn replace_from_file_streams_large_file_to_temp_and_small_to_ram() {
        let root = temp_root("replace");
        let big_path = root.join("big.bin");
        let big = pattern(300, 3);
        fs::write(&big_path, &big).unwrap();
        let small_path = root.join("small.bin");
        let small = pattern(60, 4);
        fs::write(&small_path, &small).unwrap();
        let temp_dir = root.join("workspace");
        let cache = WorkspaceFileCache::new(temp_dir.clone(), 100);
        cache
            .replace_from_file("big", "big.wav", &big_path, 300)
            .unwrap();
        assert_eq!(cache.tier_of("big"), Some(WorkspaceTier::Temp));
        assert_eq!(cache.ram_used_bytes(), 0);
        assert_eq!(tree_bytes(&temp_dir), 300);
        assert_eq!(cache.read_all("big").unwrap(), big);
        cache
            .replace_from_file("small", "small.wav", &small_path, 60)
            .unwrap();
        assert_eq!(cache.tier_of("small"), Some(WorkspaceTier::Ram));
        assert_eq!(cache.ram_used_bytes(), 60);
        assert_eq!(cache.read_all("small").unwrap(), small);

        // Missing source file reports an error and leaves existing entries intact.
        let err = cache
            .replace_from_file("missing", "m.wav", &root.join("nope.bin"), 10)
            .unwrap_err();
        assert_eq!(err.code, "workspace_source_read");
        assert_eq!(cache.read_all("small").unwrap(), small);
        let _ = fs::remove_dir_all(root);
    }
