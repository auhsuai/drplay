use std::collections::{BTreeMap, HashMap};

use super::config::{
    select_dc_routes_with, AccountBudget, DcOptionInfo, DcRoute, RuntimeLimits, SchedulerConfig,
};
use super::plan::is_valid_file_request;
use super::transport::{UploadError, UploadFileRequest};

mod admission;
mod playback;
mod types;
pub use types::{
    ErrorAction, FarSeekOutcome, Grant, InFlightStats, PremFloodOutcome, PremiumLimitNotice,
    Priority, RequestId, RequestKind, SchedulerError, TransferRequest,
};
use types::{DcState, InFlightEntry, LcgJitter, PendingEntry, PlaybackState};

/// Playback reservation floor: 512 KiB/s.
pub const PLAYBACK_MIN_RESERVATION_BYTES_PER_SEC: u64 = 512 * 1024;
/// Playback reservation is 2x the file bitrate.
pub const PLAYBACK_BITRATE_MULTIPLIER: u64 = 2;
/// Convert the reservation rate into in-flight bytes using one second of lead.
pub const PLAYBACK_RESERVATION_LEAD_MS: u64 = 1000;
/// Connections held back for playback streams on the playback DC.
pub const PLAYBACK_RESERVED_CONNECTIONS: usize = 1;
/// Buffer below this many seconds freezes P2/P3.
pub const PLAYBACK_LOW_BUFFER_SECS: f64 = 10.0;
/// Once frozen, P2/P3 stay frozen until buffer is strictly above this.
pub const PLAYBACK_RESUME_BUFFER_SECS: f64 = 30.0;
/// Buffer strictly above this releases the playback reservation surplus to downloads.
pub const PLAYBACK_SURPLUS_RELEASE_BUFFER_SECS: f64 = 60.0;
/// Seek distance at/above which stale stream requests are cancelled.
pub const FAR_SEEK_THRESHOLD_BYTES: u64 = 512 * 1024;
/// Maximum random jitter added to flood waits.
pub const FLOOD_JITTER_MAX_MS: u64 = 250;
/// AIMD connection limit at start of a DC's life (modest, below tier cap).
pub const AIMD_INITIAL_CONNECTIONS: usize = 2;
pub const AIMD_ADDITIVE_INCREASE_STEP: usize = 1;
pub const AIMD_MULTIPLICATIVE_DECREASE_DIVISOR: usize = 2;
/// Consecutive retryable errors that halve a DC's budget.
pub const CIRCUIT_BREAKER_ERROR_THRESHOLD: u32 = 3;
/// Cooldown before successes can count toward closing the breaker.
pub const CIRCUIT_BREAKER_COOLDOWN_MS: u64 = 30_000;
/// Successes after cooldown required to restore full budget.
pub const CIRCUIT_BREAKER_RECOVERY_SUCCESSES: u32 = 2;
/// Total attempts per request before it is dropped.
pub const MAX_REQUEST_ATTEMPTS: u32 = 5;

pub struct Scheduler {
    runtime_limits: RuntimeLimits,
    routes: BTreeMap<i32, DcRoute>,
    premium: bool,
    dc_states: BTreeMap<i32, DcState>,
    queued: Vec<PendingEntry>,
    in_flight: BTreeMap<RequestId, InFlightEntry>,
    next_id: RequestId,
    next_sequence: u64,
    playback: Option<PlaybackState>,
    last_premium_notice_ms: Option<u64>,
    pending_premium_notice: Option<PremiumLimitNotice>,
    allow_media_only_routes: bool,
    file_dc_overrides: HashMap<String, i32>,
    jitter: Box<dyn FnMut() -> u64 + Send>,
}

impl Scheduler {
    pub fn new(config: SchedulerConfig, premium: bool, now_ms: u64) -> Self {
        let mut lcg = LcgJitter::seeded(now_ms);
        let routes: BTreeMap<i32, DcRoute> = config
            .dc_routes
            .iter()
            .map(|route| (route.dc_id, route.clone()))
            .collect();
        let mut dc_states = BTreeMap::new();
        for dc_id in routes.keys() {
            dc_states.insert(*dc_id, DcState::default());
        }
        Self {
            runtime_limits: config.runtime_limits,
            routes,
            premium,
            dc_states,
            queued: Vec::new(),
            in_flight: BTreeMap::new(),
            next_id: 1,
            next_sequence: 0,
            playback: None,
            last_premium_notice_ms: None,
            pending_premium_notice: None,
            allow_media_only_routes: true,
            file_dc_overrides: HashMap::new(),
            jitter: Box::new(move || lcg.next()),
        }
    }

    pub fn with_jitter<F>(mut self, jitter: F) -> Self
    where
        F: FnMut() -> u64 + Send + 'static,
    {
        self.jitter = Box::new(jitter);
        self
    }

    /// Real transports that cannot connect to media-only DC endpoints budget
    /// every route with the conservative regular-route caps.
    pub fn with_media_only_supported(mut self, supported: bool) -> Self {
        self.allow_media_only_routes = supported;
        self
    }

    /// Drains the premium-limit notice coalesced by the scheduler, if any.
    pub fn take_premium_notice(&mut self) -> Option<PremiumLimitNotice> {
        self.pending_premium_notice.take()
    }

    fn next_jitter_ms(&mut self) -> u64 {
        ((self.jitter)()).min(FLOOD_JITTER_MAX_MS)
    }

    pub fn runtime_limits(&self) -> RuntimeLimits {
        self.runtime_limits
    }

    pub fn is_premium(&self) -> bool {
        self.premium
    }

