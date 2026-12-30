//! Virtual multi-part Telegram file route of the localhost proxy:
//! `GET /stream/{capability}/vf/{peer_id}/{partsSpec}[?ext=<safe-ext>]`.
//!
//! A split-copy manifest describes one virtual file concatenated from Telegram
//! documents. `partsSpec` is `<messageId>-<size>` entries joined by `_`, e.g.
//! `50-131072_51-262144`. Bytes are mapped onto the right part(s), fetched
//! through [`TelegramStreamSource`] and assembled in a virtual-offset
//! [`SparseChunkCache`] under the Telegram cache root: completed 128 KiB
//! chunks persist on disk; partially fetched chunks are kept in memory so a
//! second read only fetches the still-missing byte spans.

use std::collections::HashMap;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use hyper::header::{self, HeaderValue};
use hyper::{Response, StatusCode};
use tokio::sync::Mutex as AsyncMutex;

use super::response::{message_response, text_response};
use super::telegram::{
    classify_telegram_error, parse_telegram_ext, parse_telegram_peer_id, parse_telegram_range,
    range_not_satisfiable, TelegramRange, FALLBACK_CONTENT_TYPE,
};
use super::types::{
    ErrorSink, ProxyBody, ProxyContext, TelegramStreamSource, BODY_ERROR_STATUS, IDLE_ABORT_STATUS,
};
use crate::telegram::manifest_range::part_at;
pub(super) use crate::telegram::manifest_range::{
    map_range as map_virtual_range, ManifestPart as VirtualPart,
};
use crate::telegram::scheduler::{
    CachedFile, SparseCacheError, SparseChunkCache, FAR_SEEK_THRESHOLD_BYTES,
    SPARSE_CHUNK_SIZE_BYTES,
};
use crate::telegram::transfer::TransferError;

const VIRTUAL_CACHE_DIR_NAME: &str = "virtual";
const PART_SEPARATOR: char = '_';
const MESSAGE_SIZE_SEPARATOR: char = '-';
const MAX_VIRTUAL_PARTS: usize = 10_000;
const MAX_VIRTUAL_SPEC_LEN: usize = 256 * 1024;

#[derive(Debug, Clone)]
pub(super) struct VirtualFileSpec {
    pub(super) peer_id: i64,
    pub(super) parts: Vec<VirtualPart>,
    pub(super) total_size: u64,
    /// Stable identity passed to `SparseChunkCache` (which SHA-256 hashes it
    /// into the on-disk directory name).
    pub(super) cache_key: String,
}

impl VirtualFileSpec {
    pub(super) fn from_parts(
        peer_id: i64,
        parts: Vec<VirtualPart>,
        total_size: u64,
        canonical_spec: &str,
    ) -> Self {
        Self {
            peer_id,
            parts,
            total_size,
            cache_key: format!("vf:{peer_id}:{canonical_spec}"),
        }
    }

    fn track_id(&self) -> String {
        self.cache_key.clone()
    }

    fn part_at(&self, offset: u64) -> Option<(VirtualPart, u64)> {
        part_at(&self.parts, offset)
    }
}

fn parse_canonical_positive(raw: &str) -> Option<u64> {
    if raw.is_empty() || raw.len() > 20 || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    if raw == "0" || raw.starts_with('0') {
        return None;
    }
    let parsed: u64 = raw.parse().ok()?;
    (parsed.to_string() == raw).then_some(parsed)
}

