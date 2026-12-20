use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

use crate::drive_resource_key::header_value as drive_resource_key_header;

use super::control::DownloadControl;
use super::finish::{finish_download, map_io_error};
use super::resume::{covered_bytes, covers_whole_file, discard_part, plan_segments, ByteRange};
use super::transport::{FileTransport, ProgressThrottle, TokenRefresher};
use super::types::{
    FileDownloadError, FileDownloadProgress, FileDownloadRequest, FileDownloadResult,
    DRIVE_FILES_URL,
};

mod body;
mod run;
mod waves;
mod worker;

use run::{emit_downloading_progress, emit_progress, ProgressFn, SegmentRun};
use waves::{run_waves, WaveOutcome};

// ---------------------------------------------------------------------------
// Segmented engine (one large file, several Range requests)
// ---------------------------------------------------------------------------

/// What one segmented run produced.
pub(super) enum SegmentedOutcome {
    /// The file is verified and on disk at its destination.
    Finished(FileDownloadResult),
    /// The server answered 200 to a ranged request, so the whole run was
    /// abandoned (part deleted) and the caller must use the single stream.
    FallbackToSingleStream,
}

/// Creates the `.part` at its final length before any worker starts.
///
/// On Windows the file is also marked sparse (best-effort): a 40 GiB download
/// then does not reserve 40 GiB before the first byte lands, and every hole is
/// still a hole if the download is abandoned. The attribute is an optimisation
/// only — a failure is ignored, and the file stays as correct as before.
async fn prepare_segmented_part(part: &Path, total: u64) -> Result<(), FileDownloadError> {
    let file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(part)
        .await
        .map_err(|e| map_io_error("open the partial download file", e))?;
    mark_sparse_best_effort(&file);
    file.set_len(total)
        .await
        .map_err(|e| map_io_error("size the partial download file", e))?;
    Ok(())
}

/// Marks `file` sparse through `FSCTL_SET_SPARSE`, ignoring every failure.
#[cfg(windows)]
fn mark_sparse_best_effort(file: &tokio::fs::File) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::IO::DeviceIoControl;
    use windows_sys::Win32::System::Ioctl::FSCTL_SET_SPARSE;

    let handle = file.as_raw_handle() as HANDLE;
    let mut returned: u32 = 0;
    // FSCTL_SET_SPARSE with no input buffer is the documented "mark sparse"
    // call. The result is intentionally discarded: on a filesystem without
    // sparse support the file is still a correct, fully allocated download.
    unsafe {
        let _ = DeviceIoControl(
            handle,
            FSCTL_SET_SPARSE,
            std::ptr::null(),
            0,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
        );
    }
}

#[cfg(not(windows))]
fn mark_sparse_best_effort(_file: &tokio::fs::File) {}

/// Runs one large file through the segmented engine.
///
/// The part is sized to the whole file up front, the v2 sidecar is written
/// before the first request, and each worker writes at its own absolute
/// offsets. The only run-level fallback is a server that answers 200 to a
/// ranged request; a changed validator restarts the run once.
#[allow(clippy::too_many_arguments)]
pub(super) async fn download_segmented(
    transport: &dyn FileTransport,
    token_source: &dyn TokenRefresher,
    req: &FileDownloadRequest,
    control: &Arc<DownloadControl>,
    on_progress: &mut (dyn FnMut(FileDownloadProgress) + Send),
    dest: &Path,
    part: &Path,
    sidecar_path: &Path,
    total: u64,
    initial_ranges: Vec<ByteRange>,
    etag: Option<String>,
    mut last_modified: Option<String>,
    mut resumed: bool,
) -> Result<SegmentedOutcome, FileDownloadError> {
    let url = format!("{}/{}?alt=media", DRIVE_FILES_URL, req.file_id);
    let resource_key_header =
        drive_resource_key_header(&req.file_id, req.resource_key.as_deref());
    let progress_sink: Mutex<&mut ProgressFn<'_>> = Mutex::new(on_progress);
    let mut ranges = initial_ranges;
    let mut etag = etag;
    let mut restarted = false;

    loop {
        let run = SegmentRun {
            part,
            sidecar_path,
            download_id: &req.download_id,
            file_id: &req.file_id,
            total,
            etag: Mutex::new(etag.clone()),
            last_modified: Mutex::new(last_modified.clone()),
            ranges: Mutex::new(ranges.clone()),
            sidecar_lock: Mutex::new(()),
            // Only the bytes this run can already trust count as progress, so
            // a resume starts where the part actually is and never regresses.
            downloaded: AtomicU64::new(covered_bytes(&ranges)),
            throttle: Mutex::new(ProgressThrottle::new()),
            paused_reported: AtomicBool::new(false),
            aborted: AtomicBool::new(false),
            abort_notify: Notify::new(),
            token: Mutex::new(req.token.clone()),
            resource_key_header: resource_key_header.clone(),
            token_refreshed: AtomicBool::new(false),
            refresh_lock: tokio::sync::Mutex::new(()),
        };

        // Size the part and record the resume state before the first byte: a
        // kill between planning and the first checkpoint then still finds the
        // right file, the right total, and the ranges it may trust.
        prepare_segmented_part(part, total).await?;
        run.write_sidecar();
        emit_downloading_progress(&run, &progress_sink, false);

        let segments = plan_segments(total, &ranges);
        match run_waves(
            &segments,
            transport,
            token_source,
            &run,
            control,
            &url,
            &progress_sink,
        )
        .await
        {
            WaveOutcome::Finished => {}
            WaveOutcome::Cancelled => return Err(FileDownloadError::Cancelled),
            WaveOutcome::Fallback => {
                // `Range` does not work here: drop the untrustworthy part and
                // let the caller own the single-stream retry from zero.
                discard_part(part, sidecar_path).await;
                return Ok(SegmentedOutcome::FallbackToSingleStream);
            }
            WaveOutcome::ValidatorChanged { etag: fresh } => {
                if restarted {
                    // Twice in one run: the file is being rewritten under us.
                    // Failing is the honest answer, like the single stream did.
                    return Err(FileDownloadError::HttpStatus {
                        status: 206,
                        detail: Some(
                            "the file on Google Drive changed while it was downloading".to_string(),
                        ),
                    });
                }
                restarted = true;
                discard_part(part, sidecar_path).await;
                ranges.clear();
                etag = fresh;
                // The next attempt starts from zero bytes, so it did not use
                // any of the part that was just dropped: reporting `resumed`
                // would claim a prefix the published file does not contain.
                resumed = false;
                // The old Last-Modified described the replaced file; the fresh
                // run records whatever the server reports for the new one.
                last_modified = None;
                continue;
            }
            WaveOutcome::Fatal(err) => {
                if control.cancelled.load(Ordering::SeqCst) {
                    return Err(FileDownloadError::Cancelled);
                }
                return Err(err);
            }
        }

        // Coverage proof before any gate runs: publish nothing unless every
        // byte of `[0, total)` is backed by a flushed interval. A hole here
        // would mean a segment was counted done without writing its range,
        // which must surface as a failure, never as a corrupt file.
        let flushed = run.snapshot();
        if !covers_whole_file(total, &flushed) {
            return Err(FileDownloadError::SizeMismatch {
                expected: total,
                actual: covered_bytes(&flushed),
            });
        }

        emit_progress(
            &progress_sink,
            FileDownloadProgress::Verifying {
                download_id: req.download_id.clone(),
                downloaded: total,
                total: Some(total),
            },
        );
        return finish_download(part, sidecar_path, dest, req, total, resumed)
            .await
            .map(SegmentedOutcome::Finished);
    }
}
