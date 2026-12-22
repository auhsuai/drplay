import { invoke } from "@tauri-apps/api/core";

import { createSemaphore, type Semaphore } from "../asyncLimit";
import { captureError } from "../errorLog";
import {
  notifyUploadsNow,
  resetUploadEventsForTests,
  subscribeUploads,
} from "../uploadEvents";
import {
  markCancelled,
  markPaused,
  markQueued,
  markSkipped,
  markUploading,
} from "../uploadJobState";
import {
  createUploadJob,
  isTerminalStatus,
  retryInput,
  snapshotJob,
  validateFileInput,
  type UploadConflictAction,
  type UploadFileInput,
  type UploadJob,
} from "../uploadJobTypes";
import {
  cancelUploadConflictPreflight,
  classifyUploadPreflight,
  resetUploadConflictFlowForTests,
  startUploadConflictPreflight,
  type UploadPreflightHost,
} from "../uploadConflictFlow";
import {
  classifyTelegramCopyPreflight,
  cancelTelegramCopyPreflight,
  resetTelegramCopyFlowForTests,
  startTelegramCopyPreflight,
} from "../telegramCopyFlow";
import {
  resetUploadConflictCoordinatorForTests,
  withdrawUploadConflicts,
} from "../uploadConflictCoordinator";
import { resetPathGatesForTests } from "../uploadPathGate";
import {
  adoptUploadSession,
  persistQueuedUpload,
  resetUploadSessionPersistForTests,
} from "../uploadSessionPersist";
import { getUploadSession } from "../uploadSessionStore";
import { getUploadStreams } from "../uploadSettings";
import { runUploadJob } from "../uploadRunJob";
import { runTelegramCopyJob } from "../telegramCopyRunJob";
import { getActiveGoogleAccountId } from "../activeAccount";
import {
  cancelTelegramCopy,
  pauseTelegramCopy,
  resumeTelegramCopy,
} from "../telegramCopy";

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

const LOG_SOURCE = "uploadQueue";

const jobs = new Map<string, UploadJob>();
/** Enqueue order = queue order; the FIFO scan below walks this list. */
const order: string[] = [];
/** Jobs holding a slot right now (queued -> uploading is synchronous). */
let activeCount = 0;
/** Re-entrancy guard for pump(): a slot release during a pass must not start a
 *  second pass in the middle of the first one. */
let busy = false;
/** Stream count -> semaphore, reused across passes (see the header comment). */
const semaphores = new Map<number, Semaphore>();
/** Jobs whose conflict preflight (lookup / dialog decision) is not done yet:
 *  the pump may not hand them a stream slot. */
const pendingPreflight = new Set<string>();

const preflightHost: UploadPreflightHost = {
  release(job) {
    pendingPreflight.delete(job.id);
    if (jobs.get(job.id) !== job) return;
    if (job.status === "queued" && job.conflictAction === "skip") {
      markSkipped(job);
      return;
    }
    if (job.status === "queued") pump();
  },
  isCurrent(job) {
    return jobs.get(job.id) === job;
  },
};

function newUploadId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function semaphoreFor(size: number): Semaphore {
  const existing = semaphores.get(size);
  if (existing) return existing;
  const created = createSemaphore(size);
  semaphores.set(size, created);
  return created;
}

/** Next job the pool may start: first queued entry in enqueue order. */
function nextQueuedJob(): UploadJob | null {
  for (const id of order) {
    const job = jobs.get(id);
    if (!job || job.status !== "queued") continue;
    if (pendingPreflight.has(id)) continue;
    if (job.conflictAction === "skip") {
      markSkipped(job);
      continue;
    }
    return job;
  }
  return null;
}

/**
 * The only dispatcher. Starts as many queued jobs as the CURRENT stream count
 * allows, then returns: it never waits for an upload. Called on enqueue, on a
 * slot release and after a control action. The `busy` flag turns a re-entrant
 * call into a no-op instead of a second overlapping pass (two passes both
 * seeing one free slot is exactly how a pool overshoots its limit).
 */
function pump(): void {
  if (busy) return;
  busy = true;
  try {
    for (;;) {
      const streams = getUploadStreams();
      if (activeCount >= streams) return;
      // Never more than `streams` tasks hold a slot, even if the setting moved
      // while older jobs were still running.
      const semaphore = semaphoreFor(streams);
      if (semaphore.active >= streams) return;
      const job = nextQueuedJob();
      if (!job) return;

      // Remove it from the queue BEFORE the worker starts: `runUploadJob`
      // awaits the fs scope and the token first, and until the status changes
      // this job still reads as `queued` - a later pass would dispatch the same
      // file twice.
      markUploading(job);
      // Reserve synchronously, so this loop can never overshoot even though
      // `semaphore.run` hands out its slot on a microtask.
      activeCount += 1;
      void semaphore
        .run(() =>
          job.kind === "telegramCopy"
            ? runTelegramCopyJob(job)
            : runUploadJob(job),
        )
        .catch((err: unknown) => {
          // runUploadJob folds its own failures; this is belt-and-braces so a
          // surprise throw can never leak a slot.
          void captureError({
            level: "error",
            source: LOG_SOURCE,
            message: `upload-worker-crashed:${err instanceof Error ? err.message : String(err)}`,
          });
        })
        .finally(() => {
          activeCount = Math.max(0, activeCount - 1);
          pump();
        });
    }
  } finally {
    busy = false;
  }
}

