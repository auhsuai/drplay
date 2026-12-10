import { useEffect, useRef, useSyncExternalStore } from "react";

import { captureError } from "../utils/errorLog";
import { isTerminalStatus, type UploadJob } from "../utils/uploadJobTypes";
import { getUploadJobs, subscribeUploads } from "../utils/uploadQueue";
import { restorePendingUploads } from "../utils/uploadRestore";

// React seam onto the upload queue (P7).
//
// ## Why there is a cache here and not in the store
//
// `getUploadJobs()` mints a NEW array with NEW job objects on every call - it is
// a snapshot builder, not a state cell. `useSyncExternalStore` compares the
// value returned by `getSnapshot()` with `Object.is` on EVERY render pass, so
// handing it `getUploadJobs` directly is the classic infinite loop:
//
//   render -> getSnapshot() (fresh array) -> "changed, re-render" -> ...
//
// React even names it ("The result of getSnapshot should be cached to avoid an
// infinite loop"). The fix is to cache the last array and only drop it when the
// store actually notifies: one array per change, stable identity between
// changes. `subscribeUploads` is wrapped (not replaced) so the invalidation and
// the listener call can never be separated - a listener that runs before the
// cache is dropped would read the stale array and skip its own update.
//
// ## Why the restore runs once per session, not once per mount
//
// `restorePendingUploads()` re-queues the sessions a previous run left behind.
// It is idempotent (a job already in the queue is skipped), but it costs one
// `stat` per persisted row, so re-running it on every tab switch would hammer
// the disk for no answer that could have changed. The module flag covers the
// app's lifetime; the ref covers the same mount running its effect twice
// (React's development double-invoke), so there is no window where both fire.

let cachedJobs: UploadJob[] | null = null;

function getJobsSnapshot(): UploadJob[] {
  if (cachedJobs === null) cachedJobs = getUploadJobs();
  return cachedJobs;
}

/** Invalidates the cache BEFORE forwarding: see the header. */
function subscribeToUploads(listener: () => void): () => void {
  return subscribeUploads(() => {
    cachedJobs = null;
    listener();
  });
}

/** True once a restore has been requested in this app session. */
let restoreRequested = false;

/** Test hook: forgets the cached snapshot and the session-long restore flag. */
export function resetUploadsForTests(): void {
  cachedJobs = null;
  restoreRequested = false;
}

export interface UploadsView {
  /** Every job the queue knows, in enqueue order (terminal rows included). */
  jobs: UploadJob[];
  /** Jobs still in flight: queued, uploading or paused. Terminal rows are not
   *  "active" - the badge and the panel's empty state key off this. */
  activeCount: number;
  /** Sum of the engine-reported per-job speeds, 0 while nothing is measured.
   *  Deliberately the engine's own number rather than a second estimate: the
   *  queue already throttles and smooths it (`UploadProgress.speedBytesPerSec`),
   *  and two meters would disagree on screen. */
  aggregateBytesPerSec: number;
}

export function useUploads(): UploadsView {
  const jobs = useSyncExternalStore(subscribeToUploads, getJobsSnapshot);

  const restoreStartedRef = useRef(false);
  useEffect(() => {
    if (restoreStartedRef.current || restoreRequested) return;
    restoreStartedRef.current = true;
    restoreRequested = true;
    void restorePendingUploads().catch((err: unknown) => {
      // A failed restore must never block boot or the UI: the sessions stay in
      // the table and the next launch retries them.
      void captureError({
        level: "warn",
        source: "useUploads",
        message: `upload-restore-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
      });
    });
  }, []);

  let activeCount = 0;
  let aggregateBytesPerSec = 0;
  for (const job of jobs) {
    if (isTerminalStatus(job.status)) continue;
    activeCount += 1;
    aggregateBytesPerSec += job.speedBytesPerSec ?? 0;
  }

  return { jobs, activeCount, aggregateBytesPerSec };
}
