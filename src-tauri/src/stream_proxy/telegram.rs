//! Telegram stream route of the localhost proxy:
//! `GET /stream/{capability}/tg/{peer_id}/{message_id}[?ext=<safe-ext>]`
//! streams bytes slice-by-slice from the B1 sparse cache via
//! [`TelegramStreamSource`], waking on progress notifications rather than
//! polling. Range parsing is single-range only; suffix/multi-range and
//! unsatisfiable ranges answer 416 with `Content-Range: bytes */size`.

use std::io;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use hyper::header::{self, HeaderValue};
use hyper::{Response, StatusCode};

use super::response::{message_response, text_response};
use super::types::{BODY_ERROR_STATUS, ErrorSink, IDLE_ABORT_STATUS, ProxyBody, ProxyContext, TelegramStreamSource};
use crate::telegram::scheduler::{
    FileRefError, TransportError, UploadError, FAR_SEEK_THRESHOLD_BYTES,
};
use crate::telegram::transfer::{parse_transfer_peer_id, TelegramTransferMetadata, TransferError};

const TELEGRAM_EXT_QUERY_PARAM: &str = "ext";
const MAX_EXTENSION_LEN: usize = 10;
pub(super) const FALLBACK_CONTENT_TYPE: &str = "application/octet-stream";
const RANGE_UNIT_PREFIX: &str = "bytes=";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TelegramRange {
    Full,
    Partial { start: u64, end_inclusive: u64 },
}

pub(super) async fn handle_telegram_request(
    context: &Arc<ProxyContext>,
    rest: &str,
    range_header: Option<HeaderValue>,
    query: Option<&str>,
) -> Response<ProxyBody> {
    let Some((peer_raw, message_raw)) = rest.split_once('/') else {
        return message_response(StatusCode::BAD_REQUEST, "invalid telegram path");
    };
    if message_raw.contains('/') {
        return message_response(StatusCode::BAD_REQUEST, "invalid telegram path");
    }
    let Some(peer_id) = parse_telegram_peer_id(peer_raw) else {
        return message_response(StatusCode::BAD_REQUEST, "invalid peer id");
    };
    let Some(message_id) = parse_telegram_message_id(message_raw) else {
        return message_response(StatusCode::BAD_REQUEST, "invalid message id");
    };
    let ext_mime = match parse_telegram_ext(query) {
        Ok(ext_mime) => ext_mime,
        Err(()) => return message_response(StatusCode::BAD_REQUEST, "invalid extension"),
    };
    let Some(source) = context.telegram.as_ref().map(Arc::clone) else {
        return message_response(StatusCode::SERVICE_UNAVAILABLE, "telegram is not configured");
    };

    let metadata = match source.prepare(peer_id, message_id).await {
        Ok(metadata) => metadata,
        Err(error) => return telegram_error_response(context, peer_id, message_id, &error),
    };

    let range_text = match range_header {
        None => None,
        Some(value) => match value.to_str() {
            Ok(text) => Some(text.to_string()),
            Err(_) => return range_not_satisfiable(metadata.size),
        },
    };
    let range = match parse_telegram_range(range_text.as_deref(), metadata.size) {
        Ok(range) => range,
        Err(()) => return range_not_satisfiable(metadata.size),
    };

    let (status, start, end_inclusive, end_exclusive) = match range {
        TelegramRange::Full => {
            let end_exclusive = metadata.size;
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
    let content_type = telegram_content_type(ext_mime, &metadata);

    let should_far_seek = {
        let mut offsets = match context.telegram_offsets.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let previous = offsets.insert((peer_id, message_id), start).unwrap_or(0);
        previous.abs_diff(start) >= FAR_SEEK_THRESHOLD_BYTES
    };
    if should_far_seek {
        if let Err(error) = source.far_seek(peer_id, message_id, start).await {
            return telegram_error_response(context, peer_id, message_id, &error);
        }
    }

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, length.to_string());
    if matches!(range, TelegramRange::Partial { .. }) {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end_inclusive}/{}", metadata.size),
        );
    }
    let body = telegram_body(
        source,
        peer_id,
        message_id,
        start,
        end_exclusive,
        context.body_idle_timeout,
        Arc::clone(&context.sink),
    );
    builder
        .body(body)
        .expect("hyper response builder always accepts this body")
}

