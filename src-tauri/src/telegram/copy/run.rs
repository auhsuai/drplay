use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use super::super::transfer::{
    parse_transfer_peer_id, ClockFn, TransferError, TransferService,
};
use super::super::transport::TransferTransport;
use super::conflict::{find_file_conflict, is_folder_entry, next_keep_both_file_name};
use super::session::{CopySessionKey, CopySessionStore, PersistedCopySession};
use super::source::{
    build_conflict_info, compute_track_md5, map_transfer_error_to_upload, RamFileGuard,
    TelegramCopySource,
};
use super::types::{
    lock, CopyTuning, TelegramCopyConflictAction, TelegramCopyError, TelegramCopyOutcome,
    TelegramCopyRequest, SKIPPED_DUPLICATE_REASON,
};
use crate::file_upload::{
    release, try_register, upload_with_source, UploadError, UploadProgress, UploadRequest,
    UploadResult, UploadTokenSource, UploadTransport, UploadTuning, SESSION_DELETE_TIMEOUT,
};

// ---------------------------------------------------------------------------
// Runnable copy core (service-level, no Tauri runtime)
// ---------------------------------------------------------------------------

struct CopyRegistrationGuard {
    copy_id: String,
}

impl Drop for CopyRegistrationGuard {
    fn drop(&mut self) {
        release(&self.copy_id);
    }
}

#[derive(Default)]
struct RunSessionState {
    session_uri: Option<String>,
    client_generated_id: Option<String>,
}

