//! Download speed pacing for the media downloader.
//!
//! `slow` (k=8) and `medium` (k=12) simulate watching at k times speed: the
//! downloader pulls at full speed to fill a 60-second content window, then
//! rests so the window takes ~60/k real seconds (with bounded random jitter).
//! `fast` removes all pacing. All sleeps go through an injected [`SleepFn`] so
//! tests can record durations without waiting real time.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use rand::Rng;

use super::types::DownloadSpeed;

pub(crate) type SleepFn =
    Arc<dyn Fn(Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;
pub(crate) type NowFn = Arc<dyn Fn() -> Instant + Send + Sync>;

pub(crate) fn tokio_sleep_fn() -> SleepFn {
    Arc::new(|duration: Duration| Box::pin(tokio::time::sleep(duration)))
}

pub(crate) fn instant_now_fn() -> NowFn {
    Arc::new(Instant::now)
}

/// Simulated content window: each pacing cycle covers 60 seconds of media.
pub(crate) const CONTENT_WINDOW: Duration = Duration::from_secs(60);
/// Jitter window applied to the computed rest so cycles are not uniform.
pub(crate) const JITTER_MIN_FACTOR: f64 = 0.85;
pub(crate) const JITTER_MAX_FACTOR: f64 = 1.15;
/// Each rate-limit response makes paced cycles this much longer (up to
/// [`MAX_PACE_LEVEL`] steps).
pub(crate) const PACE_SLOWDOWN_STEP: f64 = 0.5;
pub(crate) const MAX_PACE_LEVEL: u32 = 2;
/// After a 429, `fast` mode also paces to avoid hammering the CDN again: one
/// second per slowdown step once a 60s content window is filled.
const FAST_RATE_LIMIT_REST_SECS: f64 = 1.0;
/// Sources without per-segment duration metadata (MP4 chunks, TikTok parts)
/// estimate content time from bytes at a nominal ~4 Mbps bitrate.
pub(crate) const FALLBACK_CONTENT_BYTES_PER_SEC: f64 = 500_000.0;

/// Target wall-clock time for one 60s content window. `None` means unlimited
/// (`fast` before any 429 slowdown).
pub(crate) fn target_cycle(speed: DownloadSpeed, pace_level: u32) -> Option<Duration> {
    let level = pace_level.min(MAX_PACE_LEVEL);
    let Some(k) = speed.compression() else {
        return (level > 0)
            .then(|| Duration::from_secs_f64(FAST_RATE_LIMIT_REST_SECS * f64::from(level)));
    };
    let base_secs = CONTENT_WINDOW.as_secs_f64() / k;
    let multiplier = 1.0 + PACE_SLOWDOWN_STEP * f64::from(level);
    Some(Duration::from_secs_f64(base_secs * multiplier))
}

/// Rest for one completed window: target minus actual transfer time, never
/// negative (a transfer slower than the target sleeps zero).
pub(crate) fn cycle_rest(speed: DownloadSpeed, elapsed: Duration, pace_level: u32) -> Duration {
    target_cycle(speed, pace_level).map_or(Duration::ZERO, |target| target.saturating_sub(elapsed))
}

pub(crate) fn apply_jitter(base: Duration, factor: f64) -> Duration {
    if base.is_zero() || !factor.is_finite() || factor <= 0.0 {
        return base;
    }
    let nanos = (base.as_nanos() as f64 * factor).round();
    Duration::from_nanos(nanos.min(u64::MAX as f64) as u64)
}

fn sample_jitter_factor() -> f64 {
    rand::thread_rng().gen_range(JITTER_MIN_FACTOR..=JITTER_MAX_FACTOR)
}

pub(crate) fn fallback_content_duration(bytes: u64) -> Duration {
    if bytes == 0 || !FALLBACK_CONTENT_BYTES_PER_SEC.is_finite() || FALLBACK_CONTENT_BYTES_PER_SEC <= 0.0
    {
        return Duration::ZERO;
    }
    Duration::from_secs_f64(bytes as f64 / FALLBACK_CONTENT_BYTES_PER_SEC)
}

/// Per-download pacing state.
pub(crate) struct MediaThrottle {
    speed: DownloadSpeed,
    sleep: SleepFn,
    now: NowFn,
    window_started: Option<Instant>,
    window_content: Duration,
    pace_level: u32,
}

impl MediaThrottle {
    pub(crate) fn new(speed: DownloadSpeed, sleep: SleepFn) -> Self {
        Self::with_clock(speed, sleep, instant_now_fn())
    }

    pub(crate) fn with_clock(speed: DownloadSpeed, sleep: SleepFn, now: NowFn) -> Self {
        let started = now();
        Self {
            speed,
            sleep,
            now,
            window_started: Some(started),
            window_content: Duration::ZERO,
            pace_level: 0,
        }
    }

    pub(crate) fn speed(&self) -> DownloadSpeed {
        self.speed
    }

    pub(crate) fn pace_level(&self) -> u32 {
        self.pace_level
    }

    /// Called after a 429 response: lengthens future pacing cycles.
    pub(crate) fn reduce_pace(&mut self) {
        self.pace_level = (self.pace_level + 1).min(MAX_PACE_LEVEL);
    }

    pub(crate) async fn sleep(&self, duration: Duration) {
        if !duration.is_zero() {
            (self.sleep)(duration).await;
        }
    }

    /// Records one downloaded segment/chunk. `content` is the EXTINF duration
    /// when known; otherwise the chunk bytes are converted with the fallback
    /// bitrate. When the 60s window is full, rests for the remaining cycle time
    /// (if positive) before opening the next window.
    pub(crate) async fn after_content(&mut self, content: Option<Duration>, bytes: u64) {
        if self.speed == DownloadSpeed::Fast && self.pace_level == 0 {
            return;
        }
        let content = content
            .filter(|duration| !duration.is_zero())
            .unwrap_or_else(|| fallback_content_duration(bytes));
        if content.is_zero() {
            return;
        }
        let now = (self.now)();
        let started = *self.window_started.get_or_insert(now);
        self.window_content = self.window_content.saturating_add(content);
        if self.window_content < CONTENT_WINDOW {
            return;
        }
        let elapsed = now.saturating_duration_since(started);
        let rest = cycle_rest(self.speed, elapsed, self.pace_level);
        if !rest.is_zero() {
            let jittered = apply_jitter(rest, sample_jitter_factor());
            self.sleep(jittered).await;
        }
        self.window_started = Some((self.now)());
        self.window_content = Duration::ZERO;
    }
}

#[cfg(test)]
mod speed_pacing_tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn default_speed_is_medium_and_cycle_targets_match_k() {
        assert_eq!(DownloadSpeed::default(), DownloadSpeed::Medium);
        assert_eq!(
            target_cycle(DownloadSpeed::Slow, 0),
            Some(Duration::from_millis(7_500))
        );
        assert_eq!(
            target_cycle(DownloadSpeed::Medium, 0),
            Some(Duration::from_millis(5_000))
        );
        assert_eq!(target_cycle(DownloadSpeed::Fast, 0), None);
        assert_eq!(
            cycle_rest(DownloadSpeed::Slow, Duration::from_secs(1), 0),
            Duration::from_millis(6_500)
        );
        assert_eq!(
            cycle_rest(DownloadSpeed::Medium, Duration::from_secs(6), 0),
            Duration::ZERO,
            "actual transfer slower than target must sleep 0"
        );
        assert_eq!(
            cycle_rest(DownloadSpeed::Fast, Duration::ZERO, 0),
            Duration::ZERO
        );
        assert_eq!(
            target_cycle(DownloadSpeed::Medium, 1),
            Some(Duration::from_millis(7_500))
        );
        assert_eq!(
            target_cycle(DownloadSpeed::Fast, 1),
            Some(Duration::from_secs(1))
        );
    }

    #[test]
    fn jitter_bounds_scale_the_rest() {
        assert_eq!(
            apply_jitter(Duration::from_secs(4), JITTER_MIN_FACTOR),
            Duration::from_millis(3_400)
        );
        assert_eq!(
            apply_jitter(Duration::from_secs(4), JITTER_MAX_FACTOR),
            Duration::from_millis(4_600)
        );
        for _ in 0..100 {
            let factor = sample_jitter_factor();
            assert!((JITTER_MIN_FACTOR..=JITTER_MAX_FACTOR).contains(&factor));
        }
    }

    fn fake_clock_throttle(
        speed: DownloadSpeed,
    ) -> (MediaThrottle, Arc<Mutex<Vec<Duration>>>, Arc<Mutex<Instant>>) {
        let clock = Arc::new(Mutex::new(Instant::now()));
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let now_clock = Arc::clone(&clock);
        let now: NowFn = Arc::new(move || *now_clock.lock().unwrap());
        let sleep_clock = Arc::clone(&clock);
        let sleep_sink = Arc::clone(&recorded);
        let sleep: SleepFn = Arc::new(move |duration| {
            sleep_sink.lock().unwrap().push(duration);
            *sleep_clock.lock().unwrap() += duration;
            Box::pin(async {})
        });
        (
            MediaThrottle::with_clock(speed, sleep, now),
            recorded,
            clock,
        )
    }

    #[tokio::test]
    async fn medium_sleeps_after_sixty_seconds_of_content_with_jitter() {
        let (mut throttle, recorded, _clock) = fake_clock_throttle(DownloadSpeed::Medium);
        for _ in 0..14 {
            throttle
                .after_content(Some(Duration::from_secs(4)), 0)
                .await;
        }
        assert!(recorded.lock().unwrap().is_empty(), "window not full yet");
        throttle
            .after_content(Some(Duration::from_secs(4)), 0)
            .await;
        let sleeps = recorded.lock().unwrap().clone();
        assert_eq!(sleeps.len(), 1);
        assert!(sleeps[0] >= Duration::from_millis(4_250));
        assert!(sleeps[0] <= Duration::from_millis(5_750));
    }

    #[tokio::test]
    async fn slow_is_slower_than_medium_and_fast_never_sleeps() {
        let (mut slow, slow_recorded, _clock) = fake_clock_throttle(DownloadSpeed::Slow);
        slow.after_content(Some(Duration::from_secs(60)), 0).await;
        let slow_sleep = slow_recorded.lock().unwrap()[0];
        assert!(slow_sleep >= Duration::from_millis(6_375));
        assert!(slow_sleep <= Duration::from_millis(8_625));

        let (mut fast, fast_recorded, _clock) = fake_clock_throttle(DownloadSpeed::Fast);
        fast.after_content(Some(Duration::from_secs(600)), 0).await;
        assert!(fast_recorded.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn no_sleep_when_transfer_was_already_slower_than_target() {
        let (mut throttle, recorded, clock) = fake_clock_throttle(DownloadSpeed::Medium);
        *clock.lock().unwrap() += Duration::from_secs(10);
        throttle
            .after_content(Some(Duration::from_secs(60)), 0)
            .await;
        assert!(recorded.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn bytes_fallback_paces_when_content_duration_is_unknown() {
        let (mut throttle, recorded, _clock) = fake_clock_throttle(DownloadSpeed::Medium);
        // 15 MB at the 500 KB/s fallback rate == 30s; 30 MB == 60s.
        let bytes = (FALLBACK_CONTENT_BYTES_PER_SEC as u64) * 60;
        throttle.after_content(None, bytes).await;
        assert_eq!(recorded.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn rate_limit_reduce_pace_lengthens_the_cycle() {
        let (mut throttle, recorded, _clock) = fake_clock_throttle(DownloadSpeed::Medium);
        throttle.reduce_pace();
        assert_eq!(throttle.pace_level(), 1);
        assert_eq!(
            target_cycle(DownloadSpeed::Medium, throttle.pace_level()),
            Some(Duration::from_millis(7_500))
        );
        throttle
            .after_content(Some(Duration::from_secs(60)), 0)
            .await;
        let sleep = recorded.lock().unwrap()[0];
        assert!(sleep >= Duration::from_millis(6_375));
        assert!(sleep <= Duration::from_millis(8_625));
    }
}
