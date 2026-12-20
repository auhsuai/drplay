use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use crate::drive_resource_key::header_value as drive_resource_key_header;

use super::control::DownloadControl;
use super::finish::finish_download;
use super::resume::{
    backoff_delay_ms, contiguous_prefix, decide_resume, discard_part, free_space_available,
    load_resume_state, part_path_for, sidecar_path_for, truncate_part_to, write_sidecar,
    PartSidecar, ResumeAction, SidecarOrigin,
};
use super::segmented::{download_segmented, SegmentedOutcome};
use super::transport::{FetchRequest, FileTransport, TokenRefresher};
use super::types::{
    FileDownloadError, FileDownloadProgress, FileDownloadRequest, FileDownloadResult,
    DRIVE_FILES_URL, MAX_ATTEMPTS, MIN_PARALLEL_TOTAL,
};

mod body;
use body::stream_into_part;

// ---------------------------------------------------------------------------
// Core download
// ---------------------------------------------------------------------------

/// Outcome of one stream attempt: the stream finished, or it failed in a
/// way the attempt loop may retry from the current `.part` length.
enum StreamOutcome {
    Done { downloaded: u64 },
    Retryable(FileDownloadError),
}

/// Runs one download to completion (or a terminal error), driving the
/// transport. Pure with respect to the network: every byte comes through
/// `transport`, every token refresh through `token_source`.
#[allow(clippy::too_many_lines)]
pub async fn download_file(
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    req: &FileDownloadRequest,
    control: &Arc<DownloadControl>,
    on_progress: &mut (dyn FnMut(FileDownloadProgress) + Send),
) -> Result<FileDownloadResult, FileDownloadError> {
    let dest = PathBuf::from(&req.dest_path);
    let Some(file_name) = dest.file_name().map(|n| n.to_string_lossy().into_owned()) else {
        return Err(FileDownloadError::InvalidPath {
            detail: "the destination has no file name".to_string(),
        });
    };
    if file_name.trim().is_empty() {
        return Err(FileDownloadError::InvalidPath {
            detail: "the destination file name is empty".to_string(),
        });
    }
    let parent = dest.parent().ok_or(FileDownloadError::InvalidPath {
        detail: "the destination has no parent directory".to_string(),
    })?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|e| FileDownloadError::Io {
            detail: format!("create the destination folder: {e}"),
        })?;
    if !parent.is_dir() {
        return Err(FileDownloadError::InvalidPath {
            detail: "the destination parent is not a directory".to_string(),
        });
    }

    // A destination file that is already complete needs no network at all:
    // re-running the same selection skips it instead of re-downloading the
    // whole file and then failing at publish (`std::fs::rename` refuses to
    // replace an existing file on Windows). The gate is size-only by
    // design — hashing a multi-GB file on every re-run would cost more
    // than the re-download it saves — and it only applies when the
    // frontend knew the expected size. A same-named file of a different
    // size is an error, never a silent overwrite.
    if let Ok(meta) = tokio::fs::metadata(&dest).await {
        if meta.is_dir() {
            return Err(FileDownloadError::InvalidPath {
                detail: "the destination is a directory".to_string(),
            });
        }
        match req.expected_size {
            Some(expected) if meta.len() == expected => {
                return Ok(FileDownloadResult {
                    path: dest.to_string_lossy().into_owned(),
                    size: meta.len(),
                    resumed: false,
                });
            }
            _ => {
                return Err(FileDownloadError::AlreadyExists {
                    detail: format!("\"{}\" already exists", dest.to_string_lossy()),
                });
            }
        }
    }

    // Pre-flight free-space check: refuse a download that cannot fit
    // instead of failing halfway through a multi-GB transfer.
    if let Some(expected) = req.expected_size {
        if let Some(free) = free_space_available(parent) {
            if free < expected {
                return Err(FileDownloadError::InsufficientSpace {
                    needed: expected,
                    available: free,
                });
            }
        }
    }

    let part = part_path_for(&dest);
    let sidecar_path = sidecar_path_for(&part);

    // --- Resume state -------------------------------------------------------
    // Read once, before choosing an engine: both engines resume from the same
    // trust decision (which bytes on disk may be kept), they only differ in
    // how they lay new bytes down.
    let state = load_resume_state(&part, &sidecar_path, req).await;

    // Mode selection depends only on the file's own total, so a run can never
    // switch engines because a request failed: a `.part` written by one engine
    // must always be resumed by that same engine's rules.
    let mode_total = match state.origin {
        SidecarOrigin::V2 => state.total,
        _ => req.expected_size,
    };
    if let Some(total) = mode_total {
        if total >= MIN_PARALLEL_TOTAL {
            match download_segmented(
                transport,
                token_source,
                req,
                control,
                on_progress,
                &dest,
                &part,
                &sidecar_path,
                total,
                state.ranges.clone(),
                state.etag.clone(),
                state.last_modified.clone(),
                !state.ranges.is_empty(),
            )
            .await?
            {
                SegmentedOutcome::Finished(result) => return Ok(result),
                SegmentedOutcome::FallbackToSingleStream => {
                    // The segmented engine dropped the untrustworthy part
                    // already, so the single stream starts from zero exactly
                    // like a fresh download (that is the only global fallback:
                    // a server that ignores `Range` cannot serve segments).
                    return download_single_stream(
                        transport,
                        token_source,
                        req,
                        control,
                        on_progress,
                        &dest,
                        &part,
                        &sidecar_path,
                        0,
                        req.expected_size,
                        None,
                        None,
                        false,
                    )
                    .await;
                }
            }
        }
    }

    // Single-stream mode. This engine appends at the part length, so only the
    // contiguous prefix of the trusted ranges can be reused: a fragmented
    // interval (a v2 part resumed below the threshold) has to give up its
    // islands, because appending after a gap would silently splice them.
    let mut prefix = contiguous_prefix(&state.ranges).min(state.part_len);
    if state.part_len > prefix {
        // Trim to the prefix so the append starts exactly at its end. Bytes
        // that cannot be removed would be appended over, so drop the part.
        if !truncate_part_to(&part, prefix).await {
            discard_part(&part, &sidecar_path).await;
            prefix = 0;
        }
    }
    if state.origin == SidecarOrigin::V2 && prefix > 0 {
        // Hand the file back to the v1 format this run checkpoints in, so a
        // later load trims to the same trusted prefix instead of clamping a
        // stale v2 range list onto bytes this engine appended.
        write_sidecar(
            &sidecar_path,
            &PartSidecar {
                file_id: req.file_id.clone(),
                total: state.total.or(req.expected_size),
                etag: state.etag.clone(),
                last_modified: state.last_modified.clone(),
                downloaded: prefix,
            },
        );
    }
    download_single_stream(
        transport,
        token_source,
        req,
        control,
        on_progress,
        &dest,
        &part,
        &sidecar_path,
        prefix,
        state.total.or(req.expected_size),
        state.etag,
        state.last_modified,
        prefix > 0,
    )
    .await
}

