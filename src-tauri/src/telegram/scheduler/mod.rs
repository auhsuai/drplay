//! Telegram stream/download scheduler core (Slice A1).
//!
//! Pure, deterministic decision layer shared by all Telegram traffic:
//! `upload.getFile` request planning, runtime appConfig limits, per-DC route
//! selection, account/tier budgets, playback reservation, flood handling,
//! AIMD connection scaling and per-DC circuit breaking.
//!
//! # grammers 0.12 `media_only` limitation
//!
//! `grammers-mtsender` 0.12 `SenderPool::update_config` filters out
//! `media_only` DC options (`!option.media_only && !option.tcpo_only &&
//! option.r#static`), and `grammers-session::DcOption` stores only one
//! endpoint per DC id with no `media_only` flag. This crate therefore cannot
//! select a media-only DC route through the existing sender pool. The
//! scheduler keeps route selection as a pure layer ([`select_dc_routes`] /
//! [`select_dc_routes_with`]) fed by this account's own `help.getConfig`
//! `dc_options`, never hardcoded IPs. Transports declare whether they can use
//! media-only endpoints via [`UploadTransport::supports_media_only`]; the real
//! grammers transport returns `false`, so the service selects regular
//! fallback routes (`media_only = false`) and budgets them with the lower
//! regular caps. Only transports that really dial media-only endpoints (and
//! test fakes that opt in) get full media-only tier caps.
//!
//! Time is injected as monotonic milliseconds (`now_ms: u64`) so all logic is
//! testable without sleeping.
//!
//! # Budget / reservation / flood model
//!
//! - Free: 4 connections and 2 MiB in flight per DC; Premium: 8 and 16 MiB.
//!   Global multi-DC caps are 2x those single-DC budgets. Regular fallback
//!   routes use half the media-only route caps. Effective connection caps are
//!   `min(route cap, AIMD connections)` and both caps are halved while a DC's
//!   circuit breaker is open.
//! - Playback reservation holds `max(2 * bitrate_bps / 8, 512 KiB/s) x 1s` of
//!   in-flight bytes plus 1 connection on the playback DC, clamped to the DC
//!   byte cap. Non-privileged requests (anything not P0/P1 stream) may use
//!   only the leftover. When buffer ahead is strictly `> 60s`, the
//!   reservation surplus is released and downloads may use the full hard
//!   caps until buffer falls back to `<= 60s`. Buffer `< 10s` freezes P2/P3
//!   until `> 30s`.
//! - FLOOD_WAIT blocks all priorities on that DC until `X + jitter` (jitter
//!   injected, clamped to `<= 250ms`), then priority order retries P0 first.
//!   FLOOD_PREMIUM_WAIT (free only) blocks the DC for `X + jitter` and then
//!   restricts P0/P1 streams to the playback reservation until playback ends,
//!   the account upgrades, or [`Scheduler::clear_premium_restriction`] is
//!   called. The premium notice is shown at most once per
//!   `upload_premium_speedup_notify_period` from runtime appConfig.
//! - AIMD starts at 2 connections, adds 1 per success (bounded by the route
//!   cap), and halves on transport error or flood (minimum 1). Three
//!   consecutive retryable errors halve a DC's budgets; after 30s cooldown,
//!   two successes restore full budget. Floods are flow control and do not
//!   open the breaker.
#![allow(dead_code, unused_imports)]

mod cache;
mod cdn;
mod config;
mod core;
mod file_ref;
mod plan;
mod transport;

pub use config::{
    parse_dc_options_json, select_dc_routes, select_dc_routes_with, AccountBudget, DcOptionInfo,
    DcRoute, RuntimeLimits, SchedulerConfig, DEFAULT_LARGE_QUEUE_MAX_ACTIVE,
    DEFAULT_PREMIUM_SPEEDUP_NOTIFY_PERIOD_SECS, DEFAULT_SMALL_QUEUE_MAX_ACTIVE,
    FREE_MAX_CONNECTIONS_PER_DC, FREE_MAX_IN_FLIGHT_BYTES_PER_DC,
    MULTI_DC_GLOBAL_BUDGET_MULTIPLIER, PREMIUM_MAX_CONNECTIONS_PER_DC,
    PREMIUM_MAX_IN_FLIGHT_BYTES_PER_DC,
};
pub use core::{
    ErrorAction, FarSeekOutcome, Grant, InFlightStats, PremFloodOutcome, PremiumLimitNotice,
    Priority, RequestKind, RequestId, Scheduler, SchedulerError, TransferRequest,
    AIMD_ADDITIVE_INCREASE_STEP, AIMD_INITIAL_CONNECTIONS, CIRCUIT_BREAKER_COOLDOWN_MS,
    CIRCUIT_BREAKER_ERROR_THRESHOLD, CIRCUIT_BREAKER_RECOVERY_SUCCESSES,
    FAR_SEEK_THRESHOLD_BYTES, FLOOD_JITTER_MAX_MS, MAX_REQUEST_ATTEMPTS,
    PLAYBACK_BITRATE_MULTIPLIER, PLAYBACK_LOW_BUFFER_SECS,
    PLAYBACK_MIN_RESERVATION_BYTES_PER_SEC, PLAYBACK_RESERVATION_LEAD_MS,
    PLAYBACK_RESERVED_CONNECTIONS, PLAYBACK_RESUME_BUFFER_SECS,
    PLAYBACK_SURPLUS_RELEASE_BUFFER_SECS,
};
pub use plan::{
    is_valid_file_request, plan_chunk_requests, validate_part_size, ChunkRequest, PlanError,
    BULK_PART_SIZE_BYTES, FILE_CHUNK_BOUNDARY_BYTES, FILE_OFFSET_ALIGNMENT_BYTES,
    LARGE_FILE_THRESHOLD_BYTES, STREAM_PART_SIZE_BYTES,
};
pub use transport::{
    BoxFut, TransportError, UploadError, UploadFileRequest, UploadTransport,
};
pub use cache::{
    ByteRange, CachedFile, SparseCacheError, SparseChunkCache, MAX_SPARSE_BITMAP_BYTES,
    SPARSE_CHUNK_SIZE_BYTES,
};
pub use cdn::{
    decrypt_cdn_chunk, CdnDownloader, CdnError, CdnFileHash, CdnFileResult, CdnRedirect,
    CdnTransport, CdnTransportError, CDN_HASH_BYTES, CDN_IV_BYTES, CDN_KEY_BYTES,
    CDN_MAX_REUPLOAD_RETRIES, CDN_REQUEST_LIMIT_BYTES,
};
pub use file_ref::{
    FileRefError, FileRefFetcher, FileRefKey, FileRefResolveError, FileRefResolver,
    FileReference,
};

#[cfg(test)]
mod tests;

#[cfg(test)]
#[path = "tests_cache.rs"]
mod tests_cache;

#[cfg(test)]
#[path = "tests_cdn.rs"]
mod tests_cdn;

#[cfg(test)]
#[path = "tests_file_ref.rs"]
mod tests_file_ref;

// Transfer service integration hooks exposed crate-wide (Slice B1).
pub use transport::UploadError as SchedulerUploadError;
