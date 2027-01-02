//! Linear (concurrency = 1) media downloader for HHPanda / SieuTamPhim relay
//! streams. Every request is awaited and fully consumed before the next one is
//! sent; blocks are paced by [`MediaThrottle`]; `.part` files are renamed only
//! after the complete output is verified, and removed on cancel/error.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tokio::io::{AsyncSeekExt, AsyncWriteExt, SeekFrom};

use crate::file_download::DownloadControl;

use super::playlist::{decrypt_aes128_cbc_pkcs7, parse_hls_playlist, segment_iv, HlsKey, HlsPlan};
use super::throttle::MediaThrottle;
use super::types::{DownloadSpeed, MediaDownloadError, MediaDownloadProgress};

/// Bound on the wait for response headers from the local relay.
pub(crate) const HEADER_TIMEOUT: Duration = Duration::from_secs(20);
/// Bound on the gap between two body chunks once headers arrived.
pub(crate) const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) const MAX_PLAYLIST_BYTES: usize = 8 * 1024 * 1024;
/// A single HLS segment is buffered only when AES-128 decryption needs the
/// whole block-aligned body; this caps that buffer.
pub(crate) const MAX_HLS_SEGMENT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_HX_CHUNK_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PARTS: usize = 512;
const KEY_BYTES_MAX: u64 = 64;
const WRITE_BLOCK_BYTES: usize = 64 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);
const PAUSE_POLL: Duration = Duration::from_millis(200);
const RENAME_RETRIES: u32 = 3;
const RENAME_RETRY_DELAY: Duration = Duration::from_millis(100);
/// Maximum session re-resolves allowed for one HLS download before failing
/// with the last error instead of looping.
pub(crate) const MAX_HLS_RECOVERIES: usize = 3;
/// Retries after the initial request when the relay answers HTTP 429.
pub(crate) const MAX_RATE_LIMIT_RETRIES: usize = 3;
const RATE_LIMIT_DEFAULT_BACKOFF: Duration = Duration::from_secs(1);
const MAX_RETRY_AFTER: Duration = Duration::from_secs(300);
const MAX_SUBTITLE_VTT_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DownloadOutcome {
    pub path: PathBuf,
    pub size: u64,
}

/// Hook used by a source whose relay session/token can expire mid-download
/// (Video source 3): decides whether a segment error is recoverable and
/// refreshes the session, returning the new playlist URL.
pub(crate) trait HlsRecovery: Send {
    fn should_retry(&self, error: &MediaDownloadError) -> bool;
    fn recover<'a>(
        &'a mut self,
    ) -> Pin<Box<dyn Future<Output = Result<String, MediaDownloadError>> + Send + 'a>>;
}

/// Per-download state shared by the engine helpers: progress counters, the
/// cancel/pause control, the throttle and the destination base path.
pub(crate) struct DownloadCtx {
    pub download_id: String,
    pub base_path: PathBuf,
    pub control: Arc<DownloadControl>,
    pub throttle: MediaThrottle,
    pub client: reqwest::Client,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub on_progress: Box<dyn FnMut(MediaDownloadProgress) + Send>,
    started: Option<Instant>,
    last_emit: Option<Instant>,
}

impl DownloadCtx {
    pub(crate) fn new(
        download_id: String,
        base_path: PathBuf,
        control: Arc<DownloadControl>,
        throttle: MediaThrottle,
        client: reqwest::Client,
        on_progress: Box<dyn FnMut(MediaDownloadProgress) + Send>,
    ) -> Self {
        Self {
            download_id,
            base_path,
            control,
            throttle,
            client,
            downloaded: 0,
            total: None,
            on_progress,
            started: None,
            last_emit: None,
        }
    }

    fn check_cancel(&self) -> Result<(), MediaDownloadError> {
        if self.control.cancelled.load(Ordering::SeqCst) {
            Err(MediaDownloadError::cancelled())
        } else {
            Ok(())
        }
    }

