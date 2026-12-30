use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

use super::super::config::TelegramConfig;
use super::super::error::TelegramError;
use super::super::scheduler::{
    select_dc_routes_with, CachedFile, FileRefKey, FileRefResolver, FileReference, Priority,
    RequestKind, RuntimeLimits, Scheduler, SchedulerConfig, SparseChunkCache, TransferRequest,
    TransportError, BULK_PART_SIZE_BYTES, SPARSE_CHUNK_SIZE_BYTES, STREAM_PART_SIZE_BYTES,
};
use super::super::storage::FileSession;
use super::super::transport::TransferTransport;
use super::transfer_file_key;
use super::types::{
    cancel_pending_request, lock, ChunkKey, ClockFn, FileEntry, Inner, PendingRequest,
    PreparedTransfer, PremiumNoticeSink, ServiceState, TelegramTransferMetadata, TransferError,
    TransferService, CHUNKS_PER_BULK_REQUEST,
};

impl<T: TransferTransport> TransferService<T> {
    #[cfg(test)]
    pub async fn start(
        transport: Arc<T>,
        cache_root: PathBuf,
        clock: ClockFn,
    ) -> Result<Self, TransferError> {
        Self::start_with_notice_sink(transport, cache_root, clock, Arc::new(|_| {})).await
    }

    pub async fn start_with_notice_sink(
        transport: Arc<T>,
        cache_root: PathBuf,
        clock: ClockFn,
        notice_sink: PremiumNoticeSink,
    ) -> Result<Self, TransferError> {
        let limits = match transport.fetch_runtime_limits().await {
            Ok(limits) => limits,
            Err(err) => {
                log::warn!(
                    "[telegram][transfer] runtime limits fetch failed; using defaults: {err}"
                );
                RuntimeLimits::default()
            }
        };
        let dc_options = transport
            .fetch_dc_options()
            .await
            .map_err(TransferError::Transport)?;
        let premium = match transport.fetch_premium().await {
            Ok(premium) => premium,
            Err(err) => {
                log::warn!(
                    "[telegram][transfer] premium detection failed; assuming free: {err}"
                );
                false
            }
        };
        if dc_options.is_empty() {
            log::warn!("[telegram][transfer] no usable DC options from help.getConfig");
        }
        let media_only_supported = transport.supports_media_only();
        let config = SchedulerConfig {
            runtime_limits: limits,
            dc_routes: select_dc_routes_with(&dc_options, media_only_supported),
        };
        let dc_ids: Vec<i32> = config.dc_routes.iter().map(|r| r.dc_id).collect();
        let scheduler = Scheduler::new(config, premium, (clock)())
            .with_media_only_supported(media_only_supported);
        let resolver = FileRefResolver::new(Arc::clone(&transport));
        Ok(Self {
            inner: Arc::new(Inner {
                transport,
                resolver,
                cache: SparseChunkCache::new(cache_root),
                clock,
                notice_sink,
                state: Mutex::new(ServiceState {
                    scheduler,
                    files: HashMap::new(),
                    chunk_requests: HashMap::new(),
                    pending_requests: HashMap::new(),
                    failed_chunks: HashMap::new(),
                    cdn_redirects: HashMap::new(),
                    downloads: HashMap::new(),
                    worker_handle: None,
                    shutdown: false,
                }),
                pump_lock: tokio::sync::Mutex::new(()),
                work_notify: Notify::new(),
                progress_notify: Notify::new(),
                dc_ids,
            }),
        })
    }

    pub(super) fn now(&self) -> u64 {
        (self.inner.clock)()
    }

    pub fn set_premium(&self, premium: bool) {
        lock(&self.inner.state).scheduler.set_premium(premium);
        self.inner.work_notify.notify_waiters();
        self.inner.progress_notify.notify_waiters();
    }

    #[cfg(test)]
    pub fn is_premium(&self) -> bool {
        lock(&self.inner.state).scheduler.is_premium()
    }

    #[cfg(test)]
    pub fn runtime_limits(&self) -> RuntimeLimits {
        lock(&self.inner.state).scheduler.runtime_limits()
    }

    #[cfg(test)]
    pub fn flood_until_ms(&self, dc_id: i32) -> Option<u64> {
        lock(&self.inner.state).scheduler.flood_until(dc_id)
    }

    #[cfg(test)]
    pub fn premium_wait_until_ms(&self, dc_id: i32) -> Option<u64> {
        lock(&self.inner.state).scheduler.premium_wait_until(dc_id)
    }

    #[cfg(test)]
    pub fn premium_restricted(&self, dc_id: i32) -> bool {
        lock(&self.inner.state).scheduler.premium_restricted(dc_id)
    }

