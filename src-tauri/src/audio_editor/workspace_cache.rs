//! Two-tier workspace file cache for the audio editor.
//!
//! Editing a loaded workspace file must not stream from Drive: the whole file
//! lives either in RAM (`Vec<u8>`) or in one contiguous temp file. The total
//! RAM held by workspace files is capped at `DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES`
//! (700 MiB); when it is exceeded the least-recently-used RAM entries are
//! spilled to temp files and stay readable transparently.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use symphonia::core::io::MediaSource;

use super::source::AeError;

/// 700 MiB (binary megabytes): 700 * 1024 * 1024 = 734,003,200 bytes.
pub const DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES: u64 = 700 * 1024 * 1024;
const TEMP_FILE_PREFIX: &str = "ws-";
const COPY_BUFFER_BYTES: usize = 64 * 1024;
pub const DEFAULT_WORKSPACE_ID: &str = "default";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceTier {
    Ram,
    Temp,
}

/// Safe per-workspace directory name (no path separators or traversal).
pub fn sanitize_workspace_id(workspace_id: &str) -> String {
    let cleaned: String = workspace_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.').to_string();
    if trimmed.is_empty() {
        "workspace".to_string()
    } else {
        trimmed
    }
}

/// Temp directory owner mapping: the legacy/unnamed workspace keeps the 05a
/// root layout; every named workspace owns `<root>/workspaces/<safe-id>`.
pub fn workspace_dir_for_root(root: &Path, workspace_id: &str) -> PathBuf {
    if workspace_id == DEFAULT_WORKSPACE_ID {
        root.to_path_buf()
    } else {
        root.join("workspaces")
            .join(sanitize_workspace_id(workspace_id))
    }
}

enum EntryData {
    Ram(Arc<Mutex<Vec<u8>>>),
    Temp(PathBuf),
}

struct WorkspaceEntry {
    name: String,
    size: u64,
    workspace: String,
    data: EntryData,
    last_used: u64,
}

struct WorkspaceInner {
    entries: HashMap<String, WorkspaceEntry>,
    next_tick: u64,
    ram_bytes: u64,
    temp_bytes: u64,
}

#[derive(Clone)]
enum WorkspaceFileData {
    Ram(Arc<Mutex<Vec<u8>>>),
    Temp(PathBuf),
}

/// Active reader/writer leases keep temp files alive until the final handle
/// drops (Windows cannot unlink an open file; deletion is deferred instead).
#[derive(Default)]
struct LeaseTracker {
    counts: Mutex<HashMap<String, usize>>,
    pending_files: Mutex<HashMap<String, Vec<PathBuf>>>,
    pending_dirs: Mutex<Vec<PathBuf>>,
}

struct WorkspaceLease {
    key: String,
    tracker: Arc<LeaseTracker>,
}

impl LeaseTracker {
    fn acquire(self: &Arc<Self>, key: &str) -> Arc<WorkspaceLease> {
        {
            let mut counts = self.counts.lock().unwrap_or_else(|e| e.into_inner());
            *counts.entry(key.to_string()).or_insert(0) += 1;
        }
        Arc::new(WorkspaceLease {
            key: key.to_string(),
            tracker: self.clone(),
        })
    }

    fn active_count(&self, key: &str) -> usize {
        self.counts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .copied()
            .unwrap_or(0)
    }

    fn defer_file(&self, key: &str, path: &Path, dir: Option<&Path>) {
        {
            let mut pending = self
                .pending_files
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let entries = pending.entry(key.to_string()).or_default();
            if !entries.iter().any(|p| p == path) {
                entries.push(path.to_path_buf());
            }
        }
        if let Some(dir) = dir {
            self.defer_dir(dir);
        }
    }

    fn defer_dir(&self, dir: &Path) {
        let mut dirs = self
            .pending_dirs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !dirs.iter().any(|d| d == dir) {
            dirs.push(dir.to_path_buf());
        }
    }

