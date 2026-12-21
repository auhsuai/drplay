use std::sync::Arc;
use std::time::Duration;

use futures_util::future::join_all;

use super::super::scheduler::{
    CachedFile, ErrorAction, Grant, SchedulerError, SparseCacheError, UploadError,
    SPARSE_CHUNK_SIZE_BYTES,
};
use super::super::transport::TransferTransport;
use super::cdn::download_cdn_range;
use super::types::{
    lock, remove_pending_request, CdnContext, ChunkKey, Inner, TransferError, TransferService,
    WorkItem, WorkOutcome,
};

impl<T: TransferTransport> TransferService<T> {
    pub fn start_worker(self: &Arc<Self>) {
        let mut st = lock(&self.inner.state);
        if st.worker_handle.is_some() || st.shutdown {
            return;
        }
        let svc = Arc::clone(self);
        st.worker_handle = Some(tokio::spawn(async move { svc.worker_loop().await }));
    }

    pub fn shutdown(&self) {
        let handle = {
            let mut st = lock(&self.inner.state);
            st.shutdown = true;
            st.worker_handle.take()
        };
        self.inner.work_notify.notify_waiters();
        self.inner.progress_notify.notify_waiters();
        if let Some(handle) = handle {
            handle.abort();
        }
    }

    async fn worker_loop(self: Arc<Self>) {
        loop {
            let notified = self.inner.work_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if lock(&self.inner.state).shutdown {
                break;
            }
            if let Err(err) = self.pump().await {
                log::warn!("[telegram][transfer] worker pump failed: {err}");
            }
            if lock(&self.inner.state).shutdown {
                break;
            }
            let now = self.now();
            let deadline = self.next_deadline_ms(now);
            match deadline {
                Some(ms) if ms > now => {
                    let wait = Duration::from_millis(ms - now);
                    tokio::select! {
                        _ = &mut notified => {}
                        _ = tokio::time::sleep(wait) => {}
                    }
                }
                _ => {
                    notified.await;
                }
            }
        }
    }

    fn next_deadline_ms(&self, now: u64) -> Option<u64> {
        let st = lock(&self.inner.state);
        let mut next: Option<u64> = None;
        for dc_id in &self.inner.dc_ids {
            for candidate in [
                st.scheduler.flood_until(*dc_id),
                st.scheduler.premium_wait_until(*dc_id),
            ]
            .into_iter()
            .flatten()
            {
                if candidate > now {
                    next = Some(next.map_or(candidate, |cur| cur.min(candidate)));
                }
            }
        }
        next
    }
}

impl<T: TransferTransport> TransferService<T> {
    pub async fn pump(&self) -> Result<usize, TransferError> {
        let mut total = 0usize;
        loop {
            let processed = self.pump_once().await?;
            total += processed;
            if processed == 0 {
                break;
            }
        }
        Ok(total)
    }

