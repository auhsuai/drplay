//! Sports fixtures data layer (Slice Sports-A).
//!
//! Lists football fixtures for the tracked competitions from multiple
//! independent HTTP providers (ESPN scoreboard API, footybite.gd and the
//! Livescore public API), merges them into one flat, stable-id match list, and
//! exposes a basic HLS health probe for the per-match LED.

mod client;
mod commands;
pub(crate) use client::USER_AGENT;
mod discovery;
pub(crate) use health::parse_stream_inf;
mod error;
mod health;
mod league;
pub(crate) mod logo;
mod merge;
mod providers;
#[allow(dead_code)] // R2 wires the recorder into Tauri commands
mod recorder;
mod sources;
pub(crate) mod time;
mod types;

#[cfg(test)]
mod tests;

#[cfg(test)]
mod c4_tests;

#[cfg(test)]
mod recorder_tests;

#[allow(unused_imports)]
pub(crate) use commands::{
    __cmd__sports_list_matches, __cmd__sports_match_sources, __cmd__sports_open_stream,
    __cmd__sports_probe_health, __tauri_command_name_sports_list_matches,
    __tauri_command_name_sports_match_sources, __tauri_command_name_sports_open_stream,
    __tauri_command_name_sports_probe_health,
};
pub use commands::{
    sports_list_matches, sports_match_sources, sports_open_stream, sports_probe_health,
};
pub use logo::init_sports_logos_root;
pub(crate) use logo::SPORTS_LOGOS_DIR;
pub(crate) use sources::ResolvedSportsPlan;
pub use types::{
    SourceFailure, SportsHealth, SportsListResult, SportsMatch, SportsMatchSources,
    SportsStreamSource,
};
