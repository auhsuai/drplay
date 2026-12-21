//! Real grammers transport + transfer-facing transport traits (Slice B1).
//!
//! `GrammersTransferClient` keeps one long-lived grammers `Client`/session for
//! all transfer traffic (no per-chunk reconnect). It implements the scheduler
//! `UploadTransport`, `FileRefFetcher`, `CdnTransport` and the composite
//! `TransferTransport` used by the transfer service.
//!
//! # `media_only` status
//!
//! `grammers-mtsender` 0.12's `SenderPool::update_config` filters out
//! media-only DC options (`!option.media_only` entries), so this transport
//! calls `Client::invoke_in_dc(dc_id, ..)` over the regular DC connection for
//! that id. It therefore reports [`UploadTransport::supports_media_only`] as
//! `false`; the transfer service selects regular fallback routes and budgets
//! them with the documented lower regular caps instead of pretending to use
//! media-only endpoints.

use std::time::Duration;

mod cdn;
mod client;
mod errors;
mod traits;

pub use client::GrammersTransferClient;
pub use traits::{TransferDocumentMetadata, TransferTransport};
pub(crate) use errors::{
    cdn_redirect_from_tl, dc_options_json_from_tl, jsonvalue_to_json_string,
    map_cdn_invocation_error, map_upload_invocation_error, metadata_from_tl_document,
    parse_file_key,
};

/// Bounded outer timeout for each real grammers transfer RPC so a stuck
/// connection cannot pin a scheduler slot forever.
const TRANSFER_RPC_TIMEOUT: Duration = Duration::from_secs(30);
