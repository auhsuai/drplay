//! Manifest-backed ChunkSource: maps virtual file offsets across the
//! concatenated parts and feeds the existing Drive upload engine.

use std::sync::Arc;

use bytes::Bytes;
use md5::{Digest, Md5};

use super::super::manifest_range::map_range;
use super::super::manifest_transfer::{map_manifest_parts, PreparedManifestPart};
use super::super::send::DriveTelegramCopyManifest;
use super::super::transfer::{
    TelegramTransferMetadata, TransferError, TransferService,
};
use super::super::transport::TransferTransport;
use super::source::{map_transfer_error_to_upload, wait_bulk_slice};
use super::types::COPY_CHUNK_SIZE;
use crate::file_upload::{ChunkPrefetch, ChunkSource, UploadControl, UploadError};

const DEFAULT_MANIFEST_MIME: &str = "application/octet-stream";

pub(super) fn manifest_transfer_metadata(
    peer_id: i64,
    message_id: i32,
    manifest: &DriveTelegramCopyManifest,
) -> TelegramTransferMetadata {
    let mime = manifest.mime_type.trim();
    TelegramTransferMetadata {
        peer_id,
        message_id,
        size: manifest.total_size,
        file_name: manifest.original_name.clone(),
        duration_secs: 0,
        bitrate_bps: 0,
        mime_type: if mime.is_empty() {
            DEFAULT_MANIFEST_MIME.to_string()
        } else {
            mime.to_string()
        },
    }
}

pub(super) struct ManifestCopySource<T: TransferTransport> {
    pub(super) transfer: Arc<TransferService<T>>,
    pub(super) parts: Arc<Vec<PreparedManifestPart>>,
    pub(super) owner_id: String,
    pub(super) control: Arc<UploadControl>,
}

pub(super) async fn read_manifest_range<T: TransferTransport>(
    transfer: &TransferService<T>,
    parts: &[PreparedManifestPart],
    start: u64,
    end: u64,
    owner_id: &str,
    control: Option<&Arc<UploadControl>>,
) -> Result<Vec<u8>, TransferError> {
    let mapped = map_manifest_parts(parts);
    let mut out = Vec::with_capacity((end.saturating_sub(start)) as usize);
    for segment in map_range(&mapped, start, end) {
        let part = parts
            .iter()
            .find(|part| part.message_id == segment.message_id)
            .ok_or_else(|| {
                TransferError::Protocol(format!(
                    "manifest part message {} is not prepared",
                    segment.message_id
                ))
            })?;
        let mut position = segment.offset;
        while position < segment.end {
            let bytes = wait_bulk_slice(
                transfer,
                &part.file_key,
                position,
                segment.end,
                Some(owner_id),
                control,
            )
            .await?;
            if bytes.is_empty() {
                return Err(TransferError::Protocol(format!(
                    "manifest part message {} returned no bytes at offset {position}",
                    segment.message_id
                )));
            }
            let remaining = segment.end - position;
            let take = (bytes.len() as u64).min(remaining) as usize;
            out.extend_from_slice(&bytes[..take]);
            position += take as u64;
        }
    }
    Ok(out)
}

pub(super) async fn compute_manifest_md5<T: TransferTransport>(
    transfer: &TransferService<T>,
    parts: &[PreparedManifestPart],
    total_size: u64,
    owner_id: Option<&str>,
    control: Option<&Arc<UploadControl>>,
) -> Result<String, TransferError> {
    let mut hasher = Md5::new();
    let mut offset = 0u64;
    let owner = owner_id.unwrap_or("");
    while offset < total_size {
        let end = offset.saturating_add(COPY_CHUNK_SIZE).min(total_size);
        let slice = read_manifest_range(transfer, parts, offset, end, owner, control).await?;
        if slice.len() as u64 != end - offset {
            return Err(TransferError::Protocol(format!(
                "manifest returned {} bytes for range {offset}..{end}",
                slice.len()
            )));
        }
        hasher.update(&slice);
        offset = end;
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    Ok(out)
}

impl<T: TransferTransport> ChunkSource for ManifestCopySource<T> {
    fn prefetch_at(&self, offset: u64, len: u64) -> Result<ChunkPrefetch, UploadError> {
        let capacity = usize::try_from(len).map_err(|_| UploadError::Io {
            detail: format!("a {len} byte chunk does not fit in memory"),
        })?;
        let transfer = Arc::clone(&self.transfer);
        let parts = Arc::clone(&self.parts);
        let control = Arc::clone(&self.control);
        let owner_id = self.owner_id.clone();
        let handle = tokio::spawn(async move {
            let end = offset.checked_add(len).ok_or_else(|| UploadError::Io {
                detail: "manifest copy range overflow".to_string(),
            })?;
            let bytes =
                read_manifest_range(&transfer, &parts, offset, end, &owner_id, Some(&control))
                    .await
                    .map_err(map_transfer_error_to_upload)?;
            if bytes.len() != capacity {
                return Err(UploadError::Io {
                    detail: format!(
                        "manifest copy produced {} bytes for a {len} byte chunk at offset {offset}",
                        bytes.len()
                    ),
                });
            }
            Ok(Bytes::from(bytes))
        });
        Ok(ChunkPrefetch::spawned(handle, offset, len))
    }
}
