use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::audio_editor::source::AeError;

use super::lease::{
    workspace_dir_for_root, EntryData, LeaseTracker, WorkspaceInner, WorkspaceTier,
    COPY_BUFFER_BYTES, DEFAULT_WORKSPACE_ID, TEMP_FILE_PREFIX,
};

/// Byte-budget LRU cache for workspace files. A single entry set where each
/// entry is either `Ram(Vec<u8>)` or `Temp(contiguous file)`; eviction moves
/// RAM entries to temp (never drops their data).
pub struct WorkspaceFileCache {
    pub(super) temp_dir: PathBuf,
    pub(super) current_workspace: Mutex<String>,
    pub(super) ram_budget: u64,
    pub(super) temp_seq: AtomicU64,
    pub(super) leases: Arc<LeaseTracker>,
    pub(super) inner: Mutex<WorkspaceInner>,
}

/// Pure LRU victim selection: oldest (lowest tick) RAM entry, excluding
/// `exclude`, with key tie-break for deterministic tests. Input tuple is
/// `(key, is_ram, size, last_used)`.
pub(super) fn next_ram_victim(
    entries: &[(String, bool, u64, u64)],
    exclude: &str,
) -> Option<String> {
    entries
        .iter()
        .filter(|(key, is_ram, _, _)| *is_ram && key.as_str() != exclude)
        .min_by_key(|(key, _, _, last_used)| (*last_used, key.clone()))
        .map(|(key, _, _, _)| key.clone())
}

pub(super) fn lock_error() -> AeError {
    AeError::new("lock", "workspace file cache lock poisoned")
}

pub(super) fn remove_entry_locked(inner: &mut WorkspaceInner, key: &str) -> Option<PathBuf> {
    let entry = inner.entries.remove(key)?;
    match entry.data {
        EntryData::Ram(_) => {
            inner.ram_bytes = inner.ram_bytes.saturating_sub(entry.size);
            None
        }
        EntryData::Temp(path) => {
            inner.temp_bytes = inner.temp_bytes.saturating_sub(entry.size);
            Some(path)
        }
    }
}

