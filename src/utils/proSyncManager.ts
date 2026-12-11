import { captureError } from "./errorLog";
import { DEFAULT_USER_EMAIL, getCurrentUserEmail } from "./storageKeys";

// Named constants for the worker->main protocol (message types) and the
// main->UI protocol (CustomEvent names). Worker messages were previously
// matched by raw string literals; the worker file still posts the same
// strings, so the runtime protocol is unchanged.
export const SYNC_EVENT_NAMES = {
  progress: "pro-sync-progress",
  complete: "pro-sync-complete",
  busy: "pro-sync-busy",
  noToken: "pro-sync-no-token",
  error: "pro-sync-error",
} as const;

const WORKER_MSG_TYPES = {
  tokenExpired: "TOKEN_EXPIRED",
  progress: "SYNC_PROGRESS",
  complete: "SYNC_COMPLETE",
  busy: "SYNC_BUSY",
  noToken: "SYNC_NO_TOKEN",
  error: "SYNC_ERROR",
  // Main->worker REPLY to TOKEN_EXPIRED meaning "the refresh cannot be done"
  // (handler missing / returned null / threw). Mirrors the worker-side
  // REFRESH_FAILED_TYPE literal in src/workers/tokenRefresh.ts so the runtime
  // protocol stays identical on both ends.
  refreshFailed: "refresh_failed",
  // Worker ACK that the running pass stopped (slice 3B). stopProSyncWorker
  // waits for it before terminating, so the main thread knows the in-flight
  // Drive request and its Dexie writes are over.
  aborted: "SYNC_ABORTED",
} as const;

// Main->worker request types (the worker's isWorkerRequestMessage matches
// these literals): "sync" triggers a delta/full sync pass, "token" pushes a
// refreshed token into the running worker, "abort" asks the running pass to
// stop (carries no token — logout must be able to cancel first).
const WORKER_REQUEST_TYPES = {
  sync: "sync",
  token: "token",
  abort: "abort",
} as const;

// Value union of the wire-level strings the worker can post (the switch
// matches against these values, so the union is derived from the values).
export type WorkerMsgType =
  (typeof WORKER_MSG_TYPES)[keyof typeof WORKER_MSG_TYPES];
// Union of the CustomEvent names dispatched to the UI layer.
type SyncEventName = (typeof SYNC_EVENT_NAMES)[keyof typeof SYNC_EVENT_NAMES];

// How long stopProSyncWorker waits for the worker's SYNC_ABORTED ack before
// terminating anyway. Bounded on purpose: logout must never hang on a worker
// that is wedged in a synchronous step (a Dexie transaction commit).
const ABORT_ACK_TIMEOUT_MS = 1000;

let globalWorker: Worker | null = null;
let onTokenRefreshRequest: (() => Promise<string | null>) | null = null;
// Most recent token handed to the worker (login or refresh). The periodic
// poller (useProSyncPoller) re-triggers syncs with this token via
// triggerProSync, so a re-sync never needs the caller to pass the token again.
let lastToken: string | null = null;

// Timing hazard: USER_EMAIL_KEY only lands in localStorage AFTER the
// best-effort userinfo fetch resolves (useAuth fires it right after login),
// while the first sync is fired straight from the isLoggedIn effect — reading
// the key at that instant yields the shared "default" sentinel. Syncing with
// it would stamp every row with "default" (the exact cross-account-leak shape
// schema v10's [userEmail+id] key exists to prevent), so the main thread must
// NOT fire a sync run until a real email exists.
//
// Trade-off (accepted): while the profile has not landed yet, syncs are
// skipped entirely and retried by the 60s poller (useProSyncPoller) — the
// first successful sync may be delayed by up to one poll tick. The worker's
// owner gate is the second, authoritative line of defense for any frame that
// slips through another producer.
function resolveWireUserEmail(): string | null {
  const email = getCurrentUserEmail();
  if (!email || email === DEFAULT_USER_EMAIL) return null;
  return email;
}

export function setTokenRefreshHandler(
  handler: (() => Promise<string | null>) | null,
) {
  onTokenRefreshRequest = handler;
}