    pub(super) async fn pump_once(&self) -> Result<usize, TransferError> {
        let _pump_guard = self.inner.pump_lock.lock().await;
        let now = self.now();
        let work_items: Vec<WorkItem> = {
            let mut st = lock(&self.inner.state);
            let grants: Vec<Grant> = st.scheduler.poll(now);
            if grants.is_empty() {
                return Ok(0);
            }
            let mut items = Vec::with_capacity(grants.len());
            for grant in grants {
                let file_key = grant.request.file_key.clone();
                let pending = st.pending_requests.get(&grant.id).cloned();
                let start_index = pending
                    .as_ref()
                    .map(|pending| pending.start_index)
                    .unwrap_or(grant.request.offset / SPARSE_CHUNK_SIZE_BYTES);
                let chunk_count = pending
                    .as_ref()
                    .map(|pending| pending.chunk_count)
                    .unwrap_or(((grant.request.limit as u64) / SPARSE_CHUNK_SIZE_BYTES).max(1));
                let Some(entry) = st.files.get(&file_key).cloned() else {
                    let _ = st.scheduler.on_error(grant.id, now, UploadError::Fatal);
                    remove_pending_request(&mut st, grant.id);
                    continue;
                };
                let mut request = st.scheduler.to_upload_request(&grant);
                request.file_reference = Some(entry.current_reference.clone());
                let cdn = st.cdn_redirects.get(&file_key).cloned();
                items.push(WorkItem {
                    grant_id: grant.id,
                    file_key,
                    file_ref_key: entry.key,
                    start_index,
                    chunk_count,
                    cached: entry.cached,
                    reference_generation: entry.reference_generation,
                    cdn,
                    request,
                });
            }
            items
        };
        if work_items.is_empty() {
            return Ok(0);
        }
        let processed = work_items.len();
        let futures = work_items.into_iter().map(|work| {
            let transport = Arc::clone(&self.inner.transport);
            async move {
                let outcome = if let Some(cdn) = work.cdn.clone() {
                    match download_cdn_range(
                        Arc::clone(&transport),
                        &cdn,
                        &work.cached,
                        work.start_index,
                        work.chunk_count,
                    )
                    .await
                    {
                        Ok(bytes) => WorkOutcome::CdnCached(bytes),
                        Err(err) => WorkOutcome::CdnError(err),
                    }
                } else {
                    match transport.upload_get_file(work.request.clone()).await {
                        Ok(bytes) => WorkOutcome::Bytes(bytes),
                        Err(UploadError::CdnRedirectWithMetadata(redirect)) => {
                            WorkOutcome::Redirect(*redirect)
                        }
                        Err(err) => WorkOutcome::UploadError(err),
                    }
                };
                (work, outcome)
            }
        });
        let results = join_all(futures).await;
        for (work, outcome) in results {
            self.handle_outcome(work, outcome).await;
        }
        Ok(processed)
    }

    fn request_still_live(st: &super::types::ServiceState, work: &WorkItem) -> bool {
        st.pending_requests.contains_key(&work.grant_id)
            && st.files
                .get(&work.file_key)
                .is_some_and(|entry| entry.cached.ptr_eq(&work.cached))
    }

    async fn handle_outcome(&self, work: WorkItem, outcome: WorkOutcome) {
        let still_active = {
            let st = lock(&self.inner.state);
            Self::request_still_live(&st, &work)
        };
        if !still_active {
            log::debug!(
                "[telegram][transfer] ignored late result for cancelled request {}",
                work.grant_id
            );
            return;
        }
        match outcome {
            WorkOutcome::Bytes(mut bytes) => {
                let mut expected_total = 0u64;
                for offset in 0..work.chunk_count {
                    let index = work.start_index + offset;
                    let Some(expected) = work.cached.chunk_len(index) else {
                        self.fail_request(
                            &work,
                            TransferError::Cache(SparseCacheError::InvalidChunkIndex {
                                index,
                                chunk_count: work.cached.chunk_count(),
                            }),
                        );
                        return;
                    };
                    expected_total = expected_total.saturating_add(expected as u64);
                }
                if (bytes.len() as u64) < expected_total {
                    log::warn!(
                        "[telegram][transfer] short upload.getFile response offset={} chunks={} got={} expected={expected_total}",
                        work.request.offset,
                        work.chunk_count,
                        bytes.len()
                    );
                    self.apply_upload_error(&work, UploadError::Retryable).await;
                    return;
                }
                if (bytes.len() as u64) > expected_total {
                    bytes.truncate(expected_total as usize);
                }
                let mut cursor = 0usize;
                for offset in 0..work.chunk_count {
                    let index = work.start_index + offset;
                    let Some(expected) = work.cached.chunk_len(index) else {
                        break;
                    };
                    let end = cursor + expected;
                    if end > bytes.len() {
                        self.apply_upload_error(&work, UploadError::Retryable).await;
                        return;
                    }
                    if !work.cached.is_chunk_cached(index) {
                        if let Err(err) = work.cached.write_chunk(index, &bytes[cursor..end]) {
                            let _ = lock(&self.inner.state).scheduler.on_error(
                                work.grant_id,
                                self.now(),
                                UploadError::Fatal,
                            );
                            self.fail_request(&work, TransferError::Cache(err));
                            return;
                        }
                    }
                    cursor = end;
                }
                self.finish_request(&work, expected_total);
            }
            WorkOutcome::CdnCached(bytes) => {
                self.finish_request(&work, bytes);
            }
            WorkOutcome::Redirect(redirect) => {
                let context = CdnContext {
                    redirect,
                    master_dc_id: work.request.dc_id,
                };
                lock(&self.inner.state)
                    .cdn_redirects
                    .insert(work.file_key.clone(), context.clone());
                match download_cdn_range(
                    Arc::clone(&self.inner.transport),
                    &context,
                    &work.cached,
                    work.start_index,
                    work.chunk_count,
                )
                .await
                {
                    Ok(bytes) => self.finish_request(&work, bytes),
                    Err(err) => self.apply_cdn_error(&work, err),
                }
            }
            WorkOutcome::UploadError(err) => self.apply_upload_error(&work, err).await,
            WorkOutcome::CdnError(err) => self.apply_cdn_error(&work, err),
        }
    }

