use super::super::transport::UploadError;
use super::types::{
    ErrorAction, PendingEntry, PremFloodOutcome, PremiumLimitNotice, RequestId, SchedulerError,
};
use super::{
    Scheduler, AIMD_ADDITIVE_INCREASE_STEP, AIMD_MULTIPLICATIVE_DECREASE_DIVISOR,
    CIRCUIT_BREAKER_COOLDOWN_MS, CIRCUIT_BREAKER_ERROR_THRESHOLD, CIRCUIT_BREAKER_RECOVERY_SUCCESSES,
    MAX_REQUEST_ATTEMPTS,
};

impl Scheduler {
    pub fn on_complete(
        &mut self,
        id: RequestId,
        now_ms: u64,
        bytes: u64,
    ) -> Result<(), SchedulerError> {
        let entry = self
            .in_flight
            .remove(&id)
            .ok_or(SchedulerError::UnknownRequest(id))?;
        let dc_id = entry.request.dc_id;
        let conn_cap = self
            .routes
            .get(&dc_id)
            .map(|route| route.budget(self.premium).max_connections);
        let elapsed = now_ms.saturating_sub(entry.granted_at_ms);
        if let Some(state) = self.dc_states.get_mut(&dc_id) {
            state.consecutive_errors = 0;
            state.measured_throughput_bps =
                bytes.saturating_mul(1000).checked_div(elapsed);
            if let Some(cap) = conn_cap {
                state.aimd_connections = (state.aimd_connections + AIMD_ADDITIVE_INCREASE_STEP)
                    .min(cap);
            }
            if state.circuit_halved
                && now_ms.saturating_sub(state.circuit_halved_at_ms)
                    >= CIRCUIT_BREAKER_COOLDOWN_MS
            {
                state.recovery_successes += 1;
                if state.recovery_successes >= CIRCUIT_BREAKER_RECOVERY_SUCCESSES {
                    state.circuit_halved = false;
                    state.recovery_successes = 0;
                }
            }
        }
        Ok(())
    }

    pub fn on_error(
        &mut self,
        id: RequestId,
        now_ms: u64,
        error: UploadError,
    ) -> Result<ErrorAction, SchedulerError> {
        let entry = self
            .in_flight
            .remove(&id)
            .ok_or(SchedulerError::UnknownRequest(id))?;
        let dc_id = entry.request.dc_id;
        log::warn!("[telegram][scheduler] request {id} on dc {dc_id} failed: {error}");

        match error {
            UploadError::FloodWait { seconds } => {
                self.apply_flood_wait(dc_id, seconds, now_ms)?;
            }
            UploadError::PremiumFloodWait { seconds } => {
                if !self.premium {
                    self.apply_premium_flood_wait(dc_id, seconds, now_ms)?;
                } else if let Some(state) = self.dc_states.get_mut(&dc_id) {
                    state.aimd_connections = (state.aimd_connections
                        / AIMD_MULTIPLICATIVE_DECREASE_DIVISOR)
                        .max(1);
                }
            }
            UploadError::FileMigrate { dc_id: target_dc } => {
                if !self.routes.contains_key(&target_dc) {
                    return Err(SchedulerError::UnknownDc(target_dc));
                }
                self.file_dc_overrides
                    .insert(entry.request.file_key.clone(), target_dc);
                if let Some(playback) = &mut self.playback {
                    if playback.file_key == entry.request.file_key {
                        playback.dc_id = target_dc;
                    }
                }
            }
            // Reference refresh / CDN redirect are routing signals, not DC
            // transport failures: requeue without AIMD or breaker penalty.
            UploadError::FileReferenceExpired
            | UploadError::FileReferenceInvalid
            | UploadError::CdnRedirect { .. }
            | UploadError::CdnRedirectWithMetadata(_) => {}
            UploadError::Retryable => {
                if let Some(state) = self.dc_states.get_mut(&dc_id) {
                    state.aimd_connections = (state.aimd_connections
                        / AIMD_MULTIPLICATIVE_DECREASE_DIVISOR)
                        .max(1);
                    state.consecutive_errors = state.consecutive_errors.saturating_add(1);
                    if state.consecutive_errors >= CIRCUIT_BREAKER_ERROR_THRESHOLD
                        && !state.circuit_halved
                    {
                        state.circuit_halved = true;
                        state.circuit_halved_at_ms = now_ms;
                        state.recovery_successes = 0;
                        state.consecutive_errors = 0;
                    }
                }
            }
            UploadError::Fatal => return Ok(ErrorAction::Dropped),
        }

        let attempts = entry.attempts.saturating_add(1);
        if attempts >= MAX_REQUEST_ATTEMPTS {
            return Ok(ErrorAction::Dropped);
        }
        self.queued.push(PendingEntry {
            id,
            request: entry.request,
            sequence: entry.sequence,
            attempts,
        });
        Ok(ErrorAction::Requeued)
    }


