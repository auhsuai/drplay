//! Progress throttling and the transfer-speed estimate.

use std::time::Instant;

use super::constants::{PROGRESS_MIN_INTERVAL, PROGRESS_PERCENT_STEP};
use super::types::UploadProgress;

/// Emits progress at most once per [`PROGRESS_MIN_INTERVAL`], or immediately
/// when the whole percent advances. `total` is always known for an upload, so
/// the percentage is always real — nothing is fabricated.
pub(crate) struct ProgressThrottle {
    last_emit: Instant,
    last_percent: Option<u8>,
    last_uploaded: u64,
    last_speed_at: Instant,
    speed_ewma: Option<f64>,
}

impl ProgressThrottle {
    pub(crate) fn new() -> Self {
        Self {
            last_emit: Instant::now() - PROGRESS_MIN_INTERVAL,
            last_percent: None,
            last_uploaded: 0,
            last_speed_at: Instant::now(),
            speed_ewma: None,
        }
    }

    pub(crate) fn percent_of(uploaded: u64, total: u64) -> u8 {
        if total == 0 {
            return 0;
        }
        ((uploaded as u128 * 100) / (total as u128)).min(100) as u8
    }

    /// EWMA of the transfer speed, from the bytes that moved since the previous
    /// tick.
    fn speed(&mut self, uploaded: u64) -> Option<u64> {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_speed_at).as_secs_f64();
        if elapsed <= 0.0 {
            return self.speed_ewma.map(|s| s as u64);
        }
        let delta = uploaded.saturating_sub(self.last_uploaded);
        let instant = delta as f64 / elapsed;
        self.last_speed_at = now;
        self.last_uploaded = uploaded;
        let speed = match self.speed_ewma {
            Some(previous) => 0.7 * previous + 0.3 * instant,
            None => instant,
        };
        self.speed_ewma = Some(speed);
        Some(speed as u64)
    }

    pub(crate) fn should_emit(
        &mut self,
        upload_id: &str,
        uploaded: u64,
        total: u64,
    ) -> Option<UploadProgress> {
        let percent = Self::percent_of(uploaded, total);
        let crossed_percent = match self.last_percent {
            Some(previous) => percent >= previous.saturating_add(PROGRESS_PERCENT_STEP),
            None => true,
        };
        let elapsed = self.last_emit.elapsed() >= PROGRESS_MIN_INTERVAL;
        if !crossed_percent && !elapsed {
            return None;
        }
        self.last_emit = Instant::now();
        self.last_percent = Some(percent);
        let speed = self.speed(uploaded);
        Some(uploading_event(upload_id, uploaded, total, speed, false))
    }

    /// The unconditional report: the final byte count always reaches the UI.
    pub(crate) fn report(&mut self, upload_id: &str, uploaded: u64, total: u64) -> UploadProgress {
        self.last_emit = Instant::now();
        self.last_percent = Some(Self::percent_of(uploaded, total));
        let speed = self.speed(uploaded);
        uploading_event(upload_id, uploaded, total, speed, false)
    }
}

pub(crate) fn uploading_event(
    upload_id: &str,
    uploaded: u64,
    total: u64,
    speed_bytes_per_sec: Option<u64>,
    paused: bool,
) -> UploadProgress {
    UploadProgress::Uploading {
        upload_id: upload_id.to_string(),
        uploaded,
        total,
        percent: Some(ProgressThrottle::percent_of(uploaded, total)),
        speed_bytes_per_sec,
        paused,
    }
}
