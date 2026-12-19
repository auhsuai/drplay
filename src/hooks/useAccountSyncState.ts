/**
 * The READ half of account sync: what the Settings screen renders and clicks.
 *
 * ## Why this is not the scheduler
 *
 * `useAccountSync` binds timers, listeners and the unload keepalive for the
 * signed-in session; it must exist exactly ONCE per app (`App.tsx`). The panel
 * needs the opposite: a snapshot (`status`, `isSyncing`, the configured
 * categories) and three buttons. Letting the panel mount the scheduler is how
 * the app ended up with two settings polls, two `recent-updated` listeners and
 * two independent single-flight locks — opening Settings ran an extra cycle and
 * two cycles could overlap.
 *
 * So this hook binds NO schedule of its own: no `setInterval`, no
 * `setTimeout`, no `recent-updated` / `pagehide` listener. Every action goes to
 * `utils/sync/syncRunner`, which owns the ONE queue and the ONE in-flight flag
 * for the process. Two things are therefore true at once, and both are asserted
 * in `useAccountSyncState.test.ts`:
 * - rendering this hook alone runs nothing and leaves `vi.getTimerCount()` at 0;
 * - rendering it next to the scheduler still produces exactly one cycle per
 *   trigger, because there is only one runner to reach.
 *
 * ## Where the token comes from
 *
 * `useAuthStore` is the SSOT for the session (the same read `SyncSection` used
 * before), so the reader never takes a token prop that could disagree with the
 * scheduler's.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useAuthStore } from "../store/authStore";
import { useActiveAccountId } from "../utils/activeAccount";
import { isTelegramAccountId } from "../utils/accountIds";
import { isSyncWorkerConfigured } from "../utils/sync/syncClient";
import {
  isSyncCategoryEnabled,
  subscribeSyncEnabled,
} from "../utils/sync/syncSettings";
import {
  deleteCloudDocuments,
  isSyncingNow,
  runCycle,
  subscribeIsSyncing,
} from "../utils/sync/syncRunner";
import { readSyncStatus, subscribeSyncStatus } from "../utils/sync/syncState";
import type { SyncPart, SyncStatus } from "../utils/sync/syncState";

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
  /**
   * Delete the cloud copies. Local data and bookkeeping are NOT touched.
   *
   * Resolves `true` only when the Worker confirmed the delete: the Settings row
   * turns the master switch off (and says so) on `true`, and reports a failure on
   * `false`. Never throws — a UI that calls it must not produce an unhandled
   * rejection.
   */
  deleteCloud: () => Promise<boolean>;
}

function readCategories(): Record<SyncPart, boolean> {
  return {
    settings: isSyncCategoryEnabled("settings"),
    history: isSyncCategoryEnabled("history"),
    collections: isSyncCategoryEnabled("collections"),
  };
}

/**
 * `useSyncExternalStore` adapter for the runner's in-flight flag.
 *
 * The runner is a genuine external store (a module singleton every component
 * observes), so the store hook — not a `useState` + `useEffect` pair — is the
 * correct reader: it subscribes and takes the CURRENT value in the same commit,
 * with no stale frame in which a cycle the app shell started looks idle. Module
 * level, so the function identity is stable across renders.
 */
function subscribeSyncingStore(onStoreChange: () => void): () => void {
  return subscribeIsSyncing(() => {
    onStoreChange();
  });
}

/**
 * Read the shared sync state and expose the manual actions.
 *
 * Mount this anywhere a panel needs the state; it is a pure reader, so any
 * number of instances is safe (they all observe the same runner).
 */
export function useAccountSyncState(): AccountSyncState {
  const accessToken = useAuthStore((state) => state.accessToken);
  const activeAccountId = useActiveAccountId();
  // Manual R2 actions follow the same Telegram-active gate as the scheduler.
  const syncToken = isTelegramAccountId(activeAccountId) ? null : accessToken;

  const [status, setStatus] = useState<SyncStatus>(readSyncStatus);
  /**
   * Seeded AND kept current by the runner itself: the app shell may already be
   * mid-cycle when the user opens Settings, and a `false` here would enable the
   * buttons for that moment.
   */
  const isSyncing = useSyncExternalStore(subscribeSyncingStore, isSyncingNow);
  const [configuredCategories, setConfiguredCategories] =
    useState(readCategories);

  useEffect(() => {
    const refresh = (): void => {
      // The cycle re-read the switches; this keeps the exposed snapshot truthful
      // without a polling loop of its own.
      setStatus(readSyncStatus());
      setConfiguredCategories(readCategories());
    };
    // Mirrors a cycle's own status write (this window and another one: the DOM
    // `storage` event is bound inside `subscribeSyncStatus`), and the master
    // switch, whose flip is the one moment the categories become readable again.
    const disposeStatus = subscribeSyncStatus(refresh);
    const disposeEnabled = subscribeSyncEnabled(refresh);
    return () => {
      disposeStatus();
      disposeEnabled();
    };
  }, []);

  const runNow = useCallback(async (): Promise<void> => {
    await runCycle("both", syncToken);
  }, [syncToken]);

  const uploadNow = useCallback(async (): Promise<void> => {
    await runCycle("push", syncToken);
  }, [syncToken]);

  const downloadNow = useCallback(async (): Promise<void> => {
    await runCycle("pull", syncToken);
  }, [syncToken]);

  const deleteCloud = useCallback(
    async (): Promise<boolean> => deleteCloudDocuments(syncToken),
    [syncToken],
  );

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
