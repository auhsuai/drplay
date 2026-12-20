use std::collections::BTreeSet;

use super::super::config::AccountBudget;
use super::super::plan::LARGE_FILE_THRESHOLD_BYTES;
use super::types::{
    is_privileged, reservation_bytes_for, Grant, InFlightEntry, InFlightStats, RequestId,
    RequestKind, TransferRequest,
};
use super::{
    Scheduler, PLAYBACK_RESERVED_CONNECTIONS, PLAYBACK_SURPLUS_RELEASE_BUFFER_SECS,
};

impl Scheduler {
    pub(super) fn effective_dc(&self, request: &TransferRequest) -> i32 {
        self.file_dc_overrides
            .get(&request.file_key)
            .copied()
            .unwrap_or(request.dc_id)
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
}
