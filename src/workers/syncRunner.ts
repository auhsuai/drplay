import { db } from "../db/db";
import { DEFAULT_USER_EMAIL } from "../utils/storageKeys";
import { logWorkerError, WorkerAbortError } from "./workerError";
import { resolveTokenRefresh } from "./tokenRefresh";
import { performFullSync } from "./fullSync";
import { performDeltaSync } from "./deltaSync";
import { readCheckpointMeta } from "./fullSyncCheckpoint";
import {
  hasCurrentToken,
  setCurrentAbortSignal,
  setCurrentToken,
  START_PAGE_TOKEN_KEY,
} from "./syncState";

let isBusy = false;

// One pass at a time per worker process. The controller is the pass's abort
// handle: runSync installs it (and mirrors its signal into syncState, where
// every fetch reads it) and clears it in the finally, so an abort can never hit
// a pass that already finished.
let currentAbortController: AbortController | null = null;

// Same-tab fast path still exists (isBusy), but two TABS hold two workers. The
// Web Locks name below is what excludes them; when the API is unavailable the
// degraded mode is reported exactly once per worker lifetime (not per pass, or
// a 60s poller would flood the error log).
let warnedNoCrossTabLock = false;

/** Lock name of one account's sync pass (cross-tab exclusion). */
export const PRO_SYNC_LOCK_NAME_PREFIX = "drplay-prosync:";

// Structural typing of the slice of the Web Locks API this module uses. MDN:
// navigator.locks.request(name, {ifAvailable:true}, cb) invokes cb with `null`
// when the lock is held elsewhere instead of queueing behind it; the API is
// available in workers and may reject (SecurityError / NotSupportedError).
interface ExclusiveLockManager {
  request: (
    name: string,
    options: { mode: "exclusive"; ifAvailable: true },
    callback: (lock: unknown) => Promise<void>,
  ) => Promise<unknown>;
}

function getCrossTabLockManager(): ExclusiveLockManager | null {
  if (typeof navigator === "undefined") return null;
  const locks = (navigator as unknown as { locks?: unknown }).locks;
  if (typeof locks !== "object" || locks === null) return null;
  const request = (locks as { request?: unknown }).request;
  if (typeof request !== "function") return null;
  return locks as ExclusiveLockManager;
}

/**
 * Aborts the pass that is currently running, if any. Returns false when no pass
 * owns a controller — the caller (worker "abort" branch) then owes the main
 * thread an immediate acknowledgement, because no pass will ever post one.
 * Aborting twice is a no-op.
 */
export function abortCurrentSync(): boolean {
  const controller = currentAbortController;
  if (controller === null) return false;
  controller.abort();
  return true;
}

// Schema v10 keys every files row by [userEmail+id]. The owning account now
// travels on each wire frame ({type:"sync", token, userEmail}) and is
// validated per run below — a run never reads a mutable module-level email,
// so a mid-run rotation (sentinel → real once the userinfo lands) can never
// split one pass across two owners.
function isValidSyncOwnerEmail(
  email: string | null | undefined,
): email is string {
  return (
    typeof email === "string" &&
    email.trim().length > 0 &&
    email !== DEFAULT_USER_EMAIL
  );
}

