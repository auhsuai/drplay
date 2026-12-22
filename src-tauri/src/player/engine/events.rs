use std::ffi::{c_int, CStr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::super::events;
use super::super::ffi::{self, MpvEvent, MpvNode};
use super::super::pacing::{self, PacingPlan};
use super::super::stats::{self, PropertyMap, StatsPoller};
use super::lifecycle::log_effective_pacing;
use super::{Engine, EngineError, SendHandle, WireState, EVENT_WAIT_TIMEOUT_SECS};
use crate::mpv::IpcMessage;

/// Pacing poller state owned by the engine event thread. The event loop
/// already wakes at least once per second, so it doubles as the low-frequency
/// refresh detector without a second thread or render-thread work.
pub(super) struct PacingLoop {
    pub(super) engine: Weak<Engine>,
    pub(super) last_hwnd: Option<usize>,
    pub(super) last_detected_fps: Option<f64>,
    pub(super) last_probe_error: Option<String>,
    pub(super) next_poll: Instant,
}

/// Periodic dropped-frame/decode-stats poller owned by the engine event
/// thread (same pattern as `PacingLoop`: no second thread, no render work).
pub(super) struct StatsLoop {
    pub(super) engine: Weak<Engine>,
    pub(super) poller: StatsPoller,
}

/// The engine's single event consumer. Owns `mpv_wait_event` for the whole
/// handle lifetime (client.h: only one thread may call it per handle), maps
/// every event to the frozen wire shapes and stops on the flag or on a core
/// shutdown.
pub(super) fn event_loop(
    api: Arc<ffi::Api>,
    handle: SendHandle,
    core: Arc<WireState>,
    stop: Arc<AtomicBool>,
    mut pacing: Option<PacingLoop>,
    mut stats: StatsLoop,
) {
    let mut log_filter = LogFilter::default();
    loop {
        if stop.load(Ordering::SeqCst) {
            emit_decode_summary(log_filter.flush_pending());
            return;
        }
        maybe_poll_pacing(&mut pacing);
        maybe_poll_stats(&mut stats);
        // SAFETY: this thread is the only mpv_wait_event caller on the handle.
        // The returned event is valid until the next wait_event call, so every
        // branch below copies out what it needs before looping.
        let event = unsafe { (api.wait_event)(handle.0, EVENT_WAIT_TIMEOUT_SECS) };
        if event.is_null() {
            // client.h promises this never happens; treat it as engine loss.
            log::error!("[player] mpv_wait_event returned NULL; treating as engine loss");
            core.emit_close_once();
            return;
        }
        let event = unsafe { &*event };
        match event.event_id {
            ffi::MPV_EVENT_NONE => {} // timeout or wakeup: re-check the stop flag
            ffi::MPV_EVENT_SHUTDOWN => {
                // The core quit on its own (e.g. a `quit` command): surface the
                // loss exactly like the sidecar pipe close (silent when the
                // teardown was commanded), and stop accepting commands so the
                // next `mpv_spawn` replaces this engine instead of reusing a
                // dead one (the sidecar's dead-process reap, mirrored).
                emit_decode_summary(log_filter.flush_pending());
                stop.store(true, Ordering::SeqCst);
                core.emit_close_once();
                return;
            }
            ffi::MPV_EVENT_LOG_MESSAGE => dispatch_log(event, &mut log_filter),
            ffi::MPV_EVENT_PROPERTY_CHANGE => dispatch_property(event, &core),
            ffi::MPV_EVENT_START_FILE => {
                emit_decode_summary(log_filter.on_load_boundary(LoadBoundary::StartFile));
                stats.poller.reset_for_load(Instant::now());
            }
            ffi::MPV_EVENT_END_FILE => {
                dispatch_end_file(&api, event, &core);
                emit_decode_summary(log_filter.on_load_boundary(LoadBoundary::EndFile));
                if let Some(line) = stats.poller.final_line_and_reset() {
                    log::info!("[player][stats] {line}");
                }
            }
            ffi::MPV_EVENT_FILE_LOADED => {
                emit_decode_summary(log_filter.on_load_boundary(LoadBoundary::FileLoaded));
                core.emit(named_event_message(event_name(&api, event.event_id)));
            }
            ffi::MPV_EVENT_PLAYBACK_RESTART => {
                // Why: the frontend needs BOTH names — `file-loaded` closes the
                // load window, `playback-restart` is the only proof that mpv's
                // playback chain is up (it fires once the output chain is
                // ready, also after a seek). The legacy IPC forwards the same
                // event names verbatim, so both engines speak one vocabulary.
                core.emit(named_event_message(event_name(&api, event.event_id)));
            }
            _ => {
                // Other events (seek, ...) are not part of the frozen wire
                // contract; the frontend ignores them.
            }
        }
    }
}

/// Best-effort decode/drop counters every `STATS_POLL_INTERVAL` while video
/// playback is active. Missing/unavailable properties render as `n/a`; query
/// failures are logged once at debug per property per media load, never
/// spamming every tick and never failing the event thread.
fn maybe_poll_stats(stats: &mut StatsLoop) {
    let now = Instant::now();
    if !stats.poller.is_due(now) {
        return;
    }
    let Some(engine) = stats.engine.upgrade() else {
        return;
    };
    if !engine.is_alive() {
        return;
    }
    let mut properties = PropertyMap::new();
    for property in [stats::VO_CONFIGURED_PROPERTY, stats::PAUSE_PROPERTY]
        .into_iter()
        .chain(stats::STATS_PROPERTIES.iter().copied())
    {
        match engine.get_property(property) {
            Ok(value) => {
                properties.insert(property, value);
            }
            Err(error) => {
                if stats.poller.should_log_query_failure(property) {
                    log::debug!(
                        "[player][stats] module={} get_property {property} failed: {error}",
                        stats::STATS_MODULE
                    );
                }
            }
        }
    }
    if !stats::should_log_stats_sample(&properties) {
        return;
    }
    let line = stats::format_stats_line(&properties, false);
    stats.poller.record_sample(properties);
    log::info!("[player][stats] {line}");
}

/// Poll the monitor hosting the active presentation target every
/// `PACING_POLL_INTERVAL` and log detected refresh changes at info. Effective
/// sync is always audio-master, so refresh changes never rewrite mpv
/// properties; unchanged refreshes emit no log line.
fn maybe_poll_pacing(pacing: &mut Option<PacingLoop>) {
    let Some(pacing) = pacing.as_mut() else {
        return;
    };
    let now = Instant::now();
    if now < pacing.next_poll {
        return;
    }
    pacing.next_poll = now + pacing::PACING_POLL_INTERVAL;
    let Some(engine) = pacing.engine.upgrade() else {
        return;
    };
    if !engine.is_alive() {
        return;
    }
    let Some(hwnd) = engine.current_target_hwnd() else {
        if pacing.last_hwnd.is_some()
            || pacing.last_detected_fps.is_some()
            || pacing.last_probe_error.is_some()
        {
            log::info!(
                "[player][pacing] module=player::pacing no active surface window handle; effective video-sync=audio display_fps=unavailable"
            );
            log_effective_pacing(&engine, &PacingPlan::for_refresh(None), None);
        }
        pacing.last_hwnd = None;
        pacing.last_detected_fps = None;
        pacing.last_probe_error = None;
        return;
    };
    match pacing::detect_refresh_rate(hwnd) {
        Ok(fps) => {
            let first_for_hwnd = pacing.last_hwnd != Some(hwnd);
            let refresh_changed = match pacing.last_detected_fps {
                Some(previous) => (previous - fps).abs() > pacing::REFRESH_EPSILON_HZ,
                None => true,
            };
            pacing.last_probe_error = None;
            if first_for_hwnd || refresh_changed {
                log_effective_pacing(&engine, &PacingPlan::for_refresh(Some(fps)), Some(fps));
            }
            pacing.last_hwnd = Some(hwnd);
            pacing.last_detected_fps = Some(fps);
        }
        Err(reason) => {
            let error_changed = pacing.last_probe_error.as_deref() != Some(reason.as_str());
            if error_changed {
                log::warn!(
                    "[player][pacing] module=player::pacing hwnd={hwnd} refresh detection failed: {reason}; effective video-sync=audio display_fps=unavailable"
                );
                pacing.last_probe_error = Some(reason);
            } else {
                log::debug!(
                    "[player][pacing] module=player::pacing hwnd={hwnd} refresh detection still failing: {reason}"
                );
            }
            let state_changed = error_changed
                || pacing.last_detected_fps.is_some()
                || pacing.last_hwnd != Some(hwnd);
            if state_changed {
                log_effective_pacing(&engine, &PacingPlan::for_refresh(None), None);
            }
            pacing.last_hwnd = Some(hwnd);
            pacing.last_detected_fps = None;
        }
    }
}

/// FFmpeg demuxer log namespace as reported by mpv's av_log bridge.
const FFMPEG_DEMUXER_PREFIX: &str = "ffmpeg/demuxer";
/// FFmpeg video namespace: hardware-decode init/pixel-format failures land here.
const FFMPEG_VIDEO_PREFIX: &str = "ffmpeg/video";
/// Prefix of the APE demuxer's "attachment stream has no codec" warning.
const APE_ATTACHMENT_WARNING_PREFIX: &str =
    "ape: Could not find codec parameters for stream ";
const APE_ATTACHMENT_WARNING_SUFFIX: &str = "(Attachment: none): unknown codec";

/// Log module tag for the single fallback summary line per media load.
const HWDEC_FALLBACK_SUMMARY_MODULE: &str = "player::decode";
/// Known codec tokens used to label a fallback summary from mpv/FFmpeg text
/// (`av1: ...`, `(av1 10-bit)`); first matching token wins.
const KNOWN_CODEC_TOKENS: &[&str] = &[
    "av1",
    "hevc",
    "h264",
    "vp9",
    "vp8",
    "vc1",
    "mpeg2video",
    "mpeg4",
    "prores",
    "ffv1",
];
/// Hardware-decode failure/fallback lines emitted by mpv's `vd_lavc.c` and
/// FFmpeg's video bridge. These are symptoms of mpv's own automatic fallback
/// (the frame is decoded by software), so repeated per-attempt lines are
/// aggregated into one info summary instead of flooding warn/error.
const HWDEC_FAILURE_PATTERNS: &[&str] = &[
    "Device does not support decoding ",
    "Your platform doesn't support hardware accelerated ",
    "Failed to get pixel format",
    "Error while decoding frame (hardware decoding)",
    "Failed to allocate hw frames",
    "hwaccel initialisation returned error",
    "Attempting next decoding method after failure of ",
    "Falling back to software decoding",
];
/// Bound on the stored first-failure text so the summary line stays readable.
const MAX_HWDEC_REASON_CHARS: usize = 160;

/// Media-load boundary at which hwdec-failure aggregation is summarized and
/// reset. `FileLoaded` flushes pre-load failures while keeping the one-summary
/// guard for the same media load; `StartFile`/`EndFile` begin a new load.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LoadBoundary {
    StartFile,
    FileLoaded,
    EndFile,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HwdecFallbackAggregate {
    codec: Option<String>,
    reason: String,
    suppressed: u64,
}

/// Filters the one benign FFmpeg warning pair DrPlay expects from APE files
/// whose APEv2 binary tag (usually cover art) has a filename FFmpeg cannot map
/// to an image codec: `apetag.c` creates an AVStream with codec_id NONE, so
/// `avformat_find_stream_info()` logs "Could not find codec parameters ...
/// (Attachment: none): unknown codec" plus the generic "Consider increasing
/// analyzeduration/probesize" hint. That attachment never carries packets, so
/// probing longer cannot find a codec and the audio stream is unaffected. Only
/// this exact WARN pair under the ffmpeg/demuxer prefix is dropped; every other
/// demuxer warning or error still reaches the app log.
///
/// Also aggregates repeated hardware-decode failure/fallback lines per media
/// load (e.g. AV1 on Pascal where NVDEC has no AV1 decoder) and produces one
/// info summary line instead of per-attempt warn/error spam.
#[derive(Default)]
pub(super) struct LogFilter {
    ape_attachment_warning_open: bool,
    hwdec: Option<HwdecFallbackAggregate>,
    hwdec_summary_emitted: bool,
}

impl LogFilter {
    pub(super) fn should_suppress(&mut self, log_level: c_int, prefix: &str, text: &str) -> bool {
        if is_hwdec_failure_line(log_level, prefix, text) {
            self.record_hwdec_failure(text);
            return true;
        }
        let is_warn = log_level == ffi::MPV_LOG_LEVEL_WARN;
        let is_demuxer = prefix == FFMPEG_DEMUXER_PREFIX;
        if is_warn
            && is_demuxer
            && text.starts_with(APE_ATTACHMENT_WARNING_PREFIX)
            && text.ends_with(APE_ATTACHMENT_WARNING_SUFFIX)
        {
            self.ape_attachment_warning_open = true;
            return true;
        }
        if is_warn
            && is_demuxer
            && self.ape_attachment_warning_open
            && is_probe_hint(text)
        {
            self.ape_attachment_warning_open = false;
            return true;
        }
        self.ape_attachment_warning_open = false;
        false
    }

    fn record_hwdec_failure(&mut self, text: &str) {
        if self.hwdec_summary_emitted {
            return; // this media load already emitted its one summary
        }
        let aggregate = self.hwdec.get_or_insert_with(|| HwdecFallbackAggregate {
            codec: extract_codec(text),
            reason: normalize_hwdec_reason(text),
            suppressed: 0,
        });
        if aggregate.codec.is_none() {
            aggregate.codec = extract_codec(text);
        }
        aggregate.suppressed += 1;
    }

    /// Advance across a media-load boundary and return the pending summary
    /// line (at most one per media load). The caller logs it at info level.
    pub(super) fn on_load_boundary(&mut self, boundary: LoadBoundary) -> Option<String> {
        let summary = self.take_pending_summary();
        match boundary {
            LoadBoundary::StartFile | LoadBoundary::EndFile => {
                self.hwdec_summary_emitted = false;
            }
            LoadBoundary::FileLoaded => {}
        }
        summary
    }

    /// Flush a still-pending summary when the engine is shutting down.
    pub(super) fn flush_pending(&mut self) -> Option<String> {
        self.take_pending_summary()
    }

    fn take_pending_summary(&mut self) -> Option<String> {
        let aggregate = self.hwdec.take()?;
        if self.hwdec_summary_emitted {
            return None;
        }
        self.hwdec_summary_emitted = true;
        Some(format_hwdec_summary(&aggregate))
    }
}

fn is_hwdec_failure_line(log_level: c_int, prefix: &str, text: &str) -> bool {
    let is_reported_level = log_level == ffi::MPV_LOG_LEVEL_FATAL
        || log_level == ffi::MPV_LOG_LEVEL_ERROR
        || log_level == ffi::MPV_LOG_LEVEL_WARN;
    if !is_reported_level || !is_video_decode_log_prefix(prefix) {
        return false;
    }
    HWDEC_FAILURE_PATTERNS
        .iter()
        .any(|pattern| text.contains(pattern))
}

fn is_video_decode_log_prefix(prefix: &str) -> bool {
    prefix.is_empty()
        || prefix == "ffmpeg"
        || prefix.starts_with(FFMPEG_VIDEO_PREFIX)
        || prefix == "vd"
        || prefix.starts_with("vd/")
        || prefix.starts_with("vd-")
}

fn extract_codec(text: &str) -> Option<String> {
    let lowercase = text.to_ascii_lowercase();
    let mut token = String::new();
    for character in lowercase.chars().chain(std::iter::once(' ')) {
        if character.is_ascii_alphanumeric() {
            token.push(character);
        } else if !token.is_empty() {
            if KNOWN_CODEC_TOKENS.contains(&token.as_str()) {
                return Some(token);
            }
            token.clear();
        }
    }
    None
}

fn normalize_hwdec_reason(text: &str) -> String {
    let cleaned: String = text
        .chars()
        .map(|character| {
            if character == '"' {
                '\''
            } else if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect();
    let normalized = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.chars().count() <= MAX_HWDEC_REASON_CHARS {
        return normalized;
    }
    normalized
        .chars()
        .take(MAX_HWDEC_REASON_CHARS)
        .collect::<String>()
        .trim_end()
        .to_string()
}

fn format_hwdec_summary(aggregate: &HwdecFallbackAggregate) -> String {
    format!(
        "module={HWDEC_FALLBACK_SUMMARY_MODULE} hwdec=\"fallback to software\" codec={} suppressed={} reason=\"{}\"",
        aggregate.codec.as_deref().unwrap_or("unknown"),
        aggregate.suppressed,
        aggregate.reason
    )
}

fn emit_decode_summary(summary: Option<String>) {
    if let Some(summary) = summary {
        log::info!("[player][decode] {summary}");
    }
}

fn is_probe_hint(text: &str) -> bool {
    text.starts_with("Consider increasing ")
        && text.contains("analyzeduration")
        && text.contains("probesize")
}

/// Warn/error log messages reach the app log; everything below warn was
/// filtered by `mpv_request_log_messages` already (belt and braces).
fn dispatch_log(event: &MpvEvent, log_filter: &mut LogFilter) {
    // SAFETY: LOG_MESSAGE events always carry an mpv_event_log_message*
    // (client.h mpv_event.data contract).
    let message = unsafe { &*(event.data as *const ffi::MpvEventLogMessage) };
    if message.text.is_null() {
        return;
    }
    let text = unsafe { CStr::from_ptr(message.text) }.to_string_lossy();
    let prefix = if message.prefix.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(message.prefix) }.to_string_lossy().into_owned()
    };
    let text = text.trim_end();
    if log_filter.should_suppress(message.log_level, &prefix, text) {
        return;
    }
    match message.log_level {
        ffi::MPV_LOG_LEVEL_FATAL | ffi::MPV_LOG_LEVEL_ERROR => {
            log::error!("[mpv] {prefix}: {text}")
        }
        ffi::MPV_LOG_LEVEL_WARN => log::warn!("[mpv] {prefix}: {text}"),
        _ => {}
    }
}

fn dispatch_property(event: &MpvEvent, core: &WireState) {
    // SAFETY: PROPERTY_CHANGE events always carry an mpv_event_property*.
    let property = unsafe { &*(event.data as *const ffi::MpvEventProperty) };
    if property.name.is_null() {
        return; // cannot name the property: nothing the wire could carry
    }
    let name = unsafe { CStr::from_ptr(property.name) }.to_string_lossy().into_owned();
    let data = if property.format == ffi::MPV_FORMAT_NODE && !property.data.is_null() {
        // SAFETY: NODE format means data points to an mpv_node valid until the
        // next wait_event; it is converted (copied) before returning.
        let node = unsafe { &*(property.data as *const MpvNode) };
        match events::node_to_json(node) {
            Ok(value) => value,
            Err(convert_error) => {
                // Never kill the event stream over one bad value; the wire
                // still gets a null, like mpv's own writer would produce.
                log::warn!("[player] property {name} node conversion failed: {convert_error}");
                Value::Null
            }
        }
    } else {
        // MPV_FORMAT_NONE = unavailable; the legacy IPC node omits `data`,
        // which the wire parser turns into null (mpv/ipc/wire.rs:35).
        Value::Null
    };
    core.emit(IpcMessage::PropertyChange { name, data });
}

fn dispatch_end_file(api: &ffi::Api, event: &MpvEvent, core: &WireState) {
    // SAFETY: END_FILE events always carry an mpv_event_end_file*.
    let end_file = unsafe { &*(event.data as *const ffi::MpvEventEndFile) };
    let (reason, error) =
        events::end_file_payload(end_file.reason, end_file.error, |code| mpv_error_message(api, code));
    core.emit(IpcMessage::MpvEvent {
        event: event_name(api, event.event_id),
        reason: Some(reason),
        error,
    });
}

/// The wire message for an mpv event that carries no payload beyond its name
/// (pure — the caller resolves the name from mpv itself, so the string is
/// byte-identical with the legacy IPC's verbatim event name).
pub(super) fn named_event_message(event: String) -> IpcMessage {
    IpcMessage::MpvEvent {
        event,
        reason: None,
        error: None,
    }
}

/// Wire event name from mpv itself (e.g. `end-file`, `file-loaded`), exactly
/// the strings the IPC layer would have emitted.
fn event_name(api: &ffi::Api, event_id: ffi::MpvEventId) -> String {
    // SAFETY: plain extern getter; the returned string is static.
    let pointer = unsafe { (api.event_name)(event_id) };
    if pointer.is_null() {
        return format!("unknown-{event_id}");
    }
    unsafe { CStr::from_ptr(pointer) }.to_string_lossy().into_owned()
}

pub(super) fn mpv_error_message(api: &ffi::Api, code: c_int) -> String {
    // SAFETY: plain extern getter; the returned string is static.
    let pointer = unsafe { (api.error_string)(code) };
    if pointer.is_null() {
        return format!("unknown error {code}");
    }
    unsafe { CStr::from_ptr(pointer) }.to_string_lossy().into_owned()
}

pub(super) fn join_with_timeout(
    thread: JoinHandle<()>,
    timeout: Duration,
    thread_name: &str,
) -> Result<(), EngineError> {
    let deadline = Instant::now() + timeout;
    while !thread.is_finished() {
        if Instant::now() >= deadline {
            return Err(EngineError::EventThread {
                message: format!("{thread_name} did not stop within {timeout:?} after wakeup"),
            });
        }
        thread::sleep(Duration::from_millis(10));
    }
    thread.join().map_err(|_panic| EngineError::EventThread {
        message: format!("{thread_name} panicked during teardown"),
    })
}
