import { Channel, invoke } from "@tauri-apps/api/core";

import { createSemaphore, type Semaphore } from "./asyncLimit";
import { captureError } from "./errorLog";
import {
  notifyUploadsNow,
  resetUploadEventsForTests,
  subscribeUploads,
} from "./uploadEvents";
import {
  applyUploadProgress,
  failJob,
  markCancelled,
  markPaused,
  markSucceeded,
  markUploading,
} from "./uploadJobState";
import {
  createUploadJob,
  isJobCancelled,
  isTerminalStatus,
  snapshotJob,
  toUploadJobError,
  validateFileInput,
  type UploadFileInput,
  type UploadJob,
  type UploadProgressEvent,
  type UploadResultEvent,
} from "./uploadJobTypes";
import {
  ensurePathRegistered,
  resetPathGatesForTests,
  resolveToken,
} from "./uploadPathGate";
import {
  adoptUploadSession,
  resetUploadSessionPersistForTests,
} from "./uploadSessionPersist";
import {
  effectiveChunkBytes,
  getUploadChunkMib,
  getUploadStreams,
} from "./uploadSettings";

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
// the per-job fs-scope + token preflight in uploadPathGate.ts, and every status
// write in uploadJobState.ts.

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

/** Runs ONE upload to completion. Never throws: every outcome is folded into
 *  the job, so the pool can always move on. */
async function runJob(job: UploadJob): Promise<void> {
  try {
    await ensurePathRegistered(job);
    if (isJobCancelled(job)) return;

    const tokenOutcome = await resolveToken();
    if (isJobCancelled(job)) return;
    if (!tokenOutcome.ok) {
      failJob(job, tokenOutcome.error);
      return;
    }

    // One Channel per job: a stale event from a previous upload can never
    // update this one (same contract as the download hooks).
    const channel = new Channel<UploadProgressEvent>((event) => {
      applyUploadProgress(job, event);
    });

    // chunk x streams is the queue's RAM ceiling; effectiveChunkBytes lowers
    // the chunk when the user's combination would exceed it. A restored session
    // keeps the chunk size it was persisted with (0/undefined = decide now).
    const chunkSize =
      job.chunkSize && job.chunkSize > 0
        ? job.chunkSize
        : effectiveChunkBytes(getUploadStreams(), getUploadChunkMib());
    job.chunkSize = chunkSize;

    // Status is already "uploading": `pump` set it before handing the job
    // over, so a re-entrant pass can never pick the same file twice. The
    // invoke lasts for the whole transfer, not just the start.
    await invoke<UploadResultEvent>("start_file_upload", {
      request: {
        uploadId: job.id,
        filePath: job.filePath,
        parentId: job.parentId,
        fileName: job.fileName,
        mimeType: job.mimeType,
        totalSize: job.totalSize,
        chunkSize,
        token: tokenOutcome.token,
        // P5a/P5b: hand a persisted session back so the engine continues it
        // instead of creating a second one (absent for a brand-new upload).
        resumeSessionUri: job.resumeSessionUri,
      },
      onProgress: channel,
    });

    if (isJobCancelled(job)) return;
    markSucceeded(job);
  } catch (err: unknown) {
    const error = toUploadJobError(err);
    if (isJobCancelled(job) || error.code === "cancelled") {
      // A cancelled upload is not a failure: the user asked for it, and the
      // Rust command reports the cancellation through this same error path.
      markCancelled(job);
      return;
    }
    failJob(job, error);
  }
}

/** Next job the pool may start: first queued entry in enqueue order. */
function nextQueuedJob(): UploadJob | null {
  for (const id of order) {
    const job = jobs.get(id);
    if (job && job.status === "queued") return job;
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

      // Remove it from the queue BEFORE the worker starts: `runJob` awaits the
      // fs scope and the token first, and until the status changes this job
      // still reads as `queued` - a later pass would dispatch the same file
      // twice.
      markUploading(job);
      // Reserve synchronously, so this loop can never overshoot even though
      // `semaphore.run` hands out its slot on a microtask.
      activeCount += 1;
      void semaphore
        .run(() => runJob(job))
        .catch((err: unknown) => {
          // runJob folds its own failures; this is belt-and-braces so a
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
  for (const input of files) {
    const id = input.uploadId ?? newUploadId();
    const invalid = validateFileInput(input);
    const job = createUploadJob(id, input, parentId, invalid);
    // Memory-only echo of the stored URI: a pause/failure right after a restore
    // must update THAT row before the engine re-reports the session.
    if (input.resumeSessionUri) {
      adoptUploadSession(id, input.resumeSessionUri);
    }
    jobs.set(id, job);
    order.push(id);
    ids.push(id);
    if (invalid) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `upload-rejected (${invalid.code}): ${input.fileName}`,
      });
    }
  }
  notifyUploadsNow();
  pump();
  return ids;
}

/** One job by id, or undefined. Used by the restore path to skip a session that
 *  is already in the queue, so calling it twice cannot duplicate a job. */
export function getUploadJob(id: string): UploadJob | undefined {
  const job = jobs.get(id);
  return job ? snapshotJob(job) : undefined;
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
  command: "pause_upload" | "resume_upload" | "cancel_upload",
  id: string,
): Promise<boolean> {
  try {
    return await invoke<boolean>(command, { uploadId: id });
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `${command}-failed:${err instanceof Error ? err.message : String(err)}`,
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
  if (!job || job.status !== "uploading") return false;
  const ok = await runControl("pause_upload", id);
  if (!ok) return false;
  markPaused(job);
  return true;
}

/** Resumes a paused upload. */
export async function resumeJob(id: string): Promise<boolean> {
  const job = jobs.get(id);
  if (!job || job.status !== "paused") return false;
  const ok = await runControl("resume_upload", id);
  if (!ok) return false;
  markUploading(job);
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
  if (wasRunning) await runControl("cancel_upload", id);
  // A cancel that emptied a queue slot can be followed immediately by the next
  // file; a running job's own finally does the same when it settles.
  pump();
  return true;
}

export { subscribeUploads };

/** Test hook: forgets jobs, slots, semaphores, the path cache and subscribers. */
export function resetUploadsForTests(): void {
  jobs.clear();
  order.length = 0;
  activeCount = 0;
  busy = false;
  semaphores.clear();
  resetPathGatesForTests();
  resetUploadSessionPersistForTests();
  resetUploadEventsForTests();
}

export { MAX_UPLOAD_FILE_BYTES, UPLOAD_ERROR_CODES } from "./uploadJobTypes";
export type {
  UploadErrorCode,
  UploadFileInput,
  UploadJob,
  UploadJobError,
  UploadJobStatus,
  UploadProgressEvent,
} from "./uploadJobTypes";
