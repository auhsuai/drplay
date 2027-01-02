//! HHPanda / SieuTamPhim episode downloader.
//!
//! Downloads run through the existing localhost stream relay (one linear
//! request at a time), are paced by `throttle`, and reuse the shared
//! `file_download` cancel/pause registry so the existing DownloadDialog
//! pause/cancel commands address media downloads with the same `downloadId`.

mod commands;
mod engine;
mod playlist;
mod source3;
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
pub use commands::{
    video_source_1_download_media, video_source_2_download_media, video_source_3_download_media,
};

#[allow(unused_imports)]
pub(crate) use playlist::{parse_hls_playlist, HlsKey, HlsPlan};
#[allow(unused_imports)]
pub(crate) use types::MediaDownloadError;

// `#[tauri::command]` generates wrapper/name macros in `commands`; re-export
// them here so `generate_handler![media_download::<command>]` resolves the path.
pub(crate) use commands::{
    __cmd__video_source_1_download_media, __cmd__video_source_2_download_media,
    __cmd__video_source_3_download_media,
    __tauri_command_name_video_source_1_download_media,
    __tauri_command_name_video_source_2_download_media,
    __tauri_command_name_video_source_3_download_media,
};
