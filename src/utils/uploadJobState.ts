import { captureError } from "./errorLog";
import type { DriveTelegramCopyProgress } from "./driveToTelegram";
import {
  forgetUploadSession,
  noteUploadProgress,
  noteUploadSession,
  noteUploadStatus,
} from "./uploadSessionPersist";
import { notifyUploads, notifyUploadsNow } from "./uploadEvents";
import {
  isTerminalStatus,
  type UploadJob,
  type UploadJobError,
  type UploadProgressEvent,
} from "./uploadJobTypes";

// Job state transitions (P4).
//
// Every status change a job can make goes through this module, so "what the
// scheduler writes" is in one place instead of scattered across pause/resume/
// cancel/pump/runJob. Each transition is "mutate the record, then tell the UI":
// coalesced notify for progress bursts, immediate notify for a structural
// change (a status that moved).
//
// The log source stays `uploadQueue`: these transitions ARE the queue's writes,
// and the error log's attribution must not change just because the code moved.

const LOG_SOURCE = "uploadQueue";

/** Job left the queue and was handed to the engine. */
export function markUploading(job: UploadJob): void {
  job.status = "uploading";
  job.error = undefined;
  // It is no longer parked in the engine: the next pause must signal Rust.
  job.enginePaused = false;
  // Resume (P5b): the session this job already owns goes back to "uploading".
  // A first upload has no session yet, so this is a no-op until the engine
  // reports one.
  noteUploadStatus(job, "uploading");
  notifyUploadsNow();
}

/** Paused job goes back into the pool (no live engine worker to signal):
 *  either it was paused while still queued, or the app restarted while it was
 *  paused and the Rust registry no longer knows it. `pump` dispatches it
 *  through `start_file_upload`, which carries the persisted session URI so the
 *  engine asks the server for the offset. */
export function markQueued(job: UploadJob): void {
  job.status = "queued";
  job.enginePaused = false;
  // The user asked for the transfer to continue: record it as uploading in
  // storage now so a crash while it waits for a slot does not revert it to
  // paused.
  noteUploadStatus(job, "uploading");
  notifyUploadsNow();
}

/** Progress from the job's own Channel: counters only, coalesced. */
export function applyUploadProgress(
  job: UploadJob,
  event: UploadProgressEvent,
): void {
  if (isTerminalStatus(job.status)) return;
  if (event.stage === "session") {
    // The resumable session exists: persist the URI BEFORE the bytes move, so a
    // crash during the first chunk still leaves something to resume (P5b).
    job.total = event.total;
    // P6: the id Rust pre-generated is the idempotency key for every later
    // attempt. Only overwrite with a real id — an engine that cannot mint one
    // reports none, and that must not erase the id a restored row already owns.
    if (typeof event.fileId === "string" && event.fileId.length > 0) {
      job.fileId = event.fileId;
    }
    job.resumeSessionUri = event.sessionUri;
    noteUploadSession(job, event.sessionUri, event.total);
  } else if (event.stage === "finalizing") {
    // Every byte is with Drive: the byte counters are final even though the
    // file id is still being resolved.
    job.uploaded = job.total;
    job.speedBytesPerSec = undefined;
  } else {
    job.uploaded = event.uploaded;
    job.total = event.total;
    job.speedBytesPerSec = event.speedBytesPerSec;
    // Throttled: one Dexie write per UPLOAD_SESSION_PERSIST_MS, not per event.
    noteUploadProgress(job);
  }
  notifyUploads(job.id);
}

/** Progress from a Drive -> Telegram copy job's own Channel: one file, so the
 *  byte counters and speed map straight onto the row. `completed` is ignored
 *  here because the start command's outcome resolves with the same result. */
export function applyDriveToTelegramProgress(
  job: UploadJob,
  event: DriveTelegramCopyProgress,
): void {
  if (isTerminalStatus(job.status)) return;
  if (event.stage === "uploading") {
    job.uploaded = event.uploaded;
    job.total = event.total;
    if (event.total > 0) job.totalSize = event.total;
    job.speedBytesPerSec = event.speedBytesPerSec ?? undefined;
    if (event.partIndex !== undefined) job.partIndex = event.partIndex;
    if (event.partCount !== undefined) job.partCount = event.partCount;
    noteUploadProgress(job);
    notifyUploads(job.id);
    return;
  }
  if (event.stage === "sending") {
    if (event.total > 0) {
      job.total = event.total;
      job.totalSize = event.total;
    }
    job.uploaded = job.total;
    job.speedBytesPerSec = undefined;
    noteUploadProgress(job);
    notifyUploads(job.id);
  }
}

/** Pause acknowledged by the engine: a paused job reports no speed. */
export function markPaused(job: UploadJob): void {
  job.status = "paused";
  job.speedBytesPerSec = undefined;
  // Flushes the byte counter now instead of waiting for the next progress
  // window: the app may be closed while the upload sits paused.
  noteUploadStatus(job, "paused");
  notifyUploadsNow();
}

/** Drive accepted the file. */
export function markSucceeded(job: UploadJob): void {
  job.status = "succeeded";
  job.uploaded = job.total;
  job.speedBytesPerSec = undefined;
  // Nothing left to resume: the row (and its session URI) goes away.
  forgetUploadSession(job.id);
  notifyUploadsNow();
}

/** Duplicate-name conflict resolved by skipping: no bytes move, not an error. */
export function markSkipped(job: UploadJob): void {
  job.status = "skipped";
  job.error = undefined;
  job.enginePaused = false;
  job.speedBytesPerSec = undefined;
  // A skipped upload is not resumable: drop any session row it may own.
  forgetUploadSession(job.id);
  notifyUploadsNow();
}

/** User-requested cancel (also the state a `cancelled` engine error maps to). */
export function markCancelled(job: UploadJob): void {
  job.status = "cancelled";
  job.speedBytesPerSec = undefined;
  // A cancelled upload is not a resumable one: keeping the row would offer the
  // user a session they already abandoned.
  forgetUploadSession(job.id);
  notifyUploadsNow();
}

/** Failure of THIS job only: the queue keeps draining. */
export function failJob(job: UploadJob, error: UploadJobError): void {
  job.status = "failed";
  job.error = error;
  job.speedBytesPerSec = undefined;
  // `failed` (not deleted): the bytes already on Drive stay addressable, and
  // whether to retry that session is the user's decision (P6), never an
  // automatic re-upload.
  noteUploadStatus(job, "failed");
  notifyUploadsNow();
  void captureError({
    level: "warn",
    source: LOG_SOURCE,
    // Include the concrete status/reason (already sanitised by the engine /
    // errorLog) instead of a generic `(server)` line. Never the session URI.
    message: `upload-failed (${error.code}): ${job.fileName}${error.message ? `: ${error.message}` : ""}`,
  });
}