export function updateWorkerToken(token: string) {
  lastToken = token;
  if (globalWorker) {
    // The token push itself is unconditional — it releases a pending 401
    // wait. The email rides along only when a REAL one is known, so a
    // sentinel can never overwrite an email already delivered to the worker.
    const userEmail = resolveWireUserEmail();
    globalWorker.postMessage(
      userEmail
        ? { type: WORKER_REQUEST_TYPES.token, token, userEmail }
        : { type: WORKER_REQUEST_TYPES.token, token },
    );
  }
}

// Re-triggers a delta sync with the last known token. No-op (never throws)
// while the worker has not been started, no token is known yet, or the
// account email has not landed (sentinel guard — see resolveWireUserEmail);
// the poller only runs while logged in, so all three cases are transient. The
// worker's own isBusy guard turns an overlapping sync into a harmless
// SYNC_BUSY. Every skip logs a distinct warn so a stalled auto-update chain
// is diagnosable from the error log alone — the no-op behavior itself is
// unchanged (the 60s poller retries on its next tick).
export function triggerProSync(): void {
  if (!globalWorker || !lastToken) {
    void captureError({
      level: "warn",
      source: "proSyncManager",
      message: !lastToken
        ? "pro-sync skipped: no token yet"
        : "pro-sync skipped: worker not started",
    });
    return;
  }
  const userEmail = resolveWireUserEmail();
  if (!userEmail) {
    void captureError({
      level: "warn",
      source: "proSyncManager",
      message: "pro-sync skipped: owner email not resolved yet",
    });
    return;
  }
  globalWorker.postMessage({
    type: WORKER_REQUEST_TYPES.sync,
    token: lastToken,
    userEmail,
  });
}

// Injectable deps so the handler is unit-testable without a real Worker or
// window (vitest node environment).
export interface ProSyncHandlerDeps {
  onTokenRefreshRequest: (() => Promise<string | null>) | null;
  updateToken: (token: string) => void;
  dispatch: (name: SyncEventName) => void;
  logError: (msg: string) => void;
  // Replies {type:"refresh_failed"} to the worker so a pending 401 wait
  // resolves immediately instead of stalling for the worker-side timeout.
  notifyRefreshFailed: () => void;
}