/// Strict parser for `partsSpec`: every entry is `<positive-i32>-<positive-u64>`
/// without leading zeros, joined by `_`. Rejects empty specs, zero sizes,
/// non-canonical numbers, overflow and any path/traversal characters.
pub(super) fn parse_virtual_parts_spec(raw: &str) -> Option<(Vec<VirtualPart>, u64)> {
    if raw.is_empty() || raw.len() > MAX_VIRTUAL_SPEC_LEN {
        return None;
    }
    let mut parts: Vec<VirtualPart> = Vec::new();
    let mut total_size: u64 = 0;
    for entry in raw.split(PART_SEPARATOR) {
        if parts.len() >= MAX_VIRTUAL_PARTS || entry.is_empty() {
            return None;
        }
        let (message_raw, size_raw) = entry.split_once(MESSAGE_SIZE_SEPARATOR)?;
        if message_raw.is_empty()
            || size_raw.is_empty()
            || size_raw.contains(MESSAGE_SIZE_SEPARATOR)
        {
            return None;
        }
        let parsed_message = parse_canonical_positive(message_raw)?;
        let message_id = i32::try_from(parsed_message).ok()?;
        if message_id <= 0 {
            return None;
        }
        let size = parse_canonical_positive(size_raw)?;
        total_size = total_size.checked_add(size)?;
        parts.push(VirtualPart { message_id, size });
    }
    if parts.is_empty() || total_size == 0 {
        return None;
    }
    Some((parts, total_size))
}

// `PartSegment` and `map_virtual_range` live in `telegram::manifest_range` so
// the copy/download paths share the exact same offset arithmetic.
#[allow(unused_imports)]
pub(super) use crate::telegram::manifest_range::PartSegment;

#[derive(Debug)]
pub(super) enum VirtualFetchError {
    Transfer(TransferError),
    ShortRead {
        message_id: i32,
        offset: u64,
        requested: u64,
    },
    Cache(SparseCacheError),
}

