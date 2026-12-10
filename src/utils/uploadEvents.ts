import { captureError } from "./errorLog";

// Upload event bus (P4).
//
// The queue is plain TypeScript (no React) and the UI is not written yet, so
// this module is the seam between them: the scheduler mutates job objects and
// calls `notifyUploads`, subscribers (a future `useSyncExternalStore`, a toast,
// a settings preview) re-read `getUploadJobs()`.
//
// Coalescing is PER ENTRY, not one global timer. The previous download
// prototype used a single shared timer that was cleared on every update, so a
// burst on file A silently swallowed the pending tick of file B — file B then
// showed a stale progress bar until it emitted again. Here every dirty job owns
// its own timer: a burst on A can only coalesce A's own ticks, and B/C keep
// their slot in the delivery.
//
// - `notifyUploads(id)`: "this job changed" — coalesced per id.
// - `notifyUploadsNow()`: "structure changed, redraw now" (enqueue, terminal
//   status). Drops pending coalesced ticks because they are superseded.

/** How long one job's progress burst is folded before a notify is delivered.
 *  Mirrors the Rust progress throttle cadence (200 ms/1 % per file) but is
 *  deliberately slower: with up to 8 concurrent files the UI only needs a
 *  few updates per second. */
export const UPLOAD_EVENT_COALESCE_MS = 500;

type Listener = () => void;

const listeners = new Set<Listener>();
/** jobId → its own pending coalesce timer. */
const pendingByJob = new Map<string, ReturnType<typeof setTimeout>>();

function emit(): void {
  // Iterate a copy: a listener may unsubscribe (or subscribe) while running.
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (err: unknown) {
      // A broken subscriber must not stop the others from being notified.
      void captureError({
        level: "warn",
        source: "uploadEvents",
        message: `upload-listener-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
      });
    }
  }
}

export function subscribeUploads(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Marks one job dirty; its update is delivered at most once per
 *  UPLOAD_EVENT_COALESCE_MS. */
export function notifyUploads(jobId: string): void {
  if (pendingByJob.has(jobId)) return; // this job's tick is already scheduled
  const timer = setTimeout(() => {
    pendingByJob.delete(jobId);
    emit();
  }, UPLOAD_EVENT_COALESCE_MS);
  pendingByJob.set(jobId, timer);
}

/** Delivers immediately (job added, status became terminal) and cancels the
 *  pending coalesced ticks they supersede. */
export function notifyUploadsNow(): void {
  for (const timer of pendingByJob.values()) {
    clearTimeout(timer);
  }
  pendingByJob.clear();
  emit();
}

/** Test hook: drops listeners and pending timers. */
export function resetUploadEventsForTests(): void {
  for (const timer of pendingByJob.values()) {
    clearTimeout(timer);
  }
  pendingByJob.clear();
  listeners.clear();
}
