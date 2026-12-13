/**
 * Account sync ORCHESTRATION: the only place that decides WHEN a cycle runs.
 *
 * The engine (`utils/sync/engine.ts`) is a single imperative cycle â€” read, merge,
 * write â€” with no timers and no React. Everything about cadence lives here, so
 * `useAccountSync.test.ts` can assert "a burst of plays produces exactly one
 * upload" instead of waiting on a real clock.
 *
 * â”€â”€ Four rules this hook exists to enforce â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
 *
 * 1. ONE cycle at a time. Two overlapping cycles would each read the cloud,
 *    merge, and write: the slower one would publish a document that never saw
 *    the other's write. So every trigger goes through one single-flight lock,
 *    and any request arriving while a cycle runs collapses into AT MOST one
 *    queued rerun (not a queue per keystroke).
 *
 * 2. Nothing runs unless the feature is usable. A null token or a switched-off
 *    master switch means no timer, no listener, no request â€” the buttons return
 *    immediately instead of throwing, because a UI that calls them anyway must
 *    not produce an unhandled rejection.
 *
 * 3. Manual mode means manual. `getSyncMode() === "manual"` registers no timer
 *    and no listener at all, not even the unload push: the three buttons are the
 *    only path (the Settings screen owns the wording that promises this).
 *
 * 4. A cycle that could not finish must leave the work marked. The engine only
 *    clears a dirty flag after the Worker accepted a write, and the unload path
 *    refuses documents it could not deliver (see `KEEPALIVE_MAX_BYTES`), so a
 *    closed laptop costs one delayed push, never a silent loss.
 *
 * â”€â”€ Time sources â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
 * Timers are the browser's (`setInterval`/`setTimeout`) and "how long ago" is
 * `Date.now()`. `Date` can move backwards (clock skew), which the throttle below
 * tolerates structurally: it compares an elapsed span and clamps at the window
 * size, so a jump backwards cannot schedule a push into the distant past.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { usePlayerStore } from "../store/playerStore";
import { captureError } from "../utils/errorLog";
import { getCurrentUserEmail } from "../utils/storageKeys";
import { runSyncCycle } from "../utils/sync/engine";
import type { SyncDirection } from "../utils/sync/engine";
import {
  deleteAllDocs,
  isSyncWorkerConfigured,
} from "../utils/sync/syncClient";
import {
  collectSyncableSettings,
  getSyncMode,
  isSyncCategoryEnabled,
  isSyncEnabled,
} from "../utils/sync/syncSettings";
import {
  markDirty,
  readDirtyFlags,
  readSettingsSnapshot,
  readSyncStatus,
  setSyncStatus,
  subscribeSyncStatus,
} from "../utils/sync/syncState";
import type { SyncPart, SyncStatus } from "../utils/sync/syncState";

const LOG_SOURCE = "sync/useAccountSync";

/**
 * How often the settings poll compares the live values with the last snapshot /
 * published set. 2 s is the same budget the skip-segment sync uses for its
 * debounce: long enough that a slider drag is one comparison, short enough that
 * a preference reaches the other device while the user is still in the app.
 */
export const SYNC_SETTINGS_POLL_MS = 2_000;

/**
 * Quiet period after the LAST detected settings change. The poll only sees the
 * STATE of storage, so several toggles inside one window must collapse into one
 * cycle; the reset happens on a genuinely new set of values, not on every poll
 * (see `onSettingsPoll` â€” resetting per poll would keep postponing the push
 * forever, because the snapshot only changes after the engine runs).
 */
export const SYNC_SETTINGS_PUSH_DEBOUNCE_MS = 2_000;

/**
 * Upper bound on history uploads driven by `recent-updated`.
 *
 * `recordPlay` fires that event on every play intent, and a user clicking
 * through a queue can fire a dozen in a minute; each push is a full read + merge
 * + write of the watch document. 30 s is short enough that the other device sees
 * activity, long enough that a listening session is one request per window
 * instead of one per track. The window is TRAILING: an event inside it schedules
 * the push for the END of the window, so the last play is never dropped.
 */
export const SYNC_HISTORY_PUSH_THROTTLE_MS = 30_000;

/** `recordPlay` (utils/history.ts) announces every recorded play with this. */
const RECENT_UPDATED_EVENT = "recent-updated";

