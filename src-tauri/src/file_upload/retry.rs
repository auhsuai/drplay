//! Retry policy: how long to wait, and how many times.

use std::time::Duration;

use super::constants::{
    BACKOFF_BASE_MS, BACKOFF_MAX_MS, IDLE_TIMEOUT, JITTER_PER_MILLE, MAX_CHUNK_ATTEMPTS,
    MAX_FILE_ATTEMPTS, REQUEST_GUARD_FACTOR,
};

/// Everything the attempt loops need, in one place, so tests can shrink the
/// timings instead of waiting out production backoff.
#[derive(Debug, Clone, Copy)]
pub struct UploadTuning {
    /// Socket-level "no byte moved" threshold handed to the transport.
    pub idle_timeout: Duration,
    /// Hard guard around one transport call (a call that never resolves).
    pub request_guard: Duration,
    pub max_chunk_attempts: u32,
    pub max_file_attempts: u32,
    pub backoff_base_ms: u64,
    pub backoff_max_ms: u64,
}

impl Default for UploadTuning {
    fn default() -> Self {
        Self {
            idle_timeout: IDLE_TIMEOUT,
            request_guard: IDLE_TIMEOUT * REQUEST_GUARD_FACTOR,
            max_chunk_attempts: MAX_CHUNK_ATTEMPTS,
            max_file_attempts: MAX_FILE_ATTEMPTS,
            backoff_base_ms: BACKOFF_BASE_MS,
            backoff_max_ms: BACKOFF_MAX_MS,
        }
    }
}

/// Exponential backoff with ±20 % jitter: `base * 2^attempt` capped at
/// `backoff_max_ms`, then jittered. A server-sent `Retry-After` always wins,
/// because it is the server telling us exactly when it will listen again.
///
/// Jitter comes from the clock instead of an RNG: `rand` is a Windows-only
/// dependency in this crate, and a real RNG is not worth a new graph node for a
/// delay a few hundred milliseconds wide.
pub fn upload_backoff_delay_ms(
    attempt: u32,
    retry_after_secs: Option<u64>,
    tuning: &UploadTuning,
) -> u64 {
    if let Some(secs) = retry_after_secs {
        return secs.saturating_mul(1_000);
    }
    let base = tuning
        .backoff_base_ms
        .saturating_mul(1u64 << attempt.min(20))
        .min(tuning.backoff_max_ms);
    let jitter_span = base.saturating_mul(JITTER_PER_MILLE) / 1_000;
    if jitter_span == 0 {
        return base;
    }
    let noise = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::from(d.subsec_nanos()))
        .unwrap_or(0)
        % (jitter_span.saturating_mul(2) + 1);
    // The cap is applied to the *result* as well as the base: "max 60 s" must
    // hold literally, so at the cap the upward half of the jitter is clipped.
    base.saturating_sub(jitter_span)
        .saturating_add(noise)
        .min(tuning.backoff_max_ms)
}
