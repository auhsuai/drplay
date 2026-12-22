import {
  notifyUploadsNow,
  resetUploadEventsForTests,
  subscribeUploads,
} from "../uploadEvents";
import { markSkipped } from "../uploadJobState";
import { retryInput, snapshotJob, type UploadJob } from "../uploadJobTypes";
import {
  cancelUploadConflictPreflight,
  resetUploadConflictFlowForTests,
} from "../uploadConflictFlow";
import {
  cancelTelegramCopyPreflight,
  resetTelegramCopyFlowForTests,
} from "../telegramCopyFlow";
import { resetUploadConflictCoordinatorForTests } from "../uploadConflictCoordinator";
import { resetPathGatesForTests } from "../uploadPathGate";
import { resetUploadSessionPersistForTests } from "../uploadSessionPersist";
import { getUploadSession } from "../uploadSessionStore";
import { enqueueUploads, retryTelegramCopyJob } from "./enqueue";
import {
  jobs,
  order,
  pendingPreflight,
  resetSchedulerForTests,
} from "./scheduler";

// Upload queue / scheduler (P4): the public entry point for uploads.
//
// The Rust engine (P1) uploads ONE file per `start_file_upload` call and the
// commands (P2) can only address an upload that is already registered, so
// "how many at once, and in what order" is answered here, in plain TypeScript:
// no React, no Dexie (P5), no idempotency (P6), no UI (P7).
//
// - A BOUNDED worker pool, not `Promise.all`. `pump()` is the only dispatcher:
//   it hands at most `getUploadStreams()` jobs to the engine, re-reading the
//   setting every pass, so a change applies to the next dispatch and never
//   kills an upload that is already moving.
// - `createSemaphore` is the slot primitive (the same one bulk download uses).
//   One semaphore per stream count, reused: the setting can move up or down
//   without the fixed `maxConcurrent` of an old instance capping the pool.
// - Each file is its OWN state machine: a failure, a cancel or a token miss is
//   recorded on that job and the pool keeps draining. No job aborts the queue.
// - `invoke` never escapes: every call is caught and folded into the job.
//
// Job vocabulary (types, validation, error mapping) lives in uploadJobTypes.ts,
// the per-file worker body in uploadRunJob.ts, the per-job fs-scope + token
// preflight in uploadPathGate.ts, and every status write in uploadJobState.ts.

/** One job by id, or undefined. Used by the restore path to skip a session that
 *  is already in the queue, so calling it twice cannot duplicate a job. */
export function getUploadJob(id: string): UploadJob | undefined {
  const job = jobs.get(id);
  return job ? snapshotJob(job) : undefined;
}

/**
 * True while a job with this id is still in the queue (P12d).
 *
 * The persistence layer asks this BEFORE it touches Dexie: an engine event that
 * arrives after `discardAllUploads()` (logout) still carries the dead job object,
 * and writing that job's session URI would resurrect a credential the logout
 * wipe just removed. Not a snapshot: the caller only needs "does it exist".
 */
export function hasUploadJob(id: string): boolean {
  return jobs.has(id);
}

/** Snapshot of every job, in enqueue order. */
export function getUploadJobs(): UploadJob[] {
  return order.flatMap((id) => {
    const job = jobs.get(id);
    return job ? [snapshotJob(job)] : [];
  });
}

/**
 * Forgets every job that FINISHED — uploaded (`succeeded`), abandoned
 * (`cancelled`) or skipped — and tells the UI once.
 *
 * P10: the panel used to keep a row per finished file forever, so eleven
 * uploads left eleven dead rows. The statuses dropped here are exactly the
 * ones with nothing left to do: a `succeeded` row only holds a check mark, a
 * `cancelled` row cannot be resumed (the queue forgot its session on the way
 * out), and a `skipped` row never uploaded anything; all are pure history.
 *
 * Deliberately NOT dropped:
 * - `failed` — its row is the only route back to a retry (`retryInput`);
 * - `queued` / `uploading` / `paused` — the bytes are still owed.
 *
 * Idempotent: with nothing finished it returns before notifying, so a caller
 * may fire it blindly.
 */