impl VirtualFetchError {
    fn code(&self) -> &'static str {
        match self {
            Self::Transfer(error) => error.code(),
            Self::ShortRead { .. } => "truncated",
            Self::Cache(_) => "cache_error",
        }
    }

    fn classify(&self) -> (u16, Option<u64>, &'static str) {
        match self {
            Self::Transfer(error) => classify_telegram_error(error),
            Self::ShortRead { .. } => (502, None, "telegram stream truncated"),
            Self::Cache(_) => (502, None, "telegram cache error"),
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct PartialChunk {
    data: Vec<u8>,
    /// Sorted, disjoint, coalesced covered intervals relative to chunk start.
    covered: Vec<(u64, u64)>,
}

impl PartialChunk {
    fn new(chunk_len: usize) -> Self {
        Self {
            data: vec![0u8; chunk_len],
            covered: Vec::new(),
        }
    }
}

struct VirtualFileState {
    /// Serializes fills for one virtual file (cache writes and partial map).
    fill_lock: AsyncMutex<()>,
    // shortcut: half-filled chunks live in memory per virtual file until the
    // missing spans arrive; upgrade to a disk sidecar if partial playback must
    // survive a restart or scattered seek reads grow too large.
    partials: Mutex<HashMap<u64, PartialChunk>>,
}

pub(super) struct VirtualCacheStore {
    sparse: SparseChunkCache,
    files: Mutex<HashMap<String, Arc<VirtualFileState>>>,
}

impl VirtualCacheStore {
    fn new(cache_root: PathBuf) -> Self {
        Self {
            sparse: SparseChunkCache::new(cache_root.join(VIRTUAL_CACHE_DIR_NAME)),
            files: Mutex::new(HashMap::new()),
        }
    }

    pub(super) fn sparse(&self) -> &SparseChunkCache {
        &self.sparse
    }

    fn file_state(&self, cache_key: &str) -> Arc<VirtualFileState> {
        let mut files = lock(&self.files);
        Arc::clone(files.entry(cache_key.to_string()).or_insert_with(|| {
            Arc::new(VirtualFileState {
                fill_lock: AsyncMutex::new(()),
                partials: Mutex::new(HashMap::new()),
            })
        }))
    }
}

fn merge_interval(covered: &mut Vec<(u64, u64)>, start: u64, end: u64) {
    if start >= end {
        return;
    }
    covered.push((start, end));
    covered.sort_by_key(|&(lo, _)| lo);
    let mut merged: Vec<(u64, u64)> = Vec::with_capacity(covered.len());
    for (lo, hi) in covered.drain(..) {
        match merged.last_mut() {
            Some(last) if lo <= last.1 => last.1 = last.1.max(hi),
            _ => merged.push((lo, hi)),
        }
    }
    *covered = merged;
}

fn missing_spans(covered: &[(u64, u64)], start: u64, end: u64) -> Vec<(u64, u64)> {
    let mut missing = Vec::new();
    if end <= start {
        return missing;
    }
    let mut cursor = start;
    for &(lo, hi) in covered {
        if hi <= cursor {
            continue;
        }
        if lo >= end {
            break;
        }
        if lo > cursor {
            missing.push((cursor, lo.min(end)));
        }
        cursor = cursor.max(hi.min(end));
        if cursor >= end {
            break;
        }
    }
    if cursor < end {
        missing.push((cursor, end));
    }
    missing
}

async fn fetch_virtual_range(
    source: &Arc<dyn TelegramStreamSource>,
    peer_id: i64,
    parts: &[VirtualPart],
    start: u64,
    end: u64,
    wait_timeout: Duration,
) -> Result<Vec<u8>, VirtualFetchError> {
    let expected_len = (end - start) as usize;
    let mut out = Vec::with_capacity(expected_len);
    for segment in map_virtual_range(parts, start, end) {
        let mut position = segment.offset;
        while position < segment.end {
            let bytes = source
                .next_slice(
                    peer_id,
                    segment.message_id,
                    position,
                    segment.end,
                    wait_timeout,
                )
                .await
                .map_err(VirtualFetchError::Transfer)?;
            if bytes.is_empty() {
                return Err(VirtualFetchError::ShortRead {
                    message_id: segment.message_id,
                    offset: position,
                    requested: segment.end - position,
                });
            }
            let remaining = segment.end - position;
            let take = (bytes.len() as u64).min(remaining) as usize;
            out.extend_from_slice(&bytes[..take]);
            position += take as u64;
        }
    }
    if out.len() != expected_len {
        return Err(VirtualFetchError::ShortRead {
            message_id: parts.last().map(|part| part.message_id).unwrap_or(0),
            offset: start,
            requested: end - start,
        });
    }
    Ok(out)
}

/// Reads `[start, end)` where both ends lie in the same virtual 128 KiB chunk.
/// Serves cached bytes without touching the source; missing byte spans inside
/// the chunk are fetched (split across part boundaries), stored in the partial
/// chunk, and the completed chunk is persisted through `SparseChunkCache`.
async fn read_virtual_piece(
    store: &Arc<VirtualCacheStore>,
    source: &Arc<dyn TelegramStreamSource>,
    spec: &VirtualFileSpec,
    cached: &CachedFile,
    start: u64,
    end: u64,
    wait_timeout: Duration,
) -> Result<Vec<u8>, VirtualFetchError> {
    if end <= start {
        return Ok(Vec::new());
    }
    let chunk_index = start / SPARSE_CHUNK_SIZE_BYTES;
    let chunk_start = chunk_index * SPARSE_CHUNK_SIZE_BYTES;
    let chunk_len = cached.chunk_len(chunk_index).ok_or_else(|| {
        VirtualFetchError::Cache(SparseCacheError::InvalidChunkIndex {
            index: chunk_index,
            chunk_count: cached.chunk_count(),
        })
    })?;
    let rel_start = (start - chunk_start) as usize;
    let rel_end = (end - chunk_start) as usize;
    if rel_start >= rel_end || rel_end > chunk_len || end > spec.total_size {
        return Err(VirtualFetchError::Cache(SparseCacheError::InvalidRange {
            start,
            end_exclusive: end,
        }));
    }
    match cached.read_chunk(chunk_index) {
        Ok(Some(chunk)) => return Ok(chunk[rel_start..rel_end].to_vec()),
        Ok(None) => {}
        Err(error) => return Err(VirtualFetchError::Cache(error)),
    }

    let state = store.file_state(&spec.cache_key);
    let _fill_guard = state.fill_lock.lock().await;
    match cached.read_chunk(chunk_index) {
        Ok(Some(chunk)) => return Ok(chunk[rel_start..rel_end].to_vec()),
        Ok(None) => {}
        Err(error) => return Err(VirtualFetchError::Cache(error)),
    }

    let missing = {
        let mut partials = lock(&state.partials);
        let partial = partials
            .entry(chunk_index)
            .or_insert_with(|| PartialChunk::new(chunk_len));
        if partial.data.len() != chunk_len {
            *partial = PartialChunk::new(chunk_len);
        }
        missing_spans(&partial.covered, rel_start as u64, rel_end as u64)
    };

    for (lo, hi) in missing {
        let virtual_start = chunk_start + lo;
        let virtual_end = chunk_start + hi;
        let bytes = fetch_virtual_range(
            source,
            spec.peer_id,
            &spec.parts,
            virtual_start,
            virtual_end,
            wait_timeout,
        )
        .await?;
        let mut partials = lock(&state.partials);
        let partial = partials
            .entry(chunk_index)
            .or_insert_with(|| PartialChunk::new(chunk_len));
        if partial.data.len() != chunk_len {
            *partial = PartialChunk::new(chunk_len);
        }
        let lo_usize = lo as usize;
        let hi_usize = hi as usize;
        if hi_usize > partial.data.len() || bytes.len() != hi_usize - lo_usize {
            return Err(VirtualFetchError::ShortRead {
                message_id: 0,
                offset: virtual_start,
                requested: hi - lo,
            });
        }
        partial.data[lo_usize..hi_usize].copy_from_slice(&bytes);
        merge_interval(&mut partial.covered, lo, hi);
    }

    let (data, is_full, requested) = {
        let partials = lock(&state.partials);
        let partial = partials.get(&chunk_index).ok_or_else(|| {
            VirtualFetchError::Cache(SparseCacheError::InvalidChunkIndex {
                index: chunk_index,
                chunk_count: cached.chunk_count(),
            })
        })?;
        let requested = partial.data[rel_start..rel_end].to_vec();
        let is_full = partial.covered.len() == 1 && partial.covered[0] == (0, chunk_len as u64);
        (partial.data.clone(), is_full, requested)
    };

    if is_full {
        cached
            .write_chunk(chunk_index, &data)
            .map_err(VirtualFetchError::Cache)?;
        lock(&state.partials).remove(&chunk_index);
    }
    Ok(requested)
}

fn virtual_store(context: &ProxyContext, cache_root: PathBuf) -> Arc<VirtualCacheStore> {
    let mut caches = lock(&context.virtual_caches);
    if let Some(existing) = caches.get(&cache_root) {
        return Arc::clone(existing);
    }
    let store = Arc::new(VirtualCacheStore::new(cache_root.clone()));
    caches.insert(cache_root, Arc::clone(&store));
    store
}

pub(super) async fn handle_virtual_request(
    context: &Arc<ProxyContext>,
    rest: &str,
    range_header: Option<HeaderValue>,
    query: Option<&str>,
) -> Response<ProxyBody> {
    let Some((peer_raw, spec_raw)) = rest.split_once('/') else {
        return message_response(StatusCode::BAD_REQUEST, "invalid virtual file path");
    };
    if spec_raw.is_empty() || spec_raw.contains('/') {
        return message_response(StatusCode::BAD_REQUEST, "invalid virtual file path");
    }
    let Some(peer_id) = parse_telegram_peer_id(peer_raw) else {
        return message_response(StatusCode::BAD_REQUEST, "invalid peer id");
    };
    let Some((parts, total_size)) = parse_virtual_parts_spec(spec_raw) else {
        return message_response(StatusCode::BAD_REQUEST, "invalid parts spec");
    };
    let ext_mime = match parse_telegram_ext(query) {
        Ok(ext_mime) => ext_mime,
        Err(()) => return message_response(StatusCode::BAD_REQUEST, "invalid extension"),
    };
    let Some(source) = context.telegram.as_ref().map(Arc::clone) else {
        return message_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "telegram is not configured",
        );
    };
    let Some(cache_root) = source.cache_root() else {
        return message_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "telegram cache is not configured",
        );
    };

    let spec = Arc::new(VirtualFileSpec::from_parts(
        peer_id, parts, total_size, spec_raw,
    ));
    let store = virtual_store(context, cache_root);
    let cached = match store.sparse().open_file(&spec.cache_key, spec.total_size) {
        Ok(file) => file,
        Err(error) => {
            log::warn!(
                "[stream-proxy] telegram virtual peer={peer_id}: cache open failed: {error}"
            );
            return message_response(StatusCode::BAD_GATEWAY, "telegram cache error");
        }
    };

    let range_text = match range_header {
        None => None,
        Some(value) => match value.to_str() {
            Ok(text) => Some(text.to_string()),
            Err(_) => return range_not_satisfiable(spec.total_size),
        },
    };
    let range = match parse_telegram_range(range_text.as_deref(), spec.total_size) {
        Ok(range) => range,
        Err(()) => return range_not_satisfiable(spec.total_size),
    };
    let (status, start, end_inclusive, end_exclusive) = match range {
        TelegramRange::Full => {
            let end_exclusive = spec.total_size;
            let end_inclusive = end_exclusive.saturating_sub(1);
            (StatusCode::OK, 0u64, end_inclusive, end_exclusive)
        }
        TelegramRange::Partial {
            start,
            end_inclusive,
        } => (
            StatusCode::PARTIAL_CONTENT,
            start,
            end_inclusive,
            end_inclusive + 1,
        ),
    };
    let length = end_exclusive - start;
    let content_type = ext_mime.unwrap_or(FALLBACK_CONTENT_TYPE);

    if let Some((part, part_start)) = spec.part_at(start) {
        let part_offset = start - part_start;
        let should_far_seek = {
            let mut offsets = lock(&context.telegram_offsets);
            let previous = offsets
                .insert((peer_id, part.message_id), part_offset)
                .unwrap_or(0);
            previous.abs_diff(part_offset) >= FAR_SEEK_THRESHOLD_BYTES
        };
        if should_far_seek {
            if let Err(error) = source.far_seek(peer_id, part.message_id, part_offset).await {
                return virtual_error_response(context, &spec, &VirtualFetchError::Transfer(error));
            }
        }
    }

    let chunk_end = (start / SPARSE_CHUNK_SIZE_BYTES + 1).saturating_mul(SPARSE_CHUNK_SIZE_BYTES);
    let preload_end = end_exclusive.min(chunk_end);
    let first = match read_virtual_piece(
        &store,
        &source,
        &spec,
        &cached,
        start,
        preload_end,
        context.body_idle_timeout,
    )
    .await
    {
        Ok(bytes) if !bytes.is_empty() => bytes,
        Ok(_) => {
            return virtual_error_response(
                context,
                &spec,
                &VirtualFetchError::ShortRead {
                    message_id: 0,
                    offset: start,
                    requested: preload_end - start,
                },
            );
        }
        Err(error) => return virtual_error_response(context, &spec, &error),
    };

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, length.to_string());
    if matches!(range, TelegramRange::Partial { .. }) {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end_inclusive}/{}", spec.total_size),
        );
    }
    let track_id = spec.track_id();
    let body = virtual_body(VirtualBodyCursor {
        source,
        store,
        spec,
        cached,
        position: start,
        end: end_exclusive,
        wait_timeout: context.body_idle_timeout,
        track_id,
        sink: Arc::clone(&context.sink),
        pending: Some(first),
    });
    builder
        .body(body)
        .expect("hyper response builder always accepts this body")
}