    fn is_dir_pending(&self, dir: &Path) -> bool {
        self.pending_dirs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .any(|d| d == dir)
    }

    fn pending_file_under(&self, dir: &Path) -> bool {
        self.pending_files
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .flatten()
            .any(|path| path.parent() == Some(dir))
    }

    fn retry(&self) {
        // Delete pending files whose last lease has dropped.
        let ready: Vec<(String, Vec<PathBuf>)> = {
            let mut pending = self
                .pending_files
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let active_keys: Vec<String> = pending
                .keys()
                .filter(|key| self.active_count(key) == 0)
                .cloned()
                .collect();
            let mut out = Vec::new();
            for key in active_keys {
                if let Some(paths) = pending.remove(&key) {
                    out.push((key, paths));
                }
            }
            out
        };
        for (key, paths) in ready {
            for path in paths {
                match fs::remove_file(&path) {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => {
                        log::warn!(
                            "[audio_editor] deferred workspace temp delete failed (key={}, path={}): {err}",
                            key,
                            path.display()
                        );
                        self.defer_file(&key, &path, None);
                    }
                }
            }
        }
        // Remove directories after their last deferred file is gone.
        let dirs: Vec<PathBuf> = {
            let mut guard = self
                .pending_dirs
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        for dir in dirs {
            if self.pending_file_under(&dir) {
                self.defer_dir(&dir);
                continue;
            }
            match fs::remove_dir_all(&dir) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    log::warn!(
                        "[audio_editor] deferred workspace dir delete failed ({}): {err}",
                        dir.display()
                    );
                    self.defer_dir(&dir);
                }
            }
        }
    }
}

impl Drop for WorkspaceLease {
    fn drop(&mut self) {
        let released = {
            let mut counts = self
                .tracker
                .counts
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match counts.get_mut(&self.key) {
                Some(count) => {
                    *count = count.saturating_sub(1);
                    if *count == 0 {
                        counts.remove(&self.key);
                        true
                    } else {
                        false
                    }
                }
                None => false,
            }
        };
        if released {
            self.tracker.retry();
        }
    }
}

/// A snapshot handle to one cached workspace file. Reading is transparent:
/// RAM entries read from the in-memory buffer, temp entries from the
/// contiguous temp file.
#[derive(Clone)]
pub struct WorkspaceFile {
    key: String,
    name: String,
    len: u64,
    data: WorkspaceFileData,
    lease: Option<Arc<WorkspaceLease>>,
}

pub struct WorkspaceReader {
    inner: WorkspaceReaderInner,
    len: u64,
    key: String,
    _lease: Option<Arc<WorkspaceLease>>,
}

enum WorkspaceReaderInner {
    Ram {
        data: Arc<Mutex<Vec<u8>>>,
        pos: u64,
    },
    Temp(File),
}

/// Byte-budget LRU cache for workspace files. A single entry set where each
/// entry is either `Ram(Vec<u8>)` or `Temp(contiguous file)`; eviction moves
/// RAM entries to temp (never drops their data).
pub struct WorkspaceFileCache {
    temp_dir: PathBuf,
    current_workspace: Mutex<String>,
    ram_budget: u64,
    temp_seq: AtomicU64,
    leases: Arc<LeaseTracker>,
    inner: Mutex<WorkspaceInner>,
}

/// Pure LRU victim selection: oldest (lowest tick) RAM entry, excluding
/// `exclude`, with key tie-break for deterministic tests. Input tuple is
/// `(key, is_ram, size, last_used)`.
fn next_ram_victim(
    entries: &[(String, bool, u64, u64)],
    exclude: &str,
) -> Option<String> {
    entries
        .iter()
        .filter(|(key, is_ram, _, _)| *is_ram && key.as_str() != exclude)
        .min_by_key(|(key, _, _, last_used)| (*last_used, key.clone()))
        .map(|(key, _, _, _)| key.clone())
}

