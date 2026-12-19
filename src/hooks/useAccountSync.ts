/**
 * Account sync ORCHESTRATION: the only place that decides WHEN a cycle runs.
 *
 * The engine (`utils/sync/engine.ts`) is a single imperative cycle — read, merge,
 * write — with no timers and no React. Everything about cadence lives here, so
 * `useAccountSync.test.ts` can assert "a burst of plays produces exactly one
 * upload" instead of waiting on a real clock.
 *
 * ── This hook SCHEDULES, it does not RUN ─────────────────────────────────────
 * What a cycle IS (the engine call, the status write, the delete) and the
 * single-flight lock that keeps two of them from overlapping live in
 * `utils/sync/syncRunner.ts`, a MODULE SINGLETON. This file only binds the
 * clocks and listeners and hands every trigger to `runCycle`/`deleteCloud` via
 * the runner. The split is not cosmetic: the lock used to be React state inside
 * this hook, so a second caller (the Settings panel) got a second lock — two
 * settings polls, two `recent-updated` listeners and two cycles that could run
 * on top of each other. The UI half of the state now lives in
 * `hooks/useAccountSyncState.ts`, which binds no schedule at all.
 *
 * ── Four rules this hook exists to enforce ───────────────────────────────────
 *
 * 1. ONE cycle at a time. Two overlapping cycles would each read the cloud,
 *    merge, and write: the slower one would publish a document that never saw
 *    the other's write. Every trigger below goes through the runner's single
 *    lock, which collapses whatever arrives mid-cycle into AT MOST one queued
 *    rerun (not a queue per keystroke).
 *
 * 2. Nothing runs unless the feature is usable. A null token or a switched-off
 *    master switch means no timer, no listener, no request — the runner's entry
 *    points resolve immediately instead of throwing, because a UI that calls
 *    them anyway must not produce an unhandled rejection.
 *
 * 3. Manual mode means manual. `getSyncMode() === "manual"` registers no timer
 *    and no listener at all, not even the unload push: the three buttons are the
 *    only path (the Settings screen owns the wording that promises this). The
 *    mode is REACT state, so a mid-session flip tears this schedule down and
 *    rebuilds it — reading the mode once per effect would leave the timers of
 *    auto mode running until the next launch.
 *
 * 4. A cycle that could not finish must leave the work marked. The engine only
 *    clears a dirty flag after the Worker accepted a write, and the unload path
 *    refuses documents it could not deliver (see `KEEPALIVE_MAX_BYTES`), so a
 *    closed laptop costs one delayed push, never a silent loss.
 *
 * ── Time sources ────────────────────────────────────────────────────────────
 * Timers are the browser's (`setInterval`/`setTimeout`) and "how long ago" is
 * `Date.now()`. `Date` can move backwards (clock skew), which the throttle below
 * tolerates structurally: it compares an elapsed span and clamps at the window
 * size, so a jump backwards cannot schedule a push into the distant past.
 */