/// Frontend track id for a Telegram track (`{peer_id}:{message_id}`), used as
/// the `stream-proxy-error` fileId so it matches the engine's currentTrackId.
/// (The transfer cache's internal `tg:` file key is a different namespace.)
fn telegram_track_id(peer_id: i64, message_id: i32) -> String {
    format!("{peer_id}:{message_id}")
}

pub(super) fn parse_telegram_peer_id(raw: &str) -> Option<i64> {
    if raw.is_empty() || raw.len() > 20 {
        return None;
    }
    let digits = raw.strip_prefix('-').unwrap_or(raw);
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    if raw == "-0" {
        return None;
    }
    let parsed: i64 = raw.parse().ok()?;
    if parsed.to_string() != raw {
        return None;
    }
    parse_transfer_peer_id(raw).filter(|peer| *peer == parsed)
}

fn parse_telegram_message_id(raw: &str) -> Option<i32> {
    if raw.is_empty() || raw.len() > 10 || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let parsed: i32 = raw.parse().ok()?;
    (parsed > 0 && parsed.to_string() == raw).then_some(parsed)
}

pub(super) fn parse_telegram_ext(query: Option<&str>) -> Result<Option<&'static str>, ()> {
    let Some(query) = query else {
        return Ok(None);
    };
    let mut parsed = None;
    for (name, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if name != TELEGRAM_EXT_QUERY_PARAM {
            continue;
        }
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.len() > MAX_EXTENSION_LEN
            || !trimmed.bytes().all(|byte| byte.is_ascii_alphanumeric())
        {
            return Err(());
        }
        let lower = trimmed.to_ascii_lowercase();
        parsed = Some(mime_for_extension(&lower).unwrap_or(FALLBACK_CONTENT_TYPE));
    }
    Ok(parsed)
}

pub(super) fn parse_telegram_range(
    header: Option<&str>,
    size: u64,
) -> Result<TelegramRange, ()> {
    let Some(raw) = header else {
        return Ok(TelegramRange::Full);
    };
    let raw = raw.trim();
    let Some(rest) = raw.strip_prefix(RANGE_UNIT_PREFIX) else {
        return Err(());
    };
    if rest.is_empty() || rest.contains(',') {
        return Err(());
    }
    let (start_text, end_text) = rest.split_once('-').ok_or(())?;
    if start_text.is_empty() || !start_text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(());
    }
    let start: u64 = start_text.parse().map_err(|_| ())?;
    if size == 0 || start >= size {
        return Err(());
    }
    let end_inclusive = if end_text.is_empty() {
        size - 1
    } else {
        if !end_text.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(());
        }
        let end: u64 = end_text.parse().map_err(|_| ())?;
        if end < start {
            return Err(());
        }
        end.min(size - 1)
    };
    Ok(TelegramRange::Partial {
        start,
        end_inclusive,
    })
}

pub(super) fn range_not_satisfiable(size: u64) -> Response<ProxyBody> {
    text_response(
        StatusCode::RANGE_NOT_SATISFIABLE,
        "range not satisfiable",
        &[
            (header::CONTENT_RANGE, format!("bytes */{size}")),
            (header::ACCEPT_RANGES, "bytes".to_string()),
        ],
    )
}

pub(super) fn classify_telegram_error(error: &TransferError) -> (u16, Option<u64>, &'static str) {
    match error {
        TransferError::InvalidPeer | TransferError::InvalidRequest(_) => {
            (400, None, "invalid telegram request")
        }
        TransferError::FileRef(FileRefError::NotFound) => {
            (404, None, "telegram file not found")
        }
        TransferError::FileRef(_) => (502, None, "telegram file reference error"),
        TransferError::Upload(UploadError::FloodWait { seconds })
        | TransferError::Upload(UploadError::PremiumFloodWait { seconds }) => {
            (503, Some(*seconds), "telegram rate limited")
        }
        TransferError::Waiting { retry_after_secs } => {
            (503, *retry_after_secs, "telegram stream not ready")
        }
        TransferError::NotConfigured => (503, None, "telegram is not configured"),
        TransferError::Transport(TransportError::Timeout) => {
            (504, None, "telegram transport timed out")
        }
        TransferError::Transport(_) => (502, None, "telegram transport error"),
        TransferError::Cancelled => (503, None, "telegram request cancelled"),
        _ => (502, None, "telegram transfer failed"),
    }
}

