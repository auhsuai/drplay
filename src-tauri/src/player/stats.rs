//! Decode/drop counters logged at info level for owner verification.
//!
//! `StatsPoller` is the pure state machine (interval gating, sample cache,
//! query-failure dedup); the engine event thread owns the mpv FFI queries and
//! logs exactly one info line per interval with stable `key=value` fields.

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use serde_json::Value;

pub(crate) const STATS_POLL_INTERVAL: Duration = Duration::from_secs(5);
pub(crate) const STATS_MODULE: &str = "player::stats";
pub(crate) const VO_CONFIGURED_PROPERTY: &str = "vo-configured";
pub(crate) const PAUSE_PROPERTY: &str = "pause";
pub(crate) const FRAME_DROP_COUNT_PROPERTY: &str = "frame-drop-count";
pub(crate) const DECODER_FRAME_DROP_COUNT_PROPERTY: &str = "decoder-frame-drop-count";
pub(crate) const MISTIMED_FRAME_COUNT_PROPERTY: &str = "mistimed-frame-count";
pub(crate) const VO_DELAYED_FRAME_COUNT_PROPERTY: &str = "vo-delayed-frame-count";
pub(crate) const DISPLAY_SYNC_ACTIVE_PROPERTY: &str = "display-sync-active";
pub(crate) const ESTIMATED_DISPLAY_FPS_PROPERTY: &str = "estimated-display-fps";
pub(crate) const HWDEC_CURRENT_PROPERTY: &str = "hwdec-current";
pub(crate) const AVSYNC_PROPERTY: &str = "avsync";
pub(crate) const TOTAL_AVSYNC_CHANGE_PROPERTY: &str = "total-avsync-change";
pub(crate) const AUDIO_DELAY_PROPERTY: &str = "audio-delay";
pub(crate) const AUDIO_SPEED_CORRECTION_PROPERTY: &str = "audio-speed-correction";
pub(crate) const VIDEO_SPEED_CORRECTION_PROPERTY: &str = "video-speed-correction";
pub(crate) const VSYNC_RATIO_PROPERTY: &str = "vsync-ratio";

/// Properties reported on every stats info line, in display order.
pub(crate) const STATS_PROPERTIES: &[&str] = &[
    FRAME_DROP_COUNT_PROPERTY,
    DECODER_FRAME_DROP_COUNT_PROPERTY,
    MISTIMED_FRAME_COUNT_PROPERTY,
    VO_DELAYED_FRAME_COUNT_PROPERTY,
    DISPLAY_SYNC_ACTIVE_PROPERTY,
    ESTIMATED_DISPLAY_FPS_PROPERTY,
    HWDEC_CURRENT_PROPERTY,
    AVSYNC_PROPERTY,
    TOTAL_AVSYNC_CHANGE_PROPERTY,
    AUDIO_DELAY_PROPERTY,
    AUDIO_SPEED_CORRECTION_PROPERTY,
    VIDEO_SPEED_CORRECTION_PROPERTY,
    VSYNC_RATIO_PROPERTY,
];

pub(crate) type PropertyMap = BTreeMap<&'static str, Value>;

/// Interval gate + last-sample cache for the engine event thread. Pure state
/// so interval gating, load reset, query-failure dedup and final summary are
/// unit-testable without libmpv.
#[derive(Debug)]
pub(crate) struct StatsPoller {
    next_poll: Instant,
    last_sample: Option<PropertyMap>,
    logged_query_failures: BTreeSet<&'static str>,
}

impl StatsPoller {
    pub(crate) fn new(now: Instant) -> Self {
        Self {
            next_poll: now + STATS_POLL_INTERVAL,
            last_sample: None,
            logged_query_failures: BTreeSet::new(),
        }
    }

    /// Returns true when an interval elapsed and advances the next deadline.
    pub(crate) fn is_due(&mut self, now: Instant) -> bool {
        if now < self.next_poll {
            return false;
        }
        self.next_poll = now + STATS_POLL_INTERVAL;
        true
    }

    pub(crate) fn reset_for_load(&mut self, now: Instant) {
        self.last_sample = None;
        self.logged_query_failures.clear();
        self.next_poll = now + STATS_POLL_INTERVAL;
    }

    /// True exactly once per property per media load so repeated failed
    /// queries do not spam the debug log every tick.
    pub(crate) fn should_log_query_failure(&mut self, property: &'static str) -> bool {
        self.logged_query_failures.insert(property)
    }

    pub(crate) fn record_sample(&mut self, sample: PropertyMap) {
        self.last_sample = Some(sample);
    }

