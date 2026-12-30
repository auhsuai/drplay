use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use bytes::Bytes;
use md5::{Digest, Md5};

use super::super::manifest_transfer::{prepare_manifest_parts, PreparedManifestPart};
use super::super::send::DriveTelegramCopyManifest;
use super::super::transfer::{
    parse_transfer_peer_id, TelegramTransferMetadata, TransferError, TransferService,
};
use super::super::transport::TransferTransport;
use super::manifest_source::{
    compute_manifest_md5, manifest_transfer_metadata,
};
use super::conflict::{
    find_file_conflict, is_folder_entry, is_identical_file, needs_identical_hash,
    next_keep_both_file_name,
};
use super::types::{
    CopyTuning, TelegramCopyConflictCandidate, TelegramCopyConflictInfo, TelegramCopyError,
    TelegramCopyInspectRequest, COPY_CHUNK_SIZE, COPY_SLICE_WAIT_POLL,
};
use crate::file_upload::{
    ChunkPrefetch, ChunkSource, DriveChildEntry, UploadControl, UploadError, UploadTransport,
};

/// Releases the per-copy RAM cache entry when the copy/operation leaves scope.
pub(super) struct RamFileGuard<'a, T: TransferTransport> {
    transfer: &'a TransferService<T>,
    file_key: String,
}

impl<'a, T: TransferTransport> RamFileGuard<'a, T> {
    pub(super) fn new(transfer: &'a TransferService<T>, file_key: String) -> Self {
        Self {
            transfer,
            file_key,
        }
    }
}

impl<T: TransferTransport> Drop for RamFileGuard<'_, T> {
    fn drop(&mut self) {
        self.transfer.release_ram_file(&self.file_key);
    }
}

static INSPECT_SCOPE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn next_inspect_scope() -> String {
    let seq = INSPECT_SCOPE_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("__inspect-{}-{seq}", std::process::id())
}

// ---------------------------------------------------------------------------
// Telegram-backed ChunkSource for the Drive upload engine
// ---------------------------------------------------------------------------

pub(super) struct TelegramCopySource<T: TransferTransport> {
    pub(super) transfer: Arc<TransferService<T>>,
    pub(super) file_key: String,
    pub(super) owner_id: String,
    pub(super) control: Arc<UploadControl>,
}

pub(super) fn map_transfer_error_to_upload(error: TransferError) -> UploadError {
    let code = error.code();
    match error {
        TransferError::Cancelled => UploadError::Cancelled,
        TransferError::Transport(_) => UploadError::Network {
            detail: "telegram transfer failed (network)".to_string(),
        },
        TransferError::Io { .. } | TransferError::Cache(_) => UploadError::Io {
            detail: format!("telegram transfer failed ({code})"),
        },
        _ => UploadError::InvalidResponse {
            detail: format!("telegram transfer failed ({code})"),
        },
    }
}

pub(super) async fn wait_bulk_slice<T: TransferTransport>(
    transfer: &TransferService<T>,
    file_key: &str,
    offset: u64,
    end: u64,
    owner_id: Option<&str>,
    control: Option<&Arc<UploadControl>>,
) -> Result<Vec<u8>, TransferError> {
    loop {
        if let Some(control) = control {
            if control.cancelled.load(Ordering::SeqCst) {
                return Err(TransferError::Cancelled);
            }
        }
        let result = if let Some(control) = control {
            let notified = control.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let wait = transfer.next_bulk_slice_wait_for(
                file_key,
                offset,
                end,
                COPY_SLICE_WAIT_POLL,
                owner_id,
            );
            tokio::select! {
                biased;
                _ = &mut notified => {
                    if control.cancelled.load(Ordering::SeqCst) {
                        return Err(TransferError::Cancelled);
                    }
                    continue;
                }
                result = wait => result,
            }
        } else {
            transfer
                .next_bulk_slice_wait_for(
                    file_key,
                    offset,
                    end,
                    COPY_SLICE_WAIT_POLL,
                    owner_id,
                )
                .await
        };
        match result {
            Ok(bytes) => return Ok(bytes),
            Err(TransferError::Waiting { .. }) => {}
            Err(err) => return Err(err),
        }
    }
}