    #[cfg(test)]
    pub fn effective_connection_cap(&self, dc_id: i32) -> usize {
        lock(&self.inner.state)
            .scheduler
            .effective_connection_cap(dc_id)
    }

    #[cfg(test)]
    pub fn effective_byte_cap(&self, dc_id: i32) -> u64 {
        lock(&self.inner.state).scheduler.effective_byte_cap(dc_id)
    }

    #[cfg(test)]
    pub fn file_dc_override(&self, file_key: &str) -> Option<i32> {
        lock(&self.inner.state).scheduler.file_dc(file_key)
    }

    #[cfg(test)]
    pub fn playback_dc(&self) -> Option<i32> {
        lock(&self.inner.state).scheduler.playback_dc()
    }

    #[cfg(test)]
    pub fn chunk_cached(&self, file_key: &str, index: u64) -> bool {
        lock(&self.inner.state)
            .files
            .get(file_key)
            .is_some_and(|entry| entry.cached.is_chunk_cached(index))
    }

    #[cfg(test)]
    pub fn memory_cache_bytes(&self) -> usize {
        lock(&self.inner.state)
            .files
            .values()
            .map(|entry| entry.cached.memory_bytes())
            .sum()
    }

    #[cfg(test)]
    pub fn memory_cache_entries(&self) -> usize {
        lock(&self.inner.state)
            .files
            .values()
            .filter(|entry| entry.cached.is_memory())
            .count()
    }

    #[cfg(test)]
    pub fn pending_request_count(&self) -> usize {
        lock(&self.inner.state).pending_requests.len()
    }

    /// Resolve metadata/reference for a file, reusing the persistent entry when
    /// present (exactly as `prepare_transfer` always did).
    async fn resolve_transfer_identity(
        &self,
        peer_id: i64,
        message_id: i32,
    ) -> Result<(TelegramTransferMetadata, FileRefKey, FileReference), TransferError> {
        let base_key = transfer_file_key(peer_id, message_id);
        if let Some(entry) = {
            let st = lock(&self.inner.state);
            st.files.get(&base_key).cloned()
        } {
            return Ok((entry.metadata, entry.key, entry.current_reference));
        }
        let key = FileRefKey {
            peer_id,
            message_id,
        };
        let document = self
            .inner
            .transport
            .fetch_document_metadata(key)
            .await
            .map_err(TransferError::FileRef)?;
        let metadata = TelegramTransferMetadata {
            peer_id,
            message_id,
            size: document.size,
            file_name: document.file_name,
            duration_secs: document.duration_secs,
            bitrate_bps: document.bitrate_bps,
            mime_type: document.mime_type,
        };
        Ok((metadata, key, document.reference))
    }

    async fn ensure_disk_entry(
        &self,
        metadata: TelegramTransferMetadata,
        key: FileRefKey,
        reference: FileReference,
    ) -> Result<TelegramTransferMetadata, TransferError> {
        let file_key = transfer_file_key(metadata.peer_id, metadata.message_id);
        if let Some(existing) = {
            let st = lock(&self.inner.state);
            st.files.get(&file_key).map(|entry| entry.metadata.clone())
        } {
            return Ok(existing);
        }
        let cached = self
            .inner
            .cache_open(&file_key, metadata.size)
            .map_err(TransferError::Cache)?;
        let entry = FileEntry {
            metadata: metadata.clone(),
            key,
            cached,
            dc_id: reference.dc_id,
            current_reference: reference.clone(),
            reference_generation: 0,
        };
        self.inner.resolver.seed(key, reference);
        let mut st = lock(&self.inner.state);
        if let Some(existing) = st.files.get(&file_key) {
            return Ok(existing.metadata.clone());
        }
        st.files.insert(file_key, entry);
        Ok(metadata)
    }

    pub async fn prepare_transfer(
        &self,
        peer_id: i64,
        message_id: i32,
    ) -> Result<TelegramTransferMetadata, TransferError> {
        let file_key = transfer_file_key(peer_id, message_id);
        if let Some(metadata) = {
            let st = lock(&self.inner.state);
            st.files.get(&file_key).map(|entry| entry.metadata.clone())
        } {
            return Ok(metadata);
        }
        let (metadata, key, reference) = self
            .resolve_transfer_identity(peer_id, message_id)
            .await?;
        self.ensure_disk_entry(metadata, key, reference).await
    }

