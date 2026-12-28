import { useCallback, useEffect, useMemo, useState } from "react";
import { useActiveAccountId } from "../utils/activeAccount";
import { useSieutamphimGateEnabled } from "./useSieutamphimGateEnabled";
import {
  STP_ROOT_ID,
  parseStpShowFolderId,
} from "../utils/sieutamphimRoot";
import {
  ensureStpShowFresh,
  ensureStpShowsFresh,
} from "../utils/sieutamphimRefresh";
import { runSieutamphimIncrementalUpdate } from "../utils/sieutamphimUpdates";

type RefreshTarget = { kind: "shows" } | { kind: "show"; slug: string };

function resolveTarget(
  currentFolderId: string,
  gateEnabled: boolean,
): RefreshTarget | null {
  if (!gateEnabled) return null;
  if (currentFolderId === STP_ROOT_ID) return { kind: "shows" };
  const slug = parseStpShowFolderId(currentFolderId);
  if (slug !== null) return { kind: "show", slug };
  return null;
}

export interface StpListingRefreshState {
  active: boolean;
  loading: boolean;
  error: boolean;
  refreshing: boolean;
  retry: () => void;
  /** Manual refresh: bypasses the TTL (root also runs the incremental update). */
  refreshNow: () => void;
}

/**
 * Background refresh for the SieuTamPhim root/show folder. Cached rows render
 * immediately from Dexie (useLiveQuery); this hook only refreshes when the
 * cache is missing/stale and exposes loading/error for the status line.
 */
export function useSieutamphimListingRefresh(
  currentFolderId: string,
): StpListingRefreshState {
  const gateEnabled = useSieutamphimGateEnabled();
  const accountId = useActiveAccountId();
  const target = useMemo(
    () => resolveTarget(currentFolderId, gateEnabled),
    [currentFolderId, gateEnabled],
  );
  const targetKey =
    target === null
      ? null
      : `${accountId}|${target.kind}|${target.kind === "show" ? target.slug : ""}`;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    key: string | null;
    loading: boolean;
    error: boolean;
  }>({ key: null, loading: false, error: false });

  useEffect(() => {
    if (target === null || targetKey === null) return;
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the effect is the refresh trigger (same skeleton contract as other listing hooks)
    setState({ key: targetKey, loading: true, error: false });
    const work =
      target.kind === "shows"
        ? ensureStpShowsFresh(accountId, { force: attempt > 0 })
        : ensureStpShowFresh(accountId, target.slug, {
            force: attempt > 0,
          });
    void work.then((result) => {
      if (!alive) return;
      setState({ key: targetKey, loading: false, error: !result.ok });
    });
    return () => {
      alive = false;
    };
  }, [accountId, target, targetKey, attempt]);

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
    if (target === null || targetKey === null) return;
    const key = targetKey;
    setManual({ key, refreshing: true, error: false });
    const work =
      target.kind === "shows"
        ? (async () => {
            const list = await ensureStpShowsFresh(accountId, {
              force: true,
            });
            if (!list.ok) return list;
            const update = await runSieutamphimIncrementalUpdate(accountId);
            return {
              ok: update.ok,
              fetched: list.fetched || update.shows > 0,
            };
          })()
        : ensureStpShowFresh(accountId, target.slug, { force: true });
    void work
      .then((result) => {
        setManual({ key, refreshing: false, error: !result.ok });
      })
      .catch(() => {
        setManual({ key, refreshing: false, error: true });
      });
  }, [accountId, target, targetKey]);

  const sameKey = state.key === targetKey;
  const manualSame = manual.key === targetKey;
  return {
    active: target !== null,
    loading: target !== null && (!sameKey || state.loading),
    error: manualSame ? manual.error : sameKey && state.error,
    refreshing: target !== null && manualSame && manual.refreshing,
    retry,
    refreshNow,
  };
}
