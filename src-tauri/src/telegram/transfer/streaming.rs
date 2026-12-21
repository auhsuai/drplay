use std::time::Duration;

use super::super::scheduler::{FarSeekOutcome, Priority, RequestKind, SPARSE_CHUNK_SIZE_BYTES};
use super::super::transport::TransferTransport;
use super::transfer_file_key;
use super::types::{
    lock, remove_pending_request, ChunkKey, TransferError, TransferService, MS_PER_SECOND,
};

impl<T: TransferTransport> TransferService<T> {
    #[cfg(test)]
    pub async fn stream_range(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        if length == 0 || offset >= metadata.size {
            return Ok(Vec::new());
        }
        self.request_stream_range(peer_id, message_id, offset, length)
            .await?;
        self.pump().await?;
        self.read_cached_range(peer_id, message_id, offset, length)
    }

    /// Reads the next cached slice of `[offset, end)`, bounded to one sparse
    /// chunk, requesting it as P0 stream traffic and waiting on
    /// `progress_notify` (no polling) until it lands or `wait_timeout` expires.
    /// Requires the scheduler worker started via `start_worker()`. On timeout
    /// returns `Waiting`; the caller decides how to abort (the HTTP proxy maps
    /// it to a mid-body timeout error).
    pub async fn next_stream_slice_wait(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        end: u64,
        wait_timeout: Duration,
    ) -> Result<Vec<u8>, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let end = end.min(metadata.size);
        if offset >= end {
            return Ok(Vec::new());
        }
        let chunk_size = super::super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let slice_end = end.min((offset / chunk_size + 1).saturating_mul(chunk_size));
        let length = slice_end - offset;
        let deadline = tokio::time::Instant::now() + wait_timeout;
        loop {
            let notified = self.inner.progress_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            self.request_stream_range(peer_id, message_id, offset, length)
                .await?;
            match self.read_cached_range(peer_id, message_id, offset, length) {
                Ok(bytes) => return Ok(bytes),
                Err(TransferError::Waiting { .. }) => {}
                Err(err) => return Err(err),
            }
            tokio::select! {
                _ = &mut notified => {}
                _ = tokio::time::sleep_until(deadline) => {
                    return Err(TransferError::Waiting { retry_after_secs: None });
                }
            }
        }
    }

    /// Enqueue every missing sparse chunk intersecting `[offset, end)` as P2
    /// bulk traffic owned by `owner_id`, then wait until all of them are cached
    /// and return the exact bytes of the range.
    ///
    /// Chunks already present in the sparse cache are never requested again;
    /// the scheduler keeps its own appConfig queue/file limits, flood waits and
    /// budgets because every request still goes through `enqueue_chunk`.
    #[allow(dead_code)] // kept for callers that still address the persistent entry directly
    pub async fn next_bulk_slice_wait(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        end: u64,
        wait_timeout: Duration,
        owner_id: Option<&str>,
    ) -> Result<Vec<u8>, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let file_key = transfer_file_key(peer_id, message_id);
        self.next_bulk_slice_wait_with_key(
            &file_key,
            metadata.size,
            offset,
            end,
            wait_timeout,
            owner_id,
        )
        .await
    }

    /// Same as [`Self::next_bulk_slice_wait`], but against an explicit cache
    /// entry key (used by the copy flow's per-copy RAM cache).
    pub(crate) async fn next_bulk_slice_wait_for(
        &self,
        file_key: &str,
        offset: u64,
        end: u64,
        wait_timeout: Duration,
        owner_id: Option<&str>,
    ) -> Result<Vec<u8>, TransferError> {
        let file_size = {
            let st = lock(&self.inner.state);
            st.files
                .get(file_key)
                .map(|entry| entry.metadata.size)
                .ok_or(TransferError::InvalidRequest("unknown file"))?
        };
        self.next_bulk_slice_wait_with_key(
            file_key,
            file_size,
            offset,
            end,
            wait_timeout,
            owner_id,
        )
        .await
    }

    async fn next_bulk_slice_wait_with_key(
        &self,
        file_key: &str,
        file_size: u64,
        offset: u64,
        end: u64,
        wait_timeout: Duration,
        owner_id: Option<&str>,
    ) -> Result<Vec<u8>, TransferError> {
        let end = end.min(file_size);
        if offset >= end {
            return Ok(Vec::new());
        }
        let deadline = tokio::time::Instant::now() + wait_timeout;
        loop {
            let notified = self.inner.progress_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            // Read first so a failed chunk surfaces its error instead of being
            // silently re-enqueued (enqueue_chunk clears failed_chunks).
            match self.read_cached_range_keyed(file_key, offset, end - offset) {
                Ok(bytes) => return Ok(bytes),
                Err(TransferError::Waiting { .. }) => {}
                Err(err) => return Err(err),
            }
            self.request_bulk_range_keyed(file_key, file_size, offset, end, owner_id)
                .await?;
            tokio::select! {
                _ = &mut notified => {}
                _ = tokio::time::sleep_until(deadline) => {
                    return Err(TransferError::Waiting { retry_after_secs: None });
                }
            }
        }
    }

    async fn request_bulk_range_keyed(
        &self,
        file_key: &str,
        file_size: u64,
        offset: u64,
        end: u64,
        owner_id: Option<&str>,
    ) -> Result<(), TransferError> {
        let end = end.min(file_size);
        if offset >= end {
            return Ok(());
        }
        let chunk_size = super::super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let first = offset / chunk_size;
        let last = (end - 1) / chunk_size;
        let mut enqueued = 0usize;
        {
            let mut st = lock(&self.inner.state);
            for index in first..=last {
                enqueued += self.enqueue_chunk(
                    &mut st,
                    file_key,
                    index,
                    Priority::P2,
                    RequestKind::Bulk,
                    owner_id,
                )?;
            }
        }
        if enqueued > 0 {
            self.inner.work_notify.notify_waiters();
        }
        Ok(())
    }

    fn read_cached_range(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, TransferError> {
        let file_key = transfer_file_key(peer_id, message_id);
        self.read_cached_range_keyed(&file_key, offset, length)
    }

    fn read_cached_range_keyed(
        &self,
        file_key: &str,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, TransferError> {
        let entry = {
            let st = lock(&self.inner.state);
            st.files
                .get(file_key)
                .cloned()
                .ok_or(TransferError::InvalidRequest("unknown file"))?
        };
        let end = offset.saturating_add(length).min(entry.metadata.size);
        if end <= offset {
            return Ok(Vec::new());
        }
        let chunk_size = super::super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let first = offset / chunk_size;
        let last = (end - 1) / chunk_size;
        let mut out = Vec::with_capacity((end - offset) as usize);
        for index in first..=last {
            let chunk_start = index * chunk_size;
            let take_from = offset.saturating_sub(chunk_start);
            let take_to = (end - chunk_start).min(chunk_size);
            match entry.cached.read_chunk(index).map_err(TransferError::Cache)? {
                Some(chunk) => {
                    let from = take_from as usize;
                    let to = (take_to as usize).min(chunk.len());
                    if from < to {
                        out.extend_from_slice(&chunk[from..to]);
                    }
                }
                None => {
                    let chunk_key = ChunkKey {
                        file_key: file_key.to_string(),
                        index,
                    };
                    let st = lock(&self.inner.state);
                    if let Some(err) = st.failed_chunks.get(&chunk_key) {
                        return Err(err.clone());
                    }
                    let now = self.now();
                    let dc_id = st.scheduler.file_dc(file_key).unwrap_or(entry.dc_id);
                    drop(st);
                    let mut until = 0u64;
                    let st = lock(&self.inner.state);
                    if let Some(flood) = st.scheduler.flood_until(dc_id) {
                        until = until.max(flood);
                    }
                    if let Some(prem) = st.scheduler.premium_wait_until(dc_id) {
                        until = until.max(prem);
                    }
                    drop(st);
                    let retry_after_secs = if until > now {
                        Some((until - now).div_ceil(MS_PER_SECOND))
                    } else {
                        None
                    };
                    return Err(TransferError::Waiting { retry_after_secs });
                }
            }
        }
        Ok(out)
    }

    pub async fn set_playback(
        &self,
        peer_id: i64,
        message_id: i32,
    ) -> Result<(), TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let file_key = transfer_file_key(peer_id, message_id);
        {
            let mut st = lock(&self.inner.state);
            let dc_id = st
                .scheduler
                .file_dc(&file_key)
                .or_else(|| st.files.get(&file_key).map(|entry| entry.dc_id))
                .unwrap_or(2);
            st.scheduler
                .set_playback(&file_key, dc_id, metadata.bitrate_bps);
        }
        self.inner.work_notify.notify_waiters();
        Ok(())
    }

    pub fn clear_playback(&self) {
        lock(&self.inner.state).scheduler.clear_playback();
        self.inner.work_notify.notify_waiters();
        self.inner.progress_notify.notify_waiters();
    }

    pub fn report_buffer_ahead_secs(&self, secs: f64) {
        lock(&self.inner.state)
            .scheduler
            .note_buffer_ahead_secs(secs);
        self.inner.work_notify.notify_waiters();
        self.inner.progress_notify.notify_waiters();
    }

    pub async fn prefetch_track(
        &self,
        peer_id: i64,
        message_id: i32,
    ) -> Result<usize, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let file_key = transfer_file_key(peer_id, message_id);
        let chunk_count = metadata.size.div_ceil(super::super::scheduler::SPARSE_CHUNK_SIZE_BYTES);
        let mut enqueued = 0usize;
        {
            let mut st = lock(&self.inner.state);
            for index in 0..chunk_count {
                enqueued += self.enqueue_chunk(
                    &mut st,
                    &file_key,
                    index,
                    Priority::P2,
                    RequestKind::Bulk,
                    None,
                )?;
            }
        }
        if enqueued > 0 {
            self.inner.work_notify.notify_waiters();
        }
        Ok(enqueued)
    }

    pub async fn far_seek(
        &self,
        peer_id: i64,
        message_id: i32,
        new_offset: u64,
    ) -> Result<FarSeekOutcome, TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        let file_key = transfer_file_key(peer_id, message_id);
        let now = self.now();
        let mut outcome = {
            let mut st = lock(&self.inner.state);
            let outcome = st.scheduler.far_seek(&file_key, new_offset, now);
            for id in &outcome.cancelled {
                remove_pending_request(&mut st, *id);
            }
            outcome
        };
        if outcome.is_far && new_offset < metadata.size {
            let index = new_offset / SPARSE_CHUNK_SIZE_BYTES;
            let mut st = lock(&self.inner.state);
            self.enqueue_chunk(
                &mut st,
                &file_key,
                index,
                Priority::P1,
                RequestKind::Stream,
                None,
            )?;
            outcome = FarSeekOutcome {
                is_far: outcome.is_far,
                cancelled: outcome.cancelled,
            };
        }
        self.inner.work_notify.notify_waiters();
        Ok(outcome)
    }
}
