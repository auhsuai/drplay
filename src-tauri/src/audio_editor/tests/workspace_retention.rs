use std::fs;
use std::time::Duration;

use crate::audio_editor::pcm_cache::{
    DEFAULT_PCM_DISK_BUDGET_BYTES, DEFAULT_PCM_MEMORY_BUDGET_BYTES,
    DEFAULT_PEAKS_DISK_BUDGET_BYTES, DEFAULT_SEEK_DISK_BUDGET_BYTES,
};
use crate::audio_editor::source::{SourceCache, SourceMeta, DEFAULT_SOURCE_DISK_BUDGET_BYTES};
use crate::audio_editor::{project_store, workspace_retention, AudioEditorCore, AudioEditorState};

use super::{install_complete_source, md5_hex, temp_dirs, wav_bytes};
    fn sample_project_json(episode: u64) -> String {
        serde_json::json!({
            "schemaVersion": 1,
            "savedAt": 1_700_000_000_000u64,
            "episode": episode,
            "edl": {"sampleRate": 48000, "tracks": [], "clips": []},
            "sources": [],
            "view": {"framesPerPixel": 600, "viewStartFrame": 0}
        })
        .to_string()
    }

    fn dir_temp_files(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .map(|rd| {
                rd.flatten()
                    .filter(|e| e.path().is_file())
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .filter(|name| name.ends_with(".tmp"))
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    #[test]
    fn workspace_leave_return_before_deadline_keeps_ram_temp_without_reload() {
        use crate::audio_editor::workspace_cache::WorkspaceTier;
        use crate::audio_editor::workspace_retention::load_manifest;
        let (root, cache) = temp_dirs("ws_leave_return");
        let payload_a = wav_bytes(48000, 2, 2.0, 440.0);
        let payload_b = wav_bytes(48000, 2, 1.0, 660.0);
        let meta_a = SourceMeta {
            file_id: "ws-a".into(),
            name: "a.wav".into(),
            size_bytes: payload_a.len() as u64,
            md5: md5_hex(&payload_a),
        };
        let meta_b = SourceMeta {
            file_id: "ws-b".into(),
            name: "b.wav".into(),
            size_bytes: payload_b.len() as u64,
            md5: md5_hex(&payload_b),
        };
        let one = payload_a.len() as u64;
        let core = AudioEditorCore::with_budgets_and_workspace(
            root.clone(),
            cache.clone(),
            DEFAULT_SOURCE_DISK_BUDGET_BYTES,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            one + 1024,
        );
        let entered = core.enter_workspace("episode-271", Some(300)).unwrap();
        assert!(entered.active);
        assert_eq!(entered.retention_seconds, Some(300));
        let ws_dir = core.workspace_dir_for("episode-271");
        let source_file_a = install_complete_source(&core, &meta_a, &payload_a);
        let source_file_b = install_complete_source(&core, &meta_b, &payload_b);
        let key_a = SourceCache::entry_key(&meta_a);
        let key_b = SourceCache::entry_key(&meta_b);
        core.open_source("ws-a").unwrap();
        core.open_source("ws-b").unwrap();
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&key_b), Some(WorkspaceTier::Ram));
        assert!(core.decode_chunk("ws-a", 0).is_some());
        assert!(core.decode_chunk("ws-b", 0).is_some());
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert!(manifest.active);
        assert_eq!(manifest.owner_pid, std::process::id());
        assert_eq!(manifest.retention_seconds, Some(300));
        assert_eq!(manifest.deadline_ms, None);
        assert_eq!(manifest.sources.len(), 2, "sources persisted for orphan sweep");
        let temp_files_before = dir_temp_files(&ws_dir);
        assert_eq!(temp_files_before.len(), 1);

        let left = core.leave_workspace(Some(300)).unwrap();
        assert!(!left.active);
        assert_eq!(left.workspace_id.as_deref(), Some("episode-271"));
        let left_at = left.left_at_ms.unwrap();
        assert_eq!(left.deadline_ms, Some(left_at + 300_000));
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert!(!manifest.active);
        assert_eq!(manifest.left_at_ms, Some(left_at));
        assert_eq!(manifest.deadline_ms, Some(left_at + 300_000));
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&key_b), Some(WorkspaceTier::Ram));
        assert_eq!(dir_temp_files(&ws_dir), temp_files_before);
        assert!(source_file_a.exists() && source_file_b.exists());

        // Return before the deadline: active again, no reload/reprepare, files intact.
        let resumed = core.enter_workspace("episode-271", Some(300)).unwrap();
        assert!(resumed.active);
        assert_eq!(resumed.deadline_ms, None);
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert!(manifest.active);
        assert_eq!(manifest.deadline_ms, None);
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&key_b), Some(WorkspaceTier::Ram));
        assert_eq!(dir_temp_files(&ws_dir), temp_files_before);
        let prepared = core.prepare(&meta_a, None).unwrap();
        assert!(prepared.complete, "source stays downloaded; no re-fetch");
        core.open_source("ws-a").unwrap();
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(dir_temp_files(&ws_dir), temp_files_before);
        assert!(core.decode_chunk("ws-a", 0).is_some());
        assert!(source_file_a.exists() && source_file_b.exists());
        core.release_all();
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_expiry_deletes_ram_temp_and_keeps_project_store() {
        use crate::audio_editor::workspace_retention::{load_manifest, manifest_path};
        let (root, cache) = temp_dirs("ws_expire_project");
        let payload_a = wav_bytes(48000, 2, 2.0, 440.0);
        let payload_b = wav_bytes(48000, 2, 1.0, 660.0);
        let meta_a = SourceMeta {
            file_id: "exp-a".into(),
            name: "a.wav".into(),
            size_bytes: payload_a.len() as u64,
            md5: md5_hex(&payload_a),
        };
        let meta_b = SourceMeta {
            file_id: "exp-b".into(),
            name: "b.wav".into(),
            size_bytes: payload_b.len() as u64,
            md5: md5_hex(&payload_b),
        };
        let one = payload_a.len() as u64;
        let core = AudioEditorCore::with_budgets_and_workspace(
            root.clone(),
            cache.clone(),
            DEFAULT_SOURCE_DISK_BUDGET_BYTES,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            one + 1024,
        );
        core.enter_workspace("episode-exp", Some(1)).unwrap();
        let ws_dir = core.workspace_dir_for("episode-exp");
        let source_file_a = install_complete_source(&core, &meta_a, &payload_a);
        let source_file_b = install_complete_source(&core, &meta_b, &payload_b);
        core.open_source("exp-a").unwrap();
        core.open_source("exp-b").unwrap();
        assert!(core.decode_chunk("exp-a", 0).is_some());
        let project_json = sample_project_json(271);
        project_store::save_project(&root, &project_json).unwrap();
        let project_file = project_store::project_path(&root);
        let project_before = fs::read(&project_file).unwrap();

        let left = core.leave_workspace(Some(1)).unwrap();
        let left_at = left.left_at_ms.unwrap();
        let deadline = left.deadline_ms.unwrap();
        assert_eq!(deadline, left_at + 1000);
        assert!(load_manifest(&ws_dir).unwrap().is_some());

        let early = core.sweep_expired_workspaces_at(deadline - 1).unwrap();
        assert!(early.expired.is_empty());
        assert_eq!(core.workspace_files.entry_count(), 2);
        assert!(ws_dir.exists() && source_file_a.exists() && source_file_b.exists());

        let expired = core.sweep_expired_workspaces_at(deadline).unwrap();
        assert_eq!(expired.expired, vec!["episode-exp".to_string()]);
        assert_eq!(core.workspace_files.entry_count(), 0);
        assert_eq!(core.workspace_files.ram_used_bytes(), 0);
        assert_eq!(core.workspace_files.temp_used_bytes(), 0);
        assert!(!ws_dir.exists(), "workspace temp dir removed");
        assert!(!manifest_path(&ws_dir).exists());
        assert!(!source_file_a.exists() && !source_file_b.exists());
        assert!(core.open.lock().unwrap().is_empty());
        assert!(core.registry.lock().unwrap().is_empty());
        assert!(core.pcm_window("exp-a", 0, 8).is_err());

        assert!(project_file.exists(), "project file preserved");
        assert_eq!(fs::read(&project_file).unwrap(), project_before);
        let loaded = project_store::load_project(&root).unwrap();
        assert_eq!(loaded.content.as_deref(), Some(project_json.as_str()));
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_never_retention_keeps_files_and_cancels_deadlines() {
        use crate::audio_editor::workspace_retention::load_manifest;
        let (root, cache) = temp_dirs("ws_never");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let meta = SourceMeta {
            file_id: "never-1".into(),
            name: "never.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        core.enter_workspace("episode-never", Some(1)).unwrap();
        let ws_dir = core.workspace_dir_for("episode-never");
        let source_file = install_complete_source(&core, &meta, &payload);
        core.open_source("never-1").unwrap();
        let key = SourceCache::entry_key(&meta);
        let left = core.leave_workspace(None).unwrap();
        assert_eq!(left.retention_seconds, None);
        assert_eq!(left.deadline_ms, None);
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert_eq!(manifest.retention_seconds, None);
        assert_eq!(manifest.deadline_ms, None);
        let far = workspace_retention::now_unix_ms() + 365 * 24 * 3600 * 1000;
        assert!(core.sweep_expired_workspaces_at(far).unwrap().expired.is_empty());
        assert!(core.workspace_files.contains(&key));
        assert!(source_file.exists() && ws_dir.exists());

        // Shortening while inactive recomputes from the leave timestamp.
        let left_at = manifest.left_at_ms.unwrap();
        core.set_workspace_retention(Some(10)).unwrap();
        let manifest = load_manifest(&ws_dir).unwrap().unwrap();
        assert_eq!(manifest.deadline_ms, Some(left_at + 10_000));
        assert!(core.sweep_expired_workspaces_at(left_at + 9_999).unwrap().expired.is_empty());
        assert!(core.workspace_files.contains(&key));
        let expired = core.sweep_expired_workspaces_at(left_at + 10_000).unwrap();
        assert_eq!(expired.expired, vec!["episode-never".to_string()]);
        assert!(!core.workspace_files.contains(&key));
        assert!(!source_file.exists() && !ws_dir.exists());

        // Never cancels an existing deadline.
        let meta2 = SourceMeta {
            file_id: "never-2".into(),
            name: "never2.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        core.enter_workspace("episode-cancel", Some(60)).unwrap();
        let ws_dir2 = core.workspace_dir_for("episode-cancel");
        install_complete_source(&core, &meta2, &payload);
        core.open_source("never-2").unwrap();
        let left2 = core.leave_workspace(Some(60)).unwrap();
        assert!(left2.deadline_ms.is_some());
        core.set_workspace_retention(None).unwrap();
        let manifest2 = load_manifest(&ws_dir2).unwrap().unwrap();
        assert_eq!(manifest2.retention_seconds, None);
        assert_eq!(manifest2.deadline_ms, None);
        assert!(core.sweep_expired_workspaces_at(far).unwrap().expired.is_empty());
        assert!(core.workspace_files.contains(&SourceCache::entry_key(&meta2)));
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_retention_change_recomputes_and_never_expires_active() {
        use crate::audio_editor::workspace_retention::load_manifest;
        let (root, cache) = temp_dirs("ws_change");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let meta_a = SourceMeta {
            file_id: "chg-a".into(),
            name: "a.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        core.enter_workspace("episode-active", Some(60)).unwrap();
        let active_dir = core.workspace_dir_for("episode-active");
        install_complete_source(&core, &meta_a, &payload);
        core.open_source("chg-a").unwrap();
        let key_a = SourceCache::entry_key(&meta_a);

        // TTL changes and huge sweep timestamps never delete the active workspace.
        core.set_workspace_retention(Some(1)).unwrap();
        let manifest = load_manifest(&active_dir).unwrap().unwrap();
        assert!(manifest.active);
        assert_eq!(manifest.retention_seconds, Some(1));
        assert_eq!(manifest.deadline_ms, None);
        let far = workspace_retention::now_unix_ms() + 10_000_000;
        assert!(core.sweep_expired_workspaces_at(far).unwrap().expired.is_empty());
        assert!(core.workspace_files.contains(&key_a));
        assert!(active_dir.exists());

        let left = core.leave_workspace(Some(60)).unwrap();
        let left_at = left.left_at_ms.unwrap();
        assert_eq!(left.deadline_ms, Some(left_at + 60_000));
        // Extend then shorten: deadline always recomputed from leave time.
        core.set_workspace_retention(Some(120)).unwrap();
        let manifest = load_manifest(&active_dir).unwrap().unwrap();
        assert_eq!(manifest.deadline_ms, Some(left_at + 120_000));
        assert!(core
            .sweep_expired_workspaces_at(left_at + 70_000)
            .unwrap()
            .expired
            .is_empty());
        core.set_workspace_retention(Some(30)).unwrap();
        let manifest = load_manifest(&active_dir).unwrap().unwrap();
        assert_eq!(manifest.deadline_ms, Some(left_at + 30_000));
        assert!(core
            .sweep_expired_workspaces_at(left_at + 29_999)
            .unwrap()
            .expired
            .is_empty());
        let expired = core
            .sweep_expired_workspaces_at(left_at + 30_000)
            .unwrap();
        assert_eq!(expired.expired, vec!["episode-active".to_string()]);
        assert!(!core.workspace_files.contains(&key_a));
        assert!(!active_dir.exists());

        // A second active workspace is protected while an older inactive one expires.
        let core2 = AudioEditorCore::new(root.clone(), cache.clone());
        core2.enter_workspace("episode-old", Some(10)).unwrap();
        let old_dir = core2.workspace_dir_for("episode-old");
        let meta_old = SourceMeta {
            file_id: "chg-old".into(),
            name: "old.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        install_complete_source(&core2, &meta_old, &payload);
        core2.open_source("chg-old").unwrap();
        let old_left = core2.leave_workspace(Some(10)).unwrap();
        core2.enter_workspace("episode-new", Some(60)).unwrap();
        let new_dir = core2.workspace_dir_for("episode-new");
        assert_ne!(old_dir, new_dir, "each workspace owns its own temp dir");
        let meta_new = SourceMeta {
            file_id: "chg-new".into(),
            name: "new.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        install_complete_source(&core2, &meta_new, &payload);
        core2.open_source("chg-new").unwrap();
        let new_key = SourceCache::entry_key(&meta_new);
        let prior = load_manifest(&new_dir).unwrap().unwrap();
        let expired = core2
            .sweep_expired_workspaces_at(old_left.deadline_ms.unwrap())
            .unwrap();
        assert_eq!(expired.expired, vec!["episode-old".to_string()]);
        assert!(!old_dir.exists());
        assert!(new_dir.exists());
        assert!(load_manifest(&new_dir).unwrap().unwrap().active);
        assert!(core2.workspace_files.contains(&new_key));
        assert!(core2.workspace_files.tier_of(&new_key).is_some());
        let _ = prior;
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_ttl_persists_across_restart_and_cleans_stale_orphans() {
        use crate::audio_editor::workspace_retention::{
            load_manifest, now_unix_ms, save_manifest,
        };
        let (root, cache) = temp_dirs("ws_restart");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let make_meta = |id: &str| SourceMeta {
            file_id: id.into(),
            name: format!("{id}.wav"),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };

        // A: inactive workspace expires while the app is restarted.
        let meta_a = make_meta("restart-a");
        {
            let core = AudioEditorCore::new(root.clone(), cache.clone());
            core.enter_workspace("episode-restart-a", Some(1)).unwrap();
            install_complete_source(&core, &meta_a, &payload);
            core.open_source("restart-a").unwrap();
            core.leave_workspace(Some(1)).unwrap();
            assert!(core.workspace_dir_for("episode-restart-a").exists());
            assert!(core.source_cache.source_path(&meta_a).exists());
        }
        std::thread::sleep(Duration::from_millis(1100));
        {
            let core2 = AudioEditorCore::new(root.clone(), cache.clone());
            assert!(!core2.workspace_dir_for("episode-restart-a").exists());
            assert!(!core2.source_cache.source_path(&meta_a).exists());
        }

        // B: unexpired workspace survives restart, then expires at its deadline.
        let meta_b = make_meta("restart-b");
        let deadline_b;
        {
            let core = AudioEditorCore::new(root.clone(), cache.clone());
            core.enter_workspace("episode-restart-b", Some(300)).unwrap();
            install_complete_source(&core, &meta_b, &payload);
            core.open_source("restart-b").unwrap();
            deadline_b = core.leave_workspace(Some(300)).unwrap().deadline_ms.unwrap();
            assert!(core.workspace_dir_for("episode-restart-b").exists());
        }
        {
            let core2 = AudioEditorCore::new(root.clone(), cache.clone());
            let dir_b = core2.workspace_dir_for("episode-restart-b");
            assert!(dir_b.exists(), "unexpired workspace survives restart");
            let manifest = load_manifest(&dir_b).unwrap().unwrap();
            assert!(!manifest.active);
            assert_eq!(manifest.deadline_ms, Some(deadline_b));
            let expired = core2
                .sweep_expired_workspaces_at(deadline_b)
                .unwrap();
            assert_eq!(expired.expired, vec!["episode-restart-b".to_string()]);
            assert!(!dir_b.exists());
        }

        // C: killed process left active=true; next startup reconciles and sweeps.
        let meta_c = make_meta("restart-c");
        {
            let core = AudioEditorCore::new(root.clone(), cache.clone());
            core.enter_workspace("episode-restart-c", Some(1)).unwrap();
            install_complete_source(&core, &meta_c, &payload);
            core.open_source("restart-c").unwrap();
            let dir_c = core.workspace_dir_for("episode-restart-c");
            let mut manifest = load_manifest(&dir_c).unwrap().unwrap();
            assert!(manifest.active);
            manifest.last_active_at_ms = now_unix_ms().saturating_sub(5_000);
            manifest.retention_seconds = Some(1);
            manifest.deadline_ms = None;
            save_manifest(&dir_c, &manifest).unwrap();
            // Drop without leaving: simulates a killed process.
        }
        {
            let core2 = AudioEditorCore::new(root.clone(), cache.clone());
            assert!(!core2.workspace_dir_for("episode-restart-c").exists());
            assert!(!core2.source_cache.source_path(&meta_c).exists());
        }

        // D: a workspace currently active in this process is never swept.
        let meta_d = make_meta("restart-d");
        {
            let core = AudioEditorCore::new(root.clone(), cache.clone());
            core.enter_workspace("episode-restart-d", Some(1)).unwrap();
            install_complete_source(&core, &meta_d, &payload);
            core.open_source("restart-d").unwrap();
            let dir_d = core.workspace_dir_for("episode-restart-d");
            let far = now_unix_ms() + 10_000_000;
            assert!(core.sweep_expired_workspaces_at(far).unwrap().expired.is_empty());
            assert!(dir_d.exists());
            assert!(core.workspace_files.contains(&SourceCache::entry_key(&meta_d)));
        }
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_expiry_defers_temp_delete_until_last_reader_drops() {
        let (root, cache) = temp_dirs("ws_defer");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let meta = SourceMeta {
            file_id: "defer-1".into(),
            name: "defer.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        let core = AudioEditorCore::with_budgets_and_workspace(
            root.clone(),
            cache.clone(),
            DEFAULT_SOURCE_DISK_BUDGET_BYTES,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            1,
        );
        core.enter_workspace("episode-defer", Some(1)).unwrap();
        let ws_dir = core.workspace_dir_for("episode-defer");
        install_complete_source(&core, &meta, &payload);
        core.open_source("defer-1").unwrap();
        let key = SourceCache::entry_key(&meta);
        let temp_path = fs::read_dir(&ws_dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension().is_some_and(|e| e == "tmp"))
            .unwrap();
        let file = core.workspace_files.source(&key).unwrap();
        let reader = file.open_reader().unwrap();
        drop(file);
        let left = core.leave_workspace(Some(1)).unwrap();
        let expired = core
            .sweep_expired_workspaces_at(left.deadline_ms.unwrap())
            .unwrap();
        assert_eq!(expired.expired, vec!["episode-defer".to_string()]);
        assert!(!core.workspace_files.contains(&key));
        assert!(temp_path.exists(), "reader still holds the temp file");
        assert!(ws_dir.exists());
        assert!(core.workspace_files.is_dir_pending(&ws_dir));
        drop(reader);
        assert!(!temp_path.exists());
        assert!(!ws_dir.exists(), "deferred dir removed after last reader");
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn workspace_auto_worker_expires_files_after_leave() {
        let (root, cache) = temp_dirs("ws_worker");
        let state = AudioEditorState::new(root.clone(), cache.clone());
        let core = state.core.clone();
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let meta = SourceMeta {
            file_id: "worker-1".into(),
            name: "worker.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5_hex(&payload),
        };
        core.enter_workspace("episode-worker", Some(1)).unwrap();
        let source_file = install_complete_source(&core, &meta, &payload);
        core.open_source("worker-1").unwrap();
        let key = SourceCache::entry_key(&meta);
        let ws_dir = core.workspace_dir_for("episode-worker");
        let project_json = sample_project_json(271);
        project_store::save_project(&root, &project_json).unwrap();
        let project_file = project_store::project_path(&root);
        let project_before = fs::read(&project_file).unwrap();

        // Leaving the editor stops the engine but keeps workspace files for TTL.
        state.dispose_engine().unwrap();
        assert!(core.workspace_files.contains(&key));
        assert!(ws_dir.exists());
        assert!(source_file.exists());

        let started = std::time::Instant::now();
        let mut expired = false;
        while started.elapsed() < Duration::from_secs(5) {
            if !core.workspace_files.contains(&key) && !ws_dir.exists() {
                expired = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(expired, "retention worker must delete expired workspace");
        assert!(!source_file.exists());
        assert_eq!(fs::read(&project_file).unwrap(), project_before);
        drop(state);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }
