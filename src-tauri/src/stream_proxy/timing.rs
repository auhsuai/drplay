//! Per-request timing of the localhost stream proxy: one greppable log line
//! per request telling where the time between "mpv asked" and "the first body
//! byte went out" was spent (token, redirect hops, upstream headers).
//!
//! Nothing measured this before, so a slow first byte could only be guessed
//! at. The record is local to one request handler: no shared state, no extra
//! field on `ProxyContext`, and the body stream only STAMPS the first frame it
//! forwards — it never buffers, splits or delays a chunk.
//!
//! Verbosity: `log::debug!` by default (the app logs at `Warn` unless
//! `DRPLAY_LOG_LEVEL` says otherwise, so this stays silent in normal use). Set
//! `DRPLAY_STREAM_TIMING=1` to promote the line to `log::warn!` and see it in
//! the default log without raising the global level.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Instant,
};

/// Environment flag that promotes timing lines from `debug` to `warn`.
const TIMING_ENV: &str = "DRPLAY_STREAM_TIMING";
/// How many leading characters of a Drive file id the log keeps: enough to
/// match a track in another log line, short enough to never be a full id.
const FILE_ID_PREFIX: usize = 8;
/// Rendering of a millisecond count that was never observed. Never a fake 0.
const UNMEASURED: &str = "n/a";

/// Why one request ended. A healthy request reports `first-byte` (the body is
/// still streaming) or `completed`; every other value names the failure that
/// ended it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum TimingEnd {
    /// Upstream headers landed and the body was never polled.
    Headers,
    /// The first body byte was forwarded to the client.
    FirstByte,
    /// Every body byte went out and the upstream ended cleanly.
    Completed,
    /// The idle deadline tripped and the response was aborted.
    IdleAbort,
    /// The upstream body errored mid-stream (reset/truncation).
    BodyError,
    /// The upstream answered a non-2xx status; its body was mirrored as-is.
    Passthrough,
    /// The request failed before any response was mirrored (502/504/400).
    Error,
}

impl TimingEnd {
    /// Stable `end=<value>` token for the log line.
    fn as_str(self) -> &'static str {
        match self {
            TimingEnd::Headers => "headers",
            TimingEnd::FirstByte => "first-byte",
            TimingEnd::Completed => "completed",
            TimingEnd::IdleAbort => "idle-abort",
            TimingEnd::BodyError => "body-error",
            TimingEnd::Passthrough => "passthrough",
            TimingEnd::Error => "error",
        }
    }
}

/// Everything the log line needs. Shared with the body stream through an `Arc`
/// because the stream outlives the handler that built it.
#[derive(Debug)]
pub(crate) struct TimingRecord {
    file_id: String,
    /// Client `Range` header. Forwarded verbatim upstream and logged verbatim:
    /// it is the client's own byte range, never a credential.
    range: Option<String>,
    /// When the request reached `handle_request`.
    start: Instant,
    /// Redirect hops followed (0 when Drive answered directly).
    hops: usize,
    /// `hdr_ms`: upstream headers in hand.
    headers_ms: Option<u128>,
    /// `first_byte_ms`: first forwarded body byte.
    first_byte_ms: Option<u128>,
}

impl TimingRecord {
    pub(super) fn new(file_id: &str, range: Option<String>) -> Self {
        Self {
            file_id: file_id.to_string(),
            range,
            start: Instant::now(),
            hops: 0,
            headers_ms: None,
            first_byte_ms: None,
        }
    }

    /// Stamp the upstream-headers milestone. Called once, after any 401
    /// refresh retry resolved, so both fetches are inside the measurement.
    pub(super) fn note_headers(&mut self, hops: usize) {
        self.hops = hops;
        self.headers_ms = Some(millis_since(self.start));
    }

    /// Stamp the first forwarded body byte. Idempotent: only the first frame
    /// of the response counts, so a re-poll cannot move the mark.
    pub(super) fn note_first_byte(&mut self) {
        if self.first_byte_ms.is_some() {
            return;
        }
        self.first_byte_ms = Some(millis_since(self.start));
    }

    /// True once the first byte was forwarded — lets the stream wrapper stamp
    /// exactly once without a second atomic.
    pub(super) fn first_byte_seen(&self) -> bool {
        self.first_byte_ms.is_some()
    }

    /// Emit the single summary line for this request.
    pub(super) fn emit(&self, status: u16, end: TimingEnd) {
        let body_ms = millis_since(self.start);
        let fields = format!(
            "file={} range={} hops={} status={} hdr_ms={} first_byte_ms={} end={} body_ms={}",
            short_file_id(&self.file_id),
            self.range.as_deref().unwrap_or("-"),
            self.hops,
            status,
            ms_or_unmeasured(self.headers_ms),
            ms_or_unmeasured(self.first_byte_ms),
            end.as_str(),
            body_ms,
        );
        emit_line(&fields);
    }
}

/// Per-request timing handle handed to the response half.
pub(crate) type SharedTiming = Arc<Mutex<TimingRecord>>;

/// Lock a shared record, tolerating poisoning (a panic in another thread must
/// not cost the timing line or take the requester down).
pub(super) fn lock_record(record: &SharedTiming) -> Option<std::sync::MutexGuard<'_, TimingRecord>> {
    match record.lock() {
        Ok(guard) => Some(guard),
        Err(poisoned) => Some(poisoned.into_inner()),
    }
}

/// `true` when `DRPLAY_STREAM_TIMING` asks for visible timing lines. Any value
/// other than empty/`0` enables it (so `DRPLAY_STREAM_TIMING=0` in a wrapper
/// script keeps the default quiet). Read per call: an operator can flip it
/// without a rebuild, and the `std::env` lookup is cheap next to one HTTP
/// request.
pub(super) fn timing_enabled() -> bool {
    match std::env::var(TIMING_ENV) {
        Ok(raw) => {
            let trimmed = raw.trim();
            !trimmed.is_empty() && trimmed != "0"
        }
        Err(std::env::VarError::NotPresent) => false,
        // A non-Unicode value is still "set by the user": honour the intent
        // rather than silently swallowing it.
        Err(std::env::VarError::NotUnicode(_)) => true,
    }
}

/// One line, `[stream-proxy][timing] key=value ...`, so grep/awk can slice it.
/// Level per call: `warn` when the operator asked for it, `debug` otherwise
/// (the app's default filter is `Warn`, so the default level is silent).
fn emit_line(fields: &str) {
    if timing_enabled() {
        log::warn!("[stream-proxy][timing] {fields}");
    } else {
        log::debug!("[stream-proxy][timing] {fields}");
    }
    #[cfg(test)]
    test_log::record(fields);
}

/// First `FILE_ID_PREFIX` chars of a Drive file id, ASCII-safe (ids are
/// `[A-Za-z0-9_-]+`, validated before this is ever called).
fn short_file_id(file_id: &str) -> &str {
    let end = file_id
        .char_indices()
        .nth(FILE_ID_PREFIX)
        .map(|(index, _)| index)
        .unwrap_or(file_id.len());
    &file_id[..end]
}

fn millis_since(start: Instant) -> u128 {
    start.elapsed().as_millis()
}

fn ms_or_unmeasured(value: Option<u128>) -> String {
    match value {
        Some(ms) => ms.to_string(),
        None => UNMEASURED.to_string(),
    }
}

/// Terminal state of one response's timing line, shared with the stream
/// wrapper so the summary is emitted exactly once even when the client hangs
/// up first.
#[derive(Debug)]
pub(crate) struct TimingSink {
    pub(super) status: u16,
    /// Pre-set terminal reason (a non-2xx pass-through is accounted for before
    /// the body is ever polled); `take()`n by the first emit.
    pub(super) preset_end: Mutex<Option<TimingEnd>>,
    /// Dedupe latch, mirroring the error sink's `notified` flag so a hyper-side
    /// drop after a terminal frame cannot emit twice.
    pub(super) emitted: AtomicBool,
}

impl TimingSink {
    pub(super) fn new(status: u16, preset_end: Option<TimingEnd>) -> Self {
        Self { status, preset_end: Mutex::new(preset_end), emitted: AtomicBool::new(false) }
    }
}

/// Emit the summary line once, preferring a preset terminal reason over the
/// caller's (a later poll cannot re-classify a pass-through response).
pub(super) fn emit_once(sink: &TimingSink, record: &SharedTiming, end: TimingEnd) {
    if sink.emitted.swap(true, Ordering::SeqCst) {
        return;
    }
    let reason = match sink.preset_end.lock() {
        Ok(mut guard) => guard.take().unwrap_or(end),
        // A poisoned latch only costs the override, never the line.
        Err(poisoned) => poisoned.into_inner().take().unwrap_or(end),
    };
    if let Some(record) = lock_record(record) {
        record.emit(sink.status, reason);
    }
}

/// Test-only collector: the harness drives the REAL proxy over TCP, so it
/// cannot reach the per-request record. Recording the finished line here is
/// less invasive than wiring a second sink through `spawn_proxy` (which
/// production callers also use) and keeps the cost compiled out entirely.
/// Tests filter by their own unique file id, since the collector is global.
#[cfg(test)]
pub(crate) mod test_log {
    use std::sync::Mutex;

    static LINES: Mutex<Vec<String>> = Mutex::new(Vec::new());

    pub(crate) fn record(line: &str) {
        if let Ok(mut lines) = LINES.lock() {
            lines.push(line.to_string());
        }
    }

    /// Every timing line emitted so far whose `file=` starts with `prefix`.
    pub(crate) fn lines_for(file_prefix: &str) -> Vec<String> {
        let needle = format!("file={file_prefix}");
        match LINES.lock() {
            Ok(lines) => lines.iter().filter(|line| line.contains(&needle)).cloned().collect(),
            Err(_poisoned) => Vec::new(),
        }
    }

    /// Parse `key=value` fields of one line into a lookup closure-friendly map.
    pub(crate) fn field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
        line.split_whitespace()
            .find_map(|token| token.strip_prefix(&format!("{key}=")))
    }
}