fn telegram_error_response(
    context: &ProxyContext,
    peer_id: i64,
    message_id: i32,
    error: &TransferError,
) -> Response<ProxyBody> {
    let (status, retry_after, message) = classify_telegram_error(error);
    log::warn!(
        "[stream-proxy] telegram {peer_id}:{message_id}: responding {status}: code={}",
        error.code()
    );
    if matches!(status, 502 | 504) {
        (context.sink)(telegram_track_id(peer_id, message_id), status);
    }
    let extra: Vec<(header::HeaderName, String)> = retry_after
        .map(|seconds| vec![(header::RETRY_AFTER, seconds.to_string())])
        .unwrap_or_default();
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    text_response(status, message, &extra)
}

fn telegram_content_type(
    ext_mime: Option<&'static str>,
    metadata: &TelegramTransferMetadata,
) -> &'static str {
    if let Some(mime) = ext_mime {
        return mime;
    }
    if let Some(mime) = mime_from_metadata(&metadata.mime_type) {
        return mime;
    }
    if let Some((_, extension)) = metadata.file_name.rsplit_once('.') {
        let lower = extension.trim().to_ascii_lowercase();
        if let Some(mime) = mime_for_extension(&lower) {
            return mime;
        }
    }
    FALLBACK_CONTENT_TYPE
}

fn mime_for_extension(extension: &str) -> Option<&'static str> {
    match extension {
        "mp3" => Some("audio/mpeg"),
        "m4a" | "m4b" => Some("audio/mp4"),
        "mp4" | "m4v" => Some("video/mp4"),
        "aac" => Some("audio/aac"),
        "flac" => Some("audio/flac"),
        "ogg" | "oga" => Some("audio/ogg"),
        "opus" => Some("audio/opus"),
        "wav" | "wave" => Some("audio/wav"),
        "wma" => Some("audio/x-ms-wma"),
        "aif" | "aiff" => Some("audio/aiff"),
        "ape" => Some("audio/x-ape"),
        "wv" => Some("audio/x-wavpack"),
        "tak" => Some("audio/x-tak"),
        "dsf" => Some("audio/x-dsf"),
        "dff" => Some("audio/x-dff"),
        "webm" => Some("video/webm"),
        "mkv" => Some("video/x-matroska"),
        "mka" => Some("audio/x-matroska"),
        "avi" => Some("video/x-msvideo"),
        "mov" => Some("video/quicktime"),
        "wmv" => Some("video/x-ms-wmv"),
        "flv" => Some("video/x-flv"),
        "mpeg" | "mpg" => Some("video/mpeg"),
        "ogv" => Some("video/ogg"),
        "3gp" => Some("video/3gpp"),
        "vob" => Some("video/dvd"),
        "asf" => Some("video/x-ms-asf"),
        "ts" => Some("video/mp2t"),
        _ => None,
    }
}

