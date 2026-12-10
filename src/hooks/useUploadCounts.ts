import { useSyncExternalStore } from "react";

import { isTerminalStatus } from "../utils/uploadJobTypes";
import { getUploadJobs, subscribeUploads } from "../utils/uploadQueue";

// The LIGHT React seam onto the upload queue (P9): two numbers, not the job
// list.
//
// `useUploads` is the right hook for the panel and the bubble — they render a
// row per job and a byte counter, so they WANT the ~2/s-per-file progress
// churn. The header badge is different: `UploadButton` sits inside
// `TopNavigationBar`, which is part of the listing's render path, and
// re-rendering the listing for a byte counter is the exact mistake P7 moved out
// of `MainContent`.
//
// So this hook subscribes to the same bus but drops a notify that does not
// change what it counts. A progress tick (bytes move, status does not) does not
// wake React at all; only `active` or `failed` changing does. The snapshot is
// cached as one object, so `useSyncExternalStore` always sees a stable identity
// between real changes (the same rule `useUploads` documents at length).

export interface UploadCounts {
  /** Jobs still in flight: queued, uploading or paused. */
  activeCount: number;
  /** Jobs that ended in `failed` — the ones a retry can still rescue. */
  failedCount: number;
}

/** The snapshot object every render sees until a count really changes. */
let cachedCounts: UploadCounts | null = null;

/** Reads the queue once. `getUploadJobs` allocates, so this runs only when the
 *  bus fires — never per render. */
function readCounts(): UploadCounts {
  let activeCount = 0;
  let failedCount = 0;
  for (const job of getUploadJobs()) {
    if (job.status === "failed") {
      failedCount += 1;
    } else if (!isTerminalStatus(job.status)) {
      activeCount += 1;
    }
  }
  return { activeCount, failedCount };
}

function getCountsSnapshot(): UploadCounts {
  if (cachedCounts === null) cachedCounts = readCounts();
  return cachedCounts;
}

function subscribeToCounts(onCountsChanged: () => void): () => void {
  return subscribeUploads(() => {
    const next = readCounts();
    const previous = cachedCounts;
    // The whole point: a byte tick leaves both numbers alone, so the listener
    // (and therefore React) is not called. The cached object also keeps its
    // identity, which is what `useSyncExternalStore` compares.
    if (
      previous !== null &&
      previous.activeCount === next.activeCount &&
      previous.failedCount === next.failedCount
    ) {
      return;
    }
    cachedCounts = next;
    onCountsChanged();
  });
}

export function useUploadCounts(): UploadCounts {
  return useSyncExternalStore(subscribeToCounts, getCountsSnapshot);
}

/** Test hook: forgets the cached snapshot (the queue itself is reset by
 *  `resetUploadsForTests`). */
export function resetUploadCountsForTests(): void {
  cachedCounts = null;
}
