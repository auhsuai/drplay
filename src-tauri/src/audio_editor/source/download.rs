use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use md5::{Digest, Md5};

use super::cache::{dir_size, SourceCache};
use super::error::AeError;
use super::types::{
    write_bitmap, ChunkBitmap, ChunkResult, SourceMeta, SourceRecord, MAX_CHUNK_SIZE,
    MIN_CHUNK_SIZE,
};

const MAX_RETRIES: u32 = 4;
const REQUEST_TIMEOUT_SECS: u64 = 30;
const BACKOFF_BASE_MS: u64 = 250;
const BACKOFF_CAP_MS: u64 = 8_000;

pub fn retry_after_ms(header: Option<&str>) -> Option<u64> {
    let raw = header?.trim();
    let secs: f64 = raw.parse().ok()?;
    if secs.is_finite() && secs >= 0.0 {
        Some((secs * 1000.0).min(30_000.0) as u64)
    } else {
        None
    }
}

pub fn parse_content_range(value: &str) -> Option<(u64, u64, Option<u64>)> {
    // bytes <start>-<end>/<total|*>
    let rest = value.trim().strip_prefix("bytes ")?;
    let (range, total) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start: u64 = start.trim().parse().ok()?;
    let end: u64 = end.trim().parse().ok()?;
    if end < start {
        return None;
    }
    let total = if total.trim() == "*" {
        None
    } else {
        Some(total.trim().parse::<u64>().ok()?)
    };
    Some((start, end, total))
}

fn jitter_ms(base: u64, attempt: u32) -> u64 {
    let exp = BACKOFF_BASE_MS.saturating_mul(1u64 << attempt.min(8));
    let capped = exp.min(BACKOFF_CAP_MS);
    // Deterministic jitter source without pulling in another RNG dependency.
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let spread = n.wrapping_mul(6364136223846793005).rotate_left(17) % (capped / 2 + 1);
    base.max(capped / 2 + spread)
}

fn is_rate_limit_body(body: &str) -> bool {
    body.contains("rateLimitExceeded") || body.contains("userRateLimitExceeded")
}

#[allow(clippy::too_many_arguments)] // mirrors the repo's existing download helper pattern; registry/meta/cache stay explicit
pub async fn download_chunk(
    registry: &Mutex<HashMap<String, Arc<Mutex<SourceRecord>>>>,
    meta: &SourceMeta,
    cache: &SourceCache,
    chunk_size: u64,
    chunk_index: u32,
    access_token: &str,
    base_url: &str,
    client: &reqwest::Client,
) -> Result<ChunkResult, AeError> {
    let record = {
        let mut map = registry
            .lock()
            .map_err(|_| AeError::new("lock", "source registry lock poisoned"))?;
        let slot = map
            .entry(meta.file_id.clone())
            .or_insert_with(|| Arc::new(Mutex::new(SourceRecord {
                meta: meta.clone(),
                path: PathBuf::new(),
                chunk_size,
                chunk_count: 0,
                done: Vec::new(),
            })));
        let mut guard = slot
            .lock()
            .map_err(|_| AeError::new("lock", "source record lock poisoned"))?;
        let needs_prepare = guard.path.as_os_str().is_empty()
            || guard.meta != *meta
            || guard.chunk_size != chunk_size.clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
        if needs_prepare {
            *guard = cache.prepare(meta, chunk_size)?;
        }
        guard.clone()
    };

    if chunk_index >= record.chunk_count {
        return Err(AeError::new("invalid_chunk", "chunk index out of range"));
    }
    if record.done.binary_search(&chunk_index).is_ok() {
        return Ok(ChunkResult {
            chunk_index,
            done_chunks: record.done.clone(),
            complete: record.done.len() as u32 == record.chunk_count,
        });
    }

    let start = u64::from(chunk_index) * record.chunk_size;
    let end = (start + record.chunk_size - 1).min(record.meta.size_bytes - 1);
    let expected_len = (end - start + 1) as usize;
    let url = format!(
        "{}/drive/v3/files/{}?alt=media",
        base_url.trim_end_matches('/'),
        urlencoding_encode(&record.meta.file_id)
    );

    let bytes = fetch_range_with_retry(client, &url, access_token, start, end, &record.meta).await?;
    if bytes.len() != expected_len {
        return Err(AeError::new(
            "bad_length",
            format!("range body length {} != expected {}", bytes.len(), expected_len),
        ));
    }

    let slot = {
        let map = registry
            .lock()
            .map_err(|_| AeError::new("lock", "source registry lock poisoned"))?;
        map.get(&record.meta.file_id)
            .cloned()
            .ok_or_else(|| AeError::new("invalid_source", "source record disappeared"))?
    };
    let mut guard = slot
        .lock()
        .map_err(|_| AeError::new("lock", "source record lock poisoned"))?;
    {
        let mut file = OpenOptions::new()
            .write(true)
            .open(&guard.path)
            .map_err(|e| AeError::new("io", format!("open source for write: {e}")))?;
        file.seek(SeekFrom::Start(start))
            .map_err(|e| AeError::new("io", format!("seek source for write: {e}")))?;
        file.write_all(&bytes)
            .map_err(|e| AeError::new("io", format!("write source chunk: {e}")))?;
        file.flush()
            .map_err(|e| AeError::new("io", format!("flush source chunk: {e}")))?;
    }
    let mut done = guard.done.clone();
    if let Err(pos) = done.binary_search(&chunk_index) {
        done.insert(pos, chunk_index);
    }
    write_bitmap(
        &guard.path,
        &ChunkBitmap {
            version: 1,
            chunk_size: guard.chunk_size,
            chunk_count: guard.chunk_count,
            size_bytes: guard.meta.size_bytes,
            md5: guard.meta.md5.clone(),
            done: done.clone(),
        },
    )?;
    guard.done = done;
    let complete = guard.done.len() as u32 == guard.chunk_count;
    if let Some(dir) = guard.path.parent() {
        cache.touch(meta, dir_size(dir));
    }
    if complete {
        verify_complete_source(&guard)?;
    }
    Ok(ChunkResult {
        chunk_index,
        done_chunks: guard.done.clone(),
        complete,
    })
}