impl<T: TransferTransport> ChunkSource for TelegramCopySource<T> {
    fn prefetch_at(&self, offset: u64, len: u64) -> Result<ChunkPrefetch, UploadError> {
        let capacity = usize::try_from(len).map_err(|_| UploadError::Io {
            detail: format!("a {len} byte chunk does not fit in memory"),
        })?;
        let transfer = Arc::clone(&self.transfer);
        let control = Arc::clone(&self.control);
        let owner_id = self.owner_id.clone();
        let file_key = self.file_key.clone();
        let handle = tokio::spawn(async move {
            let end = offset.checked_add(len).ok_or_else(|| UploadError::Io {
                detail: "telegram copy range overflow".to_string(),
            })?;
            let bytes = wait_bulk_slice(
                &transfer,
                &file_key,
                offset,
                end,
                Some(&owner_id),
                Some(&control),
            )
            .await
            .map_err(map_transfer_error_to_upload)?;
            if bytes.len() != capacity {
                return Err(UploadError::Io {
                    detail: format!(
                        "telegram copy produced {} bytes for a {len} byte chunk at offset {offset}",
                        bytes.len()
                    ),
                });
            }
            Ok(Bytes::from(bytes))
        });
        Ok(ChunkPrefetch::spawned(handle, offset, len))
    }
}