// Entry-point bridge for the "sync" message branch: guards against a sync
// already in progress, records the token, validates the owner email, and runs
// the sync pass (busy flag cleared in a finally so a throwing pass never
// wedges the worker).
//
// Slice 3B: the pass runs inside an AbortController (see abortCurrentSync) and,
// when the runtime has the Web Locks API, inside a per-account exclusive lock so
// two tabs cannot list the same library at the same time. A pass that is
// aborted posts exactly one SYNC_ABORTED in the finally — that is the ack
// stopProSyncWorker waits for before terminating the worker.
export async function runSync(
  token: string,
  userEmail?: string,
): Promise<void> {
  if (isBusy) {
    self.postMessage({ type: "SYNC_BUSY" });
    return;
  }
  if (!token) {
    self.postMessage({ type: "SYNC_NO_TOKEN" });
    return;
  }
  // Defensive owner gate — this path intentionally carries a comment. Schema
  // v10 keys rows by [userEmail+id]; running a pass without a REAL account
  // email would stamp the whole library with the shared "default" sentinel,
  // the exact cross-account-leak shape v10 exists to prevent. The main thread
  // already refuses to FIRE such syncs (proSyncManager reads the same
  // sentinel at send time); this second gate protects against any other
  // producer or a frame missing the field. Rejected BEFORE any fetch or
  // write; the 60s poller retries with the real email once it has landed.
  if (!isValidSyncOwnerEmail(userEmail)) {
    logWorkerError(
      "proSync/owner-gate",
      { phase: "runSync", receivedType: typeof userEmail },
      new Error("sync rejected: no usable owner email on the wire frame"),
      "warn",
    );
    self.postMessage({ type: "SYNC_ERROR" });
    return;
  }

  setCurrentToken(token);
  isBusy = true;
  const controller = new AbortController();
  currentAbortController = controller;
  setCurrentAbortSignal(controller.signal);
  try {
    await runWithCrossTabLock(userEmail, () => startProSync(userEmail));
  } catch (err) {
    // Safety net: startProSync owns the honest terminal signals of its own
    // failures, so anything reaching here is either an abort (silent by
    // contract) or a defect worth exactly one SYNC_ERROR.
    if (!(err instanceof WorkerAbortError)) {
      logWorkerError("proSync/run", { phase: "runSync" }, err, "error");
      self.postMessage({ type: "SYNC_ERROR" });
    }
  } finally {
    if (currentAbortController === controller) currentAbortController = null;
    setCurrentAbortSignal(null);
    isBusy = false;
    if (controller.signal.aborted) {
      self.postMessage({ type: "SYNC_ABORTED" });
    }
  }
}

// Runs ONE pass under the cross-tab lock. Degradations are explicit:
// - no Web Locks API → run anyway (the same-tab isBusy guard is all we have)
//   and warn once;
// - the lock request itself throws → run anyway (a broken lock API must not
//   make syncing permanently impossible) after a warn.
async function runWithCrossTabLock(
  ownerEmail: string,
  run: () => Promise<void>,
): Promise<void> {
  const locks = getCrossTabLockManager();
  if (locks === null) {
    if (!warnedNoCrossTabLock) {
      warnedNoCrossTabLock = true;
      logWorkerError(
        "proSync/locks",
        { kind: "unavailable" },
        new Error(
          "cross-tab lock unavailable (navigator.locks missing): only the same-tab isBusy guard excludes concurrent passes",
        ),
        "warn",
      );
    }
    await run();
    return;
  }

  // Distinguishes "the lock could not be requested" (fallback: run) from "the
  // pass itself threw" (propagate — it already posted its own terminal). Kept
  // on an object because the assignment happens inside the lock callback, which
  // control-flow analysis treats as a separate scope.
  const progress = { passStarted: false };
  try {
    await locks.request(
      PRO_SYNC_LOCK_NAME_PREFIX + ownerEmail,
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (lock === null) {
          // Another tab (or another worker) is already syncing this account.
          // Not an error: this tab simply skips its turn.
          self.postMessage({ type: "SYNC_BUSY" });
          return;
        }
        progress.passStarted = true;
        await run();
      },
    );
  } catch (err) {
    if (progress.passStarted) throw err;
    logWorkerError("proSync/locks", { kind: "request-failed" }, err, "warn");
    await run();
  }
}

// Entry-point bridge for the "token" message branch: records the refreshed
// token and resolves a pending 401 token-refresh wait (no-op when none is
// pending).
export function pushToken(token: string): void {
  setCurrentToken(token);
  resolveTokenRefresh(true);
}

async function startProSync(ownerEmail: string) {
  if (!hasCurrentToken()) return;
  try {
    // Resume BEFORE delta (slice 3B): an interrupted full pass pinned its start
    // token and per-chain cursors. A delta run now would move the Drive changes
    // window past pages that pass still has to read, so the pass finishes
    // first — its tail is what saves the delta cursor.
    const checkpoint = await readCheckpointMeta(ownerEmail);
    if (checkpoint !== null) {
      await performFullSync(ownerEmail);
      return;
    }

    const tokenState = await db.syncState.get(START_PAGE_TOKEN_KEY);

    if (!tokenState || !tokenState.value) {
      await performFullSync(ownerEmail);
    } else {
      await performDeltaSync(tokenState.value as string, ownerEmail);
    }
  } catch (err) {
    // An aborted pass stops silently: the runSync finally is what tells the
    // main thread (SYNC_ABORTED), and no pass that no longer runs may report a
    // failure for the account.
    if (err instanceof WorkerAbortError) return;
    // Safety net for the Dexie read above and any error that escaped the
    // per-function handlers. We still inform the main thread.
    logWorkerError("proSync/start", {}, err, "error");
    self.postMessage({ type: "SYNC_ERROR" });
  }
}