fn virtual_error_response(
    context: &ProxyContext,
    spec: &VirtualFileSpec,
    error: &VirtualFetchError,
) -> Response<ProxyBody> {
    let (status, retry_after, message) = error.classify();
    log::warn!(
        "[stream-proxy] telegram virtual peer={} parts={}: responding {status}: code={}",
        spec.peer_id,
        spec.parts.len(),
        error.code()
    );
    match error {
        VirtualFetchError::Transfer(_) => {}
        VirtualFetchError::ShortRead {
            message_id,
            offset,
            requested,
        } => {
            log::warn!(
                "[stream-proxy] telegram virtual peer={}: short read from message {message_id} at offset {offset} (wanted {requested} bytes)",
                spec.peer_id
            );
        }
        VirtualFetchError::Cache(cache_error) => {
            log::warn!(
                "[stream-proxy] telegram virtual peer={}: cache error: {cache_error}",
                spec.peer_id
            );
        }
    }
    if matches!(status, 502 | 504) {
        (context.sink)(spec.track_id(), status);
    }
    let extra: Vec<(header::HeaderName, String)> = retry_after
        .map(|seconds| vec![(header::RETRY_AFTER, seconds.to_string())])
        .unwrap_or_default();
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    text_response(status, message, &extra)
}

struct VirtualBodyCursor {
    source: Arc<dyn TelegramStreamSource>,
    store: Arc<VirtualCacheStore>,
    spec: Arc<VirtualFileSpec>,
    cached: CachedFile,
    position: u64,
    end: u64,
    wait_timeout: Duration,
    track_id: String,
    sink: ErrorSink,
    pending: Option<Vec<u8>>,
}