    /// Live account tier change. Budgets are recomputed from the tier on every
    /// admission; in-flight requests are never cancelled, new grants are
    /// clamped until in-flight usage falls back within the lower caps.
    /// Upgrading clears premium-flood restrictions.
    pub fn set_premium(&mut self, premium: bool) {
        if self.premium == premium {
            return;
        }
        self.premium = premium;
        if premium {
            for state in self.dc_states.values_mut() {
                state.premium_wait_until_ms = None;
                state.premium_restricted = false;
            }
        }
    }

    pub fn update_dc_options(&mut self, options: &[DcOptionInfo]) {
        let selected = select_dc_routes_with(options, self.allow_media_only_routes);
        let mut routes = BTreeMap::new();
        for route in selected {
            self.dc_states.entry(route.dc_id).or_default();
            routes.insert(route.dc_id, route);
        }
        self.routes = routes;
    }

    pub fn enqueue(
        &mut self,
        request: TransferRequest,
        _now_ms: u64,
    ) -> Result<RequestId, SchedulerError> {
        if request.file_key.is_empty() {
            return Err(SchedulerError::InvalidRequest("empty file_key"));
        }
        if !is_valid_file_request(request.offset, request.limit) {
            let reason = if !request.offset.is_multiple_of(super::plan::FILE_OFFSET_ALIGNMENT_BYTES) {
                "unaligned offset"
            } else {
                "invalid limit or 1 MiB straddle"
            };
            return Err(SchedulerError::InvalidRequest(reason));
        }
        let dc_id = self.effective_dc(&request);
        if !self.routes.contains_key(&dc_id) {
            return Err(SchedulerError::UnknownDc(dc_id));
        }
        if request.kind == RequestKind::Stream
            && request.priority == Priority::P0
            && request.file_bitrate_bps > 0
            && self
                .playback
                .as_ref()
                .is_none_or(|p| p.file_key != request.file_key)
        {
            self.set_playback(&request.file_key, dc_id, request.file_bitrate_bps);
        }
        let id = self.next_id;
        self.next_id += 1;
        let sequence = self.next_sequence;
        self.next_sequence += 1;
        self.queued.push(PendingEntry {
            id,
            request,
            sequence,
            attempts: 0,
        });
        Ok(id)
    }


    pub fn to_upload_request(&self, grant: &Grant) -> UploadFileRequest {
        UploadFileRequest {
            dc_id: grant.route.dc_id,
            address: grant.route.address.clone(),
            port: grant.route.port,
            media_only: grant.route.media_only,
            file_key: grant.request.file_key.clone(),
            offset: grant.request.offset,
            limit: grant.request.limit,
            kind: grant.request.kind,
            file_reference: None,
        }
    }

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

    pub fn cancel(&mut self, id: RequestId, _now_ms: u64) -> Result<(), SchedulerError> {
        if let Some(position) = self.queued.iter().position(|entry| entry.id == id) {
            self.queued.remove(position);
            return Ok(());
        }
        if self.in_flight.remove(&id).is_some() {
            return Ok(());
        }
        Err(SchedulerError::UnknownRequest(id))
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

    pub fn aimd_connections(&self, dc_id: i32) -> usize {
        self.dc_states
            .get(&dc_id)
            .map(|state| state.aimd_connections)
            .unwrap_or(0)
    }

    pub fn effective_byte_cap(&self, dc_id: i32) -> u64 {
        let Some(route) = self.routes.get(&dc_id) else {
            return 0;
        };
        let mut bytes = route.budget(self.premium).max_in_flight_bytes;
        if self.circuit_halved(dc_id) {
            bytes /= 2;
        }
        bytes
    }

    pub fn effective_connection_cap(&self, dc_id: i32) -> usize {
        let Some(route) = self.routes.get(&dc_id) else {
            return 0;
        };
        let state = self.dc_states.get(&dc_id);
        let aimd = state
            .map(|state| state.aimd_connections)
            .unwrap_or(AIMD_INITIAL_CONNECTIONS);
        let base = route.budget(self.premium).max_connections.min(aimd);
        if self.circuit_halved(dc_id) {
            (base / 2).max(1)
        } else {
            base
        }
    }

    pub fn circuit_halved(&self, dc_id: i32) -> bool {
        self.dc_states
            .get(&dc_id)
            .map(|state| state.circuit_halved)
            .unwrap_or(false)
    }

    pub fn measured_throughput_bps(&self, dc_id: i32) -> Option<u64> {
        self.dc_states
            .get(&dc_id)
            .and_then(|state| state.measured_throughput_bps)
    }

    pub fn file_dc(&self, file_key: &str) -> Option<i32> {
        self.file_dc_overrides.get(file_key).copied()
    }

    pub fn route_budget(&self, dc_id: i32, premium: bool) -> Option<AccountBudget> {
        self.routes.get(&dc_id).map(|route| route.budget(premium))
    }

    pub fn global_budget(&self, premium: bool) -> AccountBudget {
        AccountBudget::global(premium)
    }

    pub fn premium_restricted(&self, dc_id: i32) -> bool {
        self.dc_states
            .get(&dc_id)
            .map(|state| state.premium_restricted && !self.premium)
            .unwrap_or(false)
    }

    pub fn flood_until(&self, dc_id: i32) -> Option<u64> {
        self.dc_states.get(&dc_id).and_then(|s| s.flood_until_ms)
    }

    pub fn premium_wait_until(&self, dc_id: i32) -> Option<u64> {
        self.dc_states
            .get(&dc_id)
            .and_then(|s| s.premium_wait_until_ms)
    }
}