    fn emit(&mut self, force: bool) {
        let now = Instant::now();
        if !force {
            if let Some(last) = self.last_emit {
                if now.duration_since(last) < PROGRESS_INTERVAL {
                    return;
                }
            }
        }
        let speed = self.started.map(|started| {
            let elapsed = now.duration_since(started).as_secs_f64();
            if elapsed >= 0.05 {
                (self.downloaded as f64 / elapsed) as u64
            } else {
                0
            }
        });
        let percent = self
            .total
            .filter(|total| *total > 0)
            .map(|total| ((self.downloaded.min(total) * 100) / total) as u8);
        let paused = self.control.paused.load(Ordering::SeqCst);
        let event = MediaDownloadProgress::Downloading {
            download_id: self.download_id.clone(),
            downloaded: self.downloaded,
            total: self.total,
            percent,
            speed_bytes_per_sec: speed,
            paused,
        };
        (self.on_progress)(event);
        self.last_emit = Some(now);
    }

    fn emit_verifying(&mut self) {
        let event = MediaDownloadProgress::Verifying {
            download_id: self.download_id.clone(),
            downloaded: self.downloaded,
            total: self.total,
        };
        (self.on_progress)(event);
    }

    async fn wait_if_paused(&mut self) -> Result<(), MediaDownloadError> {
        loop {
            self.check_cancel()?;
            if !self.control.paused.load(Ordering::SeqCst) {
                return Ok(());
            }
            self.emit(true);
            // Bounded poll instead of a bare Notify wait so a missed wakeup
            // can only delay resume/cancel by PAUSE_POLL, never wedge it.
            let _ = tokio::time::timeout(PAUSE_POLL, self.control.notify.notified()).await;
        }
    }

    /// Sleeps `total` in short ticks while honoring cancel and pause: a paused
    /// transfer does not consume the wait, and a cancel stops within one tick.
    async fn sleep_cancelable(&mut self, total: Duration) -> Result<(), MediaDownloadError> {
        let mut remaining = total;
        while !remaining.is_zero() {
            self.wait_if_paused().await?;
            self.check_cancel()?;
            let tick = remaining.min(PAUSE_POLL);
            self.throttle.sleep(tick).await;
            remaining = remaining.saturating_sub(tick);
            self.check_cancel()?;
        }
        self.check_cancel()
    }

    /// Records content and sleeps the pacing rest cancel/pause-aware.
    async fn after_content_paced(
        &mut self,
        content: Option<Duration>,
        bytes: u64,
    ) -> Result<(), MediaDownloadError> {
        let rest = self.throttle.after_content(content, bytes);
        if !rest.is_zero() {
            self.sleep_cancelable(rest).await?;
        }
        Ok(())
    }

    /// Sends one GET (optionally ranged) to the relay with the header/idle
    /// timeouts. Only one request is ever in flight because every caller awaits
    /// the full body first. HTTP 429 is retried with the server's Retry-After
    /// (bounded) while reducing the pacing speed for later windows.
    async fn get_response(
        &mut self,
        url: &str,
        range: Option<(u64, u64)>,
    ) -> Result<reqwest::Response, MediaDownloadError> {
        let mut rate_limit_retries = 0usize;
        loop {
            self.wait_if_paused().await?;
            self.check_cancel()?;
            let mut request = self.client.get(url);
            if let Some((start, end)) = range {
                request = request.header(reqwest::header::RANGE, format!("bytes={start}-{end}"));
            }
            let response = match tokio::time::timeout(HEADER_TIMEOUT, request.send()).await {
                Err(_) => {
                    log_media_error("idle_timeout", None, self.throttle.speed());
                    return Err(MediaDownloadError::new(
                        "idle_timeout",
                        "the media server did not respond in time",
                    ));
                }
                Ok(Err(error)) => {
                    if error.is_timeout() {
                        log_media_error("idle_timeout", None, self.throttle.speed());
                        return Err(MediaDownloadError::new(
                            "idle_timeout",
                            "the media request timed out",
                        ));
                    }
                    log_media_error("network", None, self.throttle.speed());
                    return Err(MediaDownloadError::new(
                        "network",
                        crate::log_redaction::redact_text(&format!(
                            "media request failed: {}",
                            error.without_url()
                        )),
                    ));
                }
                Ok(Ok(response)) => response,
            };
            let status = response.status();
            if status.is_success() {
                return Ok(response);
            }
            let code = status.as_u16();
            if code == 429 && rate_limit_retries < MAX_RATE_LIMIT_RETRIES {
                rate_limit_retries += 1;
                let wait = parse_retry_after(response.headers()).unwrap_or_else(|| {
                    RATE_LIMIT_DEFAULT_BACKOFF
                        .saturating_mul(1u32 << (rate_limit_retries - 1) as u32)
                });
                let wait = wait.min(MAX_RETRY_AFTER);
                self.throttle.reduce_pace();
                log::warn!(
                    "[media_download] rate limited code=429 speed={} retry={}/{} wait_ms={}",
                    self.throttle.speed().as_str(),
                    rate_limit_retries,
                    MAX_RATE_LIMIT_RETRIES,
                    wait.as_millis()
                );
                self.sleep_cancelable(wait).await?;
                continue;
            }
            log_media_error(
                if code == 404 || code == 410 {
                    "media_unavailable"
                } else {
                    "http_status"
                },
                Some(code),
                self.throttle.speed(),
            );
            if code == 404 || code == 410 {
                return Err(MediaDownloadError::with_http_status(
                    "media_unavailable",
                    format!("media relay reported HTTP {code}"),
                    code,
                ));
            }
            return Err(MediaDownloadError::with_http_status(
                "http_status",
                format!("media relay returned HTTP {code}"),
                code,
            ));
        }
    }