fn lock_error() -> AeError {
    AeError::new("lock", "workspace file cache lock poisoned")
}

fn remove_entry_locked(inner: &mut WorkspaceInner, key: &str) -> Option<PathBuf> {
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

    fn current_workspace_id(&self) -> String {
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

    fn write_bytes_temp(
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

    fn create_temp_sized(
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

    fn copy_path_to_temp(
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
                std::io::Error::new(
                    std::io::ErrorKind::Other,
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
    fn reserve_ram_locked(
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

    fn delete_temp_or_defer(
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

    pub fn ensure(&self, key: &str, name: &str, size: u64) -> Result<(), AeError> {
        let workspace_id = self.current_workspace_id();
        let mut inner = self.inner.lock().map_err(|_| lock_error())?;
        if inner
            .entries
            .get(key)
            .map(|entry| entry.size == size)
            .unwrap_or(false)
        {
            inner.next_tick += 1;
            let tick = inner.next_tick;
            if let Some(entry) = inner.entries.get_mut(key) {
                entry.last_used = tick;
                entry.name = name.to_string();
            }
            return Ok(());
        }
        let freed_ram = inner
            .entries
            .get(key)
            .map(|entry| match entry.data {
                EntryData::Ram(_) => entry.size,
                EntryData::Temp(_) => 0,
            })
            .unwrap_or(0);
        if size > self.ram_budget {
            let path = self.create_temp_sized(&workspace_id, key, size)?;
            let old_temp = remove_entry_locked(&mut inner, key);
            inner.next_tick += 1;
            let tick = inner.next_tick;
            inner.temp_bytes += size;
            inner.entries.insert(
                key.to_string(),
                WorkspaceEntry {
                    name: name.to_string(),
                    size,
                    workspace: workspace_id,
                    data: EntryData::Temp(path.clone()),
                    last_used: tick,
                },
            );
            if let Some(old) = old_temp {
                if old != path {
                    let _ = self.delete_temp_or_defer(key, &old, None);
                }
            }
            return Ok(());
        }
        self.reserve_ram_locked(&mut inner, size, key, freed_ram)?;
        let old_temp = remove_entry_locked(&mut inner, key);
        let data = Arc::new(Mutex::new(vec![0u8; size as usize]));
        inner.next_tick += 1;
        let tick = inner.next_tick;
        inner.ram_bytes += size;
        inner.entries.insert(
            key.to_string(),
            WorkspaceEntry {
                name: name.to_string(),
                size,
                workspace: workspace_id,
                data: EntryData::Ram(data),
                last_used: tick,
            },
        );
        if let Some(old) = old_temp {
            let _ = self.delete_temp_or_defer(key, &old, None);
        }
        Ok(())
    }

    pub fn insert_bytes(&self, key: &str, name: &str, bytes: Vec<u8>) -> Result<(), AeError> {
        let workspace_id = self.current_workspace_id();
        let mut inner = self.inner.lock().map_err(|_| lock_error())?;
        let size = bytes.len() as u64;
        if size > self.ram_budget {
            let path = self.write_bytes_temp(&workspace_id, key, &bytes)?;
            let old_temp = remove_entry_locked(&mut inner, key);
            inner.next_tick += 1;
            let tick = inner.next_tick;
            inner.temp_bytes += size;
            inner.entries.insert(
                key.to_string(),
                WorkspaceEntry {
                    name: name.to_string(),
                    size,
                    workspace: workspace_id,
                    data: EntryData::Temp(path.clone()),
                    last_used: tick,
                },
            );
            if let Some(old) = old_temp {
                if old != path {
                    let _ = self.delete_temp_or_defer(key, &old, None);
                }
            }
            return Ok(());
        }
        let freed_ram = inner
            .entries
            .get(key)
            .map(|entry| match entry.data {
                EntryData::Ram(_) => entry.size,
                EntryData::Temp(_) => 0,
            })
            .unwrap_or(0);
        self.reserve_ram_locked(&mut inner, size, key, freed_ram)?;
        let old_temp = remove_entry_locked(&mut inner, key);
        let data = Arc::new(Mutex::new(bytes));
        inner.next_tick += 1;
        let tick = inner.next_tick;
        inner.ram_bytes += size;
        inner.entries.insert(
            key.to_string(),
            WorkspaceEntry {
                name: name.to_string(),
                size,
                workspace: workspace_id,
                data: EntryData::Ram(data),
                last_used: tick,
            },
        );
        if let Some(old) = old_temp {
            let _ = self.delete_temp_or_defer(key, &old, None);
        }
        Ok(())
    }

    pub fn write_at(&self, key: &str, offset: u64, bytes: &[u8]) -> Result<(), AeError> {
        let mut inner = self.inner.lock().map_err(|_| lock_error())?;
        inner.next_tick += 1;
        let tick = inner.next_tick;
        let entry = inner.entries.get_mut(key).ok_or_else(|| {
            AeError::new(
                "workspace_missing",
                format!("workspace file not loaded for write: key={key}"),
            )
        })?;
        let end = offset.checked_add(bytes.len() as u64).ok_or_else(|| {
            AeError::new(
                "workspace_range",
                format!("workspace write range overflow: key={key} offset={offset}"),
            )
        })?;
        if end > entry.size {
            return Err(AeError::new(
                "workspace_range",
                format!(
                    "workspace write out of bounds: key={key} offset={offset} len={} size={}",
                    bytes.len(),
                    entry.size
                ),
            ));
        }
        entry.last_used = tick;
        match &entry.data {
            EntryData::Ram(data) => {
                let mut guard = data.lock().map_err(|_| {
                    AeError::new(
                        "lock",
                        format!("workspace RAM buffer lock poisoned for key={key}"),
                    )
                })?;
                if guard.len() as u64 != entry.size {
                    return Err(AeError::new(
                        "workspace_temp_corrupt",
                        format!(
                            "workspace RAM buffer size {} != expected {} for key={key}",
                            guard.len(),
                            entry.size
                        ),
                    ));
                }
                let start = offset as usize;
                guard[start..start + bytes.len()].copy_from_slice(bytes);
                Ok(())
            }
            EntryData::Temp(path) => {
                let path = path.clone();
                let mut file = OpenOptions::new()
                    .write(true)
                    .open(&path)
                    .map_err(|err| {
                        AeError::new(
                            "workspace_temp_write",
                            format!(
                                "open workspace temp file for write key={key} offset={offset} ({}): {err}",
                                path.display()
                            ),
                        )
                    })?;
                file.seek(SeekFrom::Start(offset)).map_err(|err| {
                    AeError::new(
                        "workspace_temp_write",
                        format!("seek workspace temp file key={key} offset={offset}: {err}"),
                    )
                })?;
                file.write_all(bytes).map_err(|err| {
                    AeError::new(
                        "workspace_temp_write",
                        format!(
                            "write workspace temp file key={key} offset={offset} len={}: {err}",
                            bytes.len()
                        ),
                    )
                })?;
                file.flush().map_err(|err| {
                    AeError::new(
                        "workspace_temp_write",
                        format!("flush workspace temp file key={key}: {err}"),
                    )
                })
            }
        }
    }

    pub fn replace_from_file(
        &self,
        key: &str,
        name: &str,
        source_path: &Path,
        size: u64,
    ) -> Result<(), AeError> {
        let workspace_id = self.current_workspace_id();
        let mut inner = self.inner.lock().map_err(|_| lock_error())?;
        if size > self.ram_budget {
            let path = self.copy_path_to_temp(&workspace_id, key, source_path, size)?;
            let old_temp = remove_entry_locked(&mut inner, key);
            inner.next_tick += 1;
            let tick = inner.next_tick;
            inner.temp_bytes += size;
            inner.entries.insert(
                key.to_string(),
                WorkspaceEntry {
                    name: name.to_string(),
                    size,
                    workspace: workspace_id,
                    data: EntryData::Temp(path.clone()),
                    last_used: tick,
                },
            );
            if let Some(old) = old_temp {
                if old != path {
                    let _ = self.delete_temp_or_defer(key, &old, None);
                }
            }
            return Ok(());
        }
        let freed_ram = inner
            .entries
            .get(key)
            .map(|entry| match entry.data {
                EntryData::Ram(_) => entry.size,
                EntryData::Temp(_) => 0,
            })
            .unwrap_or(0);
        // Reserve RAM before allocating so the budget is never exceeded even
        // transiently while reading the source file.
        self.reserve_ram_locked(&mut inner, size, key, freed_ram)?;
        let read_result = (|| -> Result<Vec<u8>, AeError> {
            let mut file = File::open(source_path).map_err(|err| {
                AeError::new(
                    "workspace_source_read",
                    format!(
                        "open source for key={key} ({}): {err}",
                        source_path.display()
                    ),
                )
            })?;
            let mut buf = vec![0u8; size as usize];
            file.read_exact(&mut buf).map_err(|err| {
                AeError::new(
                    "workspace_source_read",
                    format!("read source for key={key} ({size} bytes): {err}"),
                )
            })?;
            Ok(buf)
        })();
        let buf = read_result?;
        let old_temp = remove_entry_locked(&mut inner, key);
        inner.next_tick += 1;
        let tick = inner.next_tick;
        inner.ram_bytes += size;
        inner.entries.insert(
            key.to_string(),
            WorkspaceEntry {
                name: name.to_string(),
                size,
                workspace: workspace_id,
                data: EntryData::Ram(Arc::new(Mutex::new(buf))),
                last_used: tick,
            },
        );
        if let Some(old) = old_temp {
            let _ = self.delete_temp_or_defer(key, &old, None);
        }
        Ok(())
    }

    pub fn source(&self, key: &str) -> Result<WorkspaceFile, AeError> {
        let mut inner = self.inner.lock().map_err(|_| lock_error())?;
        let (name, size, data) = {
            let entry = inner.entries.get(key).ok_or_else(|| {
                AeError::new(
                    "workspace_missing",
                    format!("workspace file is not loaded: key={key}"),
                )
            })?;
            let data = match &entry.data {
                EntryData::Ram(arc) => WorkspaceFileData::Ram(arc.clone()),
                EntryData::Temp(path) => WorkspaceFileData::Temp(path.clone()),
            };
            (entry.name.clone(), entry.size, data)
        };
        inner.next_tick += 1;
        let tick = inner.next_tick;
        if let Some(entry) = inner.entries.get_mut(key) {
            entry.last_used = tick;
        }
        drop(inner);
        if let WorkspaceFileData::Temp(path) = &data {
            let meta = fs::metadata(path).map_err(|err| {
                AeError::new(
                    "workspace_temp_corrupt",
                    format!(
                        "workspace temp file missing for key={key} ({}): {err}",
                        path.display()
                    ),
                )
            })?;
            if meta.len() != size {
                return Err(AeError::new(
                    "workspace_temp_corrupt",
                    format!(
                        "workspace temp file size {} != expected {} for key={key} ({})",
                        meta.len(),
                        size,
                        path.display()
                    ),
                ));
            }
        }
        let lease = self.leases.acquire(key);
        Ok(WorkspaceFile {
            key: key.to_string(),
            name,
            len: size,
            data,
            lease: Some(lease),
        })
    }

    pub fn read_range(&self, key: &str, offset: u64, len: usize) -> Result<Vec<u8>, AeError> {
        let source = self.source(key)?;
        source.read_range(offset, len)
    }

    pub fn read_all(&self, key: &str) -> Result<Vec<u8>, AeError> {
        let source = self.source(key)?;
        source.read_all()
    }

    pub fn remove(&self, key: &str) -> Result<(), AeError> {
        let old_temp = {
            let mut inner = self.inner.lock().map_err(|_| lock_error())?;
            remove_entry_locked(&mut inner, key)
        };
        if let Some(path) = old_temp {
            self.delete_temp_or_defer(key, &path, None)?;
        }
        Ok(())
    }

    pub fn remove_prefix(&self, prefix: &str) -> Result<(), AeError> {
        let keys: Vec<String> = {
            let inner = self.inner.lock().map_err(|_| lock_error())?;
            inner
                .entries
                .keys()
                .filter(|key| key.starts_with(prefix))
                .cloned()
                .collect()
        };
        let mut first_err = None;
        for key in keys {
            if let Err(err) = self.remove(&key) {
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
        first_err.map_or(Ok(()), Err)
    }

    /// Remove every entry owned by `workspace_id`. Returns how many entries
    /// were detached; temp files with active readers are deleted on lease drop.
    pub fn remove_workspace(&self, workspace_id: &str) -> Result<usize, AeError> {
        let (removed, temps): (usize, Vec<(String, PathBuf)>) = {
            let mut inner = self.inner.lock().map_err(|_| lock_error())?;
            let keys: Vec<String> = inner
                .entries
                .iter()
                .filter(|(_, entry)| entry.workspace == workspace_id)
                .map(|(key, _)| key.clone())
                .collect();
            let count = keys.len();
            let mut temps = Vec::new();
            for key in keys {
                if let Some(path) = remove_entry_locked(&mut inner, &key) {
                    temps.push((key, path));
                }
            }
            (count, temps)
        };
        let mut first_err = None;
        for (key, path) in temps {
            if let Err(err) = self.delete_temp_or_defer(&key, &path, None) {
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
        first_err.map_or(Ok(removed), Err)
    }

    pub fn is_dir_pending(&self, dir: &Path) -> bool {
        self.leases.is_dir_pending(dir)
    }

    pub fn retry_pending_deletes(&self) {
        self.leases.retry();
    }

    /// Delete a workspace directory now, or defer it while a reader/writer
    /// lease still references a temp file inside it (Windows sharing lock).
    pub fn delete_dir_or_defer(&self, dir: &Path) -> bool {
        if self.leases.pending_file_under(dir) {
            self.leases.defer_dir(dir);
            return true;
        }
        match fs::remove_dir_all(dir) {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
            Err(err) => {
                log::warn!(
                    "[audio_editor] workspace dir delete deferred ({}): {err}",
                    dir.display()
                );
                self.leases.defer_dir(dir);
                true
            }
        }
    }

    pub fn clear(&self) {
        let paths: Vec<(String, PathBuf)> = match self.inner.lock() {
            Ok(mut inner) => {
                let mut out = Vec::new();
                for (key, entry) in inner.entries.drain() {
                    if let EntryData::Temp(path) = entry.data {
                        out.push((key, path));
                    }
                }
                inner.ram_bytes = 0;
                inner.temp_bytes = 0;
                out
            }
            Err(_) => Vec::new(),
        };
        for (key, path) in paths {
            let _ = self.delete_temp_or_defer(&key, &path, None);
        }
        if self.leases.pending_file_under(&self.temp_dir) {
            return;
        }
        if let Ok(read_dir) = fs::read_dir(&self.temp_dir) {
            for entry in read_dir.flatten() {
                let path = entry.path();
                if path.is_file() {
                    if let Err(err) = fs::remove_file(&path) {
                        if err.kind() != std::io::ErrorKind::NotFound {
                            log::warn!(
                                "[audio_editor] workspace temp orphan cleanup failed ({}): {err}",
                                path.display()
                            );
                        }
                    }
                }
            }
        }
    }
}

impl Drop for WorkspaceFileCache {
    fn drop(&mut self) {
        self.clear();
    }
}

impl WorkspaceFile {
    pub fn from_path(path: &Path) -> Result<Self, AeError> {
        let meta = fs::metadata(path).map_err(|err| {
            AeError::new("io", format!("open audio source {}: {err}", path.display()))
        })?;
        if !meta.is_file() {
            return Err(AeError::new(
                "io",
                format!("audio source is not a file: {}", path.display()),
            ));
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "audio.bin".to_string());
        Ok(Self {
            key: path.to_string_lossy().to_string(),
            name,
            len: meta.len(),
            data: WorkspaceFileData::Temp(path.to_path_buf()),
            lease: None,
        })
    }

    pub fn from_bytes(name: &str, bytes: Vec<u8>) -> Self {
        let len = bytes.len() as u64;
        Self {
            key: format!("mem:{name}"),
            name: name.to_string(),
            len,
            data: WorkspaceFileData::Ram(Arc::new(Mutex::new(bytes))),
            lease: None,
        }
    }

    pub fn key(&self) -> &str {
        &self.key
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn extension(&self) -> String {
        Path::new(&self.name)
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .unwrap_or_default()
    }

    pub fn is_temp(&self) -> bool {
        matches!(self.data, WorkspaceFileData::Temp(_))
    }

    pub fn open_reader(&self) -> Result<WorkspaceReader, AeError> {
        match &self.data {
            WorkspaceFileData::Ram(data) => Ok(WorkspaceReader {
                inner: WorkspaceReaderInner::Ram {
                    data: data.clone(),
                    pos: 0,
                },
                len: self.len,
                key: self.key.clone(),
                _lease: self.lease.clone(),
            }),
            WorkspaceFileData::Temp(path) => {
                let file = File::open(path).map_err(|err| {
                    AeError::new(
                        "workspace_temp_read",
                        format!(
                            "open workspace temp file for key={} ({}): {err}",
                            self.key,
                            path.display()
                        ),
                    )
                })?;
                let actual = file
                    .metadata()
                    .map_err(|err| {
                        AeError::new(
                            "workspace_temp_read",
                            format!(
                                "stat workspace temp file for key={} ({}): {err}",
                                self.key,
                                path.display()
                            ),
                        )
                    })?
                    .len();
                if actual != self.len {
                    return Err(AeError::new(
                        "workspace_temp_corrupt",
                        format!(
                            "workspace temp file size {} != expected {} for key={} ({})",
                            actual,
                            self.len,
                            self.key,
                            path.display()
                        ),
                    ));
                }
                Ok(WorkspaceReader {
                    inner: WorkspaceReaderInner::Temp(file),
                    len: self.len,
                    key: self.key.clone(),
                    _lease: self.lease.clone(),
                })
            }
        }
    }

    pub fn read_all(&self) -> Result<Vec<u8>, AeError> {
        let len = usize::try_from(self.len).map_err(|_| {
            AeError::new(
                "workspace_range",
                format!("workspace file too large to read whole: key={} len={}", self.key, self.len),
            )
        })?;
        self.read_range(0, len)
    }

    pub fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, AeError> {
        let end = offset.checked_add(len as u64).ok_or_else(|| {
            AeError::new(
                "workspace_range",
                format!("workspace read range overflow: key={} offset={offset}", self.key),
            )
        })?;
        if end > self.len {
            return Err(AeError::new(
                "workspace_range",
                format!(
                    "workspace read out of bounds: key={} offset={offset} len={len} size={}",
                    self.key, self.len
                ),
            ));
        }
        match &self.data {
            WorkspaceFileData::Ram(data) => {
                let guard = data.lock().map_err(|_| {
                    AeError::new(
                        "lock",
                        format!("workspace RAM buffer lock poisoned for key={}", self.key),
                    )
                })?;
                if guard.len() as u64 != self.len {
                    return Err(AeError::new(
                        "workspace_temp_corrupt",
                        format!(
                            "workspace RAM buffer size {} != expected {} for key={}",
                            guard.len(),
                            self.len,
                            self.key
                        ),
                    ));
                }
                let start = offset as usize;
                Ok(guard[start..start + len].to_vec())
            }
            WorkspaceFileData::Temp(path) => {
                let mut file = File::open(path).map_err(|err| {
                    AeError::new(
                        "workspace_temp_read",
                        format!(
                            "open workspace temp file for key={} ({}): {err}",
                            self.key,
                            path.display()
                        ),
                    )
                })?;
                let actual = file
                    .metadata()
                    .map_err(|err| {
                        AeError::new(
                            "workspace_temp_read",
                            format!(
                                "stat workspace temp file for key={} ({}): {err}",
                                self.key,
                                path.display()
                            ),
                        )
                    })?
                    .len();
                if actual != self.len {
                    return Err(AeError::new(
                        "workspace_temp_corrupt",
                        format!(
                            "workspace temp file size {} != expected {} for key={} ({})",
                            actual,
                            self.len,
                            self.key,
                            path.display()
                        ),
                    ));
                }
                file.seek(SeekFrom::Start(offset)).map_err(|err| {
                    AeError::new(
                        "workspace_temp_read",
                        format!(
                            "seek workspace temp file for key={} offset={offset}: {err}",
                            self.key
                        ),
                    )
                })?;
                let mut buf = vec![0u8; len];
                file.read_exact(&mut buf).map_err(|err| {
                    AeError::new(
                        "workspace_temp_read",
                        format!(
                            "read workspace temp file for key={} offset={offset} len={len}: {err}",
                            self.key
                        ),
                    )
                })?;
                Ok(buf)
            }
        }
    }
}

impl Read for WorkspaceReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match &mut self.inner {
            WorkspaceReaderInner::Ram { data, pos } => {
                let guard = data.lock().map_err(|_| {
                    std::io::Error::new(
                        std::io::ErrorKind::Other,
                        format!("workspace RAM buffer lock poisoned for key={}", self.key),
                    )
                })?;
                if *pos >= self.len || buf.is_empty() {
                    return Ok(0);
                }
                let start = *pos as usize;
                let end = (*pos + buf.len() as u64).min(self.len) as usize;
                if end > guard.len() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        format!("workspace RAM buffer size mismatch for key={}", self.key),
                    ));
                }
                let n = end - start;
                buf[..n].copy_from_slice(&guard[start..end]);
                *pos += n as u64;
                Ok(n)
            }
            WorkspaceReaderInner::Temp(file) => file.read(buf),
        }
    }
}

impl Seek for WorkspaceReader {
    fn seek(&mut self, from: SeekFrom) -> std::io::Result<u64> {
        match &mut self.inner {
            WorkspaceReaderInner::Ram { data: _, pos } => {
                let target: i128 = match from {
                    SeekFrom::Start(offset) => i128::from(offset),
                    SeekFrom::Current(delta) => i128::from(*pos) + i128::from(delta),
                    SeekFrom::End(delta) => i128::from(self.len) + i128::from(delta),
                };
                if target < 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "workspace seek before start",
                    ));
                }
                *pos = target as u64;
                Ok(*pos)
            }
            WorkspaceReaderInner::Temp(file) => file.seek(from),
        }
    }
}

impl MediaSource for WorkspaceReader {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_root(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay_ae_workspace_{label}_{}_{}",
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn tree_bytes(dir: &Path) -> u64 {
        let Ok(read_dir) = fs::read_dir(dir) else {
            return 0;
        };
        let mut total = 0;
        for entry in read_dir.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    total += tree_bytes(&entry.path());
                } else if meta.is_file() {
                    total += meta.len();
                }
            }
        }
        total
    }

    fn temp_files(dir: &Path) -> usize {
        fs::read_dir(dir)
            .map(|rd| rd.flatten().filter(|e| e.path().is_file()).count())
            .unwrap_or(0)
    }

    fn pattern(len: usize, seed: u8) -> Vec<u8> {
        (0..len)
            .map(|i| seed.wrapping_add((i % 251) as u8))
            .collect()
    }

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
}
