use std::collections::HashSet;
use std::fs::OpenOptions;
use std::io::{Seek, SeekFrom, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::Notify;

use crate::file_download::{
    download_root, part_path_for, validate_download_destination, FileDownloadError,
    FileDownloadProgress, FileDownloadResult,
};
use super::super::scheduler::{CachedFile, Priority, RequestId, RequestKind};
use super::super::transport::TransferTransport;
use super::transfer_file_key;
use super::types::{
    cancel_pending_request, lock, ChunkKey, DownloadControl, DownloadState, FileEntry,
    ServiceState, TelegramDownloadRequest, TransferError, TransferService, IDLE_WAIT_HINT_MS,
    MS_PER_SECOND, PERCENT_MAX,
};
use super::parse_transfer_peer_id;

impl<T: TransferTransport> TransferService<T> {
    pub async fn run_download<F>(
        &self,
        request: TelegramDownloadRequest,
        on_progress: F,
    ) -> Result<FileDownloadResult, TransferError>
    where
        F: FnMut(FileDownloadProgress) + Send,
    {
        if request.download_id.trim().is_empty() {
            return Err(TransferError::InvalidRequest("empty download id"));
        }
        let peer_id = parse_transfer_peer_id(&request.peer_id).ok_or(TransferError::InvalidPeer)?;
        let control = {
            let mut st = lock(&self.inner.state);
            if st.downloads.contains_key(&request.download_id) {
                return Err(TransferError::AlreadyInProgress);
            }
            let control = Arc::new(DownloadControl {
                state: Mutex::new(DownloadState::Running),
                notify: Notify::new(),
            });
            st.downloads
                .insert(request.download_id.clone(), Arc::clone(&control));
            control
        };
        let result = self
            .run_download_inner(&request, peer_id, &control, on_progress)
            .await;
        self.cancel_owned_bulk_requests(&request.download_id);
        lock(&self.inner.state).downloads.remove(&request.download_id);
        result
    }

    async fn run_download_inner<F>(
        &self,
        request: &TelegramDownloadRequest,
        peer_id: i64,
        control: &Arc<DownloadControl>,
        mut on_progress: F,
    ) -> Result<FileDownloadResult, TransferError>
    where
        F: FnMut(FileDownloadProgress) + Send,
    {
        let dest = validate_download_destination(&request.dest_path, download_root().as_deref())
            .map_err(TransferError::Download)?;
        if dest.exists() {
            return Err(TransferError::Download(FileDownloadError::AlreadyExists {
                detail: dest.display().to_string(),
            }));
        }
        let metadata = self
            .prepare_transfer(peer_id, request.message_id)
            .await?;
        if let Some(expected) = request.expected_size {
            if expected != metadata.size {
                return Err(TransferError::Download(FileDownloadError::SizeMismatch {
                    expected,
                    actual: metadata.size,
                }));
            }
        }
        let file_key = transfer_file_key(peer_id, request.message_id);
        let entry = {
            let st = lock(&self.inner.state);
            st.files
                .get(&file_key)
                .cloned()
                .ok_or(TransferError::InvalidRequest("unknown file"))?
        };
        let chunk_count = entry.cached.chunk_count();
        let started_at_ms = self.now();
        let initial_cached = count_cached(&entry.cached);
        let resumed = initial_cached > 0;
        let start_downloaded = cached_bytes(&entry.cached);

        let part_path = part_path_for(&dest);
        let mut part_file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
            .map_err(|err| TransferError::Io {
                op: "open_part",
                message: err.to_string(),
            })?;
        let mut written_chunks: HashSet<u64> = HashSet::new();

        let enqueued;
        {
            let mut st = lock(&self.inner.state);
            enqueued = self.enqueue_download_chunks(
                &mut st,
                &file_key,
                control,
                &request.download_id,
                chunk_count,
            )?;
        }
        if enqueued > 0 {
            self.inner.work_notify.notify_waiters();
        }

        loop {
            match self.download_state(control) {
                DownloadState::Cancelled => return Err(TransferError::Cancelled),
                DownloadState::Paused => {
                    let downloaded = cached_bytes(&entry.cached);
                    on_progress(FileDownloadProgress::Downloading {
                        download_id: request.download_id.clone(),
                        downloaded,
                        total: Some(metadata.size),
                        percent: Some(percent_of(downloaded, metadata.size)),
                        speed_bytes_per_sec: None,
                        paused: true,
                    });
                    loop {
                        let notified = control.notify.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        match self.download_state(control) {
                            DownloadState::Paused => notified.await,
                            DownloadState::Running => break,
                            DownloadState::Cancelled => return Err(TransferError::Cancelled),
                        }
                    }
                }
                DownloadState::Running => {}
            }

            if let Some(err) = self.failed_download_chunk(&entry, chunk_count) {
                return Err(err);
            }
            write_cached_chunks(
                &entry.cached,
                0..chunk_count,
                &mut part_file,
                &mut written_chunks,
            )?;
            let downloaded = cached_bytes(&entry.cached);
            let elapsed = self.now().saturating_sub(started_at_ms);
            let new_bytes = downloaded.saturating_sub(start_downloaded);
            let speed = new_bytes
                .saturating_mul(MS_PER_SECOND)
                .checked_div(elapsed);
            on_progress(FileDownloadProgress::Downloading {
                download_id: request.download_id.clone(),
                downloaded,
                total: Some(metadata.size),
                percent: Some(percent_of(downloaded, metadata.size)),
                speed_bytes_per_sec: speed,
                paused: false,
            });
            if downloaded == metadata.size {
                break;
            }

            {
                let mut st = lock(&self.inner.state);
                let has_owned_requests = st.pending_requests.values().any(|pending| {
                    pending.download_id.as_deref() == Some(request.download_id.as_str())
                        && pending.kind == RequestKind::Bulk
                });
                let added = if has_owned_requests {
                    0
                } else {
                    self.enqueue_download_chunks(
                        &mut st,
                        &file_key,
                        control,
                        &request.download_id,
                        chunk_count,
                    )?
                };
                drop(st);
                if added > 0 {
                    self.inner.work_notify.notify_waiters();
                }
            }

            let processed = self.pump_once().await?;
            if processed == 0 {
                let now = self.now();
                let (deadline, frozen) = {
                    let st = lock(&self.inner.state);
                    let dc_id = st.scheduler.file_dc(&file_key).unwrap_or(entry.dc_id);
                    let flood = st
                        .scheduler
                        .flood_until(dc_id)
                        .filter(|ms| *ms > now);
                    let premium = st
                        .scheduler
                        .premium_wait_until(dc_id)
                        .filter(|ms| *ms > now);
                    let deadline = match (flood, premium) {
                        (Some(a), Some(b)) => Some(a.max(b)),
                        (Some(a), None) => Some(a),
                        (None, Some(b)) => Some(b),
                        (None, None) => None,
                    };
                    (deadline, st.scheduler.downloads_frozen())
                };
                if let Some(ms) = deadline {
                    let control_wait = control.notify.notified();
                    let progress_wait = self.inner.progress_notify.notified();
                    tokio::pin!(control_wait);
                    tokio::pin!(progress_wait);
                    control_wait.as_mut().enable();
                    progress_wait.as_mut().enable();
                    tokio::select! {
                        _ = &mut control_wait => {}
                        _ = &mut progress_wait => {}
                        _ = tokio::time::sleep(Duration::from_millis(ms - now)) => {}
                    }
                } else if frozen {
                    let control_wait = control.notify.notified();
                    let progress_wait = self.inner.progress_notify.notified();
                    tokio::pin!(control_wait);
                    tokio::pin!(progress_wait);
                    control_wait.as_mut().enable();
                    progress_wait.as_mut().enable();
                    tokio::select! {
                        _ = &mut control_wait => {}
                        _ = &mut progress_wait => {}
                    }
                } else {
                    tokio::task::yield_now().await;
                    if self.now() == now {
                        // Keep idle downloads off a tight spin if a policy blocks grants.
                        let notified = self.inner.progress_notify.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        if self.download_state(control) == DownloadState::Running
                            && self.failed_download_chunk(&entry, chunk_count).is_none()
                        {
                            let _ = tokio::time::timeout(
                                Duration::from_millis(IDLE_WAIT_HINT_MS),
                                notified,
                            )
                            .await;
                        }
                    }
                }
            }
        }

        let size = metadata.size;
        on_progress(FileDownloadProgress::Verifying {
            download_id: request.download_id.clone(),
            downloaded: size,
            total: Some(size),
        });
        part_file
            .flush()
            .map_err(|err| TransferError::Io {
                op: "flush_part",
                message: err.to_string(),
            })?;
        part_file
            .sync_all()
            .map_err(|err| TransferError::Io {
                op: "sync_part",
                message: err.to_string(),
            })?;
        let actual_len = part_file
            .metadata()
            .map_err(|err| TransferError::Io {
                op: "stat_part",
                message: err.to_string(),
            })?
            .len();
        drop(part_file);
        if actual_len != size {
            return Err(TransferError::Download(FileDownloadError::SizeMismatch {
                expected: size,
                actual: actual_len,
            }));
        }
        if dest.exists() {
            return Err(TransferError::Download(FileDownloadError::AlreadyExists {
                detail: dest.display().to_string(),
            }));
        }
        std::fs::rename(&part_path, &dest).map_err(|err| {
            TransferError::Download(FileDownloadError::PublishFailed {
                detail: err.to_string(),
            })
        })?;
        Ok(FileDownloadResult {
            path: dest.to_string_lossy().into_owned(),
            size,
            resumed,
        })
    }

    fn download_state(&self, control: &DownloadControl) -> DownloadState {
        *lock(&control.state)
    }

    fn enqueue_download_chunks(
        &self,
        st: &mut ServiceState,
        file_key: &str,
        control: &DownloadControl,
        download_id: &str,
        chunk_count: u64,
    ) -> Result<usize, TransferError> {
        let mut enqueued = 0usize;
        for index in 0..chunk_count {
            if self.download_state(control) != DownloadState::Running {
                break;
            }
            enqueued += self.enqueue_chunk(
                st,
                file_key,
                index,
                Priority::P2,
                RequestKind::Bulk,
                Some(download_id),
            )?;
        }
        Ok(enqueued)
    }

    fn cancel_owned_bulk_requests(&self, owner_id: &str) {
        let now = self.now();
        let mut st = lock(&self.inner.state);
        let ids: Vec<RequestId> = st
            .pending_requests
            .values()
            .filter(|pending| {
                pending.download_id.as_deref() == Some(owner_id)
                    && pending.kind == RequestKind::Bulk
            })
            .map(|pending| pending.request_id)
            .collect();
        for id in ids {
            cancel_pending_request(&mut st, id, now);
        }
    }

    /// Cancel queued/in-flight P2 bulk requests owned by a Telegram copy id.
    /// Cached chunks stay in the sparse cache; a later resume re-enqueues only
    /// what is still missing.
    pub fn cancel_copy_requests(&self, owner_id: &str) {
        self.cancel_owned_bulk_requests(owner_id);
    }

    /// Remove a per-copy RAM cache entry and release its bytes. Disk-backed
    /// entries are left untouched so the persistent sparse cache behaves as
    /// before.
    pub(crate) fn release_ram_file(&self, file_key: &str) {
        let entry = {
            let mut st = lock(&self.inner.state);
            let Some(entry) = st.files.get(file_key).cloned() else {
                return;
            };
            if !entry.cached.is_memory() {
                return;
            }
            let now = self.now();
            let ids: Vec<RequestId> = st
                .pending_requests
                .values()
                .filter(|pending| pending.file_key == file_key)
                .map(|pending| pending.request_id)
                .collect();
            for id in ids {
                cancel_pending_request(&mut st, id, now);
            }
            st.chunk_requests.retain(|key, _| key.file_key != file_key);
            st.failed_chunks.retain(|key, _| key.file_key != file_key);
            st.cdn_redirects.remove(file_key);
            st.scheduler.clear_file_dc_override(file_key);
            st.files.remove(file_key)
        };
        if let Some(entry) = entry {
            entry.cached.release_memory();
            self.inner.progress_notify.notify_waiters();
            self.inner.work_notify.notify_waiters();
        }
    }

    fn failed_download_chunk(
        &self,
        entry: &FileEntry,
        chunk_count: u64,
    ) -> Option<TransferError> {
        let st = lock(&self.inner.state);
        for index in 0..chunk_count {
            if entry.cached.is_chunk_cached(index) {
                continue;
            }
            let key = ChunkKey {
                file_key: transfer_file_key(entry.metadata.peer_id, entry.metadata.message_id),
                index,
            };
            if let Some(err) = st.failed_chunks.get(&key) {
                return Some(err.clone());
            }
        }
        None
    }

    fn set_download_state(
        &self,
        download_id: &str,
        next: DownloadState,
    ) -> Result<(), TransferError> {
        let control = {
            let st = lock(&self.inner.state);
            st.downloads
                .get(download_id)
                .cloned()
                .ok_or(TransferError::UnknownDownload)?
        };
        *lock(&control.state) = next;
        control.notify.notify_waiters();
        if matches!(next, DownloadState::Paused | DownloadState::Cancelled) {
            self.cancel_owned_bulk_requests(download_id);
        }
        Ok(())
    }

    pub fn pause_download(&self, download_id: &str) -> Result<(), TransferError> {
        self.set_download_state(download_id, DownloadState::Paused)
    }

    pub fn resume_download(&self, download_id: &str) -> Result<(), TransferError> {
        self.set_download_state(download_id, DownloadState::Running)
    }

    pub fn cancel_download(&self, download_id: &str) -> Result<(), TransferError> {
        self.set_download_state(download_id, DownloadState::Cancelled)
    }
}

fn count_cached(file: &CachedFile) -> u64 {
    (0..file.chunk_count())
        .filter(|index| file.is_chunk_cached(*index))
        .count() as u64
}

fn cached_bytes(file: &CachedFile) -> u64 {
    (0..file.chunk_count())
        .filter(|index| file.is_chunk_cached(*index))
        .filter_map(|index| file.chunk_len(index))
        .map(|len| len as u64)
        .sum()
}

fn percent_of(downloaded: u64, total: u64) -> u8 {
    if total == 0 {
        return PERCENT_MAX as u8;
    }
    ((downloaded.saturating_mul(PERCENT_MAX)) / total).min(PERCENT_MAX) as u8
}

fn write_cached_chunks(
    cached: &CachedFile,
    range: std::ops::Range<u64>,
    part_file: &mut std::fs::File,
    written: &mut HashSet<u64>,
) -> Result<(), TransferError> {
    let chunk_size = super::super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
    for index in range {
        if written.contains(&index) || !cached.is_chunk_cached(index) {
            continue;
        }
        let Some(chunk) = cached.read_chunk(index).map_err(TransferError::Cache)? else {
            continue;
        };
        part_file
            .seek(SeekFrom::Start(index.saturating_mul(chunk_size)))
            .map_err(|err| TransferError::Io {
                op: "seek_part",
                message: err.to_string(),
            })?;
        part_file.write_all(&chunk).map_err(|err| TransferError::Io {
            op: "write_part",
            message: err.to_string(),
        })?;
        written.insert(index);
    }
    Ok(())
}