    async fn pump_response_into_file(
        &mut self,
        mut response: reqwest::Response,
        file: &mut tokio::fs::File,
        expected_len: Option<u64>,
    ) -> Result<u64, MediaDownloadError> {
        let block_bytes = WRITE_BLOCK_BYTES.max(1);
        let mut written = 0u64;
        loop {
            self.wait_if_paused().await?;
            self.check_cancel()?;
            let next = tokio::time::timeout(IDLE_TIMEOUT, response.chunk())
                .await
                .map_err(|_| MediaDownloadError::new("idle_timeout", "the media stream stalled"))?
                .map_err(|error| {
                    MediaDownloadError::new(
                        "network",
                        crate::log_redaction::redact_text(&format!(
                            "media stream failed: {}",
                            error.without_url()
                        )),
                    )
                })?;
            let Some(bytes) = next else { break };
            for block in bytes.chunks(block_bytes) {
                self.wait_if_paused().await?;
                self.check_cancel()?;
                file.write_all(block).await.map_err(|error| {
                    MediaDownloadError::io(format!("write media file: {error}"))
                })?;
                written += block.len() as u64;
                self.downloaded += block.len() as u64;
                self.check_cancel()?;
                self.emit(false);
            }
        }
        if let Some(expected) = expected_len {
            if written != expected {
                return Err(MediaDownloadError::new(
                    "size_mismatch",
                    format!("expected {expected} bytes but received {written}"),
                ));
            }
        }
        Ok(written)
    }

    async fn write_plain_blocks(
        &mut self,
        file: &mut tokio::fs::File,
        data: &[u8],
    ) -> Result<(), MediaDownloadError> {
        let block_bytes = WRITE_BLOCK_BYTES.max(1);
        for block in data.chunks(block_bytes) {
            self.wait_if_paused().await?;
            self.check_cancel()?;
            file.write_all(block)
                .await
                .map_err(|error| MediaDownloadError::io(format!("write media file: {error}")))?;
            self.downloaded += block.len() as u64;
            self.check_cancel()?;
            self.emit(false);
        }
        Ok(())
    }
}

pub(crate) fn media_http_client() -> Result<reqwest::Client, MediaDownloadError> {
    reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent("drplay-media-download/1.0")
        .build()
        .map_err(|error| {
            MediaDownloadError::media_unavailable(crate::log_redaction::redact_text(&format!(
                "http client: {error}"
            )))
        })
}

/// Structured media error log: code + speed level only, never URLs/tokens.
fn log_media_error(code: &str, status: Option<u16>, speed: DownloadSpeed) {
    match status {
        Some(status) => log::warn!(
            "[media_download] media error code={} status={} speed={}",
            code,
            status,
            speed.as_str()
        ),
        None => log::warn!(
            "[media_download] media error code={} speed={}",
            code,
            speed.as_str()
        ),
    }
}

fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let value = headers
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?;
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0);
    parse_retry_after_value(value, now_secs)
}

