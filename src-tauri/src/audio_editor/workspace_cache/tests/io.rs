use std::fs;

use super::super::{WorkspaceFileCache, WorkspaceTier};
use super::{pattern, temp_files, temp_root, tree_bytes};

    #[test]
    fn write_at_updates_ram_and_temp_entries_in_place() {
        let root = temp_root("write_at");
        let ram_cache = WorkspaceFileCache::new(root.join("ram"), 64);
        ram_cache.ensure("r", "r.wav", 16).unwrap();
        assert_eq!(ram_cache.tier_of("r"), Some(WorkspaceTier::Ram));
        ram_cache.write_at("r", 4, b"hello").unwrap();
        let bytes = ram_cache.read_all("r").unwrap();
        assert_eq!(&bytes[4..9], b"hello");
        assert!(bytes[..4].iter().all(|b| *b == 0));
        assert!(bytes[9..].iter().all(|b| *b == 0));

        let temp_cache = WorkspaceFileCache::new(root.join("temp"), 8);
        temp_cache.ensure("t", "t.wav", 16).unwrap();
        assert_eq!(temp_cache.tier_of("t"), Some(WorkspaceTier::Temp));
        temp_cache.write_at("t", 12, b"tail").unwrap();
        let bytes = temp_cache.read_all("t").unwrap();
        assert_eq!(&bytes[12..16], b"tail");
        assert_eq!(tree_bytes(temp_cache.temp_dir()), 16);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn temp_write_failure_is_reported_and_preserves_existing_entries() {
        let root = temp_root("fail");
        // A file where the temp directory should be makes temp file creation fail.
        let blocker = root.join("blocked");
        fs::write(&blocker, b"not a directory").unwrap();
        let cache = WorkspaceFileCache::new(blocker, 10);
        let a = pattern(8, 5);
        cache.insert_bytes("a", "a.wav", a.clone()).unwrap();
        assert_eq!(cache.tier_of("a"), Some(WorkspaceTier::Ram));
        let err = cache
            .insert_bytes("b", "b.wav", pattern(8, 9))
            .unwrap_err();
        assert_eq!(err.code, "workspace_temp_create");
        assert!(err.message.contains("a"), "context missing key: {}", err.message);
        // The old entry kept its data in RAM, nothing was silently lost.
        assert_eq!(cache.tier_of("a"), Some(WorkspaceTier::Ram));
        assert_eq!(cache.read_all("a").unwrap(), a);
        assert_eq!(cache.tier_of("b"), None);
        assert!(cache.ram_used_bytes() <= cache.ram_budget_bytes());

        let err2 = cache
            .insert_bytes("big", "big.wav", pattern(20, 1))
            .unwrap_err();
        assert_eq!(err2.code, "workspace_temp_create");
        assert!(err2.message.contains("big"), "context missing key: {}", err2.message);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn missing_or_truncated_temp_reports_context_without_dropping_entry() {
        let root = temp_root("corrupt");
        let temp_dir = root.join("workspace");
        let cache = WorkspaceFileCache::new(temp_dir.clone(), 10);
        cache.insert_bytes("a", "a.wav", pattern(30, 1)).unwrap();
        assert_eq!(cache.tier_of("a"), Some(WorkspaceTier::Temp));
        let temp_path = fs::read_dir(&temp_dir)
            .unwrap()
            .flatten()
            .next()
            .map(|e| e.path())
            .unwrap();
        fs::remove_file(&temp_path).unwrap();
        let err = cache.read_range("a", 0, 4).unwrap_err();
        assert_eq!(err.code, "workspace_temp_corrupt");
        assert!(err.message.contains('a'), "context missing key: {}", err.message);
        assert_eq!(cache.tier_of("a"), Some(WorkspaceTier::Temp));
        assert_eq!(cache.entry_count(), 1);

        // Truncated temp file is also reported as corrupt, not silently read.
        cache.insert_bytes("b", "b.wav", pattern(30, 2)).unwrap();
        let b_path = fs::read_dir(&temp_dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .find(|p| p != &temp_path)
            .unwrap();
        fs::write(&b_path, b"short").unwrap();
        let err = cache.read_all("b").unwrap_err();
        assert_eq!(err.code, "workspace_temp_corrupt");
        assert!(err.message.contains('b'));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn clear_and_drop_cleanup_temp_files() {
        let root = temp_root("cleanup");
        let temp_dir = root.join("workspace");
        let cache = WorkspaceFileCache::new(temp_dir.clone(), 10);
        cache.insert_bytes("a", "a.wav", pattern(30, 1)).unwrap();
        cache.insert_bytes("b", "b.wav", pattern(30, 2)).unwrap();
        assert_eq!(cache.temp_file_count(), 2);
        assert_eq!(temp_files(&temp_dir), 2);
        cache.clear();
        assert_eq!(cache.entry_count(), 0);
        assert_eq!(cache.ram_used_bytes(), 0);
        assert_eq!(cache.temp_used_bytes(), 0);
        assert_eq!(temp_files(&temp_dir), 0);
        assert_eq!(tree_bytes(&temp_dir), 0);
        cache.insert_bytes("c", "c.wav", pattern(30, 3)).unwrap();
        assert_eq!(temp_files(&temp_dir), 1);
        drop(cache);
        assert_eq!(temp_files(&temp_dir), 0);
        let _ = fs::remove_dir_all(root);
    }
