//! Rate limiting, inter-request gaps and inter-episode cooldown for the
//! HHPanda / SieuTamPhim downloader.
//!
//! Everything is linear (one request at a time) and paced so a multi-episode
//! download session does not hammer the upstream CDNs and get the user's IP
//! banned. All sleeps go through an injected [`SleepFn`] so tests can record
//! durations without waiting real time.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rand::Rng;

use super::types::MediaDownloadCooldown;

pub(crate) type SleepFn =
    Arc<dyn Fn(Duration) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

pub(crate) fn tokio_sleep_fn() -> SleepFn {
    Arc::new(|duration: Duration| Box::pin(tokio::time::sleep(duration)))
}

/// Bytes written between two pacing sleeps.
pub(crate) const BLOCK_BYTES: usize = 64 * 1024;
/// Hard ceiling on average write speed: each block sleeps `len / rate`, so the
/// transfer can never run faster than this. ~1.5 MB/s finishes a 1.5 GB movie
/// in ~17 minutes — slow enough not to look like a scraper.
pub(crate) const MAX_BYTES_PER_SEC: u64 = 1_500_000;
/// Random pause inserted before every request after the first (chunk, HLS
/// segment, part, key, playlist).
pub(crate) const REQUEST_DELAY_MIN_MS: u64 = 150;
pub(crate) const REQUEST_DELAY_MAX_MS: u64 = 400;
/// Random rest enforced between two episode downloads (measured from the end
/// of the previous one), global across HHPanda and SieuTamPhim.
pub(crate) const COOLDOWN_MIN_MS: u64 = 20_000;
pub(crate) const COOLDOWN_MAX_MS: u64 = 40_000;
/// Upper bound on a user-configured cooldown (one hour).
pub(crate) const COOLDOWN_MAX_SECS: f64 = 3_600.0;