impl WorkspaceFileCache {
    pub fn new(temp_dir: PathBuf, ram_budget: u64) -> Self {
        if let Err(err) = fs::create_dir_all(&temp_dir) {
            log::warn!(
                "[audio_editor] workspace temp dir create failed ({}): {err}",
                temp_dir.display()
            );
        }
        match fs::read_dir(&temp_dir) {
            Ok(read_dir) => {
                for entry in read_dir.flatten() {
                    let path = entry.path();
                    if path.is_file() {
                        if let Err(err) = fs::remove_file(&path) {
                            log::warn!(
                                "[audio_editor] workspace temp startup cleanup failed ({}): {err}",
                                path.display()
                            );
                        }
                    }
                }
            }
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                log::warn!(
                    "[audio_editor] workspace temp dir scan failed ({}): {err}",
                    temp_dir.display()
                );
            }
            Err(_) => {}
        }
        Self {
            temp_dir,
            current_workspace: Mutex::new(DEFAULT_WORKSPACE_ID.to_string()),
            ram_budget,
            temp_seq: AtomicU64::new(1),
            leases: Arc::new(LeaseTracker::default()),
            inner: Mutex::new(WorkspaceInner {
                entries: HashMap::new(),
                next_tick: 1,
                ram_bytes: 0,
                temp_bytes: 0,
            }),
        }
    }

    /// Select which workspace owns newly created temp files. Existing entries
    /// keep their original owner so per-workspace expiry only removes its own.
    pub fn set_workspace(&self, workspace_id: &str) {
        *self
            .current_workspace
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = workspace_id.to_string();
    }

    pub(super) fn current_workspace_id(&self) -> String {
        self.current_workspace
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn workspace_dir(&self, workspace_id: &str) -> PathBuf {
        workspace_dir_for_root(&self.temp_dir, workspace_id)
    }

    pub fn temp_root(&self) -> &Path {
        &self.temp_dir
    }

    pub fn ram_budget_bytes(&self) -> u64 {
        self.ram_budget
    }

    pub fn ram_used_bytes(&self) -> u64 {
        self.inner.lock().map(|inner| inner.ram_bytes).unwrap_or(0)
    }

    pub fn temp_used_bytes(&self) -> u64 {
        self.inner.lock().map(|inner| inner.temp_bytes).unwrap_or(0)
    }

    pub fn entry_count(&self) -> usize {
        self.inner.lock().map(|inner| inner.entries.len()).unwrap_or(0)
    }

    pub fn temp_file_count(&self) -> usize {
        self.inner
            .lock()
            .map(|inner| {
                inner
                    .entries
                    .values()
                    .filter(|e| matches!(e.data, EntryData::Temp(_)))
                    .count()
            })
            .unwrap_or(0)
    }

    pub fn temp_dir(&self) -> &Path {
        &self.temp_dir
    }

    pub fn contains(&self, key: &str) -> bool {
        self.inner
            .lock()
            .map(|inner| inner.entries.contains_key(key))
            .unwrap_or(false)
    }

    pub fn tier_of(&self, key: &str) -> Option<WorkspaceTier> {
        let inner = self.inner.lock().ok()?;
        inner.entries.get(key).map(|entry| match entry.data {
            EntryData::Ram(_) => WorkspaceTier::Ram,
            EntryData::Temp(_) => WorkspaceTier::Temp,
        })
    }

    pub fn touch(&self, key: &str) -> Result<(), AeError> {
        let mut inner = self.inner.lock().map_err(|_| lock_error())?;
        if !inner.entries.contains_key(key) {
            return Err(AeError::new(
                "workspace_missing",
                format!("workspace file is not loaded: key={key}"),
            ));
        }
        inner.next_tick += 1;
        let tick = inner.next_tick;
        if let Some(entry) = inner.entries.get_mut(key) {
            entry.last_used = tick;
        }
        Ok(())
    }

    fn fresh_temp_path(&self, workspace_id: &str) -> PathBuf {
        let seq = self.temp_seq.fetch_add(1, Ordering::Relaxed);
        self.workspace_dir(workspace_id)
            .join(format!("{TEMP_FILE_PREFIX}{}-{seq}.tmp", std::process::id()))
    }

    fn ensure_temp_dir(&self, workspace_id: &str, key: &str) -> Result<(), AeError> {
        let dir = self.workspace_dir(workspace_id);
        fs::create_dir_all(&dir).map_err(|err| {
            AeError::new(
                "workspace_temp_create",
                format!(
                    "create workspace temp dir for key={key} ({}): {err}",
                    dir.display()
                ),
            )
        })
    }

    pub(super) fn write_bytes_temp(
        &self,
        workspace_id: &str,
        key: &str,
        bytes: &[u8],
    ) -> Result<PathBuf, AeError> {
        self.ensure_temp_dir(workspace_id, key)?;
        let path = self.fresh_temp_path(workspace_id);
        let result = (|| -> std::io::Result<()> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)?;
            file.write_all(bytes)?;
            file.flush()?;
            Ok(())
        })();
        match result {
            Ok(()) => Ok(path),
            Err(err) => {
                let _ = fs::remove_file(&path);
                Err(AeError::new(
                    "workspace_temp_write",
                    format!(
                        "write workspace temp file for key={key} ({} bytes): {err}",
                        bytes.len()
                    ),
                ))
            }
        }
    }

    pub(super) fn create_temp_sized(
        &self,
        workspace_id: &str,
        key: &str,
        size: u64,
    ) -> Result<PathBuf, AeError> {
        self.ensure_temp_dir(workspace_id, key)?;
        let path = self.fresh_temp_path(workspace_id);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|err| {
                AeError::new(
                    "workspace_temp_create",
                    format!("create workspace temp file for key={key} ({size} bytes): {err}"),
                )
            })?;
        if let Err(err) = file.set_len(size).and_then(|_| file.flush()) {
            let _ = fs::remove_file(&path);
            return Err(AeError::new(
                "workspace_temp_write",
                format!("size workspace temp file for key={key} ({size} bytes): {err}"),
            ));
        }
        Ok(path)
    }

    pub(super) fn copy_path_to_temp(
        &self,
        workspace_id: &str,
        key: &str,
        source_path: &Path,
        size: u64,
    ) -> Result<PathBuf, AeError> {
        self.ensure_temp_dir(workspace_id, key)?;
        let mut source = File::open(source_path).map_err(|err| {
            AeError::new(
                "workspace_source_read",
                format!(
                    "open source for key={key} ({}): {err}",
                    source_path.display()
                ),
            )
        })?;
        let path = self.fresh_temp_path(workspace_id);
        let mut target = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|err| {
                AeError::new(
                    "workspace_temp_create",
                    format!("create workspace temp file for key={key} ({size} bytes): {err}"),
                )
            })?;
        let mut remaining = size;
        let mut buf = vec![0u8; COPY_BUFFER_BYTES];
        while remaining > 0 {
            let want = remaining.min(buf.len() as u64) as usize;
            let read = match source.read(&mut buf[..want]) {
                Ok(0) => {
                    let _ = fs::remove_file(&path);
                    return Err(AeError::new(
                        "workspace_source_read",
                        format!("source ended before {size} bytes for key={key}"),
                    ));
                }
                Ok(n) => n,
                Err(err) => {
                    let _ = fs::remove_file(&path);
                    return Err(AeError::new(
                        "workspace_source_read",
                        format!("read source for key={key} ({}): {err}", source_path.display()),
                    ));
                }
            };
            if let Err(err) = target.write_all(&buf[..read]) {
                let _ = fs::remove_file(&path);
                return Err(AeError::new(
                    "workspace_temp_write",
                    format!("copy source to workspace temp for key={key}: {err}"),
                ));
            }
            remaining -= read as u64;
        }
        if let Err(err) = target.flush() {
            let _ = fs::remove_file(&path);
            return Err(AeError::new(
                "workspace_temp_write",
                format!("flush workspace temp for key={key}: {err}"),
            ));
        }
        Ok(path)
    }

    fn spill_entry_to_temp(&self, inner: &mut WorkspaceInner, key: &str) -> Result<(), AeError> {
        let (data, size, workspace_id) = match inner.entries.get(key) {
            Some(entry) => match &entry.data {
                EntryData::Ram(data) => (data.clone(), entry.size, entry.workspace.clone()),
                EntryData::Temp(_) => return Ok(()),
            },
            None => return Ok(()),
        };
        self.ensure_temp_dir(&workspace_id, key)?;
        let path = self.fresh_temp_path(&workspace_id);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|err| {
                AeError::new(
                    "workspace_temp_create",
                    format!("create workspace temp file for key={key} ({size} bytes): {err}"),
                )
            })?;
        let write_result = (|| -> std::io::Result<()> {
            let guard = data.lock().map_err(|_| {
                std::io::Error::other(
                    "workspace RAM buffer lock poisoned",
                )
            })?;
            if guard.len() as u64 != size {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "workspace RAM buffer size mismatch",
                ));
            }
            file.write_all(&guard)?;
            file.flush()
        })();
        if let Err(err) = write_result {
            let _ = fs::remove_file(&path);
            return Err(AeError::new(
                "workspace_temp_write",
                format!("spill workspace entry key={key} ({size} bytes) to temp: {err}"),
            ));
        }
        if let Some(entry) = inner.entries.get_mut(key) {
            entry.data = EntryData::Temp(path);
            inner.ram_bytes = inner.ram_bytes.saturating_sub(size);
            inner.temp_bytes = inner.temp_bytes.saturating_add(size);
        } else {
            let _ = fs::remove_file(&path);
        }
        Ok(())
    }

    /// Spill LRU RAM entries until `incoming_size` fits after accounting for
    /// RAM bytes freed by replacing `exclude_key`. Returns an error without
    /// losing any entry if a spill write fails.
    pub(super) fn reserve_ram_locked(
        &self,
        inner: &mut WorkspaceInner,
        incoming_size: u64,
        exclude_key: &str,
        freed_ram: u64,
    ) -> Result<(), AeError> {
        loop {
            let current = inner.ram_bytes.saturating_sub(freed_ram);
            if current.saturating_add(incoming_size) <= self.ram_budget {
                return Ok(());
            }
            let snapshot: Vec<(String, bool, u64, u64)> = inner
                .entries
                .iter()
                .map(|(key, entry)| {
                    (
                        key.clone(),
                        matches!(entry.data, EntryData::Ram(_)),
                        entry.size,
                        entry.last_used,
                    )
                })
                .collect();
            let Some(victim) = next_ram_victim(&snapshot, exclude_key) else {
                return Err(AeError::new(
                    "workspace_budget",
                    format!(
                        "workspace RAM budget {} bytes cannot fit {} bytes",
                        self.ram_budget, incoming_size
                    ),
                ));
            };
            self.spill_entry_to_temp(inner, &victim)?;
        }
    }

    pub(super) fn delete_temp_or_defer(
        &self,
        key: &str,
        path: &Path,
        dir: Option<&Path>,
    ) -> Result<(), AeError> {
        if path.as_os_str().is_empty() {
            return Ok(());
        }
        if self.leases.active_count(key) > 0 {
            self.leases.defer_file(key, path, dir);
            return Ok(());
        }
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                log::warn!(
                    "[audio_editor] workspace temp delete deferred (key={}, path={}): {err}",
                    key,
                    path.display()
                );
                self.leases.defer_file(key, path, dir);
                return Ok(());
            }
            Err(err) => {
                log::warn!(
                    "[audio_editor] workspace temp cleanup failed (key={}, path={}): {err}",
                    key,
                    path.display()
                );
                return Err(AeError::new(
                    "workspace_temp_cleanup",
                    format!(
                        "delete workspace temp file for key={key} ({}): {err}",
                        path.display()
                    ),
                ));
            }
        }
        Ok(())
    }
}

impl Drop for WorkspaceFileCache {
    fn drop(&mut self) {
        self.clear();
    }
}
