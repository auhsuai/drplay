//! HHPanda / SieuTamPhim episode downloader.
//!
//! Downloads run through the existing localhost stream relay (one linear
//! request at a time), are paced by `throttle`, and reuse the shared
//! `file_download` cancel/pause registry so the existing DownloadDialog
//! pause/cancel commands address media downloads with the same `downloadId`.

mod commands;
mod engine;
mod playlist;
mod throttle;
mod types;

#[cfg(test)]
mod tests;

#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use engine::wait_cooldown;
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use throttle::{CooldownTracker, MediaThrottle, SleepFn, ThrottleConfig};

#[allow(unused_imports)]
pub use commands::{hhpanda_download_media, sieutamphim_download_media};

// `#[tauri::command]` generates wrapper/name macros in `commands`; re-export
// them here so `generate_handler![media_download::<command>]` resolves the path.
pub(crate) use commands::{
    __cmd__hhpanda_download_media, __cmd__sieutamphim_download_media,
    __tauri_command_name_hhpanda_download_media, __tauri_command_name_sieutamphim_download_media,
};
