use std::fs;

use super::super::WorkspaceFileCache;
use super::{pattern, temp_files, temp_root, tree_bytes};

    #[test]
    fn workspace_scoped_temp_dirs_are_owned_and_removed_per_workspace() {
        let root = temp_root("ws_scope");
        let temp_dir = root.join("workspace_files");
        let cache = WorkspaceFileCache::new(temp_dir.clone(), 10);
        cache.set_workspace("episode-1");
        cache.insert_bytes("a", "a.wav", pattern(30, 1)).unwrap();
        let dir1 = cache.workspace_dir("episode-1");
        assert_eq!(temp_files(&dir1), 1);
        assert_eq!(tree_bytes(&dir1), 30);
        cache.set_workspace("episode-2");
        cache.insert_bytes("b", "b.wav", pattern(30, 2)).unwrap();
        let dir2 = cache.workspace_dir("episode-2");
        assert_ne!(dir1, dir2);
        assert_eq!(temp_files(&dir2), 1);
        assert_eq!(temp_files(&dir1), 1, "episode-1 files stay in its own dir");

        // A small RAM entry also belongs to its workspace and is removed with it.
        let ram_cache = WorkspaceFileCache::new(root.join("ram_ws"), 100);
        ram_cache.set_workspace("episode-1");
        ram_cache.insert_bytes("r1", "r1.wav", pattern(20, 3)).unwrap();
        ram_cache.set_workspace("episode-2");
        ram_cache.insert_bytes("r2", "r2.wav", pattern(20, 4)).unwrap();
        assert_eq!(ram_cache.ram_used_bytes(), 40);
        assert_eq!(ram_cache.remove_workspace("episode-1").unwrap(), 1);
        assert_eq!(ram_cache.ram_used_bytes(), 20);
        assert!(ram_cache.contains("r2"));

        assert_eq!(cache.remove_workspace("episode-1").unwrap(), 1);
        assert!(!cache.contains("a"));
        assert_eq!(temp_files(&dir1), 0);
        assert!(cache.contains("b"));
        assert_eq!(temp_files(&dir2), 1);
        assert_eq!(cache.remove_workspace("episode-2").unwrap(), 1);
        assert_eq!(temp_files(&dir2), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reader_lease_defers_temp_delete_until_last_reader_drops() {
        let root = temp_root("lease");
        let temp_dir = root.join("workspace_files");
        let cache = WorkspaceFileCache::new(temp_dir.clone(), 10);
        cache.set_workspace("episode-1");
        cache.insert_bytes("big", "big.wav", pattern(30, 7)).unwrap();
        let dir = cache.workspace_dir("episode-1");
        let temp_path = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .next()
            .map(|e| e.path())
            .unwrap();
        let file = cache.source("big").unwrap();
        let reader = file.open_reader().unwrap();
        drop(file);
        // Removing the workspace while a reader still holds the temp file
        // detaches the entry but defers the unlink until the reader finishes.
        assert_eq!(cache.remove_workspace("episode-1").unwrap(), 1);
        assert!(!cache.contains("big"));
        assert_eq!(cache.temp_used_bytes(), 0);
        assert!(temp_path.exists(), "temp file must wait for the last reader");
        drop(reader);
        assert!(!temp_path.exists(), "last reader drop deletes deferred temp");
        assert_eq!(temp_files(&dir), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn delete_dir_or_defer_waits_for_active_reader_and_then_removes_dir() {
        let root = temp_root("dir_defer");
        let temp_dir = root.join("workspace_files");
        let cache = WorkspaceFileCache::new(temp_dir.clone(), 10);
        cache.set_workspace("episode-1");
        cache.insert_bytes("big", "big.wav", pattern(30, 8)).unwrap();
        let dir = cache.workspace_dir("episode-1");
        fs::write(dir.join("manifest.json"), b"{}").unwrap();
        let file = cache.source("big").unwrap();
        let reader = file.open_reader().unwrap();
        drop(file);
        cache.remove_workspace("episode-1").unwrap();
        assert!(cache.delete_dir_or_defer(&dir));
        assert!(dir.exists(), "dir with active reader is deferred, not unlinked");
        drop(reader);
        assert!(!dir.exists(), "dir removed once last reader drops");
        let _ = fs::remove_dir_all(root);
    }
