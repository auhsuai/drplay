import { useEffect } from "react";
import { useAuthStore } from "../store/authStore";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import {
  HHPANDA_UPDATES_SCOPE,
  getHhpandaSyncState,
} from "../utils/hhpandaIndex";
import {
  HHPANDA_UPDATE_POLL_MS,
  HHPANDA_UPDATE_STALE_MS,
  isHhpandaUpdatesStale,
  runHhpandaIncrementalUpdate,
} from "../utils/hhpandaUpdates";

export { HHPANDA_UPDATE_POLL_MS } from "../utils/hhpandaUpdates";
export const HHPANDA_UPDATE_INITIAL_DELAY_MS = 3_000;
export const HHPANDA_UPDATE_FOCUS_DEBOUNCE_MS = 2_000;

/**
 * App-level background scheduler for HHPanda incremental updates. While the
 * gate is on and an account is active it:
 * - runs once shortly after mount (catch up on changes while the app was closed),
 * - runs every HHPANDA_UPDATE_POLL_MS,
 * - runs a debounced check on focus/visibility only when the updates cache is
 *   stale (avoids hammering the site on every alt-tab).
 * The orchestrator dedupes in-flight runs; cleanup clears all timers/listeners
 * when the gate turns off, the account disappears, or the app unmounts.
 */
export function useHhpandaUpdates(): void {
  const gateEnabled = useHhpandaGateEnabled();
  const accountId = useAuthStore((state) => state.activeAccountId);
  const trimmedAccountId =
    typeof accountId === "string" ? accountId.trim() : "";
  const active = gateEnabled && trimmedAccountId !== "";

  useEffect(() => {
    if (!active) return;
    const owner = trimmedAccountId;
    let disposed = false;

    const run = () => {
      if (disposed) return;
      void runHhpandaIncrementalUpdate(owner).catch(() => {
        // Orchestrator logs and resolves; this only guards unexpected throws.
      });
    };

    const initialTimer = window.setTimeout(
      run,
      HHPANDA_UPDATE_INITIAL_DELAY_MS,
    );
    const interval = window.setInterval(run, HHPANDA_UPDATE_POLL_MS);

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const triggerIfStale = () => {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (disposed) return;
        void getHhpandaSyncState(owner, HHPANDA_UPDATES_SCOPE)
          .then((sync) => {
            if (disposed) return;
            if (
              isHhpandaUpdatesStale(sync, Date.now(), HHPANDA_UPDATE_STALE_MS)
            ) {
              run();
            }
          })
          .catch(() => {
            // getHhpandaSyncState already logged the Dexie failure.
          });
      }, HHPANDA_UPDATE_FOCUS_DEBOUNCE_MS);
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