/// Validate a requested cooldown and convert it to the millisecond range the
/// throttle samples from. Missing/negative/inverted/non-finite input falls back
/// to the safe default (20–40s); a valid range has both ends clamped to one
/// hour. `(0, 0)` means the inter-episode cooldown is off.
pub(crate) fn cooldown_range_ms(cooldown: Option<MediaDownloadCooldown>) -> (u64, u64) {
    let default = (COOLDOWN_MIN_MS, COOLDOWN_MAX_MS);
    let Some(cooldown) = cooldown else {
        return default;
    };
    let (min_secs, max_secs) = (cooldown.min_secs, cooldown.max_secs);
    if !min_secs.is_finite()
        || !max_secs.is_finite()
        || min_secs < 0.0
        || max_secs < 0.0
        || max_secs < min_secs
    {
        return default;
    }
    let to_ms = |secs: f64| -> u64 { (secs.min(COOLDOWN_MAX_SECS) * 1000.0).round() as u64 };
    (to_ms(min_secs), to_ms(max_secs))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ThrottleConfig {
    pub block_bytes: usize,
    /// `0` disables the per-block pacing sleep (tests only).
    pub max_bytes_per_sec: u64,
    pub request_delay_min_ms: u64,
    pub request_delay_max_ms: u64,
    pub cooldown_min_ms: u64,
    pub cooldown_max_ms: u64,
}

impl ThrottleConfig {
    pub(crate) const fn production() -> Self {
        Self {
            block_bytes: BLOCK_BYTES,
            max_bytes_per_sec: MAX_BYTES_PER_SEC,
            request_delay_min_ms: REQUEST_DELAY_MIN_MS,
            request_delay_max_ms: REQUEST_DELAY_MAX_MS,
            cooldown_min_ms: COOLDOWN_MIN_MS,
            cooldown_max_ms: COOLDOWN_MAX_MS,
        }
    }

    /// No sleeps at all — used by integration tests that only check bytes.
    #[cfg(test)]
    pub(crate) const fn unlimited() -> Self {
        Self {
            block_bytes: BLOCK_BYTES,
            max_bytes_per_sec: 0,
            request_delay_min_ms: 0,
            request_delay_max_ms: 0,
            cooldown_min_ms: 0,
            cooldown_max_ms: 0,
        }
    }

    pub(crate) fn block_delay(&self, bytes: usize) -> Duration {
        if self.max_bytes_per_sec == 0 || bytes == 0 {
            return Duration::ZERO;
        }
        let nanos = (bytes as u128 * 1_000_000_000u128) / u128::from(self.max_bytes_per_sec);
        Duration::from_nanos(nanos.min(u128::from(u64::MAX)) as u64)
    }

    fn pick_between(min_ms: u64, max_ms: u64) -> u64 {
        let low = min_ms.min(max_ms);
        let high = max_ms.max(min_ms);
        if low == high {
            low
        } else {
            rand::thread_rng().gen_range(low..=high)
        }
    }

    pub(crate) fn request_delay_ms(&self) -> u64 {
        Self::pick_between(self.request_delay_min_ms, self.request_delay_max_ms)
    }

    pub(crate) fn cooldown_ms(&self) -> u64 {
        Self::pick_between(self.cooldown_min_ms, self.cooldown_max_ms)
    }
}

/// Last media download finish time shared across commands (and testable with
/// a fresh local instance). `remaining` returns how long the next episode
/// must still wait; the first ever download waits nothing.
pub(crate) struct CooldownTracker {
    last_finished: Mutex<Option<Instant>>,
}

impl CooldownTracker {
    pub(crate) fn new() -> Self {
        Self {
            last_finished: Mutex::new(None),
        }
    }

    pub(crate) fn mark_finished(&self) {
        self.mark_finished_at(Instant::now());
    }

    pub(crate) fn mark_finished_at(&self, at: Instant) {
        *self
            .last_finished
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(at);
    }

    pub(crate) fn remaining(&self, config: &ThrottleConfig, now: Instant) -> Duration {
        let target_ms = config.cooldown_ms();
        if target_ms == 0 {
            return Duration::ZERO;
        }
        let last = *self
            .last_finished
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(last) = last else {
            return Duration::ZERO;
        };
        let elapsed = now.saturating_duration_since(last);
        Duration::from_millis(target_ms).saturating_sub(elapsed)
    }
}

/// Per-download pacing state. `before_request` inserts the random gap between
/// requests; `after_block` sleeps the rate cap for each written block.
pub(crate) struct MediaThrottle {
    config: ThrottleConfig,
    sleep: SleepFn,
    requests_started: usize,
}

impl MediaThrottle {
    pub(crate) fn new(config: ThrottleConfig, sleep: SleepFn) -> Self {
        Self {
            config,
            sleep,
            requests_started: 0,
        }
    }

    pub(crate) fn config(&self) -> &ThrottleConfig {
        &self.config
    }

    pub(crate) async fn sleep(&self, duration: Duration) {
        if !duration.is_zero() {
            (self.sleep)(duration).await;
        }
    }

    /// Sleeps a random `request_delay_min_ms..=request_delay_max_ms` before
    /// every request except the first one of this download.
    pub(crate) async fn before_request(&mut self) {
        if self.requests_started > 0 {
            let delay_ms = self.config.request_delay_ms();
            self.sleep(Duration::from_millis(delay_ms)).await;
        }
        self.requests_started += 1;
    }

    /// Paces one written block: sleeps `bytes / max_bytes_per_sec`.
    pub(crate) async fn after_block(&self, bytes: usize) {
        let delay = self.config.block_delay(bytes);
        self.sleep(delay).await;
    }

    #[cfg(test)]
    pub(crate) fn requests_started(&self) -> usize {
        self.requests_started
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recording_sleep() -> (SleepFn, Arc<Mutex<Vec<Duration>>>) {
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&recorded);
        let sleep: SleepFn = Arc::new(move |duration| {
            sink.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(duration);
            Box::pin(async {})
        });
        (sleep, recorded)
    }

    #[test]
    fn production_defaults_match_the_documented_limits() {
        let config = ThrottleConfig::production();
        assert_eq!(config.block_bytes, 64 * 1024);
        assert_eq!(config.max_bytes_per_sec, 1_500_000);
        assert_eq!(config.request_delay_min_ms, 150);
        assert_eq!(config.request_delay_max_ms, 400);
        assert_eq!(config.cooldown_min_ms, 20_000);
        assert_eq!(config.cooldown_max_ms, 40_000);
    }

    #[test]
    fn block_delay_caps_rate_at_one_point_five_megabytes_per_second() {
        let config = ThrottleConfig::production();
        let delay = config.block_delay(64 * 1024);
        // 65536 / 1_500_000 = 0.04369 s
        assert!(delay >= Duration::from_millis(43));
        assert!(delay <= Duration::from_millis(44));
        let total: Duration = (0..20).map(|_| config.block_delay(64 * 1024)).sum();
        assert!(total >= Duration::from_millis(870));
        assert_eq!(
            ThrottleConfig::unlimited().block_delay(64 * 1024),
            Duration::ZERO
        );
        assert_eq!(config.block_delay(0), Duration::ZERO);
    }

    #[test]
    fn request_delay_and_cooldown_stay_inside_their_ranges() {
        let config = ThrottleConfig {
            request_delay_min_ms: 150,
            request_delay_max_ms: 400,
            cooldown_min_ms: 20_000,
            cooldown_max_ms: 40_000,
            ..ThrottleConfig::unlimited()
        };
        for _ in 0..100 {
            let request = config.request_delay_ms();
            assert!((150..=400).contains(&request));
            let cooldown = config.cooldown_ms();
            assert!((20_000..=40_000).contains(&cooldown));
        }
        let fixed = ThrottleConfig {
            request_delay_min_ms: 150,
            request_delay_max_ms: 150,
            cooldown_min_ms: 20_000,
            cooldown_max_ms: 20_000,
            ..ThrottleConfig::unlimited()
        };
        assert_eq!(fixed.request_delay_ms(), 150);
        assert_eq!(fixed.cooldown_ms(), 20_000);
        let unlimited = ThrottleConfig::unlimited();
        assert_eq!(unlimited.request_delay_ms(), 0);
        assert_eq!(unlimited.cooldown_ms(), 0);
    }

    #[test]
    fn cooldown_remaining_is_zero_for_first_download_then_counts_down_to_zero() {
        let config = ThrottleConfig {
            cooldown_min_ms: 20_000,
            cooldown_max_ms: 20_000,
            ..ThrottleConfig::unlimited()
        };
        let tracker = CooldownTracker::new();
        let now = Instant::now();
        assert_eq!(tracker.remaining(&config, now), Duration::ZERO);
        tracker.mark_finished_at(now);
        assert_eq!(
            tracker.remaining(&config, now),
            Duration::from_millis(20_000)
        );
        assert_eq!(
            tracker.remaining(&config, now + Duration::from_millis(5_000)),
            Duration::from_millis(15_000)
        );
        assert_eq!(
            tracker.remaining(&config, now + Duration::from_millis(20_000)),
            Duration::ZERO
        );
        assert_eq!(
            tracker.remaining(&config, now + Duration::from_millis(60_000)),
            Duration::ZERO
        );
        let off = ThrottleConfig::unlimited();
        assert_eq!(tracker.remaining(&off, now), Duration::ZERO);
    }

    #[tokio::test]
    async fn before_request_skips_first_request_and_delays_every_later_one() {
        let (sleep, recorded) = recording_sleep();
        let config = ThrottleConfig {
            request_delay_min_ms: 150,
            request_delay_max_ms: 150,
            ..ThrottleConfig::unlimited()
        };
        let mut throttle = MediaThrottle::new(config, sleep);
        throttle.before_request().await;
        assert!(recorded.lock().unwrap().is_empty());
        throttle.before_request().await;
        throttle.before_request().await;
        let sleeps = recorded.lock().unwrap().clone();
        assert_eq!(
            sleeps,
            vec![Duration::from_millis(150), Duration::from_millis(150)]
        );
        assert_eq!(throttle.requests_started(), 3);
    }

    #[tokio::test]
    async fn after_block_sleeps_the_rate_cap_per_block() {
        let (sleep, recorded) = recording_sleep();
        let throttle = MediaThrottle::new(ThrottleConfig::production(), sleep);
        throttle.after_block(64 * 1024).await;
        throttle.after_block(32 * 1024).await;
        let sleeps = recorded.lock().unwrap().clone();
        assert_eq!(sleeps.len(), 2);
        let total: Duration = sleeps.iter().copied().sum();
        assert!(total >= Duration::from_millis(65));
        assert!(total <= Duration::from_millis(66));
    }
}
