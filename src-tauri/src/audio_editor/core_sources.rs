use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use crate::audio_editor::source::{
    download_chunk as transfer_download_chunk, AeError, ChunkResult, PrepareResult, SourceMeta,
    DEFAULT_CHUNK_SIZE,
};

use super::types::{AudioEditorCore, SourceRefCount, SyncSourceRefsResult, DRIVE_BASE_URL};

impl AudioEditorCore {
    pub fn prepare(&self, meta: &SourceMeta, chunk_size: Option<u64>) -> Result<PrepareResult, AeError> {
        let chunk_size = chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE);
        let record = self.source_cache.prepare(meta, chunk_size)?;
        // The UI syncs clip references as soon as an episode starts loading,
        // before the download/prepare round-trip finishes: apply that count so
        // files being downloaded cannot be LRU-evicted mid-load.
        let desired_refs = self
            .source_refs
            .lock()
            .ok()
            .and_then(|refs| refs.get(&meta.file_id).copied())
            .unwrap_or(0);
        if desired_refs > 0 {
            self.source_cache.set_ref_count(meta, desired_refs);
        }
        let result = PrepareResult {
            file_id: record.meta.file_id.clone(),
            path: record.path.to_string_lossy().to_string(),
            chunk_size: record.chunk_size,
            chunk_count: record.chunk_count,
            done_chunks: record.done.clone(),
            complete: record.done.len() as u32 == record.chunk_count,
        };
        let mut reg = self
            .registry
            .lock()
            .map_err(|_| AeError::new("lock", "registry lock poisoned"))?;
        let slot = reg
            .entry(meta.file_id.clone())
            .or_insert_with(|| Arc::new(Mutex::new(record.clone())));
        *slot
            .lock()
            .map_err(|_| AeError::new("lock", "record lock poisoned"))? = record;
        self.note_workspace_source(meta);
        Ok(result)
    }

    pub async fn download_chunk(
        &self,
        meta: &SourceMeta,
        chunk_size: Option<u64>,
        chunk_index: u32,
        access_token: &str,
    ) -> Result<ChunkResult, AeError> {
        self.download_chunk_with_base(
            meta,
            chunk_size,
            chunk_index,
            access_token,
            DRIVE_BASE_URL,
        )
        .await
    }

    pub async fn download_chunk_with_base(
        &self,
        meta: &SourceMeta,
        chunk_size: Option<u64>,
        chunk_index: u32,
        access_token: &str,
        base_url: &str,
    ) -> Result<ChunkResult, AeError> {
        let chunk_size = chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE);
        // Ensure the record exists in the registry before downloading.
        let _ = self.prepare(meta, Some(chunk_size))?;
        let result = transfer_download_chunk(
            &self.registry,
            meta,
            &self.source_cache,
            chunk_size,
            chunk_index,
            access_token,
            base_url,
            &self.client,
        )
        .await?;
        // Mirror the downloaded chunk into the workspace two-tier file cache
        // so open/edit/decode never has to re-fetch or re-prepare.
        self.sync_chunk_to_workspace(meta, chunk_index)?;
        // Keep the shared registry slot in sync with the chunker's writes.
        Ok(result)
    }

    fn sync_chunk_to_workspace(
        &self,
        meta: &SourceMeta,
        chunk_index: u32,
    ) -> Result<(), AeError> {
        use std::io::{Read, Seek, SeekFrom};
        let record = {
            let slot = {
                let reg = self
                    .registry
                    .lock()
                    .map_err(|_| AeError::new("lock", "registry lock poisoned"))?;
                reg.get(&meta.file_id).cloned().ok_or_else(|| {
                    AeError::new("invalid_source", "source record disappeared")
                })?
            };
            let record = slot
                .lock()
                .map_err(|_| AeError::new("lock", "record lock poisoned"))?
                .clone();
            record
        };
        if chunk_index >= record.chunk_count {
            return Err(AeError::new("invalid_chunk", "chunk index out of range"));
        }
        let start = u64::from(chunk_index) * record.chunk_size;
        let end = (start + record.chunk_size).min(record.meta.size_bytes);
        let len = (end - start) as usize;
        let key = Self::workspace_key(meta);
        self.workspace_files
            .ensure(&key, &meta.name, meta.size_bytes)?;
        let mut file = std::fs::File::open(&record.path).map_err(|err| {
            AeError::new(
                "workspace_source_read",
                format!("open source for workspace chunk: {err}"),
            )
        })?;
        file.seek(SeekFrom::Start(start)).map_err(|err| {
            AeError::new(
                "workspace_source_read",
                format!("seek source for workspace chunk: {err}"),
            )
        })?;
        let mut bytes = vec![0u8; len];
        file.read_exact(&mut bytes).map_err(|err| {
            AeError::new(
                "workspace_source_read",
                format!("read source chunk for workspace: {err}"),
            )
        })?;
        self.workspace_files.write_at(&key, start, &bytes)
    }

    fn pcm_key(source_id: &str, chunk_index: u64) -> String {
        format!("{source_id}:{chunk_index}")
    }

    fn parse_pcm_key(key: &str) -> Option<(&str, u64)> {
        let (source_id, chunk) = key.rsplit_once(':')?;
        Some((source_id, chunk.parse().ok()?))
    }

    fn pcm_disk_path_for(&self, source_id: &str, chunk_index: u64) -> Option<PathBuf> {
        let open = self.get_open(source_id)?;
        Some(
            self.disk
                .chunk_path(source_id, open.info.size_bytes, &open.info.md5, chunk_index),
        )
    }

    /// Sync one owner's pinned PCM chunks (playback clip, waveform view, ...).
    /// Chunks are decoded if needed and pinned in RAM + marked pinned on disk;
    /// chunks removed from the owner are unpinned (RAM freed at refcount 0).
    pub fn sync_owner_pins(
        &self,
        owner: &str,
        keys: &[(String, u64)],
    ) -> Result<(), AeError> {
        let new_set: HashSet<String> = keys
            .iter()
            .map(|(source, chunk)| Self::pcm_key(source, *chunk))
            .collect();
        let (added, removed) = {
            let mut owners = self
                .owners
                .lock()
                .map_err(|_| AeError::new("lock", "pin owners lock poisoned"))?;
            let old = owners.get(owner).cloned().unwrap_or_default();
            let added: Vec<String> = new_set.difference(&old).cloned().collect();
            let removed: Vec<String> = old.difference(&new_set).cloned().collect();
            if new_set.is_empty() {
                owners.remove(owner);
            } else {
                owners.insert(owner.to_string(), new_set);
            }
            (added, removed)
        };
        for key in removed {
            if let Some((source_id, chunk_index)) = Self::parse_pcm_key(&key) {
                if let Ok(mut mem) = self.pcm_mem.lock() {
                    mem.unpin(&key);
                }
                if let Some(path) = self.pcm_disk_path_for(source_id, chunk_index) {
                    self.disk.unpin_file(&path);
                }
            }
        }
        let mut failed: Vec<String> = Vec::new();
        for key in added {
            let Some((source_id, chunk_index)) = Self::parse_pcm_key(&key).map(|(s, c)| (s.to_string(), c)) else {
                continue;
            };
            // Decode/load into cache first; this may return None when the
            // chunk has not been downloaded yet.
            let _ = self.decode_chunk(&source_id, chunk_index);
            let pinned = self
                .pcm_mem
                .lock()
                .map(|mut mem| mem.pin(&key))
                .unwrap_or(false);
            if !pinned {
                // Keep it out of the owner set so the next block retries once
                // the chunk becomes available.
                failed.push(key);
                continue;
            }
            if let Some(path) = self.pcm_disk_path_for(&source_id, chunk_index) {
                if path.exists() {
                    self.disk.pin_file(&path);
                }
            }
        }
        if !failed.is_empty() {
            if let Ok(mut owners) = self.owners.lock() {
                if let Some(set) = owners.get_mut(owner) {
                    for key in failed {
                        set.remove(&key);
                    }
                    if set.is_empty() {
                        owners.remove(owner);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn release_owner(&self, owner: &str) {
        let removed = self
            .owners
            .lock()
            .ok()
            .and_then(|mut owners| owners.remove(owner));
        if let Some(keys) = removed {
            for key in keys {
                if let Some((source_id, chunk_index)) = Self::parse_pcm_key(&key) {
                    if let Ok(mut mem) = self.pcm_mem.lock() {
                        mem.unpin(&key);
                    }
                    if let Some(path) = self.pcm_disk_path_for(source_id, chunk_index) {
                        self.disk.unpin_file(&path);
                    }
                }
            }
        }
    }

    pub fn set_view_pins(&self, source_id: &str, chunks: &[u64]) -> Result<(), AeError> {
        let keys: Vec<(String, u64)> = chunks
            .iter()
            .map(|idx| (source_id.to_string(), *idx))
            .collect();
        self.sync_owner_pins(&format!("view:{source_id}"), &keys)
    }

    fn source_meta(&self, source_id: &str) -> Option<SourceMeta> {
        if let Some(open) = self.get_open(source_id) {
            return Some(open.meta.clone());
        }
        let slot = self
            .registry
            .lock()
            .ok()
            .and_then(|reg| reg.get(source_id).cloned())?;
        slot.lock().ok().map(|record| record.meta.clone())
    }

    /// Remove every pin owner referencing `source_id`, releasing PCM RAM/disk
    /// pins. Returns the removed PCM chunk keys.
    pub(super) fn release_owner_pins_for_source(&self, source_id: &str) -> Vec<String> {
        let owners_to_release: Vec<(String, Vec<String>)> = self
            .owners
            .lock()
            .ok()
            .map(|mut owners| {
                let mut out = Vec::new();
                for (owner, keys) in owners.iter_mut() {
                    let prefix = format!("{source_id}:");
                    let matching: Vec<String> = keys
                        .iter()
                        .filter(|k| k.starts_with(&prefix))
                        .cloned()
                        .collect();
                    if !matching.is_empty() {
                        for key in &matching {
                            keys.remove(key);
                        }
                        out.push((owner.clone(), matching));
                    }
                }
                let empty: Vec<String> = owners
                    .iter()
                    .filter(|(_, keys)| keys.is_empty())
                    .map(|(owner, _)| owner.clone())
                    .collect();
                for owner in empty {
                    owners.remove(&owner);
                }
                out
            })
            .unwrap_or_default();
        let mut released = Vec::new();
        for (_owner, keys) in owners_to_release {
            for key in keys {
                if let Some((sid, chunk_index)) = Self::parse_pcm_key(&key) {
                    if let Ok(mut mem) = self.pcm_mem.lock() {
                        mem.unpin(&key);
                    }
                    if let Some(path) = self.pcm_disk_path_for(sid, chunk_index) {
                        self.disk.unpin_file(&path);
                    }
                    released.push(key);
                }
            }
        }
        released
    }

    /// Delete a source from runtime + all caches when its clip refcount hits 0
    /// (file/track removed from the project). Immediate, not periodic GC.
    fn delete_source_internal(&self, source_id: &str, meta: &SourceMeta) {
        self.release_owner_pins_for_source(source_id);
        if let Ok(mut mem) = self.pcm_mem.lock() {
            mem.remove_prefix(&format!("{source_id}:"));
        }
        self.disk.remove_source(source_id);
        self.source_cache.discard(meta);
        if let Err(err) = self.workspace_files.remove(&Self::workspace_key(meta)) {
            log::warn!(
                "[audio_editor] workspace file remove failed (source={}, code={}, message={})",
                source_id,
                err.code,
                err.message
            );
        }
        let open = self
            .open
            .lock()
            .ok()
            .and_then(|mut map| map.remove(source_id));
        if let Some(open) = open {
            open.peaks_pinned.store(false, Ordering::Release);
        }
        if let Ok(mut reg) = self.registry.lock() {
            reg.remove(source_id);
        }
    }

    /// Sync clip references per source from the EDL (split/join/trim/paste/
    /// delete/undo/redo/track removal). A source whose count drops to 0 is
    /// deleted from RAM and disk immediately; a source still referenced keeps
    /// its cache and pins. Returns sources that are referenced but not loaded.
    pub fn sync_source_refs(
        &self,
        refs: &[SourceRefCount],
    ) -> Result<SyncSourceRefsResult, AeError> {
        let _sync_guard = self
            .sync_lock
            .lock()
            .map_err(|_| AeError::new("lock", "source refs sync lock poisoned"))?;
        let mut desired: HashMap<String, u32> = HashMap::new();
        for item in refs {
            if item.source_id.trim().is_empty() || item.count == 0 {
                continue;
            }
            let slot = desired.entry(item.source_id.clone()).or_insert(0);
            *slot = slot.saturating_add(item.count);
        }
        let old = self
            .source_refs
            .lock()
            .map_err(|_| AeError::new("lock", "source refs lock poisoned"))?
            .clone();
        let mut missing = Vec::new();
        let mut all_ids: HashSet<String> = old.keys().cloned().collect();
        all_ids.extend(desired.keys().cloned());
        for source_id in all_ids {
            let old_count = old.get(&source_id).copied().unwrap_or(0);
            let new_count = desired.get(&source_id).copied().unwrap_or(0);
            if new_count == 0 {
                if old_count > 0 {
                    if let Some(meta) = self.source_meta(&source_id) {
                        self.delete_source_internal(&source_id, &meta);
                    } else {
                        self.release_owner_pins_for_source(&source_id);
                        if let Ok(mut mem) = self.pcm_mem.lock() {
                            mem.remove_prefix(&format!("{source_id}:"));
                        }
                        self.disk.remove_source(&source_id);
                        self.remove_workspace_prefix(&source_id);
                        if let Ok(mut open) = self.open.lock() {
                            open.remove(&source_id);
                        }
                        if let Ok(mut reg) = self.registry.lock() {
                            reg.remove(&source_id);
                        }
                    }
                }
                continue;
            }
            match self.source_meta(&source_id) {
                Some(meta) => {
                    if !self.source_cache.set_ref_count(&meta, new_count) {
                        missing.push(source_id);
                    }
                }
                None => missing.push(source_id),
            }
        }
        if let Ok(mut guard) = self.source_refs.lock() {
            *guard = desired;
        }
        missing.sort();
        Ok(SyncSourceRefsResult { missing })
    }

    /// Remove a source explicitly (file/track removed from the project): all
    /// owners/pins, PCM RAM/disk, peaks/seek disk caches and the downloaded
    /// source file are deleted immediately.
    pub fn release_source(&self, source_id: &str) {
        let _guard = self.sync_lock.lock().ok();
        if let Ok(mut refs) = self.source_refs.lock() {
            refs.remove(source_id);
        }
        let meta = self.open.lock().ok().and_then(|map| {
            map.get(source_id).map(|open| open.meta.clone())
        });
        let meta = meta.or_else(|| {
            self.registry
                .lock()
                .ok()
                .and_then(|reg| reg.get(source_id).cloned())
                .and_then(|slot| slot.lock().ok().map(|rec| rec.meta.clone()))
        });
        match meta {
            Some(meta) => self.delete_source_internal(source_id, &meta),
            None => {
                self.release_owner_pins_for_source(source_id);
                if let Ok(mut mem) = self.pcm_mem.lock() {
                    mem.remove_prefix(&format!("{source_id}:"));
                }
                self.disk.remove_source(source_id);
                self.remove_workspace_prefix(source_id);
                if let Ok(mut open) = self.open.lock() {
                    open.remove(source_id);
                }
                if let Ok(mut reg) = self.registry.lock() {
                    reg.remove(source_id);
                }
            }
        }
    }

    /// Full editor dispose/switch: stop pins and clear PCM RAM, delete source
    /// files and PCM/seek disk caches for the closed project; peaks stay on
    /// disk as an LRU cache within the approved peaks budget (9A.6).
    pub fn release_all(&self) {
        let _guard = self.sync_lock.lock().ok();
        let mut metas: HashMap<String, SourceMeta> = HashMap::new();
        if let Ok(open) = self.open.lock() {
            for (id, item) in open.iter() {
                metas.insert(id.clone(), item.meta.clone());
            }
        }
        if let Ok(reg) = self.registry.lock() {
            for (id, slot) in reg.iter() {
                if let Ok(record) = slot.lock() {
                    metas.entry(id.clone()).or_insert_with(|| record.meta.clone());
                }
            }
        }
        let ref_ids: Vec<String> = self
            .source_refs
            .lock()
            .map(|refs| refs.keys().cloned().collect())
            .unwrap_or_default();
        if let Ok(mut owners) = self.owners.lock() {
            owners.clear();
        }
        if let Ok(mut mem) = self.pcm_mem.lock() {
            mem.clear();
        }
        if let Ok(mut open) = self.open.lock() {
            open.clear();
        }
        if let Ok(mut reg) = self.registry.lock() {
            reg.clear();
        }
        if let Ok(mut refs) = self.source_refs.lock() {
            refs.clear();
        }
        for (id, meta) in &metas {
            self.disk.remove_source_pcm_and_seek(id);
            self.source_cache.discard(meta);
        }
        for id in ref_ids {
            if !metas.contains_key(&id) {
                self.disk.remove_source_pcm_and_seek(&id);
            }
        }
        self.source_cache.clear_refs();
        self.disk.clear_pins();
        self.workspace_files.clear();
        if let Ok(mut state) = self.workspace_retention.lock() {
            if let Some(active) = state.active.take() {
                let _ = self.workspace_files.delete_dir_or_defer(&active.dir);
            }
        }
        let workspaces_root = self.workspace_temp_root.join("workspaces");
        if let Ok(read_dir) = std::fs::read_dir(&workspaces_root) {
            for entry in read_dir.flatten() {
                let dir = entry.path();
                if dir.is_dir() {
                    let _ = std::fs::remove_dir_all(&dir);
                }
            }
        }
    }
}
