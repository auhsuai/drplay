use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;

use serde::{Deserialize, Serialize};

use super::config::{
    select_dc_routes, select_dc_routes_with, AccountBudget, DcOptionInfo, DcRoute, RuntimeLimits,
    SchedulerConfig,
};
use super::plan::{is_valid_file_request, LARGE_FILE_THRESHOLD_BYTES};
use super::transport::{UploadError, UploadFileRequest};

pub type RequestId = u64;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Priority {
    P0,
    P1,
    P2,
    P3,
}

impl Priority {
    pub fn rank(self) -> u8 {
        match self {
            Self::P0 => 0,
            Self::P1 => 1,
            Self::P2 => 2,
            Self::P3 => 3,
        }
    }

    fn is_background(self) -> bool {
        matches!(self, Self::P2 | Self::P3)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestKind {
    Stream,
    Bulk,
    Scan,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferRequest {
    pub file_key: String,
    pub dc_id: i32,
    pub offset: u64,
    pub limit: u32,
    pub priority: Priority,
    pub kind: RequestKind,
    pub file_bitrate_bps: u64,
    pub file_size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Grant {
    pub id: RequestId,
    pub request: TransferRequest,
    pub route: DcRoute,
    pub granted_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SchedulerError {
    InvalidRequest(&'static str),
    UnknownRequest(RequestId),
    UnknownDc(i32),
}

impl fmt::Display for SchedulerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidRequest(reason) => write!(f, "invalid request: {reason}"),
            Self::UnknownRequest(id) => write!(f, "unknown request id: {id}"),
            Self::UnknownDc(dc) => write!(f, "unknown datacenter: {dc}"),
        }
    }
}

impl std::error::Error for SchedulerError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorAction {
    Requeued,
    Dropped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PremFloodOutcome {
    pub applied: bool,
    pub wait_until_ms: Option<u64>,
    pub show_notice: bool,
}

/// Payload surfaced to the UI when a free account hits
/// `FLOOD_PREMIUM_WAIT_X`, coalesced by the scheduler to at most once per
/// `upload_premium_speedup_notify_period`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PremiumLimitNotice {
    pub retry_after_secs: u64,
    pub period_secs: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FarSeekOutcome {
    pub is_far: bool,
    pub cancelled: Vec<RequestId>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InFlightStats {
    pub connections: usize,
    pub bytes: u64,
}

#[derive(Debug, Clone)]
struct PendingEntry {
    id: RequestId,
    request: TransferRequest,
    sequence: u64,
    attempts: u32,
}

#[derive(Debug, Clone)]
struct InFlightEntry {
    request: TransferRequest,
    granted_at_ms: u64,
    attempts: u32,
    sequence: u64,
}

#[derive(Debug, Clone)]
struct PlaybackState {
    file_key: String,
    dc_id: i32,
    bitrate_bps: u64,
    position_bytes: u64,
    buffer_ahead_secs: f64,
    downloads_frozen: bool,
}

#[derive(Debug, Clone)]
struct DcState {
    aimd_connections: usize,
    measured_throughput_bps: Option<u64>,
    consecutive_errors: u32,
    circuit_halved: bool,
    circuit_halved_at_ms: u64,
    recovery_successes: u32,
    flood_until_ms: Option<u64>,
    premium_wait_until_ms: Option<u64>,
    premium_restricted: bool,
}

impl Default for DcState {
    fn default() -> Self {
        Self {
            aimd_connections: AIMD_INITIAL_CONNECTIONS,
            measured_throughput_bps: None,
            consecutive_errors: 0,
            circuit_halved: false,
            circuit_halved_at_ms: 0,
            recovery_successes: 0,
            flood_until_ms: None,
            premium_wait_until_ms: None,
            premium_restricted: false,
        }
    }
}

struct LcgJitter {
    state: u64,
}

impl LcgJitter {
    fn seeded(seed: u64) -> Self {
        Self {
            state: seed ^ 0x9E37_79B9_7F4A_7C15,
        }
    }

    fn next(&mut self) -> u64 {
        self.state = self
            .state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (self.state >> 33) % (FLOOD_JITTER_MAX_MS + 1)
    }
}

fn is_privileged(request: &TransferRequest) -> bool {
    request.kind == RequestKind::Stream && request.priority.rank() <= Priority::P1.rank()
}

fn range_contains(offset: u64, limit: u32, position: u64) -> bool {
    position >= offset && position < offset.saturating_add(limit as u64)
}

fn reservation_bytes_for(bitrate_bps: u64, eff_byte_cap: u64) -> u64 {
    let rate = bitrate_bps
        .saturating_mul(PLAYBACK_BITRATE_MULTIPLIER)
        .saturating_div(8)
        .max(PLAYBACK_MIN_RESERVATION_BYTES_PER_SEC);
    let bytes = rate.saturating_mul(PLAYBACK_RESERVATION_LEAD_MS) / 1000;
    bytes.min(eff_byte_cap)
}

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

    pub fn with_jitter<F>(mut self, mut jitter: F) -> Self
    where
        F: FnMut() -> u64 + Send + 'static,
    {
        self.jitter = Box::new(move || jitter());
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

    pub fn playback_dc(&self) -> Option<i32> {
        self.playback.as_ref().map(|playback| playback.dc_id)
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

    pub fn set_playback(&mut self, file_key: &str, dc_id: i32, bitrate_bps: u64) {
        self.playback = Some(PlaybackState {
            file_key: file_key.to_string(),
            dc_id,
            bitrate_bps,
            position_bytes: 0,
            buffer_ahead_secs: 0.0,
            downloads_frozen: true,
        });
    }

    pub fn clear_playback(&mut self) {
        self.playback = None;
        for state in self.dc_states.values_mut() {
            state.premium_restricted = false;
        }
    }

    /// Applies buffer hysteresis: `< 10s` freezes downloads, and once frozen
    /// they stay frozen until the buffer is strictly `> 30s`.
    pub fn note_buffer_ahead_secs(&mut self, secs: f64) {
        if let Some(playback) = &mut self.playback {
            playback.buffer_ahead_secs = secs;
            if secs < PLAYBACK_LOW_BUFFER_SECS {
                playback.downloads_frozen = true;
            } else if playback.downloads_frozen && secs > PLAYBACK_RESUME_BUFFER_SECS {
                playback.downloads_frozen = false;
            }
        }
    }

    pub fn note_playback_position(&mut self, offset: u64) {
        if let Some(playback) = &mut self.playback {
            playback.position_bytes = offset;
        }
    }

    /// Far seek (distance >= [`FAR_SEEK_THRESHOLD_BYTES`]) cancels queued and
    /// in-flight stream requests of this file that do not cover `new_offset`.
    /// P2/P3 downloads are never cancelled; P1 seek requests are admitted
    /// before P2 by normal priority ordering.
    pub fn far_seek(&mut self, file_key: &str, new_offset: u64, _now_ms: u64) -> FarSeekOutcome {
        let current_position = self
            .playback
            .as_ref()
            .filter(|p| p.file_key == file_key)
            .map(|p| p.position_bytes)
            .unwrap_or(0);
        let is_far = new_offset.abs_diff(current_position) >= FAR_SEEK_THRESHOLD_BYTES;
        if let Some(playback) = &mut self.playback {
            if playback.file_key == file_key {
                playback.position_bytes = new_offset;
            }
        }
        let mut cancelled = Vec::new();
        if is_far {
            self.queued.retain(|entry| {
                let stale = entry.request.file_key == file_key
                    && entry.request.kind == RequestKind::Stream
                    && !range_contains(entry.request.offset, entry.request.limit, new_offset);
                if stale {
                    cancelled.push(entry.id);
                }
                !stale
            });
            let stale_in_flight: Vec<RequestId> = self
                .in_flight
                .iter()
                .filter(|(_, entry)| {
                    entry.request.file_key == file_key
                        && entry.request.kind == RequestKind::Stream
                        && !range_contains(entry.request.offset, entry.request.limit, new_offset)
                })
                .map(|(id, _)| *id)
                .collect();
            for id in stale_in_flight {
                self.in_flight.remove(&id);
                cancelled.push(id);
            }
            cancelled.sort_unstable();
        }
        FarSeekOutcome { is_far, cancelled }
    }

    fn effective_dc(&self, request: &TransferRequest) -> i32 {
        self.file_dc_overrides
            .get(&request.file_key)
            .copied()
            .unwrap_or(request.dc_id)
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
            let reason = if request.offset % super::plan::FILE_OFFSET_ALIGNMENT_BYTES != 0 {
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
                .map_or(true, |p| p.file_key != request.file_key)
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

    fn sort_queue(&mut self) {
        let playback_dc = self.playback.as_ref().map(|p| p.dc_id);
        let mut pending = std::mem::take(&mut self.queued);
        pending.sort_by_key(|entry| {
            let dc_id = self.effective_dc(&entry.request);
            let dc_rank = if Some(dc_id) == playback_dc { 0u8 } else { 1u8 };
            (entry.request.priority.rank(), dc_rank, entry.sequence)
        });
        self.queued = pending;
    }

    pub fn next_grant(&mut self, now_ms: u64) -> Option<Grant> {
        self.sort_queue();
        let index = self
            .queued
            .iter()
            .position(|entry| self.can_admit(&entry.request, now_ms))?;
        let entry = self.queued.remove(index);
        let dc_id = self.effective_dc(&entry.request);
        let route = self.routes.get(&dc_id)?.clone();
        let mut request = entry.request;
        request.dc_id = dc_id;
        self.in_flight.insert(
            entry.id,
            InFlightEntry {
                request: request.clone(),
                granted_at_ms: now_ms,
                attempts: entry.attempts,
                sequence: entry.sequence,
            },
        );
        Some(Grant {
            id: entry.id,
            request,
            route,
            granted_at_ms: now_ms,
        })
    }

    pub fn poll(&mut self, now_ms: u64) -> Vec<Grant> {
        let mut grants = Vec::new();
        while let Some(grant) = self.next_grant(now_ms) {
            grants.push(grant);
        }
        grants
    }

    fn can_admit(&self, request: &TransferRequest, now_ms: u64) -> bool {
        let dc_id = self.effective_dc(request);
        if !self.routes.contains_key(&dc_id) {
            return false;
        }
        let Some(state) = self.dc_states.get(&dc_id) else {
            return false;
        };
        if state.flood_until_ms.is_some_and(|until| now_ms < until) {
            return false;
        }
        if state.premium_wait_until_ms.is_some_and(|until| now_ms < until) {
            return false;
        }
        if request.priority.is_background() && self.downloads_frozen() {
            return false;
        }

        if matches!(request.kind, RequestKind::Bulk | RequestKind::Scan) {
            let large = request.file_size >= LARGE_FILE_THRESHOLD_BYTES;
            let mut active_files: BTreeSet<&str> = BTreeSet::new();
            for entry in self.in_flight.values() {
                if entry.request.dc_id == dc_id
                    && matches!(entry.request.kind, RequestKind::Bulk | RequestKind::Scan)
                    && (entry.request.file_size >= LARGE_FILE_THRESHOLD_BYTES) == large
                {
                    active_files.insert(entry.request.file_key.as_str());
                }
            }
            if !active_files.contains(request.file_key.as_str()) {
                let max_files = self.runtime_limits.queue_limit_for_file(request.file_size);
                if active_files.len() >= max_files {
                    return false;
                }
            }
        }

        let eff_conn_cap = self.effective_connection_cap(dc_id);
        let eff_byte_cap = self.effective_byte_cap(dc_id);
        let global = AccountBudget::global(self.premium);
        let limit = request.limit as u64;

        let total_conns = self.in_flight.len();
        let total_bytes: u64 = self
            .in_flight
            .values()
            .map(|entry| entry.request.limit as u64)
            .sum();
        let mut dc_conns = 0usize;
        let mut dc_bytes = 0u64;
        let mut privileged_conns = 0usize;
        let mut privileged_bytes = 0u64;
        let mut stream_conns = 0usize;
        let mut stream_bytes = 0u64;
        for entry in self
            .in_flight
            .values()
            .filter(|entry| entry.request.dc_id == dc_id)
        {
            let bytes = entry.request.limit as u64;
            dc_conns += 1;
            dc_bytes += bytes;
            if is_privileged(&entry.request) {
                privileged_conns += 1;
                privileged_bytes += bytes;
            }
            if entry.request.kind == RequestKind::Stream {
                stream_conns += 1;
                stream_bytes += bytes;
            }
        }
        if total_conns + 1 > global.max_connections {
            return false;
        }
        if total_bytes + limit > global.max_in_flight_bytes {
            return false;
        }
        if dc_conns + 1 > eff_conn_cap || dc_bytes + limit > eff_byte_cap {
            return false;
        }

        let playback_here = self
            .playback
            .as_ref()
            .filter(|playback| playback.dc_id == dc_id);
        let restricted = state.premium_restricted && !self.premium;
        if is_privileged(request) {
            if restricted {
                if let Some(playback) = playback_here {
                    let reserved = reservation_bytes_for(playback.bitrate_bps, eff_byte_cap);
                    if stream_conns + 1 > PLAYBACK_RESERVED_CONNECTIONS {
                        return false;
                    }
                    if stream_bytes + limit > reserved {
                        return false;
                    }
                }
            }
            true
        } else {
            let (reserved_bytes, reserved_conns) = match playback_here {
                Some(playback)
                    if playback.buffer_ahead_secs <= PLAYBACK_SURPLUS_RELEASE_BUFFER_SECS =>
                {
                    (
                        reservation_bytes_for(playback.bitrate_bps, eff_byte_cap),
                        PLAYBACK_RESERVED_CONNECTIONS,
                    )
                }
                _ => (0, 0),
            };
            let nonprivileged_conns = dc_conns - privileged_conns;
            let nonprivileged_bytes = dc_bytes - privileged_bytes;
            if nonprivileged_conns + 1 + reserved_conns > eff_conn_cap {
                return false;
            }
            if nonprivileged_bytes + limit > eff_byte_cap.saturating_sub(reserved_bytes) {
                return false;
            }
            true
        }
    }

    pub fn in_flight(&self) -> Vec<RequestId> {
        self.in_flight.keys().copied().collect()
    }

    pub fn queued_count(&self) -> usize {
        self.queued.len()
    }

    pub fn in_flight_stats(&self, dc_id: i32) -> InFlightStats {
        let mut stats = InFlightStats::default();
        for entry in self.in_flight.values() {
            if entry.request.dc_id == dc_id {
                stats.connections += 1;
                stats.bytes += entry.request.limit as u64;
            }
        }
        stats
    }

    pub fn queue_active_files(&self, dc_id: i32) -> (usize, usize) {
        let mut small: BTreeSet<&str> = BTreeSet::new();
        let mut large: BTreeSet<&str> = BTreeSet::new();
        for entry in self.in_flight.values() {
            if entry.request.dc_id == dc_id
                && matches!(entry.request.kind, RequestKind::Bulk | RequestKind::Scan)
            {
                if entry.request.file_size >= LARGE_FILE_THRESHOLD_BYTES {
                    large.insert(entry.request.file_key.as_str());
                } else {
                    small.insert(entry.request.file_key.as_str());
                }
            }
        }
        (small.len(), large.len())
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
            if elapsed > 0 {
                state.measured_throughput_bps = Some(bytes.saturating_mul(1000) / elapsed);
            }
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

    pub fn downloads_frozen(&self) -> bool {
        self.playback
            .as_ref()
            .map(|playback| playback.downloads_frozen)
            .unwrap_or(false)
    }

    pub fn playback_reserved_bytes(&self) -> u64 {
        let Some(playback) = &self.playback else {
            return 0;
        };
        if playback.buffer_ahead_secs > PLAYBACK_SURPLUS_RELEASE_BUFFER_SECS {
            return 0;
        }
        reservation_bytes_for(playback.bitrate_bps, self.effective_byte_cap(playback.dc_id))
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