/// Parses `Retry-After` as delta-seconds or an IMF-fixdate HTTP-date
/// (`Sun, 06 Nov 1994 08:49:37 GMT`). Past dates clamp to zero.
pub(crate) fn parse_retry_after_value(value: &str, now_secs: i64) -> Option<Duration> {
    let trimmed = value.trim();
    if let Ok(seconds) = trimmed.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let (_, rest) = trimmed.split_once(',')?;
    let mut parts = rest.split_whitespace();
    let day: u32 = parts.next()?.parse().ok()?;
    let month = match parts.next()? {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year: i64 = parts.next()?.parse().ok()?;
    let time = parts.next()?;
    if parts.next()? != "GMT" || parts.next().is_some() {
        return None;
    }
    let mut clock = time.split(':');
    let hour: u32 = clock.next()?.parse().ok()?;
    let minute: u32 = clock.next()?.parse().ok()?;
    let second: u32 = clock.next()?.parse().ok()?;
    if clock.next().is_some()
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let epoch_secs = days_from_civil(year, month, day) * 86_400
        + i64::from(hour) * 3_600
        + i64::from(minute) * 60
        + i64::from(second);
    Some(Duration::from_secs(
        epoch_secs.saturating_sub(now_secs).max(0) as u64,
    ))
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = i64::from((month + 9) % 12);
    let day_of_year = (153 * month_prime + 2) / 5 + i64::from(day) - 1;
    let day_of_era =
        year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod retry_after_tests {
    use super::*;

    #[test]
    fn parses_delta_seconds_and_http_date_retry_after() {
        assert_eq!(parse_retry_after_value("3", 0), Some(Duration::from_secs(3)));
        assert_eq!(
            parse_retry_after_value("Sun, 06 Nov 1994 08:49:37 GMT", 784_111_770),
            Some(Duration::from_secs(7))
        );
        assert_eq!(
            parse_retry_after_value("Sun, 06 Nov 1994 08:49:37 GMT", 784_111_800),
            Some(Duration::ZERO),
            "past HTTP-date clamps to zero"
        );
        for invalid in [
            "",
            "banana",
            "Mon, 99 Nov 1994 08:49:37 GMT",
            "Sun, 06 Nop 1994 08:49:37 GMT",
            "Sun, 06 Nov 1994 25:49:37 GMT",
            "Sun, 06 Nov 1994 08:49:37 UTC",
        ] {
            assert_eq!(
                parse_retry_after_value(invalid, 0),
                None,
                "invalid Retry-After: {invalid}"
            );
        }
    }
}

async fn read_response_limited(
    mut response: reqwest::Response,
    limit: u64,
    what: &str,
) -> Result<Vec<u8>, MediaDownloadError> {
    let mut out = Vec::new();
    loop {
        let next = tokio::time::timeout(IDLE_TIMEOUT, response.chunk())
            .await
            .map_err(|_| MediaDownloadError::new("idle_timeout", format!("{what} stalled")))?
            .map_err(|error| {
                MediaDownloadError::new(
                    "network",
                    crate::log_redaction::redact_text(&format!(
                        "{what} read failed: {}",
                        error.without_url()
                    )),
                )
            })?;
        match next {
            None => break,
            Some(bytes) => {
                if (out.len() as u64).saturating_add(bytes.len() as u64) > limit {
                    return Err(MediaDownloadError::unsupported(format!(
                        "{what} is larger than the supported limit"
                    )));
                }
                out.extend_from_slice(&bytes);
            }
        }
    }
    Ok(out)
}

fn part_path(final_path: &Path) -> PathBuf {
    let mut raw = final_path.as_os_str().to_os_string();
    raw.push(".part");
    PathBuf::from(raw)
}

fn ensure_not_exists(path: &Path) -> Result<(), MediaDownloadError> {
    if path.exists() {
        Err(MediaDownloadError::already_exists())
    } else {
        Ok(())
    }
}

async fn remove_file_quietly(path: &Path) {
    if let Err(error) = tokio::fs::remove_file(path).await {
        if error.kind() != std::io::ErrorKind::NotFound {
            log::warn!("[media_download] could not remove temp file: {error}");
        }
    }
}

async fn cleanup_files(paths: &[PathBuf]) {
    for path in paths {
        remove_file_quietly(path).await;
    }
}

async fn publish_rename(from: &Path, to: &Path) -> Result<(), MediaDownloadError> {
    if to.exists() {
        return Err(MediaDownloadError::already_exists());
    }
    let mut last_error = String::new();
    for attempt in 0..RENAME_RETRIES {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) => {
                if to.exists() {
                    return Err(MediaDownloadError::already_exists());
                }
                last_error = error.to_string();
                if attempt + 1 < RENAME_RETRIES {
                    tokio::time::sleep(RENAME_RETRY_DELAY).await;
                }
            }
        }
    }
    Err(MediaDownloadError::new(
        "publish_failed",
        format!("rename media file: {last_error}"),
    ))
}

