import { createSemaphore, type Semaphore } from "../asyncLimit";
import { captureError } from "../errorLog";
import { markSkipped, markUploading } from "../uploadJobState";
import type { UploadJob } from "../uploadJobTypes";
import type { UploadPreflightHost } from "../uploadConflictFlow";
import { getUploadStreams } from "../uploadSettings";
import { runUploadJob } from "../uploadRunJob";
import { runDriveToTelegramJob } from "../driveToTelegramRunJob";
import { runTelegramCopyJob } from "../telegramCopyRunJob";
import { LOG_SOURCE } from "./constants";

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

export { jobs, order, pendingPreflight };

export const preflightHost: UploadPreflightHost = {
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
export function pump(): void {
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
            : job.kind === "driveToTelegram"
              ? runDriveToTelegramJob(job)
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

/** Test hook: forgets jobs, slots, semaphores and pending preflights. */
export function resetSchedulerForTests(): void {
  jobs.clear();
  order.length = 0;
  activeCount = 0;
  busy = false;
  semaphores.clear();
  pendingPreflight.clear();
}