async fn best_effort_delete_session<U: UploadTransport>(
    upload_transport: &U,
    session_uri: Option<&str>,
    token: &str,
) {
    let Some(session_uri) = session_uri else {
        return;
    };
    match tokio::time::timeout(
        SESSION_DELETE_TIMEOUT,
        upload_transport.delete_session(session_uri, token),
    )
    .await
    {
        Ok(Ok(())) => log::debug!("[telegram][copy] resumable session deleted"),
        Ok(Err(error)) => log::warn!(
            "[telegram][copy] resumable session delete failed: {}",
            error.code()
        ),
        Err(_) => log::warn!("[telegram][copy] resumable session delete timed out"),
    }
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub async fn run_copy_with_tuning<T: TransferTransport, U: UploadTransport>(
    transfer: Arc<TransferService<T>>,
    upload_transport: &U,
    token_source: Option<&dyn UploadTokenSource>,
    sessions: &CopySessionStore,
    request: TelegramCopyRequest,
    emit: &mut (dyn FnMut(UploadProgress) + Send),
    tuning: &UploadTuning,
    clock: &ClockFn,
) -> Result<TelegramCopyOutcome, TelegramCopyError> {
    run_copy_with_tunings(
        transfer,
        upload_transport,
        token_source,
        sessions,
        request,
        emit,
        tuning,
        &CopyTuning::default(),
        clock,
    )
    .await
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub async fn run_copy_with_tunings<T: TransferTransport, U: UploadTransport>(
    transfer: Arc<TransferService<T>>,
    upload_transport: &U,
    token_source: Option<&dyn UploadTokenSource>,
    sessions: &CopySessionStore,
    request: TelegramCopyRequest,
    emit: &mut (dyn FnMut(UploadProgress) + Send),
    tuning: &UploadTuning,
    copy_tuning: &CopyTuning,
    clock: &ClockFn,
) -> Result<TelegramCopyOutcome, TelegramCopyError> {
    if request.copy_id.trim().is_empty() {
        return Err(TelegramCopyError::InvalidRequest(
            "empty copy id".to_string(),
        ));
    }
    if request.conflict_action == TelegramCopyConflictAction::Skip {
        return Ok(TelegramCopyOutcome::Skipped {
            reason: SKIPPED_DUPLICATE_REASON.to_string(),
        });
    }
    let peer_id = parse_transfer_peer_id(&request.peer_id)
        .ok_or_else(|| TelegramCopyError::InvalidRequest("invalid peer id".to_string()))?;
    if request.parent_id.trim().is_empty() {
        return Err(TelegramCopyError::InvalidRequest(
            "empty parent id".to_string(),
        ));
    }
    if request.message_id < 0 {
        return Err(TelegramCopyError::InvalidRequest(
            "invalid message id".to_string(),
        ));
    }

    // Claim the id before the first await; the drop guard releases it on every
    // exit path (success, error, cancel, dropped future).
    let Some(control) = try_register(&request.copy_id) else {
        return Err(TelegramCopyError::AlreadyInProgress);
    };
    let _registration = CopyRegistrationGuard {
        copy_id: request.copy_id.clone(),
    };

    let prepared = transfer
        .prepare_transfer_for_copy(
            peer_id,
            request.message_id,
            &request.copy_id,
            copy_tuning.ram_threshold_bytes,
        )
        .await
        .map_err(TelegramCopyError::Transfer)?;
    let metadata = prepared.metadata;
    if metadata.size == 0 {
        return Err(TelegramCopyError::Upload(UploadError::EmptyFile));
    }
    let file_key = prepared.file_key;
    let _ram_guard = RamFileGuard::new(transfer.as_ref(), file_key.clone());

    let mut target_name = metadata.file_name.clone();
    let mut replace_file_id: Option<String> = None;
    match request.conflict_action {
        TelegramCopyConflictAction::Ask => {
            let entries = upload_transport
                .list_children(&request.parent_id, &request.token)
                .await
                .map_err(TelegramCopyError::Upload)?;
            if find_file_conflict(&entries, &metadata.file_name).is_some() {
                let info = match build_conflict_info(
                    &transfer,
                    &file_key,
                    &metadata,
                    &entries,
                    Some(&request.copy_id),
                    Some(&control),
                )
                .await
                {
                    Ok(info) => info,
                    Err(error) => {
                        transfer.cancel_copy_requests(&request.copy_id);
                        transfer.release_ram_file(&file_key);
                        return Err(error);
                    }
                };
                return Ok(TelegramCopyOutcome::Conflict { info });
            }
        }
        TelegramCopyConflictAction::Skip => unreachable!("handled before metadata"),
        TelegramCopyConflictAction::Replace => {
            replace_file_id = match request
                .replace_file_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                Some(id) => Some(id.to_string()),
                None => {
                    let entries = upload_transport
                        .list_children(&request.parent_id, &request.token)
                        .await
                        .map_err(TelegramCopyError::Upload)?;
                    find_file_conflict(&entries, &metadata.file_name).map(|entry| entry.id.clone())
                }
            };
        }
        TelegramCopyConflictAction::KeepBoth => {
            if let Some(name) = request
                .effective_file_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
            {
                target_name = name.to_string();
            } else {
                let entries = upload_transport
                    .list_children(&request.parent_id, &request.token)
                    .await
                    .map_err(TelegramCopyError::Upload)?;
                let names: HashSet<String> = entries
                    .iter()
                    .filter(|entry| !is_folder_entry(entry))
                    .map(|entry| entry.name.clone())
                    .collect();
                target_name = next_keep_both_file_name(&metadata.file_name, &names);
            }
        }
    }

    let key = CopySessionKey::new(
        &request.account_id,
        peer_id,
        request.message_id,
        &request.parent_id,
        &target_name,
        replace_file_id.as_deref(),
    );
    let now_ms = (clock)();
    let mut resume_session_uri: Option<String> = None;
    let mut client_generated_id: Option<String> = None;
    if let Some(entry) = sessions.load_resume(&key, now_ms) {
        let valid = entry.total_size == metadata.size
            && entry.peer_id == peer_id
            && entry.message_id == request.message_id
            && entry.parent_id == request.parent_id
            && entry.target_name == target_name
            && entry.replace_file_id == replace_file_id
            && entry.file_name == metadata.file_name
            && entry.mime_type == metadata.mime_type;
        if valid {
            resume_session_uri = Some(entry.session_uri);
            if replace_file_id.is_none() {
                client_generated_id = entry.client_generated_id;
            }
        } else {
            sessions.remove(&key, now_ms);
        }
    }

    let effective_file_name = if target_name != metadata.file_name {
        Some(target_name.clone())
    } else {
        None
    };
    let upload_request = UploadRequest {
        upload_id: request.copy_id.clone(),
        file_path: String::new(),
        parent_id: request.parent_id.clone(),
        file_name: metadata.file_name.clone(),
        mime_type: metadata.mime_type.clone(),
        total_size: metadata.size,
        chunk_size: request.chunk_size,
        token: request.token.clone(),
        resume_session_uri: resume_session_uri.clone(),
        client_generated_id: client_generated_id.clone(),
        replace_file_id: replace_file_id.clone(),
        effective_file_name,
    };
    let source = TelegramCopySource {
        transfer: Arc::clone(&transfer),
        file_key: file_key.clone(),
        owner_id: request.copy_id.clone(),
        control: Arc::clone(&control),
    };
    let tracked = Arc::new(Mutex::new(RunSessionState {
        session_uri: resume_session_uri,
        client_generated_id,
    }));

    let result = {
        let tracked = Arc::clone(&tracked);
        let key = key.clone();
        let copy_id = request.copy_id.clone();
        let account_id = key.account.clone();
        let parent_id = request.parent_id.clone();
        let file_name = metadata.file_name.clone();
        let mime_type = metadata.mime_type.clone();
        let replace_for_entry = replace_file_id.clone();
        let total_size = metadata.size;
        let message_id = request.message_id;
        let mut on_event = |event: UploadProgress| {
            if let UploadProgress::Session {
                session_uri,
                file_id,
                ..
            } = &event
            {
                let now = (clock)();
                let mut state = lock(&tracked);
                state.session_uri = Some(session_uri.clone());
                if let Some(file_id) = file_id {
                    state.client_generated_id = Some(file_id.clone());
                }
                let entry = PersistedCopySession {
                    session_uri: session_uri.clone(),
                    copy_id: copy_id.clone(),
                    account_id: account_id.clone(),
                    peer_id,
                    message_id,
                    parent_id: parent_id.clone(),
                    target_name: target_name.clone(),
                    replace_file_id: replace_for_entry.clone(),
                    total_size,
                    mime_type: mime_type.clone(),
                    file_name: file_name.clone(),
                    client_generated_id: state.client_generated_id.clone(),
                    created_at_ms: now,
                    updated_at_ms: now,
                };
                if let Err(err) = sessions.save(&key, &entry, now) {
                    log::warn!("[telegram][copy] session persist failed: {err}");
                }
            }
            emit(event);
        };
        upload_with_source(
            &source,
            upload_transport,
            token_source,
            &upload_request,
            &control,
            &mut on_event,
            tuning,
        )
        .await
    };

    let now_ms = (clock)();
    match result {
        Ok(file) => {
            // Every byte was streamed through the sparse cache; hash the cached
            // chunks (no second Telegram download) and verify Drive's answer.
            let computed = match compute_track_md5(
                &transfer,
                &file_key,
                metadata.size,
                Some(&request.copy_id),
                Some(&control),
            )
            .await
            {
                Ok(md5) => md5,
                Err(err) => {
                    transfer.cancel_copy_requests(&request.copy_id);
                    transfer.release_ram_file(&file_key);
                    sessions.remove(&key, now_ms);
                    if matches!(err, TransferError::Cancelled) {
                        let session_uri = lock(&tracked).session_uri.clone();
                        best_effort_delete_session(
                            upload_transport,
                            session_uri.as_deref(),
                            &request.token,
                        )
                        .await;
                        return Err(TelegramCopyError::Upload(UploadError::Cancelled));
                    }
                    return Err(TelegramCopyError::Upload(map_transfer_error_to_upload(err)));
                }
            };
            transfer.release_ram_file(&file_key);
            sessions.remove(&key, now_ms);
            let verified = verify_final_file(&file, metadata.size, &computed);
            match verified {
                Ok(()) => Ok(TelegramCopyOutcome::Uploaded {
                    file_id: file.file_id,
                    name: file.name,
                    size: file.size,
                    md5: computed,
                }),
                Err(error) => Err(error),
            }
        }
        Err(error) => {
            transfer.cancel_copy_requests(&request.copy_id);
            transfer.release_ram_file(&file_key);
            match &error {
                UploadError::Cancelled => {
                    let session_uri = lock(&tracked).session_uri.clone();
                    best_effort_delete_session(
                        upload_transport,
                        session_uri.as_deref(),
                        &request.token,
                    )
                    .await;
                    sessions.remove(&key, now_ms);
                }
                UploadError::SessionExpired => {
                    // Keep the entry: it still carries the owned Drive file id
                    // (`client_generated_id`), so a retry can reuse the same
                    // file (409 adoption or in-place stub PATCH) instead of
                    // minting a duplicate. The expired URI is simply re-queried
                    // and restarted from byte 0 by the engine.
                }
                _ => {
                    // Keep the persisted session (if one was created) so a
                    // later start resumes from Drive's reported offset.
                }
            }
            Err(TelegramCopyError::Upload(error))
        }
    }
}

fn verify_final_file(
    file: &UploadResult,
    total_size: u64,
    computed_md5: &str,
) -> Result<(), TelegramCopyError> {
    if file.size != total_size {
        return Err(TelegramCopyError::Verification {
            detail: format!(
                "Drive reported {} bytes for a {total_size} byte copy",
                file.size
            ),
        });
    }
    let reported = file.md5_checksum.as_deref().map(str::trim).unwrap_or("");
    if reported.is_empty() || !reported.eq_ignore_ascii_case(computed_md5) {
        return Err(TelegramCopyError::Verification {
            detail: format!(
                "Drive reported md5 {} but the Telegram bytes hash to {computed_md5}",
                if reported.is_empty() {
                    "missing"
                } else {
                    reported
                }
            ),
        });
    }
    Ok(())
}
