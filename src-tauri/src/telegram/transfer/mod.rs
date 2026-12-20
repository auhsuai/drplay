//! Telegram transfer service (Slice B1): scheduler-driven streaming + download
//! engine shared by the future HTTP stream proxy (B2) and download commands.

mod cdn;
mod download;
mod service;
mod streaming;
mod types;
mod worker;

pub use service::TelegramTransferService;
pub use types::{
    parse_transfer_peer_id, system_clock_ms, transfer_file_key, ClockFn, PremiumNoticeSink,
    TelegramDownloadRequest, TelegramTransferMetadata, TransferError, TransferService,
};

#[cfg(test)]
#[path = "../transfer_tests.rs"]
pub(crate) mod tests;
