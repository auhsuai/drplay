use super::types::{
    range_contains, reservation_bytes_for, FarSeekOutcome, PlaybackState, RequestId, RequestKind,
};
use super::{
    Scheduler, FAR_SEEK_THRESHOLD_BYTES, PLAYBACK_LOW_BUFFER_SECS, PLAYBACK_RESUME_BUFFER_SECS,
    PLAYBACK_SURPLUS_RELEASE_BUFFER_SECS,
};

impl Scheduler {
    pub fn playback_dc(&self) -> Option<i32> {
        self.playback.as_ref().map(|playback| playback.dc_id)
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
}