    /// Prepare the cache entry for one copy operation. Files strictly below
    /// `ram_threshold_bytes` get a fresh per-copy in-memory cache (never disk);
    /// larger files use the persistent disk sparse cache unchanged.
    pub(crate) async fn prepare_transfer_for_copy(
        &self,
        peer_id: i64,
        message_id: i32,
        scope: &str,
        ram_threshold_bytes: u64,
    ) -> Result<PreparedTransfer, TransferError> {
        let (metadata, key, reference) = self
            .resolve_transfer_identity(peer_id, message_id)
            .await?;
        let base_key = transfer_file_key(peer_id, message_id);
        if metadata.size == 0 {
            return Ok(PreparedTransfer {
                metadata,
                file_key: base_key,
            });
        }
        let use_ram = metadata.size < ram_threshold_bytes;
        if use_ram {
            let file_key = format!("{base_key}#ram:{scope}");
            if let Some(existing) = {
                let st = lock(&self.inner.state);
                st.files.get(&file_key).cloned()
            } {
                return Ok(PreparedTransfer {
                    metadata: existing.metadata,
                    file_key,
                });
            }
            let cached = CachedFile::new_memory(&file_key, metadata.size)
                .map_err(TransferError::Cache)?;
            let entry = FileEntry {
                metadata: metadata.clone(),
                key,
                cached,
                dc_id: reference.dc_id,
                current_reference: reference.clone(),
                reference_generation: 0,
            };
            self.inner.resolver.seed(key, reference);
            let mut st = lock(&self.inner.state);
            if let Some(existing) = st.files.get(&file_key) {
                return Ok(PreparedTransfer {
                    metadata: existing.metadata.clone(),
                    file_key,
                });
            }
            st.files.insert(file_key.clone(), entry);
            return Ok(PreparedTransfer { metadata, file_key });
        }
        let metadata = self.ensure_disk_entry(metadata, key, reference).await?;
        Ok(PreparedTransfer {
            metadata,
            file_key: base_key,
        })
    }

    pub(super) fn enqueue_chunk(
        &self,
        st: &mut ServiceState,
        file_key: &str,
        index: u64,
        priority: Priority,
        kind: RequestKind,
        download_id: Option<&str>,
    ) -> Result<usize, TransferError> {
        let chunk_key = ChunkKey {
            file_key: file_key.to_string(),
            index,
        };
        let Some(entry) = st.files.get(file_key).cloned() else {
            return Err(TransferError::InvalidRequest("unknown file"));
        };
        let chunk_count = entry.cached.chunk_count();
        if index >= chunk_count || entry.cached.is_chunk_cached(index) {
            return Ok(0);
        }
        let mut preempted: Option<PendingRequest> = None;
        if let Some(existing_id) = st.chunk_requests.get(&chunk_key).copied() {
            if let Some(existing) = st.pending_requests.get(&existing_id).cloned() {
                // A seek chunk already requested as P1 stream stays P1: replacing
                // it with a fresh P0 stream request would cancel an in-flight
                // fetch that is already ahead of downloads and can upload it twice.
                let keep_seek_stream = existing.kind == RequestKind::Stream
                    && kind == RequestKind::Stream
                    && existing.priority.rank() <= Priority::P1.rank();
                let better_priority =
                    !keep_seek_stream && priority.rank() < existing.priority.rank();
                let stream_upgrade =
                    kind == RequestKind::Stream && existing.kind != RequestKind::Stream;
                if !(better_priority || stream_upgrade) {
                    return Ok(0);
                }
                let now = self.now();
                cancel_pending_request(st, existing.request_id, now);
                preempted = Some(existing);
            } else {
                st.chunk_requests.remove(&chunk_key);
            }
        }
        let (start_index, covered, limit) = if kind == RequestKind::Bulk {
            let group_start = (index / CHUNKS_PER_BULK_REQUEST) * CHUNKS_PER_BULK_REQUEST;
            let group_end = (group_start + CHUNKS_PER_BULK_REQUEST).min(chunk_count);
            let all_available = group_end > group_start
                && (group_start..group_end).all(|candidate| {
                    let key = ChunkKey {
                        file_key: file_key.to_string(),
                        index: candidate,
                    };
                    !entry.cached.is_chunk_cached(candidate)
                        && !st.chunk_requests.contains_key(&key)
                });
            if all_available {
                (
                    group_start,
                    group_end - group_start,
                    BULK_PART_SIZE_BYTES as u32,
                )
            } else {
                // Partially cached/streamed group: keep the 4 KiB-aligned
                // 128 KiB part for the missing chunk so already cached chunks
                // are never refetched.
                (index, 1u64, STREAM_PART_SIZE_BYTES as u32)
            }
        } else {
            (index, 1u64, STREAM_PART_SIZE_BYTES as u32)
        };
        let request = TransferRequest {
            file_key: file_key.to_string(),
            dc_id: entry.dc_id,
            offset: start_index.saturating_mul(SPARSE_CHUNK_SIZE_BYTES),
            limit,
            priority,
            kind,
            file_bitrate_bps: entry.metadata.bitrate_bps,
            file_size: entry.metadata.size,
        };
        let now = self.now();
        let request_id = st
            .scheduler
            .enqueue(request, now)
            .map_err(TransferError::Scheduler)?;
        st.pending_requests.insert(
            request_id,
            PendingRequest {
                request_id,
                file_key: file_key.to_string(),
                start_index,
                chunk_count: covered,
                priority,
                kind,
                download_id: download_id.map(str::to_string),
            },
        );
        for offset in 0..covered {
            let idx = start_index + offset;
            let key = ChunkKey {
                file_key: file_key.to_string(),
                index: idx,
            };
            st.chunk_requests.insert(key.clone(), request_id);
            st.failed_chunks.remove(&key);
        }
        let mut newly_scheduled = covered as usize;
        if let Some(old) = preempted {
            for offset in 0..old.chunk_count {
                let idx = old.start_index + offset;
                if idx == index || entry.cached.is_chunk_cached(idx) {
                    continue;
                }
                newly_scheduled += self.enqueue_chunk(
                    st,
                    file_key,
                    idx,
                    old.priority,
                    old.kind,
                    old.download_id.as_deref(),
                )?;
            }
        }
        Ok(newly_scheduled)
    }