/** Queues one job per file and starts as many as the pool allows. A file that
 *  can never upload (0 byte / over the 5 TiB ceiling) is recorded as `failed`
 *  immediately, so the UI can list it without a wasted engine call. */
export function enqueueUploads(
  files: UploadFileInput[],
  parentId: string,
): string[] {
  const ids: string[] = [];
  const preflightJobs: UploadJob[] = [];
  // P9: ONE batch for the whole call — a 10-file multi-select is one batch, not
  // ten. A caller that already owns the id (the restore path, which persists it)
  // keeps it, so a restarted job does not land in a brand-new group.
  const batchId =
    files.find((input) => input.batchId !== undefined)?.batchId ??
    newUploadId();
  for (const input of files) {
    const id = input.uploadId ?? newUploadId();
    const invalid = validateFileInput(input);
    const job = createUploadJob(
      id,
      input,
      parentId,
      invalid ?? input.initialError ?? null,
      batchId,
    );
    // Memory-only echo of the stored URI: a pause/failure right after a restore
    // must update THAT row before the engine re-reports the session.
    if (input.resumeSessionUri) {
      adoptUploadSession(id, input.resumeSessionUri);
    }
    // A retry re-enqueues under the same id: replace the terminal job in place
    // without adding a second order entry or a duplicate row in the panel.
    const existed = jobs.has(id);
    jobs.set(id, job);
    if (!existed) order.push(id);
    pendingPreflight.delete(id);
    ids.push(id);
    // Durable queue: every entry (waiting included) is on disk before any
    // upload starts, so a crash/hot-reload restores the whole queue.
    persistQueuedUpload(job);
    if (invalid) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `upload-rejected (${invalid.code}): ${input.fileName}`,
      });
    }
    const preflight = classifyUploadPreflight(job);
    if (preflight === "skip") {
      markSkipped(job);
    } else if (preflight === "lookup") {
      pendingPreflight.add(id);
      preflightJobs.push(job);
    }
  }
  // Mark every preflight job pending BEFORE the first pump: the pool must never
  // dispatch a job whose duplicates were not checked yet.
  if (preflightJobs.length > 0) {
    startUploadConflictPreflight(preflightJobs, preflightHost);
  }
  notifyUploadsNow();
  pump();
  return ids;
}

export interface TelegramCopyInput {
  copyId?: string | undefined;
  peerId: string;
  messageId: number;
  fileName: string;
  mimeType?: string | undefined;
  totalSize?: number | undefined;
  accountId?: string | undefined;
  chunkSize?: number | undefined;
  uploaded?: number | undefined;
  startPaused?: boolean | undefined;
  batchId?: string | undefined;
  resumeSessionUri?: string | undefined;
  replaceFileId?: string | undefined;
  effectiveFileName?: string | undefined;
  conflictAction?: UploadConflictAction | undefined;
  initialError?: UploadJob["error"] | undefined;
}

/** Queues Telegram -> Google Drive copy jobs in the shared transfer queue. */
export function enqueueTelegramCopies(
  inputs: TelegramCopyInput[],
  parentId: string,
): string[] {
  const ids: string[] = [];
  const preflightJobs: UploadJob[] = [];
  const batchId =
    inputs.find((input) => input.batchId !== undefined)?.batchId ??
    newUploadId();
  for (const input of inputs) {
    const id = input.copyId ?? newUploadId();
    const accountId = input.accountId ?? getActiveGoogleAccountId();
    const totalSize = input.totalSize ?? 0;
    const initialError = input.initialError;
    const job: UploadJob = {
      id,
      filePath: "",
      parentId,
      fileName: input.fileName,
      mimeType: input.mimeType ?? "",
      totalSize,
      status: initialError ? "failed" : input.startPaused ? "paused" : "queued",
      uploaded: input.uploaded ?? 0,
      total: totalSize,
      batchId: input.batchId ?? batchId,
      relativePath: input.fileName,
      speedBytesPerSec: undefined,
      error: initialError,
      chunkSize: input.chunkSize,
      resumeSessionUri: input.resumeSessionUri,
      fileId: undefined,
      replaceFileId: input.replaceFileId,
      effectiveFileName: input.effectiveFileName,
      conflictAction: input.conflictAction,
      kind: "telegramCopy",
      copy: { peerId: input.peerId, messageId: input.messageId, accountId },
    };
    if (input.resumeSessionUri) {
      adoptUploadSession(id, input.resumeSessionUri);
    }
    const existed = jobs.has(id);
    jobs.set(id, job);
    if (!existed) order.push(id);
    pendingPreflight.delete(id);
    ids.push(id);
    persistQueuedUpload(job);
    const preflight = classifyTelegramCopyPreflight(job);
    if (preflight === "skip") {
      markSkipped(job);
    } else if (preflight === "lookup") {
      pendingPreflight.add(id);
      preflightJobs.push(job);
    }
  }
  if (preflightJobs.length > 0) {
    startTelegramCopyPreflight(preflightJobs, preflightHost);
  }
  notifyUploadsNow();
  pump();
  return ids;
}

