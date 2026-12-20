use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::Ordering;

use crate::audio_editor::source::{sanitize_file_id, AeError, SourceCache, SourceMeta};
use crate::audio_editor::workspace_cache::{workspace_dir_for_root, DEFAULT_WORKSPACE_ID};
use crate::audio_editor::workspace_retention::{
    compute_deadline_ms, load_manifest, manifest_is_expired, normalize_retention_seconds,
    now_unix_ms, save_manifest, WorkspaceManifest, WorkspaceSourceMeta,
    MAX_WORKSPACE_RETENTION_SECONDS, WORKSPACE_MANIFEST_VERSION,
};

use super::types::{
    ActiveWorkspaceState, AudioEditorCore, WorkspaceLifecycleResult, WorkspaceRetentionResult,
    WorkspaceRetentionState, WorkspaceSweepResult,
};

impl AudioEditorCore {
    pub(super) fn workspace_key(meta: &SourceMeta) -> String {
        SourceCache::entry_key(meta)
    }

    pub(super) fn remove_workspace_prefix(&self, source_id: &str) {
        let prefix = format!("{}/", sanitize_file_id(source_id));
        if let Err(err) = self.workspace_files.remove_prefix(&prefix) {
            log::warn!(
                "[audio_editor] workspace prefix cleanup failed (source={}, code={}, message={})",
                source_id,
                err.code,
                err.message
            );
        }
    }

    pub fn workspace_dir_for(&self, workspace_id: &str) -> PathBuf {
        workspace_dir_for_root(&self.workspace_temp_root, workspace_id)
    }

    pub fn active_workspace_id(&self) -> Option<String> {
        self.workspace_retention
            .lock()
            .ok()
            .and_then(|state| state.active.as_ref().map(|active| active.id.clone()))
    }

    fn build_active_manifest(
        &self,
        active: &ActiveWorkspaceState,
        retention_seconds: Option<u64>,
        now_ms: u64,
    ) -> WorkspaceManifest {
        let mut sources: Vec<WorkspaceSourceMeta> = active
            .sources
            .values()
            .map(WorkspaceSourceMeta::from_meta)
            .collect();
        sources.sort_by(|a, b| a.file_id.cmp(&b.file_id));
        WorkspaceManifest {
            version: WORKSPACE_MANIFEST_VERSION,
            workspace_id: active.id.clone(),
            owner_pid: std::process::id(),
            owner_instance: self.owner_instance.clone(),
            active: true,
            retention_seconds,
            entered_at_ms: active.entered_at_ms,
            left_at_ms: None,
            deadline_ms: None,
            last_active_at_ms: now_ms,
            sources,
        }
    }

    fn leave_active_locked(
        &self,
        state: &mut WorkspaceRetentionState,
        now_ms: u64,
    ) -> Result<Option<WorkspaceLifecycleResult>, AeError> {
        let Some(active) = state.active.take() else {
            return Ok(None);
        };
        let retention = state.retention_seconds;
        let mut sources: Vec<WorkspaceSourceMeta> = active
            .sources
            .values()
            .map(WorkspaceSourceMeta::from_meta)
            .collect();
        sources.sort_by(|a, b| a.file_id.cmp(&b.file_id));
        let manifest = WorkspaceManifest {
            version: WORKSPACE_MANIFEST_VERSION,
            workspace_id: active.id.clone(),
            owner_pid: std::process::id(),
            owner_instance: self.owner_instance.clone(),
            active: false,
            retention_seconds: retention,
            entered_at_ms: active.entered_at_ms,
            left_at_ms: Some(now_ms),
            deadline_ms: compute_deadline_ms(now_ms, retention),
            last_active_at_ms: now_ms,
            sources,
        };
        if let Err(err) = save_manifest(&active.dir, &manifest) {
            // Keep the workspace active in memory if its leave metadata failed.
            state.active = Some(active);
            return Err(err);
        }
        self.workspace_files.set_workspace(DEFAULT_WORKSPACE_ID);
        Ok(Some(WorkspaceLifecycleResult {
            workspace_id: Some(active.id),
            active: false,
            retention_seconds: retention,
            left_at_ms: Some(now_ms),
            deadline_ms: manifest.deadline_ms,
        }))
    }

