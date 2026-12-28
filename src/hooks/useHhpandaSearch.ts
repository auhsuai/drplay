import { useEffect, useState } from "react";
import {
  hhpandaSearchShows,
  type HhpandaShowSummary,
} from "../utils/hhpandaApi";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";

export const HHPANDA_SEARCH_DEBOUNCE_MS = 275;

export type HhpandaSearchStatus = "idle" | "loading" | "success" | "error";

export interface HhpandaSearchState {
  status: HhpandaSearchStatus;
  items: HhpandaShowSummary[];
}

interface StoredSearchResult {
  key: string;
  status: "success" | "error";
  items: HhpandaShowSummary[];
}

const IDLE: HhpandaSearchState = { status: "idle", items: [] };

// Online show search for the active query. The stored result is keyed by the
// trimmed query so a late answer from an older query is never displayed, and
// the effect cleanup marks in-flight work stale on query change, gate off or
// unmount (no state writes after unmount).
export function useHhpandaSearch(query: string): HhpandaSearchState {
  const gateEnabled = useHhpandaGateEnabled();
  const key = query.trim();
  const [stored, setStored] = useState<StoredSearchResult | null>(null);

  useEffect(() => {
    if (!gateEnabled || key === "") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clearing the stored result on gate-off/empty query drops stale rows before the next search
      setStored(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      hhpandaSearchShows(key)
        .then((items) => {
          if (!alive) return;
          setStored({ key, status: "success", items });
        })
        .catch(() => {
          if (!alive) return;
          setStored({ key, status: "error", items: [] });
        });
    }, HHPANDA_SEARCH_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [gateEnabled, key]);

  if (!gateEnabled || key === "") return IDLE;
  if (stored === null || stored.key !== key) {
    return { status: "loading", items: [] };
  }
  return stored.status === "success"
    ? { status: "success", items: stored.items }
    : { status: "error", items: [] };
}