/** Retries a settled copy job under its existing id (Rust resumes its own
 *  persisted copy session by metadata key; the persisted row restores the
 *  resume marker that skips duplicate preflight). */
export async function retryTelegramCopyJob(job: UploadJob): Promise<void> {
  if (job.kind !== "telegramCopy" || job.copy === undefined) return;
  const row = await getUploadSession(job.id);
  enqueueTelegramCopies(
    [
      {
        copyId: job.id,
        peerId: job.copy.peerId,
        messageId: job.copy.messageId,
        accountId: job.copy.accountId,
        fileName: job.fileName,
        mimeType: job.mimeType,
        totalSize: job.totalSize,
        chunkSize: row?.chunkSize,
        uploaded: row?.uploadedBytes,
        resumeSessionUri: row?.sessionUri,
        replaceFileId: job.replaceFileId,
        effectiveFileName: job.effectiveFileName,
        conflictAction: job.conflictAction,
      },
    ],
    job.parentId,
  );
}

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

/** Sends a control command to Rust for a running upload. Returns false (and
 *  logs) when the command fails; the caller then leaves the job state alone. */
async function runControl(
  job: UploadJob,
  action: "pause" | "resume" | "cancel",
): Promise<boolean> {
  try {
    if (job.kind === "telegramCopy") {
      if (action === "pause") return await pauseTelegramCopy(job.id);
      if (action === "resume") return await resumeTelegramCopy(job.id);
      return await cancelTelegramCopy(job.id);
    }
    return await invoke<boolean>(`${action}_upload`, { uploadId: job.id });
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `${action}-${job.kind ?? "upload"}-failed:${err instanceof Error ? err.message : String(err)}`,
    });
    return false;
  }
}

/**
 * Pauses a running upload. The engine waits in place for a resume, so the job
 * keeps its slot until it settles: pausing frees CPU and network, not a
 * stream.
 */
export async function pauseJob(id: string): Promise<boolean> {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.status === "queued") {
    // A queued job has no worker yet: pausing is queue state only, so the
    // pump skips it until the user resumes it.
    markPaused(job);
    return true;
  }
  if (job.status !== "uploading") return false;
  const ok = await runControl(job, "pause");
  if (!ok) return false;
  // The worker stays parked in Rust until this job is resumed.
  job.enginePaused = true;
  markPaused(job);
  return true;
}

/** Resumes a paused upload. */
export async function resumeJob(id: string): Promise<boolean> {
  const job = jobs.get(id);
  if (!job || job.status !== "paused") return false;
  if (job.conflictAction === "skip") {
    markSkipped(job);
    pendingPreflight.delete(id);
    return true;
  }
  if (job.enginePaused) {
    // Live worker parked in Rust: clear its pause flag; it continues from
    // the offset it held, on the same session.
    const ok = await runControl(job, "resume");
    if (!ok) return false;
    markUploading(job);
    return true;
  }
  // No live worker (paused while queued, or restored after a restart): hand
  // it back to the pool. `start_file_upload` carries the persisted session
  // URI + Drive id, so Rust queries the server offset instead of restarting
  // from byte 0.
  markQueued(job);
  pump();
  return true;
}

/**
 * Cancels a queued, running or paused upload. A queued job leaves the queue
 * without touching Rust (nothing to stop); a running one is stopped through
 * `cancel_upload`, and its slot is released when that command settles.
 */
export async function cancelJob(id: string): Promise<boolean> {
  const job = jobs.get(id);
  if (!job || isTerminalStatus(job.status)) return false;

  const wasRunning = job.status === "uploading" || job.status === "paused";
  markCancelled(job);
  pendingPreflight.delete(id);
  cancelUploadConflictPreflight(id);
  cancelTelegramCopyPreflight(id);
  withdrawUploadConflicts([id]);
  if (wasRunning) await runControl(job, "cancel");
  // A cancel that emptied a queue slot can be followed immediately by the next
  // file; a running job's own finally does the same when it settles.
  pump();
  return true;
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
  jobs.clear();
  order.length = 0;
  activeCount = 0;
  busy = false;
  semaphores.clear();
  pendingPreflight.clear();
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
