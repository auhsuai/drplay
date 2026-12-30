import { useCallback, useEffect, useState } from "react";
import { sportsMatchSources } from "../utils/sportsApi";
import {
  SPORTS_MATCH_SOURCES_REFRESH_MS,
  type SportsMatchSources,
} from "../utils/sportsSources";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";

export interface SportsMatchSourcesView {
  active: boolean;
  data: SportsMatchSources | null;
  loading: boolean;
  refreshing: boolean;
  error: boolean;
  refreshNow: () => void;
  retry: () => void;
}

// In-memory only (no Dexie schema change): source metadata per match; stream
// URLs/tokens never reach the frontend.
const sourcesCache = new Map<string, SportsMatchSources>();
interface InFlightSources {
  promise: Promise<SportsMatchSources>;
}
const sourcesInFlight = new Map<string, InFlightSources>();

export function __resetSportsMatchSourcesForTests(): void {
  sourcesCache.clear();
  sourcesInFlight.clear();
}

function requestSources(
  matchId: string,
  footybiteUrl: string | undefined,
): Promise<SportsMatchSources> {
  const existing = sourcesInFlight.get(matchId);
  if (existing !== undefined) return existing.promise;
  const entry: InFlightSources = {
    promise: sportsMatchSources(matchId, footybiteUrl).then((data) => {
      sourcesCache.set(matchId, data);
      return data;
    }),
  };
  entry.promise = entry.promise.finally(() => {
    if (sourcesInFlight.get(matchId) === entry) {
      sourcesInFlight.delete(matchId);
    }
  });
  sourcesInFlight.set(matchId, entry);
  return entry.promise;
}

type Pending = "idle" | "initial" | "refresh";

interface SourcesState {
  key: string | null;
  data: SportsMatchSources | null;
  pending: Pending;
  error: boolean;
}

const IDLE_STATE: SourcesState = {
  key: null,
  data: null,
  pending: "idle",
  error: false,
};

/**
 * Per-match source list + health. Fetches once when a fetchable match detail
 * opens, refreshes every 60s while active, dedupes in-flight requests, keeps
 * the last cached metadata on failure and stops on unmount / gate OFF / match
 * change.
 */
export function useSportsMatchSources(
  matchId: string | null,
  footybiteUrl: string | undefined,
  eligible: boolean,
): SportsMatchSourcesView {
  const gateEnabled = useHhpandaGateEnabled();
  const active = gateEnabled && matchId !== null && eligible;
  const key = active ? `${matchId}|${footybiteUrl ?? ""}` : null;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<SourcesState>(IDLE_STATE);

  useEffect(() => {
    if (!active || key === null) return;
    let alive = true;
    const cached = sourcesCache.get(matchId) ?? null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the effect is the fetch trigger (same pattern as the listing refresh hooks)
    setState({
      key,
      data: cached,
      pending: cached !== null ? "refresh" : "initial",
      error: false,
    });
    void requestSources(matchId, footybiteUrl)
      .then((data) => {
        if (!alive) return;
        setState({ key, data, pending: "idle", error: false });
      })
      .catch(() => {
        if (!alive) return;
        setState({
          key,
          data: sourcesCache.get(matchId) ?? cached,
          pending: "idle",
          error: true,
        });
      });
    const timer = setInterval(() => {
      void requestSources(matchId, footybiteUrl)
        .then((data) => {
          if (!alive) return;
          setState({ key, data, pending: "idle", error: false });
        })
        .catch(() => {
          if (!alive) return;
          setState((prev) => ({
            ...prev,
            data: sourcesCache.get(matchId) ?? prev.data,
            pending: "idle",
            error: true,
          }));
        });
    }, SPORTS_MATCH_SOURCES_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [active, attempt, footybiteUrl, key, matchId]);

  const refreshNow = useCallback(() => {
    if (!active || key === null) return;
    const cached = sourcesCache.get(matchId) ?? null;
    setState({ key, data: cached, pending: "refresh", error: false });
    void requestSources(matchId, footybiteUrl)
      .then((data) => {
        setState((prev) =>
          prev.key !== key
            ? prev
            : { key, data, pending: "idle", error: false },
        );
      })
      .catch(() => {
        setState((prev) =>
          prev.key !== key
            ? prev
            : {
                ...prev,
                data: sourcesCache.get(matchId) ?? prev.data,
                pending: "idle",
                error: true,
              },
        );
      });
  }, [active, footybiteUrl, key, matchId]);

  const retry = useCallback(() => {
    if (!active) return;
    setState((prev) => ({ ...prev, error: false }));
    setAttempt((value) => value + 1);
  }, [active]);

  const sameKey = key !== null && state.key === key;
  const data = sameKey ? state.data : matchId !== null ? (sourcesCache.get(matchId) ?? null) : null;
  const pending = sameKey ? state.pending : "idle";
  return {
    active,
    data,
    loading: active && data === null && (pending !== "idle" || !sameKey),
    refreshing: active && sameKey && pending === "refresh",
    error: active && sameKey && state.error,
    refreshNow,
    retry,
  };
}