    fn finish_request(&self, work: &WorkItem, bytes: u64) {
        let now = self.now();
        let mut st = lock(&self.inner.state);
        if !Self::request_still_live(&st, work) {
            log::debug!(
                "[telegram][transfer] ignored late completion for released request {}",
                work.grant_id
            );
            return;
        }
        let _ = st.scheduler.on_complete(work.grant_id, now, bytes);
        remove_pending_request(&mut st, work.grant_id);
        for offset in 0..work.chunk_count {
            let key = ChunkKey {
                file_key: work.file_key.clone(),
                index: work.start_index + offset,
            };
            st.failed_chunks.remove(&key);
        }
        drop(st);
        self.inner.progress_notify.notify_waiters();
    }

    pub(super) fn fail_request(&self, work: &WorkItem, err: TransferError) {
        let now = self.now();
        let mut st = lock(&self.inner.state);
        if !Self::request_still_live(&st, work) {
            log::debug!(
                "[telegram][transfer] ignored late failure for released request {}",
                work.grant_id
            );
            return;
        }
        let _ = st.scheduler.cancel(work.grant_id, now);
        remove_pending_request(&mut st, work.grant_id);
        for offset in 0..work.chunk_count {
            let index = work.start_index + offset;
            if work.cached.is_chunk_cached(index) {
                continue;
            }
            st.failed_chunks.insert(
                ChunkKey {
                    file_key: work.file_key.clone(),
                    index,
                },
                err.clone(),
            );
        }
        drop(st);
        self.inner.progress_notify.notify_waiters();
    }

    async fn apply_upload_error(&self, work: &WorkItem, err: UploadError) {
        if matches!(
            err,
            UploadError::FileReferenceExpired | UploadError::FileReferenceInvalid
        ) {
            self.maybe_refresh_reference(work).await;
        }
        let now = self.now();
        let (action, notice) = {
            let mut st = lock(&self.inner.state);
            let action = st.scheduler.on_error(work.grant_id, now, err.clone());
            let notice = st.scheduler.take_premium_notice();
            (action, notice)
        };
        if let Some(notice) = notice {
            (self.inner.notice_sink)(notice);
        }
        match action {
            Ok(ErrorAction::Requeued) => {}
            Ok(ErrorAction::Dropped) => self.fail_request(work, TransferError::Upload(err)),
            Err(SchedulerError::UnknownRequest(_)) => {
                log::debug!("[telegram][transfer] ignored result for cancelled request");
            }
            Err(err) => {
                log::warn!("[telegram][transfer] scheduler rejected error handling: {err}");
                self.fail_request(work, TransferError::Scheduler(err));
            }
        }
        self.inner.work_notify.notify_waiters();
    }

    async fn maybe_refresh_reference(&self, work: &WorkItem) {
        let still_current = {
            let st = lock(&self.inner.state);
            st.files
                .get(&work.file_key)
                .is_some_and(|entry| entry.reference_generation == work.reference_generation)
        };
        if !still_current {
            return;
        }
        match self.inner.resolver.refresh(work.file_ref_key).await {
            Ok(fresh) => {
                let mut st = lock(&self.inner.state);
                if let Some(entry) = st.files.get_mut(&work.file_key) {
                    entry.reference_generation = entry.reference_generation.wrapping_add(1);
                    entry.current_reference = fresh;
                }
            }
            Err(err) => {
                log::warn!("[telegram][transfer] file reference refresh failed: {err}");
            }
        }
    }
}

impl<T: TransferTransport> Inner<T> {
    pub(super) fn cache_open(
        &self,
        file_key: &str,
        size: u64,
    ) -> Result<CachedFile, SparseCacheError> {
        self.cache.open_file(file_key, size)
    }
}
