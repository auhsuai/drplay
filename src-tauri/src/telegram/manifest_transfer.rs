//! Shared preparation and byte mapping for manifest-backed transfers.

use crate::telegram::manifest_range::ManifestPart;
use crate::telegram::send::{DriveTelegramCopyManifest, ManifestPart as SendManifestPart};
use crate::telegram::transfer::{TransferError, TransferService};
use crate::telegram::transport::TransferTransport;

use super::transfer::transfer_file_key;

/// Disk-backed sparse cache entry for one part of a manifest transfer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreparedManifestPart {
    pub(crate) message_id: i32,
    pub(crate) size: u64,
    pub(crate) file_key: String,
}

pub(crate) fn sorted_manifest_parts(parts: &[SendManifestPart]) -> Vec<SendManifestPart> {
    let mut ordered = parts.to_vec();
    ordered.sort_by_key(|part| part.index);
    ordered
}

/// Prepares a disk-backed sparse cache entry for every part and checks its
/// Telegram metadata size against the manifest before any byte is transferred.
pub(crate) async fn prepare_manifest_parts<T: TransferTransport>(
    transfer: &TransferService<T>,
    peer_id: i64,
    manifest: &DriveTelegramCopyManifest,
    scope: &str,
) -> Result<Vec<PreparedManifestPart>, TransferError> {
    let parts = sorted_manifest_parts(&manifest.parts);
    let mut prepared = Vec::with_capacity(parts.len());
    for part in parts {
        let entry = transfer
            .prepare_transfer_for_copy(peer_id, part.message_id, scope, 0)
            .await?;
        if entry.metadata.size != part.size {
            return Err(TransferError::Protocol(format!(
                "part {} message {} is {} bytes, manifest expects {}",
                part.index, part.message_id, entry.metadata.size, part.size
            )));
        }
        let file_key = if entry.file_key.is_empty() {
            transfer_file_key(peer_id, part.message_id)
        } else {
            entry.file_key
        };
        prepared.push(PreparedManifestPart {
            message_id: part.message_id,
            size: part.size,
            file_key,
        });
    }
    Ok(prepared)
}

pub(crate) fn map_manifest_parts(parts: &[PreparedManifestPart]) -> Vec<ManifestPart> {
    parts
        .iter()
        .map(|part| ManifestPart {
            message_id: part.message_id,
            size: part.size,
        })
        .collect()
}