export function clearFinishedJobs(): void {
  const finished = new Set(
    order.filter((id) => {
      const status = jobs.get(id)?.status;
      return (
        status === "succeeded" || status === "cancelled" || status === "skipped"
      );
    }),
  );
  if (finished.size === 0) return;
  for (const id of finished) {
    jobs.delete(id);
    pendingPreflight.delete(id);
    cancelUploadConflictPreflight(id);
    cancelTelegramCopyPreflight(id);
  }
  // Rebuild `order` instead of splicing per id: one pass, and the surviving jobs
  // keep their enqueue order.
  const kept = order.filter((id) => !finished.has(id));
  order.length = 0;
  order.push(...kept);
  notifyUploadsNow();
}

/**
 * Drops EVERY job (and its order) from memory, in one shot, and tells the UI
 * once. Called by the logout teardown.
 *
 * Deliberately NOT a cancellation: the spec is memory only.
 * - No command goes to Rust (`pause_upload`/`cancel_upload`). An in-flight
 *   transfer is the engine's to finish or fail; logout must not wait on a
 *   socket, and the access token it would need is already gone.
 * - No Dexie row is deleted here. `db.uploadSessions` is wiped by the logout
 *   cleanup, which is the only code that knows which ACCOUNT is leaving.
 *
 * The slot bookkeeping (`activeCount`) is left alone on purpose: workers that
 * are still settling hold their slots, and their own `finally` in `pump()`
 * releases them. Resetting the counter here would let the next enqueue
 * overshoot the stream limit.
 *
 * Idempotent and quiet when there is nothing to drop, so a caller may fire it
 * blindly.
 */
export function discardAllUploads(): void {
  const hadJobs = jobs.size > 0 || order.length > 0;
  jobs.clear();
  order.length = 0;
  pendingPreflight.clear();
  resetUploadConflictFlowForTests();
  resetTelegramCopyFlowForTests();
  resetUploadConflictCoordinatorForTests();
  if (hadJobs) notifyUploadsNow();
}

/** Retries any settled job through its own queue (copy or upload). The stored
 *  row supplies the write-only session URI so the retry resumes the existing
 *  resumable session (and the same upload id / Drive file id), never minting a
 *  second file. */
export async function retryJob(job: UploadJob): Promise<void> {
  if (job.kind === "telegramCopy") {
    await retryTelegramCopyJob(job);
    return;
  }
  const row = await getUploadSession(job.id);
  const input = retryInput(job);
  input.uploadId = job.id;
  if (row) {
    if (row.sessionUri) input.resumeSessionUri = row.sessionUri;
    if (row.fileId !== undefined && input.clientGeneratedId === undefined) {
      input.clientGeneratedId = row.fileId;
    }
    if (row.chunkSize > 0) input.chunkSize = row.chunkSize;
    if (row.uploadedBytes > 0) input.uploaded = row.uploadedBytes;
  }
  enqueueUploads([input], job.parentId);
}

export { cancelJob, pauseJob, resumeJob } from "./controls";
export {
  enqueueTelegramCopies,
  enqueueUploads,
  retryTelegramCopyJob,
} from "./enqueue";
export type { TelegramCopyInput } from "./enqueue";
export { subscribeUploads };

/** Test hook (Slice 3): marks a live job skipped until duplicate detection
 *  (Slice 4) calls `markSkipped` from the scheduler. */
export function markSkippedJobForTests(id: string): boolean {
  const job = jobs.get(id);
  if (!job) return false;
  markSkipped(job);
  return true;
}

/** Test hook: forgets jobs, slots, semaphores, the path cache and subscribers. */
export function resetUploadsForTests(): void {
  resetSchedulerForTests();
  resetUploadConflictFlowForTests();
  resetTelegramCopyFlowForTests();
  resetUploadConflictCoordinatorForTests();
  resetPathGatesForTests();
  resetUploadSessionPersistForTests();
  resetUploadEventsForTests();
}

export { MAX_UPLOAD_FILE_BYTES, UPLOAD_ERROR_CODES } from "../uploadJobTypes";
export type {
  UploadConflictAction,
  UploadErrorCode,
  UploadFileInput,
  UploadJob,
  UploadJobError,
  UploadJobStatus,
  UploadProgressEvent,
} from "../uploadJobTypes";