impl Drop for VirtualBodyCursor {
    fn drop(&mut self) {
        if self.position < self.end {
            log::debug!(
                "[stream-proxy] telegram virtual stream {} closed at offset {}/{}",
                self.track_id,
                self.position,
                self.end
            );
        }
    }
}

fn virtual_body(cursor: VirtualBodyCursor) -> ProxyBody {
    let frames = futures_util::stream::unfold(cursor, |mut cursor| async move {
        if cursor.position >= cursor.end {
            return None;
        }
        if let Some(bytes) = cursor.pending.take() {
            if bytes.is_empty() {
                log::warn!(
                    "[stream-proxy] telegram virtual stream {} returned an empty preload at offset {}",
                    cursor.track_id,
                    cursor.position
                );
                cursor.position = cursor.end;
                (cursor.sink)(cursor.track_id.clone(), BODY_ERROR_STATUS);
                return Some((
                    Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "telegram virtual stream ended before the requested range",
                    )),
                    cursor,
                ));
            }
            let remaining = cursor.end - cursor.position;
            let take = (bytes.len() as u64).min(remaining) as usize;
            cursor.position += take as u64;
            let payload = if take == bytes.len() {
                bytes
            } else {
                bytes[..take].to_vec()
            };
            return Some((Ok(Frame::data(Bytes::from(payload))), cursor));
        }
        let chunk_end =
            (cursor.position / SPARSE_CHUNK_SIZE_BYTES + 1).saturating_mul(SPARSE_CHUNK_SIZE_BYTES);
        let piece_end = cursor.end.min(chunk_end);
        match read_virtual_piece(
            &cursor.store,
            &cursor.source,
            &cursor.spec,
            &cursor.cached,
            cursor.position,
            piece_end,
            cursor.wait_timeout,
        )
        .await
        {
            Ok(bytes) if !bytes.is_empty() => {
                let remaining = cursor.end - cursor.position;
                let take = (bytes.len() as u64).min(remaining) as usize;
                let payload = if take == bytes.len() {
                    bytes
                } else {
                    bytes[..take].to_vec()
                };
                cursor.position += take as u64;
                Some((Ok(Frame::data(Bytes::from(payload))), cursor))
            }
            Ok(_) => {
                log::warn!(
                    "[stream-proxy] telegram virtual stream {} returned an empty slice at offset {}",
                    cursor.track_id,
                    cursor.position
                );
                cursor.position = cursor.end;
                (cursor.sink)(cursor.track_id.clone(), BODY_ERROR_STATUS);
                Some((
                    Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "telegram virtual stream ended before the requested range",
                    )),
                    cursor,
                ))
            }
            Err(error) => {
                let (kind, report_status) = if matches!(
                    &error,
                    VirtualFetchError::Transfer(TransferError::Waiting { .. })
                ) {
                    (io::ErrorKind::TimedOut, IDLE_ABORT_STATUS)
                } else {
                    (io::ErrorKind::Other, BODY_ERROR_STATUS)
                };
                log::warn!(
                    "[stream-proxy] telegram virtual stream {} aborted at offset {}: code={}",
                    cursor.track_id,
                    cursor.position,
                    error.code()
                );
                cursor.position = cursor.end;
                (cursor.sink)(cursor.track_id.clone(), report_status);
                Some((
                    Err(io::Error::new(
                        kind,
                        format!("telegram virtual stream error: {}", error.code()),
                    )),
                    cursor,
                ))
            }
        }
    });
    StreamBody::new(frames).boxed_unsync()
}
