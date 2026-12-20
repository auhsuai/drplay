use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;

use super::super::control::DownloadControl;
use super::super::finish::map_io_error;
use super::super::resume::{write_sidecar, PartSidecar};
use super::super::transport::{BoxByteStream, ProgressThrottle};
use super::super::types::{
    FileDownloadError, FileDownloadProgress, FileDownloadRequest, IDLE_TIMEOUT,
    SIDECAR_PERSIST_BYTES, WRITE_BUF_CAPACITY,
};
use super::StreamOutcome;

/// Flushes the buffered `.part` writer and refreshes the resume sidecar with
/// the length that is actually on disk, so every caller records the same
/// thing: the end of the last fully flushed prefix, never a buffered count.
/// Bytes written after the checkpoint are deliberately left unrecorded — the
/// next run trims the part back to this length and re-fetches the tail.
///
/// The sidecar write is best-effort *by design*: it is a resume hint, and a
/// missing hint costs a restart but can never corrupt the file, so it must not
/// fail an otherwise healthy transfer — the same contract [`write_sidecar`]
/// has for its other callers. A failed *flush* is not a hint: the bytes never
/// reached the file, so it surfaces as the usual write error. Nothing is
/// logged here on purpose (this module has no logging), and the next run
/// reports the consequence of a missing sidecar through its own error path.
async fn flush_and_persist_sidecar(
    writer: &mut tokio::io::BufWriter<tokio::fs::File>,
    part: &Path,
    sidecar_path: &Path,
    sidecar: &mut PartSidecar,
) -> Result<(), FileDownloadError> {
    writer
        .flush()
        .await
        .map_err(|e| map_io_error("flush the partial download file", e))?;
    // The recorded length must be the end of the bytes that are definitely on
    // disk: the next run trims the part back to exactly this length, so a
    // larger number would throw away good data and a buffered count would
    // claim bytes a kill could still lose.
    let Ok(meta) = tokio::fs::metadata(part).await else {
        // The part was just written through this very handle, so an
        // unreadable length is unexpected rather than fatal. Recording a
        // guessed value would only make the next run trust or discard the
        // wrong bytes, so skip the update instead of persisting a number we
        // cannot stand behind.
        return Ok(());
    };
    sidecar.downloaded = meta.len();
    write_sidecar(sidecar_path, sidecar);
    Ok(())
}

