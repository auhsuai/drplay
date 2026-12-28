import { useEffect } from "react";
import { useAuthStore } from "../store/authStore";
import { DEFAULT_USER_EMAIL } from "../utils/storageKeys";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import {
  STP_UPDATES_SCOPE,
  getStpSyncState,
} from "../utils/sieutamphimIndex";
import {
  STP_UPDATE_POLL_MS,
  STP_UPDATE_STALE_MS,
  isStpUpdatesStale,
  runSieutamphimIncrementalUpdate,
} from "../utils/sieutamphimUpdates";

export { STP_UPDATE_POLL_MS } from "../utils/sieutamphimUpdates";
export const STP_UPDATE_INITIAL_DELAY_MS = 5_000;
export const STP_UPDATE_FOCUS_DEBOUNCE_MS = 2_000;

/**
 * App-level background scheduler for SieuTamPhim incremental updates. While
 * the shared gate is on and a real account is active it:
 * - runs once shortly after mount (catch up on changes while the app was closed),
 * - runs every STP_UPDATE_POLL_MS (sitemap is heavier than WP REST),
 * - runs a debounced check on focus/visibility only when the updates cache is
 *   stale (avoids hammering the site on every alt-tab).
 * The orchestrator dedupes in-flight runs; cleanup clears all timers/listeners
 * when the gate turns off, the account disappears, or the app unmounts.
 */
export function useSieutamphimUpdates(): void {
  const gateEnabled = useHhpandaGateEnabled();
  const accountId = useAuthStore((state) => state.activeAccountId);
  const trimmedAccountId =
    typeof accountId === "string" ? accountId.trim() : "";
  const active =
    gateEnabled &&
    trimmedAccountId !== "" &&
    trimmedAccountId !== DEFAULT_USER_EMAIL;

  useEffect(() => {
    if (!active) return;
    const owner = trimmedAccountId;
    let disposed = false;

    const run = () => {
      if (disposed) return;
      void runSieutamphimIncrementalUpdate(owner).catch(() => {
        // Orchestrator logs and resolves; this only guards unexpected throws.
      });
    };

    const initialTimer = window.setTimeout(run, STP_UPDATE_INITIAL_DELAY_MS);
    const interval = window.setInterval(run, STP_UPDATE_POLL_MS);

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const triggerIfStale = () => {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (disposed) return;
        void getStpSyncState(owner, STP_UPDATES_SCOPE)
          .then((sync) => {
            if (disposed) return;
            if (isStpUpdatesStale(sync, Date.now(), STP_UPDATE_STALE_MS)) {
              run();
            }
          })
          .catch(() => {
            // getStpSyncState already logged the Dexie failure.
          });
      }, STP_UPDATE_FOCUS_DEBOUNCE_MS);
    };

    const onFocus = () => {
      triggerIfStale();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") triggerIfStale();
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      disposed = true;
      clearTimeout(initialTimer);
      clearInterval(interval);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (debounceTimer !== null) clearTimeout(debounceTimer);
    };
  }, [active, trimmedAccountId]);
}