pub(super) async fn compute_track_md5<T: TransferTransport>(
    transfer: &TransferService<T>,
    file_key: &str,
    total_size: u64,
    owner_id: Option<&str>,
    control: Option<&Arc<UploadControl>>,
) -> Result<String, TransferError> {
    let mut hasher = Md5::new();
    let mut offset = 0u64;
    while offset < total_size {
        let end = (offset.saturating_add(COPY_CHUNK_SIZE)).min(total_size);
        let slice = wait_bulk_slice(transfer, file_key, offset, end, owner_id, control).await?;
        if slice.len() as u64 != end - offset {
            return Err(TransferError::Protocol(format!(
                "telegram returned {} bytes for range {offset}..{end}",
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

// ---------------------------------------------------------------------------
// Conflict inspection
// ---------------------------------------------------------------------------

pub(super) enum CopyHashSource<'a, T: TransferTransport> {
    Track {
        transfer: &'a TransferService<T>,
        file_key: &'a str,
    },
    Manifest {
        transfer: &'a TransferService<T>,
        parts: &'a [PreparedManifestPart],
    },
}

impl<T: TransferTransport> CopyHashSource<'_, T> {
    async fn compute_md5(
        &self,
        total_size: u64,
        owner_id: Option<&str>,
        control: Option<&Arc<UploadControl>>,
    ) -> Result<String, TransferError> {
        match self {
            Self::Track { transfer, file_key } => {
                compute_track_md5(transfer, file_key, total_size, owner_id, control).await
            }
            Self::Manifest { transfer, parts } => {
                compute_manifest_md5(transfer, parts, total_size, owner_id, control).await
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn build_conflict_info<T: TransferTransport>(
    hash_source: CopyHashSource<'_, T>,
    metadata: &TelegramTransferMetadata,
    entries: &[DriveChildEntry],
    owner_id: Option<&str>,
    control: Option<&Arc<UploadControl>>,
) -> Result<TelegramCopyConflictInfo, TelegramCopyError> {
    let existing_names: HashSet<String> = entries
        .iter()
        .filter(|entry| !is_folder_entry(entry))
        .map(|entry| entry.name.clone())
        .collect();
    let keep_both_name = next_keep_both_file_name(&metadata.file_name, &existing_names);
    let conflict = find_file_conflict(entries, &metadata.file_name).cloned();
    let mut local_md5: Option<String> = None;
    let mut identical = false;
    if let Some(candidate) = conflict.as_ref() {
        if needs_identical_hash(candidate, metadata.size) {
            match hash_source.compute_md5(metadata.size, owner_id, control).await {
                Ok(md5) => {
                    identical = is_identical_file(candidate, metadata.size, Some(&md5));
                    local_md5 = Some(md5);
                }
                Err(TransferError::Cancelled) => {
                    return Err(TelegramCopyError::Upload(UploadError::Cancelled))
                }
                Err(err) => {
                    // Mirrors the upload conflict flow: the dialog's identical
                    // label failing to hash must not block conflict reporting.
                    log::warn!(
                        "[telegram][copy] conflict hash failed track={}:{}: {}",
                        metadata.peer_id,
                        metadata.message_id,
                        err.code()
                    );
                }
            }
        }
    }
    Ok(TelegramCopyConflictInfo {
        file_name: metadata.file_name.clone(),
        mime_type: metadata.mime_type.clone(),
        size: metadata.size,
        md5: local_md5,
        conflict: conflict.map(|candidate| TelegramCopyConflictCandidate {
            file_id: candidate.id,
            name: candidate.name,
            mime_type: candidate.mime_type,
            size: candidate.size,
            md5_checksum: candidate.md5_checksum,
            modified_time: candidate.modified_time,
            identical,
        }),
        keep_both_name,
    })
}

pub async fn inspect_copy_with<T: TransferTransport, U: UploadTransport>(
    transfer: &TransferService<T>,
    upload_transport: &U,
    request: &TelegramCopyInspectRequest,
) -> Result<TelegramCopyConflictInfo, TelegramCopyError> {
    inspect_copy_with_tuning(
        transfer,
        upload_transport,
        request,
        &CopyTuning::default(),
    )
    .await
}

pub(crate) async fn inspect_copy_with_tuning<T: TransferTransport, U: UploadTransport>(
    transfer: &TransferService<T>,
    upload_transport: &U,
    request: &TelegramCopyInspectRequest,
    copy_tuning: &CopyTuning,
) -> Result<TelegramCopyConflictInfo, TelegramCopyError> {
    let peer_id = parse_transfer_peer_id(&request.peer_id)
        .ok_or_else(|| TelegramCopyError::InvalidRequest("invalid peer id".to_string()))?;
    let scope = next_inspect_scope();
    let prepared = transfer
        .prepare_transfer_for_copy(
            peer_id,
            request.message_id,
            &scope,
            copy_tuning.ram_threshold_bytes,
        )
        .await
        .map_err(TelegramCopyError::Transfer)?;
    let _ram_guard = RamFileGuard::new(transfer, prepared.file_key.clone());
    let entries = upload_transport
        .list_children(&request.parent_id, &request.token)
        .await
        .map_err(TelegramCopyError::Upload)?;
    build_conflict_info(
        CopyHashSource::Track {
            transfer,
            file_key: &prepared.file_key,
        },
        &prepared.metadata,
        &entries,
        None,
        None,
    )
    .await
}

pub async fn inspect_manifest_copy_with<T: TransferTransport, U: UploadTransport>(
    transfer: &TransferService<T>,
    upload_transport: &U,
    request: &TelegramCopyInspectRequest,
    manifest: &DriveTelegramCopyManifest,
) -> Result<TelegramCopyConflictInfo, TelegramCopyError> {
    inspect_manifest_copy_with_tuning(
        transfer,
        upload_transport,
        request,
        manifest,
        &CopyTuning::default(),
    )
    .await
}

pub(crate) async fn inspect_manifest_copy_with_tuning<T: TransferTransport, U: UploadTransport>(
    transfer: &TransferService<T>,
    upload_transport: &U,
    request: &TelegramCopyInspectRequest,
    manifest: &DriveTelegramCopyManifest,
    _copy_tuning: &CopyTuning,
) -> Result<TelegramCopyConflictInfo, TelegramCopyError> {
    let peer_id = parse_transfer_peer_id(&request.peer_id)
        .ok_or_else(|| TelegramCopyError::InvalidRequest("invalid peer id".to_string()))?;
    let message_id = request
        .manifest_message_id
        .unwrap_or(request.message_id);
    let metadata = manifest_transfer_metadata(peer_id, message_id, manifest);
    if metadata.size == 0 {
        return Err(TelegramCopyError::Upload(UploadError::EmptyFile));
    }
    let scope = next_inspect_scope();
    let parts = prepare_manifest_parts(transfer, peer_id, manifest, &scope)
        .await
        .map_err(TelegramCopyError::Transfer)?;
    let entries = upload_transport
        .list_children(&request.parent_id, &request.token)
        .await
        .map_err(TelegramCopyError::Upload)?;
    build_conflict_info(
        CopyHashSource::Manifest {
            transfer,
            parts: &parts,
        },
        &metadata,
        &entries,
        None,
        None,
    )
    .await
}