/// STP `hx`: sequential anonymous byte-range requests against the relay's
/// virtual `video.mp4`. Verifies the total against `size`, then renames.
pub(crate) async fn download_hx(
    ctx: &mut DownloadCtx,
    relay_url: &str,
    size: u64,
    chunk_size: Option<u64>,
) -> Result<DownloadOutcome, MediaDownloadError> {
    if size == 0 {
        return Err(MediaDownloadError::media_unavailable(
            "the resolved video has no size",
        ));
    }
    let final_path = ctx.base_path.with_extension("mp4");
    ensure_not_exists(&final_path)?;
    let temp_path = part_path(&final_path);
    remove_file_quietly(&temp_path).await;
    ctx.total = Some(size);
    ctx.downloaded = 0;
    ctx.started = Some(Instant::now());
    let chunk = chunk_size
        .unwrap_or(MAX_HX_CHUNK_BYTES)
        .clamp(1, MAX_HX_CHUNK_BYTES);

    let result = async {
        let mut file = tokio::fs::File::create(&temp_path)
            .await
            .map_err(|error| MediaDownloadError::io(format!("create part file: {error}")))?;
        let mut offset = 0u64;
        while offset < size {
            ctx.wait_if_paused().await?;
            ctx.check_cancel()?;
            let end = (offset + chunk - 1).min(size - 1);
            let expected = end - offset + 1;
            let response = ctx.get_response(relay_url, Some((offset, end))).await?;
            let status = response.status();
            let full_single = offset == 0 && end == size - 1 && status == reqwest::StatusCode::OK;
            if status != reqwest::StatusCode::PARTIAL_CONTENT && !full_single {
                let code = status.as_u16();
                return Err(MediaDownloadError::with_http_status(
                    "http_status",
                    format!("media relay answered HTTP {code}"),
                    code,
                ));
            }
            let written = ctx
                .pump_response_into_file(response, &mut file, Some(expected))
                .await?;
            if written != expected {
                return Err(MediaDownloadError::new(
                    "size_mismatch",
                    format!("expected {expected} bytes in range but received {written}"),
                ));
            }
            ctx.after_content_paced(None, written).await?;
            offset += expected;
        }
        file.flush()
            .await
            .map_err(|error| MediaDownloadError::io(format!("flush media file: {error}")))?;
        Ok(())
    }
    .await;

    if let Err(error) = result {
        remove_file_quietly(&temp_path).await;
        return Err(error);
    }
    if ctx.downloaded != size {
        remove_file_quietly(&temp_path).await;
        return Err(MediaDownloadError::new(
            "size_mismatch",
            format!("expected {size} bytes but received {}", ctx.downloaded),
        ));
    }
    ctx.emit(true);
    ctx.emit_verifying();
    if let Err(error) = publish_rename(&temp_path, &final_path).await {
        remove_file_quietly(&temp_path).await;
        return Err(error);
    }
    Ok(DownloadOutcome {
        path: final_path,
        size: ctx.downloaded,
    })
}

async fn fetch_hls_plan(
    ctx: &mut DownloadCtx,
    playlist_url: &str,
) -> Result<HlsPlan, MediaDownloadError> {
    let response = ctx.get_response(playlist_url, None).await?;
    let bytes =
        read_response_limited(response, MAX_PLAYLIST_BYTES as u64, "media playlist").await?;
    let text = String::from_utf8(bytes)
        .map_err(|_| MediaDownloadError::unsupported("media playlist is not UTF-8"))?;
    parse_hls_playlist(&text, playlist_url)
}

