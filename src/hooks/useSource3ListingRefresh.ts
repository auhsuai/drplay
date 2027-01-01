import { useCallback, useEffect, useMemo, useState } from "react";
import { useActiveAccountId } from "../utils/activeAccount";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import {
  SOURCE3_ROOT_ID,
  parseSource3ServerFolderId,
  parseSource3ShowFolderId,
} from "../utils/source3Root";
import {
  ensureSource3ShowFresh,
  ensureSource3ShowsFresh,
} from "../utils/source3Refresh";

type RefreshTarget = { kind: "shows" } | { kind: "show"; showId: string };

function resolveTarget(
  currentFolderId: string,
  gateEnabled: boolean,
): RefreshTarget | null {
  if (!gateEnabled) return null;
  if (currentFolderId === SOURCE3_ROOT_ID) return { kind: "shows" };
  const showId = parseSource3ShowFolderId(currentFolderId);
  if (showId !== null) return { kind: "show", showId };
  const server = parseSource3ServerFolderId(currentFolderId);
  if (server !== null) return { kind: "show", showId: server.showId };
  return null;
}

type RefreshFailureReason = "unopenable" | "open_failed" | null;

export interface Source3ListingRefreshState {
  active: boolean;
  loading: boolean;
  error: boolean;
  unopenable?: boolean | undefined;
  openFailed?: boolean | undefined;
  refreshing: boolean;
  retry: () => void;
  refreshNow: () => void;
}

export function useSource3ListingRefresh(
  currentFolderId: string,
): Source3ListingRefreshState {
  const gateEnabled = useHhpandaGateEnabled();
  const accountId = useActiveAccountId();
  const target = useMemo(
    () => resolveTarget(currentFolderId, gateEnabled),
    [currentFolderId, gateEnabled],
  );
  const targetKey =
    target === null
      ? null
      : `${accountId}|${target.kind}|${target.kind === "show" ? target.showId : ""}`;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    key: string | null;
    loading: boolean;
    error: boolean;
    reason: RefreshFailureReason;
  }>({ key: null, loading: false, error: false, reason: null });

  useEffect(() => {
    if (target === null || targetKey === null) return;
    let alive = true;
    const onFetchStart = () => {
      if (!alive) return;
      setState({ key: targetKey, loading: true, error: false, reason: null });
    };
    const work =
      target.kind === "shows"
        ? ensureSource3ShowsFresh(accountId, {
            force: attempt > 0,
            onFetchStart,
          })
        : ensureSource3ShowFresh(accountId, target.showId, {
            force: attempt > 0,
            onFetchStart,
          });
    void work.then((result) => {
      if (!alive) return;
      setState({
        key: targetKey,
        loading: false,
        error: !result.ok,
        reason: result.reason ?? null,
      });
    });
    return () => {
      alive = false;
    };
  }, [accountId, target, targetKey, attempt]);

  const [manual, setManual] = useState<{
    key: string | null;
    refreshing: boolean;
    error: boolean;
    reason: RefreshFailureReason;
  }>({ key: null, refreshing: false, error: false, reason: null });

  const retry = useCallback(() => {
    setManual({
      key: null,
      refreshing: false,
      error: false,
      reason: null,
    });
    setAttempt((value) => value + 1);
  }, []);

  const refreshNow = useCallback(() => {
    if (target === null || targetKey === null) return;
    const key = targetKey;
    setManual({ key, refreshing: true, error: false, reason: null });
    const work =
      target.kind === "shows"
        ? ensureSource3ShowsFresh(accountId, { force: true })
        : ensureSource3ShowFresh(accountId, target.showId, { force: true });
    void work
      .then((result) => {
        setManual({
          key,
          refreshing: false,
          error: !result.ok,
          reason: result.reason ?? null,
        });
      })
      .catch(() => {
        setManual({
          key,
          refreshing: false,
          error: true,
          reason: null,
        });
      });
  }, [accountId, target, targetKey]);

  const sameKey = state.key === targetKey;
  const manualSame = manual.key === targetKey;
  const reason = manualSame ? manual.reason : sameKey ? state.reason : null;
  return {
    active: target !== null,
    loading: target !== null && sameKey && state.loading,
    error: manualSame ? manual.error : sameKey && state.error,
    unopenable: reason === "unopenable",
    openFailed: reason === "open_failed",
    refreshing: target !== null && manualSame && manual.refreshing,
    retry,
    refreshNow,
  };
}