    pub async fn request_stream_range(
        &self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        length: u64,
    ) -> Result<(), TransferError> {
        let metadata = self.prepare_transfer(peer_id, message_id).await?;
        if length == 0 || offset >= metadata.size {
            return Ok(());
        }
        let file_key = transfer_file_key(peer_id, message_id);
        let end = offset.saturating_add(length).min(metadata.size);
        let first = offset / super::super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let last = (end - 1) / super::super::scheduler::SPARSE_CHUNK_SIZE_BYTES;
        let mut enqueued = 0usize;
        {
            let mut st = lock(&self.inner.state);
            for index in first..=last {
                enqueued += self.enqueue_chunk(
                    &mut st,
                    &file_key,
                    index,
                    Priority::P0,
                    RequestKind::Stream,
                    None,
                )?;
            }
        }
        if enqueued > 0 {
            self.inner.work_notify.notify_waiters();
        }
        Ok(())
    }
}

type TransferFactory<T> =
    Box<dyn Fn(&TelegramConfig, Arc<FileSession>) -> Result<T, TelegramError> + Send + Sync>;

pub struct TelegramTransferService<T: TransferTransport> {
    cache_root: PathBuf,
    clock: ClockFn,
    notice_sink: PremiumNoticeSink,
    factory: TransferFactory<T>,
    inner: tokio::sync::Mutex<Option<Arc<TransferService<T>>>>,
}

impl<T: TransferTransport> TelegramTransferService<T> {
    pub(crate) fn cache_root(&self) -> &std::path::Path {
        &self.cache_root
    }

    #[cfg(test)]
    pub fn new<F>(cache_root: PathBuf, factory: F, clock: ClockFn) -> Self
    where
        F: Fn(&TelegramConfig, Arc<FileSession>) -> Result<T, TelegramError> + Send + Sync + 'static,
    {
        Self::new_with_notice_sink(cache_root, factory, clock, Arc::new(|_| {}))
    }

    pub fn new_with_notice_sink<F>(
        cache_root: PathBuf,
        factory: F,
        clock: ClockFn,
        notice_sink: PremiumNoticeSink,
    ) -> Self
    where
        F: Fn(&TelegramConfig, Arc<FileSession>) -> Result<T, TelegramError> + Send + Sync + 'static,
    {
        Self {
            cache_root,
            clock,
            notice_sink,
            factory: Box::new(factory),
            inner: tokio::sync::Mutex::new(None),
        }
    }

    pub async fn ensure(
        &self,
        config: &TelegramConfig,
        session: Arc<FileSession>,
    ) -> Result<Arc<TransferService<T>>, TransferError> {
        let mut slot = self.inner.lock().await;
        if let Some(existing) = slot.as_ref() {
            return Ok(Arc::clone(existing));
        }
        let transport = (self.factory)(config, session).map_err(|err| match err {
            TelegramError::NotConfigured => TransferError::NotConfigured,
            TelegramError::Network => TransferError::Transport(TransportError::Network),
            _ => TransferError::Transport(TransportError::Unavailable),
        })?;
        let service = Arc::new(
            TransferService::start_with_notice_sink(
                Arc::new(transport),
                self.cache_root.clone(),
                Arc::clone(&self.clock),
                Arc::clone(&self.notice_sink),
            )
            .await?,
        );
        service.start_worker();
        *slot = Some(Arc::clone(&service));
        Ok(service)
    }

    pub async fn current(&self) -> Option<Arc<TransferService<T>>> {
        self.inner.lock().await.clone()
    }

    pub async fn reset(&self) {
        let old = self.inner.lock().await.take();
        if let Some(service) = old {
            service.shutdown();
        }
    }
}