/// Streams one response body into the `.part` file, appending at `offset`.
///
/// Pausing flushes the writer and waits (without holding the stream open in
/// a busy loop); cancelling keeps the part + sidecar for a later resume.
/// The sidecar is also refreshed every [`SIDECAR_PERSIST_BYTES`] of new data
/// so a killed process (no branch of this loop runs) still resumes.
/// The MD5 is NOT folded in here: the finish step re-hashes the completed
/// part file from disk, which is the only way the hash can cover a resumed
/// prefix as well as the bytes of this attempt.
#[allow(clippy::too_many_arguments)]
pub(super) async fn stream_into_part(
    mut stream: BoxByteStream,
    part: &Path,
    sidecar_path: &Path,
    req: &FileDownloadRequest,
    total: Option<u64>,
    etag: Option<String>,
    last_modified: Option<String>,
    offset: u64,
    control: &Arc<DownloadControl>,
    on_progress: &mut (dyn FnMut(FileDownloadProgress) + Send),
) -> Result<StreamOutcome, FileDownloadError> {
    let file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(part)
        .await
        .map_err(|e| map_io_error("open the partial download file", e))?;
    let mut writer = tokio::io::BufWriter::with_capacity(WRITE_BUF_CAPACITY, file);

    // Identity fields are fixed for the whole attempt; only `downloaded` is
    // refreshed, and only from the real file length (see
    // [`flush_and_persist_sidecar`]).
    let mut sidecar = PartSidecar {
        file_id: req.file_id.clone(),
        total,
        etag,
        last_modified,
        downloaded: offset,
    };
    // Length already recorded in the sidecar, so the checkpoint below measures
    // *new* streamed bytes rather than the running total.
    let mut persisted_at: u64 = offset;

    let mut throttle = ProgressThrottle::new();
    let mut downloaded: u64 = offset;
    let mut paused_reported = false;
    on_progress(FileDownloadProgress::Downloading {
        download_id: req.download_id.clone(),
        downloaded,
        total,
        percent: ProgressThrottle::percent_of(downloaded, total).map(|p| p as u8),
        speed_bytes_per_sec: None,
        paused: false,
    });

    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            // A cancel must stay a cancel: the caller maps an `Io` error here
            // to a fatal job failure, so a flush that fails must not replace
            // the user's `Cancelled` outcome. The part keeps whatever the OS
            // accepted, and the next run re-reads its real length and trims it
            // back to the recorded checkpoint, so nothing is trusted by
            // accident.
            let _ = flush_and_persist_sidecar(&mut writer, part, sidecar_path, &mut sidecar).await;
            return Ok(StreamOutcome::Retryable(FileDownloadError::Cancelled));
        }

        if control.paused.load(Ordering::SeqCst) {
            // Same reasoning as cancel: a pause is not a write failure, so a
            // failed flush (or a failed sidecar write) must not turn it into a
            // job-fatal error. The checkpoint below simply stays where it was;
            // the part length is re-read on the next run either way.
            let _ = flush_and_persist_sidecar(&mut writer, part, sidecar_path, &mut sidecar).await;
            persisted_at = downloaded;
            if !paused_reported {
                on_progress(FileDownloadProgress::Downloading {
                    download_id: req.download_id.clone(),
                    downloaded,
                    total,
                    percent: ProgressThrottle::percent_of(downloaded, total).map(|p| p as u8),
                    speed_bytes_per_sec: None,
                    paused: true,
                });
                paused_reported = true;
            }
            // Wait for resume/cancel without spinning; a 250 ms cap keeps
            // a missed notification from parking the worker forever.
            tokio::select! {
                () = control.notify.notified() => {}
                () = tokio::time::sleep(Duration::from_millis(250)) => {}
            }
            if control.paused.load(Ordering::SeqCst) {
                continue;
            }
            paused_reported = false;
            on_progress(FileDownloadProgress::Downloading {
                download_id: req.download_id.clone(),
                downloaded,
                total,
                percent: ProgressThrottle::percent_of(downloaded, total).map(|p| p as u8),
                speed_bytes_per_sec: None,
                paused: false,
            });
            continue;
        }

        let next = tokio::time::timeout(IDLE_TIMEOUT, stream.next()).await;
        let chunk = match next {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(_elapsed) => {
                let _ = writer.flush().await;
                return Ok(StreamOutcome::Retryable(FileDownloadError::IdleTimeout));
            }
        };
        let chunk = match chunk {
            Ok(bytes) => bytes,
            Err(e) => {
                let _ = writer.flush().await;
                return Ok(StreamOutcome::Retryable(e));
            }
        };
        // Hard cap on the body: a server is free to send more bytes than the
        // length it declared (chunked, or a `Content-Length`/metadata that
        // lies). Without this, the `.part` grows until the volume is full —
        // and the part is kept on error by design, so the volume stays full.
        // The over-limit chunk is never written. Retrying cannot fix a server
        // that keeps sending, so this is fatal, not retryable.
        let declared = req.expected_size.or(total);
        if let Some(limit) = declared {
            let grown = downloaded.saturating_add(chunk.len() as u64);
            if grown > limit {
                let _ = writer.flush().await;
                return Err(FileDownloadError::SizeMismatch {
                    expected: limit,
                    actual: grown,
                });
            }
        }
        writer
            .write_all(&chunk)
            .await
            .map_err(|e| map_io_error("write the partial download file", e))?;
        downloaded += chunk.len() as u64;

        // Resume checkpoint: a process kill drops this future with no branch
        // of this loop to run, so the sidecar is the only thing that keeps the
        // bytes on disk meaningful to the next run. It records the last
        // flushed prefix, not the running count: whatever lands after it is
        // trimmed and re-fetched. Local disk only — no extra network request,
        // and no progress event (the throttle below still sees exactly one
        // update per byte).
        if downloaded.saturating_sub(persisted_at) >= SIDECAR_PERSIST_BYTES {
            flush_and_persist_sidecar(&mut writer, part, sidecar_path, &mut sidecar).await?;
            persisted_at = downloaded;
        }

        if let Some(progress) = throttle.should_emit(&req.download_id, downloaded, total, false) {
            on_progress(progress);
        }
    }

    writer
        .flush()
        .await
        .map_err(|e| map_io_error("flush the partial download file", e))?;
    // Durability before the publish: the bytes must be on disk, not just in
    // the OS page cache, before the size/MD5 gates run.
    writer
        .get_ref()
        .sync_all()
        .await
        .map_err(|e| map_io_error("sync the partial download file", e))?;
    drop(writer);

    on_progress(throttle.final_report(&req.download_id, downloaded, total));

    Ok(StreamOutcome::Done { downloaded })
}