    /// Final info line for the ending load, built from the last periodic
    /// sample; clears the cached sample so it is logged at most once.
    pub(crate) fn final_line_and_reset(&mut self) -> Option<String> {
        self.last_sample
            .take()
            .map(|sample| format_stats_line(&sample, true))
    }
}

/// Only log stats while video output is configured and playback is not
/// paused; audio-only loads and idle engines stay silent.
pub(crate) fn should_log_stats_sample(properties: &PropertyMap) -> bool {
    properties.get(VO_CONFIGURED_PROPERTY) == Some(&Value::Bool(true))
        && properties.get(PAUSE_PROPERTY) != Some(&Value::Bool(true))
}

/// Stable one-line `key=value` format; unavailable/null properties render as
/// `n/a` so the line shape never changes.
pub(crate) fn format_stats_line(properties: &PropertyMap, final_summary: bool) -> String {
    let mut line = format!("module={STATS_MODULE}");
    if final_summary {
        line.push_str(" final=yes");
    }
    for property in STATS_PROPERTIES {
        line.push(' ');
        line.push_str(property);
        line.push('=');
        line.push_str(&format_property(properties.get(property)));
    }
    line
}

fn format_property(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "n/a".to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => format_number(number),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                "n/a".to_string()
            } else {
                trimmed.split_whitespace().collect::<Vec<_>>().join("_")
            }
        }
        Some(_) => "n/a".to_string(),
    }
}

fn format_number(number: &serde_json::Number) -> String {
    if let Some(integer) = number.as_i64() {
        return integer.to_string();
    }
    if let Some(unsigned) = number.as_u64() {
        return unsigned.to_string();
    }
    match number.as_f64() {
        Some(value) if value.is_finite() => format_f64(value),
        _ => "n/a".to_string(),
    }
}

