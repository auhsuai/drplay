use std::fmt;

use serde::{Deserialize, Serialize};

use super::super::config::DcRoute;
use super::{
    AIMD_INITIAL_CONNECTIONS, FLOOD_JITTER_MAX_MS, PLAYBACK_BITRATE_MULTIPLIER,
    PLAYBACK_MIN_RESERVATION_BYTES_PER_SEC, PLAYBACK_RESERVATION_LEAD_MS,
};

pub type RequestId = u64;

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

    pub(super) fn is_background(self) -> bool {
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
pub(super) struct PendingEntry {
    pub(super) id: RequestId,
    pub(super) request: TransferRequest,
    pub(super) sequence: u64,
    pub(super) attempts: u32,
}

#[derive(Debug, Clone)]
pub(super) struct InFlightEntry {
    pub(super) request: TransferRequest,
    pub(super) granted_at_ms: u64,
    pub(super) attempts: u32,
    pub(super) sequence: u64,
}

#[derive(Debug, Clone)]
pub(super) struct PlaybackState {
    pub(super) file_key: String,
    pub(super) dc_id: i32,
    pub(super) bitrate_bps: u64,
    pub(super) position_bytes: u64,
    pub(super) buffer_ahead_secs: f64,
    pub(super) downloads_frozen: bool,
}

#[derive(Debug, Clone)]
pub(super) struct DcState {
    pub(super) aimd_connections: usize,
    pub(super) measured_throughput_bps: Option<u64>,
    pub(super) consecutive_errors: u32,
    pub(super) circuit_halved: bool,
    pub(super) circuit_halved_at_ms: u64,
    pub(super) recovery_successes: u32,
    pub(super) flood_until_ms: Option<u64>,
    pub(super) premium_wait_until_ms: Option<u64>,
    pub(super) premium_restricted: bool,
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

pub(super) struct LcgJitter {
    pub(super) state: u64,
}

impl LcgJitter {
    pub(super) fn seeded(seed: u64) -> Self {
        Self {
            state: seed ^ 0x9E37_79B9_7F4A_7C15,
        }
    }

    pub(super) fn next(&mut self) -> u64 {
        self.state = self
            .state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (self.state >> 33) % (FLOOD_JITTER_MAX_MS + 1)
    }
}

pub(super) fn is_privileged(request: &TransferRequest) -> bool {
    request.kind == RequestKind::Stream && request.priority.rank() <= Priority::P1.rank()
}

pub(super) fn range_contains(offset: u64, limit: u32, position: u64) -> bool {
    position >= offset && position < offset.saturating_add(limit as u64)
}

pub(super) fn reservation_bytes_for(bitrate_bps: u64, eff_byte_cap: u64) -> u64 {
    let rate = bitrate_bps
        .saturating_mul(PLAYBACK_BITRATE_MULTIPLIER)
        .saturating_div(8)
        .max(PLAYBACK_MIN_RESERVATION_BYTES_PER_SEC);
    let bytes = rate.saturating_mul(PLAYBACK_RESERVATION_LEAD_MS) / 1000;
    bytes.min(eff_byte_cap)
}

