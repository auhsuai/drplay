use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};

use crate::audio_editor::engine::{start_engine, EngineHandle};
use crate::audio_editor::source::AeError;

use super::core::CoreProvider;
use super::types::AudioEditorCore;
pub(super) static EXPORT_SEQ: AtomicU64 = AtomicU64::new(1);
/// Failed-upload export temp files are kept for debugging but bounded: on
/// dispose/switch only the newest few remain.
const EXPORT_TEMP_KEEP_FILES: usize = 3;

fn cleanup_export_dir(dir: &std::path::Path, keep: usize) {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, String, PathBuf)> = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        files.push((modified, entry.file_name().to_string_lossy().to_string(), path));
    }
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, name, path) in files.into_iter().skip(keep) {
        if let Err(err) = std::fs::remove_file(&path) {
            log::warn!(
                "[audio_editor] export temp cleanup failed ({}): {}",
                name,
                err
            );
        }
    }
}

pub struct AudioEditorState {
    pub core: Arc<AudioEditorCore>,
    pub(super) project_root: PathBuf,
    pub(super) export_dir: PathBuf,
    engine: Mutex<Option<Arc<EngineHandle>>>,
}

impl AudioEditorState {
    pub fn new(root: PathBuf, cache_dir: PathBuf) -> Self {
        let export_dir = cache_dir.join("exports");
        cleanup_export_dir(&export_dir, EXPORT_TEMP_KEEP_FILES);
        let core = Arc::new(AudioEditorCore::new(root.clone(), cache_dir));
        // App-managed TTL worker: deletes expired workspace temp files while
        // the app runs (including after system sleep) without OS help.
        let weak = Arc::downgrade(&core);
        let spawn = std::thread::Builder::new()
            .name("workspace-retention".into())
            .spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_millis(100));
                let Some(core) = weak.upgrade() else {
                    break;
                };
                if let Err(err) = core.sweep_expired_workspaces() {
                    log::warn!(
                        "[audio_editor] workspace retention sweep failed (code={}, message={})",
                        err.code,
                        err.message
                    );
                }
            });
        if let Err(err) = spawn {
            log::warn!("[audio_editor] failed to start workspace retention worker: {err}");
        }
        Self {
            project_root: root,
            core,
            export_dir,
            engine: Mutex::new(None),
        }
    }

    pub(super) fn engine_handle(&self) -> Result<Option<Arc<EngineHandle>>, AeError> {
        self.engine
            .lock()
            .map(|g| g.clone())
            .map_err(|_| AeError::new("lock", "engine lock poisoned"))
    }

    pub(super) fn ensure_engine(&self) -> Result<Arc<EngineHandle>, AeError> {
        if let Some(handle) = self.engine_handle()? {
            return Ok(handle);
        }
        let provider = CoreProvider {
            core: self.core.clone(),
        };
        let handle = Arc::new(start_engine(Box::new(provider))?);
        let mut guard = self
            .engine
            .lock()
            .map_err(|_| AeError::new("lock", "engine lock poisoned"))?;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        *guard = Some(handle.clone());
        Ok(handle)
    }

    pub(super) fn dispose_engine(&self) -> Result<(), AeError> {
        let handle = self
            .engine
            .lock()
            .map_err(|_| AeError::new("lock", "engine lock poisoned"))?
            .take();
        if let Some(handle) = handle {
            handle.shutdown();
        }
        // Leaving the editor stops audio but keeps workspace files until the
        // retention TTL expires; EDL/project store is never touched here.
        self.core.leave_active_workspace_with_setting()?;
        cleanup_export_dir(&self.export_dir, EXPORT_TEMP_KEEP_FILES);
        Ok(())
    }
}