/// The original single-stream engine: one `Range` request at a time, appending
/// into `<dest>.part` and checkpointing the flushed prefix in a v1 sidecar.
///
/// Kept byte-for-byte in behaviour (status table, retry budget, 401 refresh,
/// sidecar writes, progress events) because a short file, an unknown total and
/// a migrated v1 checkpoint all still run through it.
#[allow(clippy::too_many_arguments)]
async fn download_single_stream(
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    req: &FileDownloadRequest,
    control: &Arc<DownloadControl>,
    on_progress: &mut (dyn FnMut(FileDownloadProgress) + Send),
    dest: &Path,
    part: &Path,
    sidecar_path: &Path,
    mut offset: u64,
    mut total: Option<u64>,
    mut etag: Option<String>,
    mut last_modified: Option<String>,
    mut resumed: bool,
) -> Result<FileDownloadResult, FileDownloadError> {
    let url = format!("{}/{}?alt=media", DRIVE_FILES_URL, req.file_id);
    let resource_key_header =
        drive_resource_key_header(&req.file_id, req.resource_key.as_deref());
    let mut token = req.token.clone();
    let mut refreshed = false;
    let mut attempt: u32 = 0;

    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            write_sidecar(
                sidecar_path,
                &PartSidecar {
                    file_id: req.file_id.clone(),
                    total,
                    etag: etag.clone(),
                    last_modified: last_modified.clone(),
                    downloaded: offset,
                },
            );
            return Err(FileDownloadError::Cancelled);
        }
        attempt += 1;

        let fetch_req = FetchRequest {
            url: url.clone(),
            token: token.clone(),
            range_start: if offset > 0 { Some(offset) } else { None },
            if_range: if offset > 0 {
                etag.clone().or_else(|| last_modified.clone())
            } else {
                None
            },
            resource_key_header: resource_key_header.clone(),
        };
        let fetched = match transport.fetch(&fetch_req).await {
            Ok(f) => f,
            Err(e) => {
                if e.is_retryable() && attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, e.retry_after_secs()))
                        .await?;
                    continue;
                }
                return Err(e);
            }
        };

        match fetched.status {
            401 if !refreshed => {
                // One refresh, then continue with a fresh Range request —
                // never re-download bytes already on disk.
                token = token_source.refresh().await?;
                refreshed = true;
                continue;
            }
            401 => return Err(FileDownloadError::Unauthorized),
            404 | 410 => {
                return Err(FileDownloadError::FileMissing {
                    status: fetched.status,
                })
            }
            403 if fetched.rate_limited => {
                let err = FileDownloadError::RateLimited {
                    retry_after_secs: fetched.retry_after_secs,
                };
                if attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, fetched.retry_after_secs))
                        .await?;
                    continue;
                }
                return Err(err);
            }
            403 => return Err(FileDownloadError::Forbidden { status: 403 }),
            429 => {
                if attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, fetched.retry_after_secs))
                        .await?;
                    continue;
                }
                return Err(FileDownloadError::RateLimited {
                    retry_after_secs: fetched.retry_after_secs,
                });
            }
            500..=599 => {
                if attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, None)).await?;
                    continue;
                }
                return Err(FileDownloadError::HttpStatus {
                    status: fetched.status,
                    detail: fetched.error_detail.clone(),
                });
            }
            200 | 206 | 416 => {}
            other => {
                return Err(FileDownloadError::HttpStatus {
                    status: other,
                    detail: fetched.error_detail.clone(),
                })
            }
        }

        // The server's own total wins over the metadata estimate for
        // progress; a disagreement with the expected size is a hard failure
        // (the file on Drive changed under us), not something to stream
        // through and discover at the size gate.
        if let Some(server_total) = fetched.total {
            if let Some(expected) = req.expected_size {
                if server_total != expected {
                    return Err(FileDownloadError::SizeMismatch {
                        expected,
                        actual: server_total,
                    });
                }
            }
            total = Some(server_total);
        }
        if offset > 0 {
            if let Some(server_etag) = &fetched.etag {
                if let Some(known_etag) = &etag {
                    if server_etag != known_etag {
                        // The file on Drive changed since the part was
                        // written: the prefix is stale, restart clean.
                        let _ = tokio::fs::remove_file(part).await;
                        let _ = tokio::fs::remove_file(sidecar_path).await;
                        offset = 0;
                        resumed = false;
                        etag = None;
                        last_modified = None;
                        if attempt < MAX_ATTEMPTS {
                            continue;
                        }
                        return Err(FileDownloadError::HttpStatus {
                            status: fetched.status,
                            detail: fetched.error_detail.clone(),
                        });
                    }
                }
            }
        }
        // Remember the fresh validators for the next attempt / sidecar.
        if fetched.etag.is_some() {
            etag = fetched.etag.clone();
        }
        if fetched.last_modified.is_some() {
            last_modified = fetched.last_modified.clone();
        }

        let action = decide_resume(fetched.status, offset, fetched.content_range_start, total);
        match action {
            ResumeAction::Restart => {
                if offset > 0 {
                    let _ = tokio::fs::remove_file(part).await;
                    let _ = tokio::fs::remove_file(sidecar_path).await;
                    offset = 0;
                    resumed = false;
                    etag = None;
                    last_modified = None;
                }
                if fetched.status == 416 {
                    // 416 with nothing resumable: the server has no bytes
                    // for us at all. Retrying the same request loops; fail.
                    return Err(FileDownloadError::HttpStatus {
                        status: 416,
                        detail: fetched.error_detail.clone(),
                    });
                }
            }
            ResumeAction::VerifyAndPublish => {
                on_progress(FileDownloadProgress::Verifying {
                    download_id: req.download_id.clone(),
                    downloaded: offset,
                    total,
                });
                return finish_download(part, sidecar_path, dest, req, offset, true).await;
            }
            ResumeAction::Append => {}
        }

        let Some(stream) = fetched.stream else {
            return Err(FileDownloadError::HttpStatus {
                status: fetched.status,
                detail: fetched.error_detail.clone(),
            });
        };

        match stream_into_part(
            stream,
            part,
            sidecar_path,
            req,
            total,
            etag.clone(),
            last_modified.clone(),
            offset,
            control,
            on_progress,
        )
        .await
        {
            Ok(StreamOutcome::Done { downloaded }) => {
                offset = downloaded;
                on_progress(FileDownloadProgress::Verifying {
                    download_id: req.download_id.clone(),
                    downloaded: offset,
                    total,
                });
                return finish_download(part, sidecar_path, dest, req, offset, resumed).await;
            }
            Ok(StreamOutcome::Retryable(err)) => {
                // The part on disk already holds the bytes written so far:
                // persist the sidecar now so the next attempt resumes from
                // there instead of restarting (a crash before this write
                // would otherwise orphan the bytes).
                offset = tokio::fs::metadata(part)
                    .await
                    .map(|m| m.len())
                    .unwrap_or(offset);
                write_sidecar(
                    sidecar_path,
                    &PartSidecar {
                        file_id: req.file_id.clone(),
                        total,
                        etag: etag.clone(),
                        last_modified: last_modified.clone(),
                        downloaded: offset,
                    },
                );
                if attempt < MAX_ATTEMPTS {
                    sleep_with_cancel(control, backoff_delay_ms(attempt, err.retry_after_secs()))
                        .await?;
                    continue;
                }
                return Err(err);
            }
            Err(err) => return Err(err),
        }
    }
}

/// Sleep for `ms`, waking early when the download is cancelled. A cancel
/// during backoff must surface as [`FileDownloadError::Cancelled`], not as
/// a retry that starts after the user already gave up.
async fn sleep_with_cancel(
    control: &Arc<DownloadControl>,
    ms: u64,
) -> Result<(), FileDownloadError> {
    let sleep = tokio::time::sleep(Duration::from_millis(ms));
    tokio::pin!(sleep);
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            return Err(FileDownloadError::Cancelled);
        }
        tokio::select! {
            () = control.notify.notified() => {
                if control.cancelled.load(Ordering::SeqCst) {
                    return Err(FileDownloadError::Cancelled);
                }
            }
            () = &mut sleep => return Ok(()),
        }
    }
}
