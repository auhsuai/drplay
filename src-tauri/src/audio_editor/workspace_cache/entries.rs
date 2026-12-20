use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::audio_editor::source::AeError;

use super::cache::{lock_error, remove_entry_locked, WorkspaceFileCache};
use super::file::WorkspaceFile;
use super::lease::{EntryData, WorkspaceEntry, WorkspaceFileData};

impl WorkspaceFileCache {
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