fn format_f64(value: f64) -> String {
    let rounded = (value * 1000.0).round() / 1000.0;
    let text = format!("{rounded:.3}");
    if text == "-0.000" {
        "0.000".to_string()
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(pairs: Vec<(&'static str, Value)>) -> BTreeMap<&'static str, Value> {
        pairs.into_iter().collect()
    }

    #[test]
    fn format_stats_line_zero_drops_has_every_required_field() {
        let properties = sample(vec![
            ("frame-drop-count", serde_json::json!(0)),
            ("decoder-frame-drop-count", serde_json::json!(0)),
            ("mistimed-frame-count", serde_json::json!(0)),
            ("vo-delayed-frame-count", serde_json::json!(0)),
            ("display-sync-active", serde_json::json!(true)),
            ("estimated-display-fps", serde_json::json!(59.94)),
            ("hwdec-current", serde_json::json!("no")),
            ("avsync", serde_json::json!(0.0)),
            ("total-avsync-change", serde_json::json!(0.0)),
            ("audio-delay", serde_json::json!(0.0)),
            ("audio-speed-correction", serde_json::json!(1.0)),
            ("video-speed-correction", serde_json::json!(1.0)),
            ("vsync-ratio", serde_json::json!(1.0)),
        ]);
        let line = format_stats_line(&properties, false);
        for expected in [
            "module=player::stats",
            "frame-drop-count=0",
            "decoder-frame-drop-count=0",
            "mistimed-frame-count=0",
            "vo-delayed-frame-count=0",
            "display-sync-active=true",
            "estimated-display-fps=59.940",
            "hwdec-current=no",
            "avsync=0.000",
            "total-avsync-change=0.000",
            "audio-delay=0.000",
            "audio-speed-correction=1.000",
            "video-speed-correction=1.000",
            "vsync-ratio=1.000",
        ] {
            assert!(line.contains(expected), "line={line} expected {expected}");
        }
        assert!(!line.contains("final=yes"));
        let final_line = format_stats_line(&properties, true);
        assert!(final_line.contains("final=yes"), "final={final_line}");
    }

    #[test]
    fn format_stats_line_mixed_values_and_missing_fields_use_na() {
        let properties = sample(vec![
            ("frame-drop-count", serde_json::json!(12)),
            ("display-sync-active", serde_json::json!(false)),
            ("estimated-display-fps", serde_json::json!(60.0)),
            ("hwdec-current", serde_json::json!("d3d11va")),
            ("mistimed-frame-count", Value::Null),
            ("vo-delayed-frame-count", serde_json::json!("")),
            ("avsync", serde_json::json!(-0.0256)),
            ("total-avsync-change", serde_json::json!(-0.004)),
            ("audio-delay", serde_json::json!(-0.05)),
            ("audio-speed-correction", serde_json::json!(1.0002)),
            ("vsync-ratio", serde_json::json!(1.041666)),
        ]);
        let line = format_stats_line(&properties, false);
        for expected in [
            "frame-drop-count=12",
            "decoder-frame-drop-count=n/a",
            "mistimed-frame-count=n/a",
            "vo-delayed-frame-count=n/a",
            "display-sync-active=false",
            "estimated-display-fps=60.000",
            "hwdec-current=d3d11va",
            "avsync=-0.026",
            "total-avsync-change=-0.004",
            "audio-delay=-0.050",
            "audio-speed-correction=1.000",
            "video-speed-correction=n/a",
            "vsync-ratio=1.042",
        ] {
            assert!(line.contains(expected), "line={line} expected {expected}");
        }
    }

    #[test]
    fn format_stats_line_signs_and_rounds_avsync_values_to_three_decimals() {
        let properties = sample(vec![
            ("avsync", serde_json::json!(0.01234)),
            ("total-avsync-change", serde_json::json!(-0.0001)),
            ("audio-delay", serde_json::json!(-0.0)),
            ("audio-speed-correction", serde_json::json!(0.9996)),
            ("video-speed-correction", serde_json::json!(1.0004)),
            ("vsync-ratio", serde_json::json!(1.23456)),
        ]);
        let line = format_stats_line(&properties, false);
        for expected in [
            "avsync=0.012",
            "total-avsync-change=0.000",
            "audio-delay=0.000",
            "audio-speed-correction=1.000",
            "video-speed-correction=1.000",
            "vsync-ratio=1.235",
        ] {
            assert!(line.contains(expected), "line={line} expected {expected}");
        }
        assert!(!line.contains("-0.000"), "negative zero must render as 0.000: {line}");
    }

    #[test]
    fn stats_poller_gates_by_interval_and_resets_on_new_load() {
        let start = Instant::now();
        let mut poller = StatsPoller::new(start);
        assert!(!poller.is_due(start + Duration::from_millis(4_999)));
        assert!(poller.is_due(start + STATS_POLL_INTERVAL));
        assert!(!poller.is_due(start + STATS_POLL_INTERVAL + Duration::from_millis(1)));
        assert!(poller.is_due(start + STATS_POLL_INTERVAL * 2));

        let reset_at = start + STATS_POLL_INTERVAL * 2 + Duration::from_secs(1);
        poller.record_sample(sample(vec![("frame-drop-count", serde_json::json!(1))]));
        poller.reset_for_load(reset_at);
        assert!(poller.final_line_and_reset().is_none(), "reset clears the previous load's sample");
        assert!(!poller.is_due(reset_at + Duration::from_secs(1)));
        assert!(poller.is_due(reset_at + STATS_POLL_INTERVAL));
    }

    #[test]
    fn stats_poller_logs_each_query_failure_once_per_load() {
        let start = Instant::now();
        let mut poller = StatsPoller::new(start);
        assert!(poller.should_log_query_failure("hwdec-current"));
        assert!(!poller.should_log_query_failure("hwdec-current"));
        assert!(poller.should_log_query_failure("frame-drop-count"));
        poller.reset_for_load(start);
        assert!(
            poller.should_log_query_failure("hwdec-current"),
            "a new load gets its own one-per-property failure log"
        );
    }

    #[test]
    fn stats_sample_is_logged_only_while_video_playback_is_active() {
        let mut active = sample(vec![
            (VO_CONFIGURED_PROPERTY, serde_json::json!(true)),
            (PAUSE_PROPERTY, serde_json::json!(false)),
        ]);
        assert!(should_log_stats_sample(&active));

        active.insert(PAUSE_PROPERTY, serde_json::json!(true));
        assert!(!should_log_stats_sample(&active), "paused playback is skipped");

        active.insert(PAUSE_PROPERTY, serde_json::json!(false));
        active.insert(VO_CONFIGURED_PROPERTY, serde_json::json!(false));
        assert!(!should_log_stats_sample(&active), "audio-only/no VO is skipped");

        active.remove(VO_CONFIGURED_PROPERTY);
        assert!(!should_log_stats_sample(&active), "missing VO flag is skipped safely");
    }

    #[test]
    fn stats_poller_final_summary_uses_last_sample_and_marks_final() {
        let mut poller = StatsPoller::new(Instant::now());
        poller.record_sample(sample(vec![
            ("frame-drop-count", serde_json::json!(3)),
            ("hwdec-current", serde_json::json!("no")),
        ]));
        let final_line = poller.final_line_and_reset().expect("last sample becomes final summary");
        assert!(final_line.contains("final=yes"), "final={final_line}");
        assert!(final_line.contains("frame-drop-count=3"), "final={final_line}");
        assert!(final_line.contains("hwdec-current=no"), "final={final_line}");
        assert!(poller.final_line_and_reset().is_none(), "final summary logged at most once");
    }
}
