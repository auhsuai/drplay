import { captureError } from "./errorLog";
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
  notifyUploadsNow();
}

/** Progress from the job's own Channel: counters only, coalesced. */
export function applyUploadProgress(
  job: UploadJob,
  event: UploadProgressEvent,
): void {
  if (isTerminalStatus(job.status)) return;
  if (event.stage === "finalizing") {
    // Every byte is with Drive: the byte counters are final even though the
    // file id is still being resolved.
    job.uploaded = job.total;
    job.speedBytesPerSec = undefined;
  } else {
    job.uploaded = event.uploaded;
    job.total = event.total;
    job.speedBytesPerSec = event.speedBytesPerSec;
  }
  notifyUploads(job.id);
}

/** Pause acknowledged by the engine: a paused job reports no speed. */
export function markPaused(job: UploadJob): void {
  job.status = "paused";
  job.speedBytesPerSec = undefined;
  notifyUploadsNow();
}

/** Drive accepted the file. */
export function markSucceeded(job: UploadJob): void {
  job.status = "succeeded";
  job.uploaded = job.total;
  job.speedBytesPerSec = undefined;
  notifyUploadsNow();
}

/** User-requested cancel (also the state a `cancelled` engine error maps to). */
export function markCancelled(job: UploadJob): void {
  job.status = "cancelled";
  job.speedBytesPerSec = undefined;
  notifyUploadsNow();
}

/** Failure of THIS job only: the queue keeps draining. */
export function failJob(job: UploadJob, error: UploadJobError): void {
  job.status = "failed";
  job.error = error;
  job.speedBytesPerSec = undefined;
  notifyUploadsNow();
  void captureError({
    level: "warn",
    source: LOG_SOURCE,
    message: `upload-failed (${error.code}): ${job.fileName}`,
  });
}