// Routes every worker->main message. Previously SYNC_BUSY / SYNC_NO_TOKEN /
// SYNC_ERROR fell through silently (no log, no UI event); they now surface
// via logError + a CustomEvent so failures are never swallowed.
export async function handleWorkerMessage(
  msg: { type?: WorkerMsgType },
  deps: ProSyncHandlerDeps,
): Promise<void> {
  switch (msg.type) {
    case WORKER_MSG_TYPES.tokenExpired: {
      // Every path that cannot produce a refreshed token must answer the
      // worker with {type:"refresh_failed"} so it stops waiting right away.
      // Silence here used to stall the worker until its internal 15s timeout.
      if (!deps.onTokenRefreshRequest) {
        deps.notifyRefreshFailed();
        break;
      }
      try {
        const newToken = await deps.onTokenRefreshRequest();
        if (newToken) {
          deps.updateToken(newToken);
        } else {
          deps.notifyRefreshFailed();
        }
      } catch (err) {
        deps.logError(
          `pro-sync: token refresh failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        deps.notifyRefreshFailed();
      }
      break;
    }
    case WORKER_MSG_TYPES.progress:
      deps.dispatch(SYNC_EVENT_NAMES.progress);
      break;
    case WORKER_MSG_TYPES.complete:
      deps.dispatch(SYNC_EVENT_NAMES.complete);
      break;
    case WORKER_MSG_TYPES.busy:
      // Not an error: the worker is still running the previous sync.
      deps.dispatch(SYNC_EVENT_NAMES.busy);
      break;
    case WORKER_MSG_TYPES.noToken:
      deps.logError("pro-sync: no token provided to worker");
      deps.dispatch(SYNC_EVENT_NAMES.noToken);
      break;
    case WORKER_MSG_TYPES.error:
      deps.logError("pro-sync: worker sync failed");
      deps.dispatch(SYNC_EVENT_NAMES.error);
      break;
    case WORKER_MSG_TYPES.aborted:
      // Silent ack of a cancellation request (logout / worker restart). It is
      // not a failure and backs no UI state: the only consumer is
      // stopProSyncWorker's handshake, which listens for it on the worker.
      break;
    default:
      // Unknown message types are ignored safely (forward compatibility).
      break;
  }
}

export function startProSyncWorker(token: string) {
  lastToken = token;
  if (!globalWorker) {
    globalWorker = new Worker(
      new URL("../workers/proSync.worker.ts", import.meta.url),
      {
        type: "module",
      },
    );

    const deps: ProSyncHandlerDeps = {
      onTokenRefreshRequest,
      updateToken: updateWorkerToken,
      dispatch: (name) => window.dispatchEvent(new CustomEvent(name)),
      logError: (msg) => {
        // captureError never throws; failure to persist is warned internally.
        void captureError({
          source: "proSyncManager",
          message: msg,
          level: "error",
        });
      },
      notifyRefreshFailed: () => {
        globalWorker?.postMessage({
          type: WORKER_MSG_TYPES.refreshFailed,
        });
      },
    };

    globalWorker.onmessage = (e) => {
      // Non-object payloads (e.g. a bare string) are ignored — same runtime
      // behavior as before (msg.type would be undefined → default case).
      if (typeof e.data === "object" && e.data !== null) {
        void handleWorkerMessage(e.data as { type?: WorkerMsgType }, deps);
      }
    };
    globalWorker.onerror = (e) => {
      void captureError({
        level: "error",
        source: "proSyncManager",
        message: `worker-error: ${e.message}`,
      });
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.error));
    };
    globalWorker.onmessageerror = () => {
      void captureError({
        level: "error",
        source: "proSyncManager",
        message: "worker-messageerror: malformed message from worker",
      });
    };
  }

  // Sentinel guard BEFORE the initial sync (see resolveWireUserEmail for the
  // hazard): the worker is still created and wired so token-refresh replies
  // keep working, but no sync run starts until a real email exists — the
  // poller retries once the profile has landed.
  const userEmail = resolveWireUserEmail();
  if (!userEmail) return;

  globalWorker.postMessage({
    type: WORKER_REQUEST_TYPES.sync,
    token,
    userEmail,
  });
}

/**
 * Stops the sync worker asynchronously (slice 3B). Terminating a worker with a
 * Drive request in flight left that fetch and its Dexie writes racing the
 * logout wipe, so the stop is now a bounded handshake:
 *
 * 1. tell the running pass to abort (it aborts its fetch, commits no new page
 *    and posts no terminal signal);
 * 2. wait for its SYNC_ABORTED ack, at most ABORT_ACK_TIMEOUT_MS;
 * 3. terminate — whether or not the ack arrived.
 *
 * Never rejects: a dead/unresponsive worker must not be able to block logout,
 * and a second call resolves immediately (the worker handle is dropped up
 * front).
 */
export function stopProSyncWorker(): Promise<void> {
  const worker = globalWorker;
  if (!worker) return Promise.resolve();
  // Dropped first so a concurrent stop/start cannot address the dying worker.
  globalWorker = null;

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        worker.terminate();
      } catch (err) {
        // A terminate() that throws must not reject the promise: the worker is
        // gone either way and logout continues.
        void captureError({
          level: "warn",
          source: "proSyncManager",
          message: `pro-sync: worker terminate failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      resolve();
    };

    const timer = setTimeout(finish, ABORT_ACK_TIMEOUT_MS);

    // Chain the existing router so messages that arrive during the wait (e.g.
    // a final SYNC_PROGRESS) are still handled exactly as before.
    const previousOnMessage = worker.onmessage;
    worker.onmessage = (e) => {
      if (isAbortedAck(e.data)) {
        finish();
        return;
      }
      previousOnMessage?.call(worker, e);
    };

    try {
      worker.postMessage({ type: WORKER_REQUEST_TYPES.abort });
    } catch (err) {
      // The worker was already gone (terminated elsewhere / never started
      // properly): nothing can acknowledge, so stop now instead of waiting the
      // full window.
      void captureError({
        level: "warn",
        source: "proSyncManager",
        message: `pro-sync: abort delivery failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      finish();
    }
  });
}

/** True for the worker's SYNC_ABORTED acknowledgement. */
function isAbortedAck(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { type?: unknown }).type === WORKER_MSG_TYPES.aborted
  );
}