fn urlencoding_encode(raw: &str) -> String {
    // Drive file ids are URL-safe base64-ish; encode anything else defensively.
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn verify_complete_source(record: &SourceRecord) -> Result<(), AeError> {
    let len = fs::metadata(&record.path)
        .map_err(|e| AeError::new("io", format!("stat source file: {e}")))?
        .len();
    if len != record.meta.size_bytes {
        return Err(AeError::new(
            "size_mismatch",
            format!("source size {len} != expected {}", record.meta.size_bytes),
        ));
    }
    if record.meta.md5.trim().is_empty() {
        return Ok(());
    }
    let digest = file_md5(&record.path)?;
    if !digest.eq_ignore_ascii_case(record.meta.md5.trim()) {
        return Err(AeError::new(
            "md5_mismatch",
            "downloaded source md5 does not match Drive metadata",
        ));
    }
    Ok(())
}

pub fn file_md5(path: &Path) -> Result<String, AeError> {
    let mut file = File::open(path).map_err(|e| AeError::new("io", format!("open for md5: {e}")))?;
    let mut hasher = Md5::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| AeError::new("io", format!("read for md5: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

async fn fetch_range_with_retry(
    client: &reqwest::Client,
    url: &str,
    access_token: &str,
    start: u64,
    end: u64,
    meta: &SourceMeta,
) -> Result<Vec<u8>, AeError> {
    let range = format!("bytes={start}-{end}");
    let mut last_error: Option<AeError> = None;
    for attempt in 0..=MAX_RETRIES {
        let result = client
            .get(url)
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {access_token}"))
            .header(reqwest::header::RANGE, &range)
            .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
            .send()
            .await;
        let response = match result {
            Ok(r) => r,
            Err(err) => {
                log::warn!(
                    "[audio_editor] range request failed (chunk={start}-{end}, attempt={attempt}): {}",
                    classify_reqwest_error(&err)
                );
                last_error = Some(AeError::new(
                    "network",
                    format!("range request failed: {}", classify_reqwest_error(&err)),
                ));
                if attempt < MAX_RETRIES {
                    tokio::time::sleep(Duration::from_millis(jitter_ms(0, attempt))).await;
                    continue;
                }
                break;
            }
        };
        let status = response.status();
        if status == reqwest::StatusCode::PARTIAL_CONTENT {
            let content_range = response
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            let parsed = content_range.as_deref().and_then(parse_content_range);
            let expected_ok = matches!(parsed, Some((s, e, total))
                if s == start && e == end && total.is_none_or(|t| t == meta.size_bytes));
            if !expected_ok {
                log::warn!(
                    "[audio_editor] rejecting mismatched Content-Range (chunk={start}-{end})"
                );
                return Err(AeError::new(
                    "bad_content_range",
                    "206 response Content-Range does not match requested range",
                ));
            }
            let body = response.bytes().await.map_err(|err| {
                AeError::new(
                    "network",
                    format!("read range body failed: {}", classify_reqwest_error(&err)),
                )
            })?;
            return Ok(body.to_vec());
        }
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(AeError::new("unauthorized", "Drive access token rejected (401)"));
        }
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS
            || status == reqwest::StatusCode::FORBIDDEN
            || status.is_server_error()
        {
            let body = if status == reqwest::StatusCode::FORBIDDEN {
                response.text().await.unwrap_or_default()
            } else {
                String::new()
            };
            let throttled = status == reqwest::StatusCode::TOO_MANY_REQUESTS
                || (status == reqwest::StatusCode::FORBIDDEN && is_rate_limit_body(&body))
                || status.is_server_error();
            if throttled && attempt < MAX_RETRIES {
                let wait = retry_after_ms(retry_after.as_deref())
                    .unwrap_or_else(|| jitter_ms(0, attempt));
                tokio::time::sleep(Duration::from_millis(wait)).await;
                continue;
            }
            if status == reqwest::StatusCode::FORBIDDEN && !is_rate_limit_body(&body) {
                return Err(AeError::new("forbidden", "Drive denied access (403)"));
            }
            let code = if status == reqwest::StatusCode::TOO_MANY_REQUESTS
                || status == reqwest::StatusCode::FORBIDDEN
            {
                "rate_limited"
            } else {
                "server_error"
            };
            return Err(AeError::new(
                code,
                format!("Drive range request failed with status {}", status.as_u16()),
            ));
        }
        log::warn!(
            "[audio_editor] unexpected range status {} (chunk={start}-{end})",
            status.as_u16()
        );
        return Err(AeError::new(
            "http_error",
            format!("Drive range request returned status {}", status.as_u16()),
        ));
    }
    Err(last_error.unwrap_or_else(|| AeError::new("network", "range request failed")))
}

fn classify_reqwest_error(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "timeout"
    } else if err.is_connect() {
        "connect"
    } else if err.is_decode() {
        "decode"
    } else {
        "transport"
    }
}

/// Reopen an existing source record (validating size/md5 when complete).
pub fn load_source(
    cache: &SourceCache,
    meta: &SourceMeta,
    chunk_size: u64,
) -> Result<SourceRecord, AeError> {
    cache.prepare(meta, chunk_size)
}
