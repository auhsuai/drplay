import { useCallback, useEffect, useMemo, useState } from "react";
import { useActiveAccountId } from "../utils/activeAccount";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import { SPORTS_ROOT_ID } from "../utils/sportsRoot";
import {
  ensureSportsFresh,
  runSportsRefreshCycle,
} from "../utils/sportsRefresh";

export interface SportsListingRefreshState {
  active: boolean;
  loading: boolean;
  error: boolean;
  refreshing: boolean;
  retry: () => void;
  /** Manual refresh: bypasses TTL and re-probes live health. */
  refreshNow: () => void;
}

/**
 * Background refresh for the sports root. Cached rows render immediately from
 * Dexie (useLiveQuery in useDriveListing); this hook only refreshes when the
 * cache is missing/stale and exposes loading/error for the status line.
 */
export function useSportsListingRefresh(
  currentFolderId: string,
): SportsListingRefreshState {
  const gateEnabled = useHhpandaGateEnabled();
  const accountId = useActiveAccountId();
  const active = useMemo(
    () => gateEnabled && currentFolderId === SPORTS_ROOT_ID,
    [currentFolderId, gateEnabled],
  );
  const targetKey = active ? `${accountId}|${SPORTS_ROOT_ID}` : null;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    key: string | null;
    loading: boolean;
    error: boolean;
  }>({ key: null, loading: false, error: false });

  useEffect(() => {
    if (!active || targetKey === null) return;
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the effect is the refresh trigger (same skeleton contract as other listing hooks)
    setState({ key: targetKey, loading: true, error: false });
    void ensureSportsFresh(accountId, { force: attempt > 0 }).then((result) => {
      if (!alive) return;
      setState({ key: targetKey, loading: false, error: !result.ok });
    });
    return () => {
      alive = false;
    };
  }, [accountId, active, targetKey, attempt]);

  const [manual, setManual] = useState<{
    key: string | null;
    refreshing: boolean;
    error: boolean;
  }>({ key: null, refreshing: false, error: false });

  const retry = useCallback(() => {
    setManual({ key: null, refreshing: false, error: false });
    setAttempt((value) => value + 1);
  }, []);

  const refreshNow = useCallback(() => {
    if (!active || targetKey === null) return;
    const key = targetKey;
    setManual({ key, refreshing: true, error: false });
    void runSportsRefreshCycle(accountId, { force: true, forceProbe: true })
      .then((result) => {
        setManual({ key, refreshing: false, error: !result.ok });
      })
      .catch(() => {
        setManual({ key, refreshing: false, error: true });
      });
  }, [accountId, active, targetKey]);

  const sameKey = state.key === targetKey;
  const manualSame = manual.key === targetKey;
  return {
    active,
    loading: active && (!sameKey || state.loading),
    error: manualSame ? manual.error : sameKey && state.error,
    refreshing: active && manualSame && manual.refreshing,
    retry,
    refreshNow,
  };
}
