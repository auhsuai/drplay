//! On-device Google Drive -> Telegram copy (phase 1 single file <= 2 GiB - 1,
//! phase 2 splits larger files into ~1800 MiB parts + a manifest JSON).
//!
//! Pipeline:
//!
//! ```text
//! drive_telegram_copy_start
//!   -> Drive files.get (supportsAllDrives, explicit resourceKey header) + canDownload gate
//!   -> Telegram target peer/topic + posting permission check
//!   -> single file (<= 2 GiB - 1): loop 512 KiB parts, one document, no manifest
//!   -> split file (> 2 GiB - 1):
//!        bounded-memory drive Range pre-pass for SHA-256 whole file + per part
//!        upload each part (<name>.001, .002, ...) as its own document, checkpoint after each
//!        upload <name>.drplay-manifest.json last
//! ```
//!
//! Session persistence mirrors `telegram::copy`: atomic JSON under
//! `<app_data>/telegram/drive_telegram_copy_sessions`, keyed by account + copy
//! id, 7-day TTL. Completed sessions (and same-source/target sessions from the
//! local store) return the stored message id on retry. A split resume skips
//! parts that already have a message id and never re-uploads an existing
//! manifest; an unfinished single-file upload restarts from its first part.

mod commands;
mod drive;
mod engine;
mod grammers_sender;
mod manifest;
mod session;
mod types;

pub use commands::*;
#[allow(unused_imports)]
pub use manifest::*;
#[allow(unused_imports)]
pub use session::{
    DriveTelegramSessionKey, DriveTelegramSessionStore, PersistedDriveTelegramCopyStatus,
    PersistedDriveTelegramPart, PersistedDriveTelegramSession,
};
pub use types::*;

#[allow(unused_imports)]
pub(crate) use drive::{
    drive_media_url, drive_metadata_url, is_valid_drive_file_id, parse_drive_metadata,
    HttpDriveMediaSource,
};
#[allow(unused_imports)]
pub(crate) use engine::run_drive_telegram_copy;
#[allow(unused_imports)]
pub(crate) use grammers_sender::{
    build_send_media_request, classify_telegram_rpc_error, evaluate_send_permission,
    extract_sent_message_id, parse_target_peer, ChatSendPolicy, TargetPeerKind,
};

#[cfg(test)]
mod tests;
