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
mod recorder;
mod recording;
mod recordings_library;
mod sources;
pub(crate) mod time;
mod types;

#[cfg(test)]
mod tests;

#[cfg(test)]
mod c4_tests;

#[cfg(test)]
mod recorder_tests;

#[cfg(test)]
mod recording_tests;

#[cfg(test)]
mod recording_r3_tests;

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
#[allow(unused_imports)]
pub(crate) use recording::{
    __cmd__sports_recording_start, __cmd__sports_recording_stop, __cmd__sports_recordings_list,
    __tauri_command_name_sports_recording_start, __tauri_command_name_sports_recording_stop,
    __tauri_command_name_sports_recordings_list,
};
pub use recording::{
    sports_recording_start, sports_recording_stop, sports_recordings_list,
};
pub(crate) use recording::create_recording_manager;
#[allow(unused_imports)]
pub(crate) use recordings_library::{
    __cmd__sports_recordings_get_settings, __cmd__sports_recordings_saved_delete,
    __cmd__sports_recordings_saved_list, __cmd__sports_recordings_set_directory,
    __tauri_command_name_sports_recordings_get_settings,
    __tauri_command_name_sports_recordings_saved_delete,
    __tauri_command_name_sports_recordings_saved_list,
    __tauri_command_name_sports_recordings_set_directory,
};
pub use recordings_library::{
    sports_recordings_get_settings, sports_recordings_saved_delete,
    sports_recordings_saved_list, sports_recordings_set_directory,
};
pub use logo::init_sports_logos_root;
pub(crate) use logo::SPORTS_LOGOS_DIR;
pub(crate) use sources::ResolvedSportsPlan;
pub use types::{
    SourceFailure, SportsHealth, SportsListResult, SportsMatch, SportsMatchSources,
    SportsStreamSource,
};