fn mime_from_metadata(mime: &str) -> Option<&'static str> {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "audio/mpeg" => Some("audio/mpeg"),
        "audio/mp4" | "audio/x-m4a" => Some("audio/mp4"),
        "audio/aac" => Some("audio/aac"),
        "audio/flac" | "audio/x-flac" => Some("audio/flac"),
        "audio/ogg" => Some("audio/ogg"),
        "audio/opus" => Some("audio/opus"),
        "audio/wav" | "audio/x-wav" => Some("audio/wav"),
        "audio/webm" => Some("audio/webm"),
        "audio/x-ms-wma" => Some("audio/x-ms-wma"),
        "audio/aiff" => Some("audio/aiff"),
        "audio/x-ape" => Some("audio/x-ape"),
        "audio/x-wavpack" => Some("audio/x-wavpack"),
        "audio/x-tak" => Some("audio/x-tak"),
        "audio/x-dsf" => Some("audio/x-dsf"),
        "audio/x-dff" => Some("audio/x-dff"),
        "video/mp4" => Some("video/mp4"),
        "video/webm" => Some("video/webm"),
        "video/x-matroska" => Some("video/x-matroska"),
        "audio/x-matroska" => Some("audio/x-matroska"),
        "video/x-msvideo" => Some("video/x-msvideo"),
        "video/quicktime" => Some("video/quicktime"),
        "video/x-ms-wmv" => Some("video/x-ms-wmv"),
        "video/x-flv" => Some("video/x-flv"),
        "video/mpeg" => Some("video/mpeg"),
        "video/ogg" => Some("video/ogg"),
        "video/3gpp" => Some("video/3gpp"),
        "video/dvd" => Some("video/dvd"),
        "video/x-ms-asf" => Some("video/x-ms-asf"),
        "video/mp2t" => Some("video/mp2t"),
        _ => None,
    }
}

struct BodyCursor {
    source: Arc<dyn TelegramStreamSource>,
    peer_id: i64,
    message_id: i32,
    position: u64,
    end: u64,
    wait_timeout: Duration,
    track_id: String,
    sink: ErrorSink,
}

impl Drop for BodyCursor {
    fn drop(&mut self) {
        if self.position < self.end {
            log::debug!(
                "[stream-proxy] telegram stream {} closed at offset {}/{}",
                self.track_id,
                self.position,
                self.end
            );
        }
    }
}

fn telegram_body(
    source: Arc<dyn TelegramStreamSource>,
    peer_id: i64,
    message_id: i32,
    start: u64,
    end: u64,
    wait_timeout: Duration,
    sink: ErrorSink,
) -> ProxyBody {
    let cursor = BodyCursor {
        source,
        peer_id,
        message_id,
        position: start,
        end,
        wait_timeout,
        track_id: telegram_track_id(peer_id, message_id),
        sink,
    };
    let frames = futures_util::stream::unfold(cursor, |mut cursor| async move {
        if cursor.position >= cursor.end {
            return None;
        }
        let remaining = cursor.end - cursor.position;
        match cursor
            .source
            .next_slice(
                cursor.peer_id,
                cursor.message_id,
                cursor.position,
                cursor.end,
                cursor.wait_timeout,
            )
            .await
        {
            Ok(mut bytes) => {
                if bytes.is_empty() {
                    log::warn!(
                        "[stream-proxy] telegram stream {} returned an empty slice at offset {}",
                        cursor.track_id,
                        cursor.position
                    );
                    cursor.position = cursor.end;
                    (cursor.sink)(cursor.track_id.clone(), BODY_ERROR_STATUS);
                    return Some((
                        Err(io::Error::new(
                            io::ErrorKind::UnexpectedEof,
                            "telegram stream ended before the requested range",
                        )),
                        cursor,
                    ));
                }
                if bytes.len() as u64 > remaining {
                    bytes.truncate(remaining as usize);
                }
                cursor.position += bytes.len() as u64;
                Some((Ok(Frame::data(Bytes::from(bytes))), cursor))
            }
            Err(error) => {
                let (kind, report_status) = if matches!(error, TransferError::Waiting { .. }) {
                    (io::ErrorKind::TimedOut, IDLE_ABORT_STATUS)
                } else {
                    (io::ErrorKind::Other, BODY_ERROR_STATUS)
                };
                log::warn!(
                    "[stream-proxy] telegram stream {} aborted at offset {}: code={}",
                    cursor.track_id,
                    cursor.position,
                    error.code()
                );
                cursor.position = cursor.end;
                (cursor.sink)(cursor.track_id.clone(), report_status);
                Some((
                    Err(io::Error::new(
                        kind,
                        format!("telegram stream error: {}", error.code()),
                    )),
                    cursor,
                ))
            }
        }
    });
    StreamBody::new(frames).boxed_unsync()
}