    fn cleanup_expired_source(&self, meta: &SourceMeta) {
        self.release_owner_pins_for_source(&meta.file_id);
        if let Ok(mut mem) = self.pcm_mem.lock() {
            mem.remove_prefix(&format!("{}:", meta.file_id));
        }
        self.disk.remove_source_pcm_and_seek(&meta.file_id);
        self.source_cache.discard(meta);
        if let Err(err) = self.workspace_files.remove(&Self::workspace_key(meta)) {
            log::warn!(
                "[audio_editor] expired workspace entry cleanup failed (source={}, code={}, message={})",
                meta.file_id,
                err.code,
                err.message
            );
        }
        let open = self
            .open
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&meta.file_id));
        if let Some(open) = open {
            open.peaks_pinned.store(false, Ordering::Release);
        }
        if let Ok(mut reg) = self.registry.lock() {
            reg.remove(&meta.file_id);
        }
        if let Ok(mut refs) = self.source_refs.lock() {
            refs.remove(&meta.file_id);
        }
    }

    fn expire_workspace_manifest(
        &self,
        manifest: &WorkspaceManifest,
        dir: &std::path::Path,
        active: Option<&ActiveWorkspaceState>,
    ) -> Result<(), AeError> {
        let protected: HashSet<String> = active
            .map(|workspace| workspace.sources.keys().cloned().collect())
            .unwrap_or_default();
        for source in &manifest.sources {
            if protected.contains(&source.file_id) {
                continue;
            }
            self.cleanup_expired_source(&source.to_meta());
        }
        if let Err(err) = self.workspace_files.remove_workspace(&manifest.workspace_id) {
            log::warn!(
                "[audio_editor] expired workspace cache cleanup failed (workspace={}, code={}, message={})",
                manifest.workspace_id,
                err.code,
                err.message
            );
        }
        let _ = self.workspace_files.delete_dir_or_defer(dir);
        Ok(())
    }

    fn recompute_inactive_manifests(
        &self,
        now_ms: u64,
        retention_seconds: Option<u64>,
        active_id: Option<&str>,
    ) -> Result<(), AeError> {
        let workspaces_root = self.workspace_temp_root.join("workspaces");
        let read_dir = match std::fs::read_dir(&workspaces_root) {
            Ok(read_dir) => read_dir,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                return Err(AeError::new(
                    "workspace_sweep",
                    format!(
                        "scan workspace temp dir {}: {err}",
                        workspaces_root.display()
                    ),
                ))
            }
        };
        let mut first_err: Option<AeError> = None;
        for entry in read_dir.flatten() {
            let dir = entry.path();
            if !dir.is_dir() || self.workspace_files.is_dir_pending(&dir) {
                continue;
            }
            let mut manifest = match load_manifest(&dir) {
                Ok(Some(manifest)) => manifest,
                Ok(None) => continue,
                Err(err) => {
                    log::warn!(
                        "[audio_editor] workspace manifest read failed (dir={}, code={}, message={})",
                        dir.display(),
                        err.code,
                        err.message
                    );
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                    continue;
                }
            };
            if active_id == Some(manifest.workspace_id.as_str()) {
                continue;
            }
            let left_at = if manifest.active {
                manifest.last_active_at_ms
            } else {
                manifest.left_at_ms.unwrap_or(manifest.last_active_at_ms)
            };
            manifest.active = false;
            manifest.left_at_ms = Some(left_at);
            manifest.retention_seconds = retention_seconds;
            manifest.deadline_ms = compute_deadline_ms(left_at, retention_seconds);
            manifest.last_active_at_ms = manifest.last_active_at_ms.max(now_ms.min(left_at));
            if let Err(err) = save_manifest(&dir, &manifest) {
                log::warn!(
                    "[audio_editor] workspace manifest recompute failed (dir={}, code={}, message={})",
                    dir.display(),
                    err.code,
                    err.message
                );
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
        first_err.map_or(Ok(()), Err)
    }

    fn dir_older_than_ms(dir: &std::path::Path, now_ms: u64, age_ms: u64) -> bool {
        let Ok(metadata) = std::fs::metadata(dir) else {
            return false;
        };
        let Ok(modified) = metadata.modified() else {
            return false;
        };
        let modified_ms = modified
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        now_ms.saturating_sub(modified_ms) > age_ms
    }

    /// Mark a workspace active and cancel any pending expiry for it. Switching
    /// from another active workspace leaves the old one with its TTL.
    pub fn enter_workspace(
        &self,
        workspace_id: &str,
        retention_seconds: Option<u64>,
    ) -> Result<WorkspaceLifecycleResult, AeError> {
        let id = workspace_id.trim();
        if id.is_empty() {
            return Err(AeError::new(
                "workspace_invalid_id",
                "workspace id is empty",
            ));
        }
        let retention = retention_seconds.map(normalize_retention_seconds);
        let now = now_unix_ms();
        let mut state = self
            .workspace_retention
            .lock()
            .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
        if let Some(active) = state.active.as_ref() {
            if active.id != id {
                self.leave_active_locked(&mut state, now)?;
            }
        }
        state.retention_seconds = retention;
        let dir = self.workspace_dir_for(id);
        let existing = match load_manifest(&dir) {
            Ok(manifest) => manifest,
            Err(err) => {
                log::warn!(
                    "[audio_editor] workspace manifest read failed on enter (workspace={}, code={}, message={})",
                    id,
                    err.code,
                    err.message
                );
                None
            }
        };
        let mut sources: HashMap<String, SourceMeta> = HashMap::new();
        let mut entered_at = now;
        if let Some(manifest) = existing {
            if !manifest.active && manifest_is_expired(&manifest, now) {
                let _ = self.expire_workspace_manifest(&manifest, &dir, None);
            } else {
                entered_at = manifest.entered_at_ms;
                for source in &manifest.sources {
                    sources.insert(source.file_id.clone(), source.to_meta());
                }
            }
        } else if dir.exists() {
            // Orphan dir from a crash without metadata: start clean.
            let _ = self.workspace_files.delete_dir_or_defer(&dir);
        }
        if let Err(err) = std::fs::create_dir_all(&dir) {
            return Err(AeError::new(
                "workspace_dir_create",
                format!("create workspace temp dir for {id} ({}): {err}", dir.display()),
            ));
        }
        // A previous active state with the same id is refreshed in place.
        if let Some(active) = state.active.as_mut() {
            if active.id == id {
                for (key, value) in &active.sources {
                    sources.entry(key.clone()).or_insert_with(|| value.clone());
                }
            }
        }
        let active = ActiveWorkspaceState {
            id: id.to_string(),
            dir: dir.clone(),
            entered_at_ms: entered_at,
            sources,
        };
        let manifest = self.build_active_manifest(&active, retention, now);
        save_manifest(&dir, &manifest)?;
        state.active = Some(active);
        self.workspace_files.set_workspace(id);
        Ok(WorkspaceLifecycleResult {
            workspace_id: Some(id.to_string()),
            active: true,
            retention_seconds: retention,
            left_at_ms: None,
            deadline_ms: None,
        })
    }

    /// Leave the active workspace, start its TTL from now, and persist the
    /// new retention setting for counting workspaces.
    pub fn leave_workspace(
        &self,
        retention_seconds: Option<u64>,
    ) -> Result<WorkspaceLifecycleResult, AeError> {
        let retention = retention_seconds.map(normalize_retention_seconds);
        let now = now_unix_ms();
        let result = {
            let mut state = self
                .workspace_retention
                .lock()
                .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
            state.retention_seconds = retention;
            self.leave_active_locked(&mut state, now)?
        };
        let active_id = self.active_workspace_id();
        if let Err(err) = self.recompute_inactive_manifests(now, retention, active_id.as_deref()) {
            log::warn!(
                "[audio_editor] workspace retention recompute failed (code={}, message={})",
                err.code,
                err.message
            );
        }
        let _ = self.sweep_expired_workspaces_at(now);
        match result {
            Some(result) => Ok(result),
            None => Ok(WorkspaceLifecycleResult {
                workspace_id: None,
                active: false,
                retention_seconds: retention,
                left_at_ms: None,
                deadline_ms: None,
            }),
        }
    }

    /// Leave using the currently stored retention setting (editor dispose).
    pub fn leave_active_workspace_with_setting(&self) -> Result<WorkspaceLifecycleResult, AeError> {
        let now = now_unix_ms();
        let mut state = self
            .workspace_retention
            .lock()
            .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
        match self.leave_active_locked(&mut state, now)? {
            Some(result) => Ok(result),
            None => Ok(WorkspaceLifecycleResult {
                workspace_id: None,
                active: false,
                retention_seconds: state.retention_seconds,
                left_at_ms: None,
                deadline_ms: None,
            }),
        }
    }

    /// Recompute deadlines from each workspace's leave timestamp when the
    /// setting changes; Never clears deadlines, active workspace is untouched.
    pub fn set_workspace_retention(
        &self,
        retention_seconds: Option<u64>,
    ) -> Result<WorkspaceRetentionResult, AeError> {
        let retention = retention_seconds.map(normalize_retention_seconds);
        let now = now_unix_ms();
        {
            let mut state = self
                .workspace_retention
                .lock()
                .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
            state.retention_seconds = retention;
            if let Some(active) = state.active.as_ref() {
                let manifest = self.build_active_manifest(active, retention, now);
                save_manifest(&active.dir, &manifest)?;
            }
        }
        let active_id = self.active_workspace_id();
        self.recompute_inactive_manifests(now, retention, active_id.as_deref())?;
        let sweep = self.sweep_expired_workspaces_at(now)?;
        Ok(WorkspaceRetentionResult {
            retention_seconds: retention,
            expired: sweep.expired,
        })
    }

    pub fn sweep_expired_workspaces(&self) -> Result<WorkspaceSweepResult, AeError> {
        self.sweep_expired_workspaces_at(now_unix_ms())
    }

    pub fn sweep_expired_workspaces_at(
        &self,
        now_ms: u64,
    ) -> Result<WorkspaceSweepResult, AeError> {
        self.workspace_files.retry_pending_deletes();
        let state = self
            .workspace_retention
            .lock()
            .map_err(|_| AeError::new("lock", "workspace retention lock poisoned"))?;
        let active_id = state.active.as_ref().map(|active| active.id.clone());
        let mut expired = Vec::new();
        let workspaces_root = self.workspace_temp_root.join("workspaces");
        let read_dir = match std::fs::read_dir(&workspaces_root) {
            Ok(read_dir) => read_dir,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(WorkspaceSweepResult { expired })
            }
            Err(err) => {
                return Err(AeError::new(
                    "workspace_sweep",
                    format!(
                        "scan workspace temp dir {}: {err}",
                        workspaces_root.display()
                    ),
                ))
            }
        };
        for entry in read_dir.flatten() {
            let dir = entry.path();
            if !dir.is_dir() || self.workspace_files.is_dir_pending(&dir) {
                continue;
            }
            let mut manifest = match load_manifest(&dir) {
                Ok(Some(manifest)) => manifest,
                Ok(None) => {
                    if Self::dir_older_than_ms(
                        &dir,
                        now_ms,
                        MAX_WORKSPACE_RETENTION_SECONDS * 1000,
                    ) {
                        let _ = self.workspace_files.delete_dir_or_defer(&dir);
                        expired.push(
                            dir.file_name()
                                .map(|name| name.to_string_lossy().to_string())
                                .unwrap_or_default(),
                        );
                    }
                    continue;
                }
                Err(err) => {
                    log::warn!(
                        "[audio_editor] workspace manifest read failed during sweep (dir={}, code={}, message={})",
                        dir.display(),
                        err.code,
                        err.message
                    );
                    if Self::dir_older_than_ms(
                        &dir,
                        now_ms,
                        MAX_WORKSPACE_RETENTION_SECONDS * 1000,
                    ) {
                        let _ = self.workspace_files.delete_dir_or_defer(&dir);
                        expired.push(
                            dir.file_name()
                                .map(|name| name.to_string_lossy().to_string())
                                .unwrap_or_default(),
                        );
                    }
                    continue;
                }
            };
            if manifest.active && active_id.as_deref() == Some(manifest.workspace_id.as_str()) {
                continue;
            }
            if manifest.active {
                // Stale active manifest from a killed process: convert to an
                // inactive deadline based on its last active timestamp.
                manifest.active = false;
                manifest.left_at_ms = Some(manifest.last_active_at_ms);
                manifest.deadline_ms =
                    compute_deadline_ms(manifest.last_active_at_ms, manifest.retention_seconds);
                manifest.owner_pid = std::process::id();
                manifest.owner_instance = self.owner_instance.clone();
                if let Err(err) = save_manifest(&dir, &manifest) {
                    log::warn!(
                        "[audio_editor] stale workspace manifest reconcile failed (dir={}, code={}, message={})",
                        dir.display(),
                        err.code,
                        err.message
                    );
                }
            }
            if manifest.active || !manifest_is_expired(&manifest, now_ms) {
                continue;
            }
            if let Err(err) = self.expire_workspace_manifest(&manifest, &dir, state.active.as_ref())
            {
                log::warn!(
                    "[audio_editor] workspace expiry failed (workspace={}, code={}, message={})",
                    manifest.workspace_id,
                    err.code,
                    err.message
                );
                continue;
            }
            expired.push(manifest.workspace_id);
        }
        Ok(WorkspaceSweepResult { expired })
    }

    pub(super) fn note_workspace_source(&self, meta: &SourceMeta) {
        let mut state = match self.workspace_retention.lock() {
            Ok(state) => state,
            Err(_) => {
                log::warn!("[audio_editor] workspace retention lock poisoned on source note");
                return;
            }
        };
        let retention = state.retention_seconds;
        let Some(active) = state.active.as_mut() else {
            return;
        };
        let changed = active
            .sources
            .get(&meta.file_id)
            .map(|existing| existing != meta)
            .unwrap_or(true);
        if !changed {
            return;
        }
        active.sources.insert(meta.file_id.clone(), meta.clone());
        let manifest = self.build_active_manifest(active, retention, now_unix_ms());
        if let Err(err) = save_manifest(&active.dir, &manifest) {
            log::warn!(
                "[audio_editor] workspace manifest source update failed (workspace={}, source={}, code={}, message={})",
                active.id,
                meta.file_id,
                err.code,
                err.message
            );
        }
    }
}
