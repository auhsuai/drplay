/**
 * The RUN half of account sync: one single-flight queue for the WHOLE app.
 *
 * The orchestration hook (`hooks/useAccountSync`) decides WHEN a cycle should
 * run; the engine (`./engine`) performs one cycle; this module owns the piece in
 * between and — crucially — it is a MODULE SINGLETON, not per-component state.
 *
 * ── Why the lock cannot live in the hook ────────────────────────────────────
 * The scheduler used to be a hook that both bound its timers AND held the lock
 * (`runningRef` / `queuedRef` in `useAccountSync`). React state is per instance,
 * so the moment two components called it — `App.tsx` for the session, and the
 * Settings screen for the buttons — the app had TWO schedulers: two settings
 * polls, two `recent-updated` listeners, two `pagehide` keepalives — and two
 * INDEPENDENT locks, which is exactly the overlap the lock exists to prevent
 * (two cycles each read the cloud, merge and write: the slower one publishes a
 * document that never saw the other's write).
 *
 * Splitting the two responsibilities fixes both halves of that bug:
 * - the queue is one object for the process, so every trigger from every
 *   component funnels through the same drain;
 * - `subscribeIsSyncing` lets N readers observe that one flag, so the Settings
 *   buttons disable on a cycle the app shell started.
 *
 * ── Rules this module keeps ────────────────────────────────────────────────
 * 1. ONE cycle at a time. A request arriving while a cycle runs collapses into
 *    AT MOST one queued rerun (see `mergePending`), never a queue per keystroke.
 * 2. Nothing runs unless the feature is usable: a null/empty token or a
 *    switched-off master switch makes every entry point a no-op that RESOLVES
 *    (`false` for the delete) instead of throwing — a UI that calls these must
 *    never produce an unhandled rejection.
 * 3. Every document a cycle could not deliver stays marked dirty (the engine and
 *    the keepalive path own that); this module never invents a "done".
 */

import { captureError } from "../errorLog";
import { getCurrentUserEmail } from "../storageKeys";
import { runSyncCycle } from "./engine";
import type { SyncDirection } from "./engine";
import { deleteAllDocs } from "./syncClient";
import { isSyncCategoryEnabled, isSyncEnabled } from "./syncSettings";
import { setSyncStatus } from "./syncState";
import type { SyncPart } from "./syncState";

const LOG_SOURCE = "sync/runner";

/**
 * One unit of work for the single-flight runner.
 *
 * The token travels WITH the work item: a queue that only remembers a direction
 * would run a logout's leftover request with the next session's token.
 */
type PendingRun =
  | {
      readonly kind: "cycle";
      readonly token: string;
      readonly direction: SyncDirection;
      readonly keepalive: boolean;
    }
  /** `DELETE /v1/all`, ordered through the same lock so no PUT is in flight. */
  | { readonly kind: "delete"; readonly token: string };

/** The in-flight drain, or `null` when the runner is idle (single flight). */
let running: Promise<void> | null = null;

/** At most ONE rerun is remembered (see `mergePending`). */
let queued: PendingRun | null = null;

/** Result of the delete the most recent `deleteCloudDocuments()` ordered. */
let deleteOutcome: boolean | null = null;

/** Mirrors `running !== null`, but only moves when the value really changes. */
let syncing = false;

/** Readers (the Settings panel) that repaint on the shared in-flight flag. */
const syncingListeners = new Set<(isSyncing: boolean) => void>();

function readCategories(): Record<SyncPart, boolean> {
  return {
    settings: isSyncCategoryEnabled("settings"),
    history: isSyncCategoryEnabled("history"),
    collections: isSyncCategoryEnabled("collections"),
  };
}

/** Error name only: a message could quote a token or a document URL. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : "unknown";
}

function setSyncing(next: boolean): void {
  if (syncing === next) return;
  syncing = next;
  // Copied: a listener may unsubscribe while being notified.
  for (const listener of [...syncingListeners]) listener(next);
}

/** Run one engine cycle and publish its result. Never throws. */
async function performCycle(run: {
  token: string;
  direction: SyncDirection;
  keepalive: boolean;
}): Promise<void> {
  try {
    const outcome = await runSyncCycle({
      token: run.token,
      email: getCurrentUserEmail(),
      direction: run.direction,
      categories: readCategories(),
      ...(run.keepalive ? { keepalive: true } : {}),
    });
    // Only a cycle that really ran may be announced: the engine reports a
    // network failure as `offline`, which is what the UI shows.
    setSyncStatus({ at: Date.now(), result: outcome.status });
  } catch (err: unknown) {
    // The engine is documented never to reject; this is the belt-and-braces
    // path so one impossible bug cannot kill the runner for the session.
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `sync-cycle-failed: error=${errorName(err)}`,
    });
    setSyncStatus({ at: Date.now(), result: "error" });
  }
}

/**
 * Delete the cloud documents. Never throws, never touches local data.
 *
 * No status is written: `status` is "the last cycle's result", and this is not a
 * cycle. The returned flag is the WHOLE answer the Settings row needs: `true` =
 * the Worker confirmed the delete (the row may then turn sync off), `false` = it
 * did not, and the classified reason is logged instead of thrown.
 */