    fn apply_flood_wait(
        &mut self,
        dc_id: i32,
        seconds: u64,
        now_ms: u64,
    ) -> Result<u64, SchedulerError> {
        if !self.routes.contains_key(&dc_id) && !self.dc_states.contains_key(&dc_id) {
            return Err(SchedulerError::UnknownDc(dc_id));
        }
        let jitter = self.next_jitter_ms();
        let deadline = now_ms
            .saturating_add(seconds.saturating_mul(1000))
            .saturating_add(jitter);
        let state = self.dc_states.entry(dc_id).or_default();
        let until = state
            .flood_until_ms
            .map_or(deadline, |previous| previous.max(deadline));
        state.flood_until_ms = Some(until);
        state.aimd_connections =
            (state.aimd_connections / AIMD_MULTIPLICATIVE_DECREASE_DIVISOR).max(1);
        Ok(until)
    }

    pub fn on_flood_wait(
        &mut self,
        dc_id: i32,
        seconds: u64,
        now_ms: u64,
    ) -> Result<u64, SchedulerError> {
        self.apply_flood_wait(dc_id, seconds, now_ms)
    }

    fn apply_premium_flood_wait(
        &mut self,
        dc_id: i32,
        seconds: u64,
        now_ms: u64,
    ) -> Result<PremFloodOutcome, SchedulerError> {
        if !self.routes.contains_key(&dc_id) && !self.dc_states.contains_key(&dc_id) {
            return Err(SchedulerError::UnknownDc(dc_id));
        }
        if self.premium {
            return Ok(PremFloodOutcome {
                applied: false,
                wait_until_ms: None,
                show_notice: false,
            });
        }
        let jitter = self.next_jitter_ms();
        let deadline = now_ms
            .saturating_add(seconds.saturating_mul(1000))
            .saturating_add(jitter);
        let period_ms = self
            .runtime_limits
            .premium_speedup_notify_period_secs
            .saturating_mul(1000);
        let show_notice = match self.last_premium_notice_ms {
            None => true,
            Some(last) => now_ms.saturating_sub(last) >= period_ms,
        };
        if show_notice {
            self.last_premium_notice_ms = Some(now_ms);
            self.pending_premium_notice = Some(PremiumLimitNotice {
                retry_after_secs: seconds,
                period_secs: self.runtime_limits.premium_speedup_notify_period_secs,
            });
        }
        let state = self.dc_states.entry(dc_id).or_default();
        let until = state
            .premium_wait_until_ms
            .map_or(deadline, |previous| previous.max(deadline));
        state.premium_wait_until_ms = Some(until);
        state.premium_restricted = true;
        state.aimd_connections =
            (state.aimd_connections / AIMD_MULTIPLICATIVE_DECREASE_DIVISOR).max(1);
        Ok(PremFloodOutcome {
            applied: true,
            wait_until_ms: Some(until),
            show_notice,
        })
    }

    pub fn on_premium_flood_wait(
        &mut self,
        dc_id: i32,
        seconds: u64,
        now_ms: u64,
    ) -> Result<PremFloodOutcome, SchedulerError> {
        self.apply_premium_flood_wait(dc_id, seconds, now_ms)
    }

    pub fn clear_premium_restriction(&mut self, dc_id: i32) {
        if let Some(state) = self.dc_states.get_mut(&dc_id) {
            state.premium_restricted = false;
        }
    }
}