/** What the Settings screen needs to render the account-sync panel. */
export interface AccountSyncState {
  /** Last cycle, from `./syncState` (also updated by another window). */
  status: SyncStatus;
  /** A cycle (or the delete) is in flight; the buttons disable on this. */
  isSyncing: boolean;
  /** A Worker origin is configured, i.e. a request would actually be made. */
  isConfigured: boolean;
  configuredCategories: Record<SyncPart, boolean>;
  /** Run a full cycle: pull first, then push (the engine's own order). */
  runNow: () => Promise<void>;
  /** Upload this device's edits without letting the cloud rewrite local state. */
  uploadNow: () => Promise<void>;
  /** Download + merge without publishing anything. */
  downloadNow: () => Promise<void>;
  /** Delete the cloud copies. Local data and bookkeeping are NOT touched. */
  deleteCloud: () => Promise<void>;
}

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

/**
 * Do the collected settings differ from what this device last saw/published?
 *
 * A key present with a different value, a key that disappeared, or a different
 * number of keys are all "changed". Comparing the collected record with the
 * snapshot is exactly the test the engine itself uses to stamp an edit, so the
 * poll and the cycle can never disagree about whether something changed.
 */
function settingsDiffer(
  current: Record<string, unknown>,
  snapshot: Record<string, string>,
): boolean {
  const currentKeys = Object.keys(current);
  if (currentKeys.length !== Object.keys(snapshot).length) return true;
  return currentKeys.some((key) => current[key] !== snapshot[key]);
}

/**
 * Identity of one set of collected values.
 *
 * Used instead of a boolean "a push is pending" so a SECOND, genuinely different
 * change re-arms the debounce while the same unchanged values do not.
 */
function settingsFingerprint(values: Record<string, unknown>): string {
  return Object.keys(values)
    .sort()
    .map((key) => `${key}=${String(values[key])}`)
    .join("\n");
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
 * cycle. A failure is logged (with its classified reason) and the caller's
 * promise still resolves â€” the UI reports the delete result from its own state.
 */
async function performDelete(token: string): Promise<void> {
  try {
    const result = await deleteAllDocs(token);
    if (!result.ok) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `delete-cloud-failed: reason=${result.reason}`,
      });
    }
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `delete-cloud-failed: error=${errorName(err)}`,
    });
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
 * Orchestrate account sync for the signed-in session.
 *
 * @param accessToken Google access token, or `null` when signed out. A token
 * change restarts the whole schedule for the NEW account (the old queue is
 * dropped in the effect cleanup).
 */