async function performDelete(token: string): Promise<boolean> {
  try {
    const result = await deleteAllDocs(token);
    if (!result.ok) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `delete-cloud-failed: reason=${result.reason}`,
      });
      return false;
    }
    return true;
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `delete-cloud-failed: error=${errorName(err)}`,
    });
    return false;
  }
}

/**
 * Collapse a new request into the ONE pending rerun.
 *
 * A delete is a terminal intent: whichever side is a delete, the newest request
 * wins, so "delete my cloud copy" is never silently replaced by a background
 * cycle that would have re-uploaded it.
 */
function mergePending(
  existing: PendingRun | null,
  next: PendingRun,
): PendingRun {
  if (existing === null) return next;
  if (existing.kind === "delete" || next.kind === "delete") {
    // Two deletes in a row are one delete; whatever came last still wins.
    return existing.kind === next.kind ? existing : next;
  }
  // Last direction wins, but keepalive is sticky: once a run has asked to
  // outlive the page, the rerun it triggered must too (the page is going away).
  return {
    kind: "cycle",
    token: next.token,
    direction: next.direction,
    keepalive: existing.keepalive || next.keepalive,
  };
}

/**
 * The single entry point every trigger funnels through.
 *
 * `execute` never rejects, so a fire-and-forget caller can use `void` on it and
 * the button handlers can simply `await` it. A request that arrives while the
 * drain is running joins the queue and awaits the SAME promise, so awaiting
 * `execute` always means "my request has been dealt with".
 */
async function execute(run: PendingRun): Promise<void> {
  const inFlight = running;
  if (inFlight !== null) {
    queued = mergePending(queued, run);
    // The drain loop keeps going until the queue is empty, so its promise
    // resolves only after the request queued above has run too.
    await inFlight;
    return;
  }

  setSyncing(true);
  const drain = (async (): Promise<void> => {
    try {
      let next: PendingRun | null = run;
      while (next !== null) {
        const current: PendingRun = next;
        // Cleared BEFORE the await: a request arriving during the run is a
        // rerun, never part of the run that is already reading the cloud.
        queued = null;
        if (current.kind === "delete") {
          deleteOutcome = await performDelete(current.token);
        } else {
          await performCycle(current);
        }
        next = queued;
      }
    } finally {
      running = null;
      setSyncing(false);
    }
  })();
  running = drain;
  await drain;
}

/** A token is usable only when it is a non-empty string. */
function isUsableToken(token: string | null): token is string {
  return typeof token === "string" && token !== "";
}

/**
 * Run one cycle for `token`, through the shared single-flight lock.
 *
 * No-ops (resolve without a request) when the session has no token or the
 * feature is switched off — the same two guards the three Settings buttons and
 * every automatic trigger need, in the one place they cannot diverge.
 *
 * @param direction `both` pulls before it pushes (the engine's own order).
 * @param token Google access token of the session that ordered the cycle.
 * @param keepalive Ask the engine to let the request outlive the page (unload).
 */
export async function runCycle(
  direction: SyncDirection,
  token: string | null,
  keepalive = false,
): Promise<void> {
  if (!isUsableToken(token)) return;
  if (!isSyncEnabled()) return;
  await execute({ kind: "cycle", token, direction, keepalive });
}

/**
 * Delete the cloud copies through the same lock. Resolves `false` when the
 * session cannot delete (no token / feature off) and when the Worker did not
 * confirm it; never rejects.
 */
export async function deleteCloudDocuments(
  token: string | null,
): Promise<boolean> {
  if (!isUsableToken(token)) return false;
  if (!isSyncEnabled()) return false;
  // Reset before the run: a drain that never reached a delete must not be
  // mistaken for "the delete succeeded".
  deleteOutcome = null;
  await execute({ kind: "delete", token });
  return isConfirmedDelete(deleteOutcome);
}

/**
 * Read a delete outcome through a function boundary.
 *
 * `deleteCloudDocuments` resets the module value to `null` immediately before
 * awaiting the runner, and TypeScript's control-flow analysis would otherwise
 * narrow it to "still null" across that `await` — nothing in `execute`'s
 * signature says the runner writes the module value. This helper keeps the
 * declared `boolean | null` type.
 */
function isConfirmedDelete(outcome: boolean | null): boolean {
  return outcome === true;
}

/** The shared in-flight flag, for a reader that only needs the current value. */
export function isSyncingNow(): boolean {
  return syncing;
}

/**
 * Observe the shared in-flight flag.
 *
 * Returns the disposer, which callers MUST run (effect cleanup). The listener is
 * called only on a real change, never on subscribe, so a reader seeds itself
 * with `isSyncingNow()` once.
 */
export function subscribeIsSyncing(
  listener: (isSyncing: boolean) => void,
): () => void {
  syncingListeners.add(listener);
  return () => {
    syncingListeners.delete(listener);
  };
}

/**
 * TEST ONLY — forget the queue and every in-flight marker.
 *
 * The runner is process-wide on purpose, so a test file that mounts more than
 * one scenario would otherwise inherit the previous one's lock. Never call this
 * from app code: dropping `running` while a drain is still alive would let a
 * second drain start next to it, i.e. the exact overlap this module prevents.
 */
export function __resetSyncRunnerForTests(): void {
  running = null;
  queued = null;
  deleteOutcome = null;
  syncing = false;
  syncingListeners.clear();
}