async fn fetch_hls_key(
    ctx: &mut DownloadCtx,
    plan: &HlsPlan,
) -> Result<Option<(HlsKey, Vec<u8>)>, MediaDownloadError> {
    let Some(key) = &plan.key else {
        return Ok(None);
    };
    ctx.wait_if_paused().await?;
    let response = ctx.get_response(&key.uri, None).await?;
    let key_bytes = read_response_limited(response, KEY_BYTES_MAX, "media key").await?;
    if key_bytes.len() != 16 {
        return Err(MediaDownloadError::unsupported(
            "AES-128 key must be 16 bytes",
        ));
    }
    Ok(Some((key.clone(), key_bytes)))
}

/// Rewinds the part file and byte counter after a failed segment so a retry
/// never duplicates partial bytes.
async fn rollback_segment(
    file: &mut tokio::fs::File,
    ctx: &mut DownloadCtx,
    bytes_before_segment: u64,
) -> Result<(), MediaDownloadError> {
    file.set_len(bytes_before_segment)
        .await
        .map_err(|error| MediaDownloadError::io(format!("rewind part file: {error}")))?;
    file.seek(SeekFrom::Start(bytes_before_segment))
        .await
        .map_err(|error| MediaDownloadError::io(format!("rewind part file: {error}")))?;
    ctx.downloaded = bytes_before_segment;
    Ok(())
}

fn validate_refreshed_plan(
    original: &HlsPlan,
    refreshed: &HlsPlan,
    resume_index: usize,
) -> Result<(), MediaDownloadError> {
    if original.is_fmp4() != refreshed.is_fmp4() || original.key.is_some() != refreshed.key.is_some()
    {
        return Err(MediaDownloadError::media_unavailable(
            "media playlist structure changed after session refresh",
        ));
    }
    if original.media_sequence != refreshed.media_sequence {
        return Err(MediaDownloadError::media_unavailable(
            "media playlist sequence changed after session refresh",
        ));
    }
    if original.segments.len() != refreshed.segments.len()
        || refreshed.segments.len() <= resume_index
    {
        return Err(MediaDownloadError::media_unavailable(
            "media playlist segment count changed after session refresh",
        ));
    }
    Ok(())
}

/// HLS (HHPanda `mse`/`native`, STP `kp`): parses the rewritten playlist,
/// fetches map/key/segments one by one, writes `base.ts` (MPEG-TS) or
/// `base.mp4` (fMP4 with `#EXT-X-MAP`), decrypting AES-128 segments.
pub(crate) async fn download_hls(
    ctx: &mut DownloadCtx,
    playlist_url: &str,
) -> Result<DownloadOutcome, MediaDownloadError> {
    download_hls_with_recovery(ctx, playlist_url, None).await
}