export function useAccountSync(accessToken: string | null): AccountSyncState {
  const [status, setStatus] = useState<SyncStatus>(readSyncStatus);
  const [isSyncing, setIsSyncing] = useState(false);
  const [configuredCategories, setConfiguredCategories] =
    useState(readCategories);

  /**
   * Component lifetime, not effect lifetime.
   *
   * A cycle outlives the effect that started it (a token change tears the effect
   * down while the request is still in flight), and its completion must still be
   * allowed to say "not syncing any more". Only an unmount makes both illegal.
   */
  const aliveRef = useRef(true);
  /** Single-flight lock: at most one engine cycle at a time. */
  const runningRef = useRef(false);
  /** At most ONE rerun is remembered (see `mergePending`). */
  const queuedRef = useRef<PendingRun | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  /**
   * The single entry point every trigger funnels through.
   *
   * `execute` never rejects, so a fire-and-forget caller can use `void` on it
   * and the button handlers can simply `await` it.
   */
  const execute = useCallback(async (run: PendingRun): Promise<void> => {
    if (runningRef.current) {
      queuedRef.current = mergePending(queuedRef.current, run);
      return;
    }

    runningRef.current = true;
    if (aliveRef.current) setIsSyncing(true);
    try {
      let next: PendingRun | null = run;
      while (next !== null) {
        const current: PendingRun = next;
        // Cleared BEFORE the await: a request arriving during the run is a
        // rerun, never part of the run that is already reading the cloud.
        queuedRef.current = null;
        if (current.kind === "delete") await performDelete(current.token);
        else await performCycle(current);
        next = queuedRef.current;
      }
    } finally {
      runningRef.current = false;
      if (aliveRef.current) setIsSyncing(false);
    }
  }, []);

  /** Gate + submit one cycle. Resolves when the runner is idle again. */
  const requestCycle = useCallback(
    async (direction: SyncDirection, keepalive = false): Promise<void> => {
      if (accessToken === null) return;
      if (!isSyncEnabled()) return;
      await execute({
        kind: "cycle",
        token: accessToken,
        direction,
        keepalive,
      });
    },
    [accessToken, execute],
  );

  const runNow = useCallback(async (): Promise<void> => {
    await requestCycle("both");
  }, [requestCycle]);

  const uploadNow = useCallback(async (): Promise<void> => {
    await requestCycle("push");
  }, [requestCycle]);

  const downloadNow = useCallback(async (): Promise<void> => {
    await requestCycle("pull");
  }, [requestCycle]);

  const deleteCloud = useCallback(async (): Promise<void> => {
    // Same two guards as the cycles: pressing the button while signed out or
    // with the feature off must resolve, not throw and not call the Worker.
    if (accessToken === null) return;
    if (!isSyncEnabled()) return;
    await execute({ kind: "delete", token: accessToken });
  }, [accessToken, execute]);

  useEffect(() => {
    // Rule 2: no token or switched off â‡’ nothing is bound at all.
    if (accessToken === null) return;
    if (!isSyncEnabled()) return;

    // Mirrors a write from THIS window (the engine's own status) and from
    // another one (the DOM `storage` event inside `subscribeSyncStatus`).
    const disposeStatus = subscribeSyncStatus(() => {
      if (!aliveRef.current) return;
      setStatus(readSyncStatus());
      // The cycle re-read the switches; this keeps the exposed snapshot truthful
      // without a second polling loop of its own.
      setConfiguredCategories(readCategories());
    });

    // Rule 3: manual mode binds NOTHING else â€” no poll, no history listener, no
    // unload push. Only the three exposed buttons (which go through `execute`).
    if (getSyncMode() !== "auto") {
      return disposeStatus;
    }

    // A cancelled effect must not start work after teardown: the timers below
    // check this because a callback that has already fired cannot be cleared.
    let cancelled = false;
    const isCancelled = () => cancelled;

    /**
     * "This schedule may still do something."
     *
     * Two ways to stop: unmounted (cancelled) and the master switch turned OFF
     * while the app runs. The second one matters because the Settings screen can
     * flip it mid-session and NOTHING may restart this effect â€” without this
     * check the poll would keep writing dirty flags for a feature the user just
     * disabled.
     */
    const isLive = () => !isCancelled() && isSyncEnabled();

    // 1) Mount / new token: one full cycle. The engine pulls before it pushes,
    // so the other device's edits land before this device publishes anything.
    void requestCycle("both");

    // 2) Settings: poll the live values, debounce the push.
    let settingsTimer: ReturnType<typeof setTimeout> | null = null;
    /** Fingerprint of the values that already armed the debounce. */
    let armedFingerprint: string | null = null;

    const onSettingsPoll = () => {
      if (!isLive()) return;
      const current = collectSyncableSettings();
      const snapshot = readSettingsSnapshot();
      if (!settingsDiffer(current, snapshot)) {
        // Converged: the engine published (or the user undid the edit), so the
        // next REAL change must be able to arm the debounce again.
        armedFingerprint = null;
        return;
      }
      // Remember the edit immediately: even if the debounce below never gets to
      // run, the flag keeps the change for the next cycle.
      markDirty("settings");

      const fingerprint = settingsFingerprint(current);
      if (fingerprint === armedFingerprint) {
        // Same values as the burst that is already scheduled. Resetting the
        // timer here would postpone the push forever: the snapshot only changes
        // AFTER the engine runs, so every poll would look like "a new change".
        return;
      }
      armedFingerprint = fingerprint;
      if (settingsTimer !== null) clearTimeout(settingsTimer);
      settingsTimer = setTimeout(() => {
        settingsTimer = null;
        if (!isLive()) return;
        void requestCycle("both");
      }, SYNC_SETTINGS_PUSH_DEBOUNCE_MS);
    };

    const settingsInterval = window.setInterval(
      onSettingsPoll,
      SYNC_SETTINGS_POLL_MS,
    );

    // 3) History: trailing throttle over `recent-updated`.
    let historyTimer: ReturnType<typeof setTimeout> | null = null;
    /**
     * When the last history-driven push was submitted. The mount cycle counts as
     * one (it just uploaded the same document), so the first play of a session
     * is queued for the end of the window instead of pushing immediately.
     */
    let lastHistoryPushAt = Date.now();

    const pushHistory = () => {
      lastHistoryPushAt = Date.now();
      void requestCycle("both");
    };

    /** Skip the rest of the window: the player told us the moment matters. */
    const flushHistoryNow = () => {
      if (historyTimer !== null) {
        clearTimeout(historyTimer);
        historyTimer = null;
      }
      pushHistory();
    };

    const onRecentUpdated = () => {
      if (!isLive()) return;
      markDirty("history");
      // Clamped: `Date.now()` can move BACKWARDS (clock skew / NTP), and a
      // negative elapsed would otherwise schedule the push hours into the future.
      const elapsed = Math.max(
        0,
        Math.min(Date.now() - lastHistoryPushAt, SYNC_HISTORY_PUSH_THROTTLE_MS),
      );
      if (elapsed >= SYNC_HISTORY_PUSH_THROTTLE_MS) {
        flushHistoryNow();
        return;
      }
      // Inside the window: ONE trailing push at its end. Not a reset per event â€”
      // that is how a throttle starves under a steady stream of plays.
      if (historyTimer !== null) return;
      historyTimer = setTimeout(() => {
        historyTimer = null;
        if (!isLive()) return;
        pushHistory();
      }, SYNC_HISTORY_PUSH_THROTTLE_MS - elapsed);
    };

    // 4) Immediate history flush on meaningful player transitions.
    const disposePlayer = usePlayerStore.subscribe((state, prevState) => {
      if (!isLive()) return;
      const paused = prevState.isPlaying && !state.isPlaying;
      const trackChanged =
        state.currentTrack?.id !== prevState.currentTrack?.id;
      if (!paused && !trackChanged) return;
      // The player changes state constantly; only real pending history work is
      // worth a request.
      if (!readDirtyFlags().history) return;
      flushHistoryNow();
    });

    // 5) Coming back online is the one moment a failed cycle is worth retrying
    // without waiting for another edit.
    //
    // `navigator.onLine` is deliberately NOT consulted: MDN calls it
    // "inherently unreliable" (a LAN with no internet, a VPN or a firewall can
    // report `true`) and the event only fires when the BROWSER thinks
    // connectivity changed â€”
    // https://developer.mozilla.org/en-US/docs/Web/API/Navigator/onLine
    // The event is a hint to retry; the request itself stays the only real
    // signal (an unreachable Worker surfaces as `offline`).
    const onOnline = () => {
      if (!isLive()) return;
      const dirty = readDirtyFlags();
      const wasOffline = readSyncStatus().result === "offline";
      if (
        !wasOffline &&
        !dirty.settings &&
        !dirty.history &&
        !dirty.collections
      ) {
        return;
      }
      void requestCycle("both");
    };

    // 6) Closing the app: one keepalive cycle.
    //
    // Both events are registered because neither is a guarantee: MDN's
    // `pagehide` notes the event "is not reliably fired by browsers, especially
    // on mobile" and calls it "the best option" among the unload events, while
    // `beforeunload` is documented as unreliable too and is only recommended
    // "when users have unsaved changes"
    // (https://developer.mozilla.org/en-US/docs/Web/API/Window/pagehide_event,
    // https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeunload_event).
    // A desktop WebView2 window close can report either, so listening to both is
    // the belt-and-braces the platform allows; `runSyncCycle` is guarded, so a
    // second event only costs a queued rerun, never a throw that would block the
    // unload.
    const onLeaving = () => {
      if (!isLive()) return;
      // `keepalive` lets the request outlive the page; the engine refuses a
      // document the 64 KiB quota would reject and leaves it dirty instead.
      void requestCycle("both", true);
    };

    window.addEventListener(RECENT_UPDATED_EVENT, onRecentUpdated);
    window.addEventListener("online", onOnline);
    window.addEventListener("pagehide", onLeaving);
    window.addEventListener("beforeunload", onLeaving);

    return () => {
      cancelled = true;
      window.clearInterval(settingsInterval);
      if (settingsTimer !== null) clearTimeout(settingsTimer);
      if (historyTimer !== null) clearTimeout(historyTimer);
      window.removeEventListener(RECENT_UPDATED_EVENT, onRecentUpdated);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pagehide", onLeaving);
      window.removeEventListener("beforeunload", onLeaving);
      disposePlayer();
      disposeStatus();
      // A rerun queued by the OLD session must never execute with the next
      // account's token (logout/account switch).
      queuedRef.current = null;
    };
  }, [accessToken, execute, requestCycle]);

  return {
    status,
    isSyncing,
    // Read at render: the Worker origin is a deploy-time constant, so there is
    // no state to keep in sync with it.
    isConfigured: isSyncWorkerConfigured(),
    configuredCategories,
    runNow,
    uploadNow,
    downloadNow,
    deleteCloud,
  };
}