import { useEffect, useState } from "react";
import { usePlayerStore } from "../store/playerStore";
import { useActiveAccountId } from "../utils/activeAccount";
import { isTelegramAccountId } from "../utils/accountIds";
import { runCycle } from "../utils/sync/syncRunner";
import type { SyncDirection } from "../utils/sync/engine";
import {
  collectSyncableSettings,
  getSyncMode,
  isSyncEnabled,
  subscribeSyncEnabled,
  subscribeSyncMode,
} from "../utils/sync/syncSettings";
import {
  markDirty,
  readDirtyFlags,
  readSettingsSnapshot,
  readSyncStatus,
} from "../utils/sync/syncState";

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
 * (see `onSettingsPoll` — resetting per poll would keep postponing the push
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

/**
 * Bind the account-sync schedule for the signed-in session.
 *
 * Call this ONCE, from the app shell (`App.tsx`). It returns nothing on purpose:
 * anything that only wants to READ the sync state (and press its buttons) uses
 * `useAccountSyncState`, so a second mount of this hook can never exist by
 * accident.
 *
 * @param accessToken Google access token, or `null` when signed out. A token
 * change restarts the whole schedule for the NEW account.
 */
export function useAccountSync(accessToken: string | null): void {
  /**
   * The master switch, as a REACT value.
   *
   * Storage stays the source of truth, but the schedule below cannot be keyed on
   * a value it only reads once: the Settings row flips the switch mid-session,
   * and "off" must stop the timers while "on" must start them. This state is the
   * dependency that tears down and re-binds the schedule, so enabling sync now
   * runs the same first cycle a relaunch would have run.
   */
  const activeAccountId = useActiveAccountId();
  const telegramActive = isTelegramAccountId(activeAccountId);
  const [enabled, setEnabled] = useState(isSyncEnabled);

  /**
   * The mode ("auto" vs "manual"), as a REACT value, for the same reason.
   *
   * `setSyncMode` announces the write in THIS window (`subscribeSyncMode` also
   * listens to the DOM `storage` event for another window's change), so picking
   * "manual" in Settings unbinds the poll/history/unload listeners immediately
   * instead of at the next launch, and picking "auto" again rebuilds them.
   */
  const [mode, setMode] = useState(getSyncMode);

  /**
   * Follow the master switch: this window's setter, and another window's write.
   * See `subscribeSyncEnabled` for both directions and the `clear()` case.
   */
  useEffect(() => {
    const readSwitch = () => {
      setEnabled(isSyncEnabled());
    };
    return subscribeSyncEnabled(readSwitch);
  }, []);

  /** Same, for the mode: this window's setter and another window's write. */
  useEffect(() => {
    const readMode = () => {
      setMode(getSyncMode());
    };
    return subscribeSyncMode(readMode);
  }, []);

  useEffect(() => {
    // Rule 2: no token or switched off ⇒ nothing is bound at all. R2 account
    // sync belongs to the Google account; an active Telegram library is gated
    // off so settings/rows of different accounts never share a cloud document.
    if (accessToken === null || telegramActive) return;
    if (!enabled) return;
    // Rule 3: manual mode binds NOTHING — no poll, no history listener, no
    // unload push. Only the three exposed buttons (which go through the runner).
    if (mode !== "auto") return;

    // A cancelled effect must not start work after teardown: the timers below
    // check this because a callback that has already fired cannot be cleared.
    let cancelled = false;
    const isCancelled = () => cancelled;

    /**
     * "This schedule may still do something."
     *
     * Two ways to stop: unmounted/rebound (cancelled) and the master switch
     * turned OFF behind this effect's back. The switch now RESTARTS the effect
     * (`enabled` in the deps), so the normal path is the cleanup below; this live
     * check is the belt-and-braces for a write that skipped the announcement (a
     * hand-edited storage value, a test that writes the key directly), where the
     * timer that already fired must not keep marking a disabled feature dirty.
     */
    const isLive = () => !isCancelled() && isSyncEnabled();

    /**
     * Hand one cycle to the shared runner.
     *
     * The token is captured here, so a request queued by THIS session can never
     * borrow the next session's credentials. `runCycle` is the single-flight
     * lock: two calls in the same tick still mean one cycle plus one rerun.
     */
    const requestCycle = (
      direction: SyncDirection,
      keepalive = false,
    ): void => {
      void runCycle(direction, accessToken, keepalive);
    };

    // 1) Mount / new token / switched ON mid-session / switched back to auto:
    // one full cycle. The engine pulls before it pushes, so the other device's
    // edits land before this device publishes anything.
    requestCycle("both");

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
        requestCycle("both");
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
      requestCycle("both");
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
      // Inside the window: ONE trailing push at its end. Not a reset per event —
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
    // connectivity changed —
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
      requestCycle("both");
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
      requestCycle("both", true);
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
    };
  }, [accessToken, enabled, mode, telegramActive]);
}