/// Same linear HLS downloader with an optional bounded session-recovery hook:
/// on a retryable segment failure the current segment is rolled back, the
/// session is refreshed and the loop resumes at the same segment index.
pub(crate) async fn download_hls_with_recovery(
    ctx: &mut DownloadCtx,
    playlist_url: &str,
    mut recovery: Option<&mut dyn HlsRecovery>,
) -> Result<DownloadOutcome, MediaDownloadError> {
    let mut plan = fetch_hls_plan(ctx, playlist_url).await?;
    let extension = if plan.is_fmp4() { "mp4" } else { "ts" };
    let final_path = ctx.base_path.with_extension(extension);
    ensure_not_exists(&final_path)?;
    let temp_path = part_path(&final_path);
    remove_file_quietly(&temp_path).await;
    ctx.total = None;
    ctx.downloaded = 0;
    ctx.started = Some(Instant::now());
    let mut recoveries_used = 0usize;

    let result = async {
        let mut file = tokio::fs::File::create(&temp_path)
            .await
            .map_err(|error| MediaDownloadError::io(format!("create part file: {error}")))?;
        if let Some(map_url) = &plan.map {
            ctx.wait_if_paused().await?;
            let response = ctx.get_response(map_url, None).await?;
            ctx.pump_response_into_file(response, &mut file, None)
                .await?;
        }
        let mut key_data = fetch_hls_key(ctx, &plan).await?;
        let mut index = 0usize;
        let mut forbidden_recovered = false;
        while index < plan.segments.len() {
            ctx.wait_if_paused().await?;
            ctx.check_cancel()?;
            let bytes_before_segment = ctx.downloaded;
            let segment_url = plan.segments[index].clone();
            let segment_result: Result<(), MediaDownloadError> = async {
                let response = ctx.get_response(&segment_url, None).await?;
                match &key_data {
                    Some((key, key_bytes)) => {
                        let encrypted =
                            read_response_limited(response, MAX_HLS_SEGMENT_BYTES, "media segment")
                                .await?;
                        let iv = segment_iv(key, plan.media_sequence, index);
                        let plain = decrypt_aes128_cbc_pkcs7(key_bytes, &iv, &encrypted)?;
                        ctx.write_plain_blocks(&mut file, &plain).await?;
                    }
                    None => {
                        ctx.pump_response_into_file(response, &mut file, None)
                            .await?;
                    }
                }
                Ok(())
            }
            .await;
            match segment_result {
                Ok(()) => {
                    let segment_bytes = ctx.downloaded.saturating_sub(bytes_before_segment);
                    let content = plan
                        .segment_durations_secs
                        .get(index)
                        .copied()
                        .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
                        .map(Duration::from_secs_f64);
                    ctx.after_content_paced(content, segment_bytes).await?;
                    index += 1;
                }
                Err(error) => {
                    rollback_segment(&mut file, ctx, bytes_before_segment).await?;
                    log_media_error(error.code, error.status, ctx.throttle.speed());
                    let retryable = recovery
                        .as_deref()
                        .map(|hook| hook.should_retry(&error))
                        .unwrap_or(false);
                    if !retryable {
                        return Err(error);
                    }
                    let is_forbidden = error.status == Some(403);
                    if is_forbidden && forbidden_recovered {
                        log::warn!(
                            "[media_download] forbidden after resolve retry code=403 speed={} stopping",
                            ctx.throttle.speed().as_str()
                        );
                        return Err(error);
                    }
                    if recoveries_used >= MAX_HLS_RECOVERIES {
                        return Err(error);
                    }
                    if is_forbidden {
                        forbidden_recovered = true;
                    }
                    recoveries_used += 1;
                    ctx.wait_if_paused().await?;
                    ctx.check_cancel()?;
                    let Some(hook) = recovery.as_deref_mut() else {
                        return Err(error);
                    };
                    log::warn!(
                        "[media_download] refreshing media session after {} (attempt {}/{})",
                        error.code,
                        recoveries_used,
                        MAX_HLS_RECOVERIES
                    );
                    let refreshed_url = hook.recover().await?;
                    let refreshed_plan = fetch_hls_plan(ctx, &refreshed_url).await?;
                    validate_refreshed_plan(&plan, &refreshed_plan, index)?;
                    key_data = fetch_hls_key(ctx, &refreshed_plan).await?;
                    plan = refreshed_plan;
                }
            }
        }
        file.flush()
            .await
            .map_err(|error| MediaDownloadError::io(format!("flush media file: {error}")))?;
        Ok(())
    }
    .await;

    if let Err(error) = result {
        remove_file_quietly(&temp_path).await;
        return Err(error);
    }
    if ctx.downloaded == 0 {
        remove_file_quietly(&temp_path).await;
        return Err(MediaDownloadError::media_unavailable(
            "the media stream produced no bytes",
        ));
    }
    ctx.emit(true);
    ctx.emit_verifying();
    if let Err(error) = publish_rename(&temp_path, &final_path).await {
        remove_file_quietly(&temp_path).await;
        return Err(error);
    }
    Ok(DownloadOutcome {
        path: final_path,
        size: ctx.downloaded,
    })
}

