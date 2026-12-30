import { useEffect } from "react";
import { useAuthStore } from "../store/authStore";
import { DEFAULT_USER_EMAIL } from "../utils/storageKeys";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import { listSportsFixtures } from "../utils/sportsIndex";
import {
  nextSportsRefreshDelayMs,
  SPORTS_IDLE_REFRESH_MS,
} from "../utils/sportsFixtures";
import { runSportsRefreshCycle } from "../utils/sportsRefresh";

export const SPORTS_SCHEDULER_INITIAL_DELAY_MS = 3_000;

/**
 * App-level background scheduler for the sports fixtures cache. While the
 * shared gate is on and a real account is active it:
 * - runs one background cycle shortly after mount (cold fetch ~5-15s, never
 *   blocks the UI; cached Dexie rows render immediately),
 * - then re-schedules itself: 60s while a match is live/halftime or inside the
 *   kickoff [-60m, +150m] window, otherwise 10 minutes (waking earlier when a
 *   cached upcoming match enters its T-60m window).
 * Cleanup clears the pending timer when the gate turns off, the account
 * disappears, or the app unmounts; in-flight refreshes also check the gate
 * before writing.
 */
export function useSportsScheduler(): void {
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
    const lifecycle = { disposed: false };
    const isDisposed = (): boolean => lifecycle.disposed;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (delayMs: number) => {
      if (isDisposed()) return;
      timer = setTimeout(() => {
        void cycle();
      }, delayMs);
    };

    const cycle = async () => {
      timer = undefined;
      if (isDisposed()) return;
      try {
        await runSportsRefreshCycle(owner, {
          force: true,
          forceProbe: false,
          now: Date.now(),
        });
      } catch {
        // runSportsRefreshCycle logs its own failures; guard unexpected throws.
      }
      if (isDisposed()) return;
      let delay = SPORTS_IDLE_REFRESH_MS;
      try {
        const rows = await listSportsFixtures(owner);
        if (isDisposed()) return;
        delay = nextSportsRefreshDelayMs(rows, Date.now());
      } catch {
        // listSportsFixtures already logged the Dexie failure.
      }
      schedule(delay);
    };

    schedule(SPORTS_SCHEDULER_INITIAL_DELAY_MS);
    return () => {
      lifecycle.disposed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
  }, [active, trimmedAccountId]);
}