/// Optional VM subtitle sidecar: fetches the relay's VTT and writes it beside
/// the finished video with the same base name (`<video>.vtt`). A missing/empty
/// subtitle is `Ok(None)`; real transport/IO failures are returned for the
/// caller to log without discarding the already-published video.
pub(crate) async fn download_subtitle_vtt(
    ctx: &mut DownloadCtx,
    subtitle_url: &str,
    video_path: &Path,
) -> Result<Option<PathBuf>, MediaDownloadError> {
    let response = match ctx.get_response(subtitle_url, None).await {
        Ok(response) => response,
        Err(error) if error.code == "media_unavailable" => {
            log::debug!("[media_download] subtitle not available ({})", error.code);
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    let bytes = read_response_limited(response, MAX_SUBTITLE_VTT_BYTES, "subtitle").await?;
    let trimmed = String::from_utf8_lossy(&bytes).trim().to_string();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("WEBVTT") {
        log::debug!("[media_download] subtitle is empty; skipping");
        return Ok(None);
    }
    let final_path = video_path.with_extension("vtt");
    ensure_not_exists(&final_path)?;
    let temp_path = part_path(&final_path);
    remove_file_quietly(&temp_path).await;
    let write_result = async {
        let mut file = tokio::fs::File::create(&temp_path)
            .await
            .map_err(|error| MediaDownloadError::io(format!("create subtitle part file: {error}")))?;
        file.write_all(&bytes)
            .await
            .map_err(|error| MediaDownloadError::io(format!("write subtitle file: {error}")))?;
        file.flush()
            .await
            .map_err(|error| MediaDownloadError::io(format!("flush subtitle file: {error}")))?;
        Ok(())
    }
    .await;
    if let Err(error) = write_result {
        remove_file_quietly(&temp_path).await;
        return Err(error);
    }
    if let Err(error) = publish_rename(&temp_path, &final_path).await {
        remove_file_quietly(&temp_path).await;
        return Err(error);
    }
    Ok(Some(final_path))
}

/// HHPanda `parts`: each TikTok MP4 part is saved as its own
/// `base.partNN.mp4`; any failure or cancel removes every file this download
/// created so no half-set stays on disk.
pub(crate) async fn download_parts(
    ctx: &mut DownloadCtx,
    entry_url: &str,
    part_count: usize,
) -> Result<DownloadOutcome, MediaDownloadError> {
    if part_count == 0 {
        return Err(MediaDownloadError::media_unavailable(
            "the episode has no video parts",
        ));
    }
    if part_count > MAX_PARTS {
        return Err(MediaDownloadError::unsupported("too many video parts"));
    }
    let base_url = entry_url
        .strip_suffix("entry.m3u8")
        .ok_or_else(|| MediaDownloadError::unsupported("unexpected parts relay URL"))?;
    let base_name = ctx
        .base_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| MediaDownloadError::new("invalid_path", "destination has no file name"))?
        .to_string();
    let parent = ctx
        .base_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let mut finals = Vec::with_capacity(part_count);
    for index in 0..part_count {
        let name = format!("{base_name}.part{:02}.mp4", index + 1);
        let path = parent.join(name);
        ensure_not_exists(&path)?;
        finals.push(path);
    }
    ctx.total = None;
    ctx.downloaded = 0;
    ctx.started = Some(Instant::now());
    let mut created: Vec<PathBuf> = Vec::new();
    for (index, final_path) in finals.iter().enumerate() {
        let temp_path = part_path(final_path);
        remove_file_quietly(&temp_path).await;
        let part_url = format!("{base_url}part/{index}");
        let result = async {
            let mut file = tokio::fs::File::create(&temp_path)
                .await
                .map_err(|error| MediaDownloadError::io(format!("create part file: {error}")))?;
            let response = ctx.get_response(&part_url, None).await?;
            let written = ctx
                .pump_response_into_file(response, &mut file, None)
                .await?;
            if written == 0 {
                return Err(MediaDownloadError::media_unavailable(
                    "a video part was empty",
                ));
            }
            file.flush()
                .await
                .map_err(|error| MediaDownloadError::io(format!("flush part file: {error}")))?;
            ctx.after_content_paced(None, written).await?;
            Ok(())
        }
        .await;
        if let Err(error) = result {
            remove_file_quietly(&temp_path).await;
            cleanup_files(&created).await;
            return Err(error);
        }
        if let Err(error) = publish_rename(&temp_path, final_path).await {
            remove_file_quietly(&temp_path).await;
            cleanup_files(&created).await;
            return Err(error);
        }
        created.push(final_path.clone());
    }
    let first = created
        .first()
        .cloned()
        .ok_or_else(|| MediaDownloadError::media_unavailable("no parts were saved"))?;
    ctx.emit(true);
    Ok(DownloadOutcome {
        path: first,
        size: ctx.downloaded,
    })
}
