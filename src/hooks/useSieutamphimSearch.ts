import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import type { StpShowRow } from "../db/db";
import { useActiveAccountId } from "../utils/activeAccount";
import {
  sieutamphimSearchShows,
  type StpShowSummary,
} from "../utils/sieutamphimApi";
import { listStpShows } from "../utils/sieutamphimIndex";
import { searchStpShowsLocal } from "../utils/sieutamphimLocalSearch";
import {
  STP_ROOT_ID,
  parseStpShowFolderId,
} from "../utils/sieutamphimRoot";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";

export const STP_SEARCH_DEBOUNCE_MS = 275;

export type StpSearchStatus = "idle" | "loading" | "success" | "error";

export interface StpSearchState {
  status: StpSearchStatus;
  items: StpShowSummary[];
}

interface StoredSearchResult {
  key: string;
  status: "success" | "error";
  items: StpShowSummary[];
}

interface CachedShows {
  accountId: string;
  rows: StpShowRow[];
}

const IDLE: StpSearchState = { status: "idle", items: [] };
const NO_ROWS: StpShowRow[] = [];

// SieuTamPhim show search only runs while the user is browsing the STP tree
// (its root or a show folder); everywhere else it stays idle.
function isStpFolder(folderId: string | null | undefined): boolean {
  if (typeof folderId !== "string" || folderId === "") return false;
  return folderId === STP_ROOT_ID || parseStpShowFolderId(folderId) !== null;
}

// Local-first show search: cached STP rows for the active account answer the
// query when they match; only a local miss falls back to the online command
// after a debounce. The stored online result is keyed by the trimmed query so
// a late answer from an older query is never displayed, and the effect cleanup
// marks in-flight work stale on query, folder or gate change, local hit or
// unmount (no state writes after unmount).
export function useSieutamphimSearch(
  query: string,
  currentFolderId?: string | null,
): StpSearchState {
  const gateEnabled = useHhpandaGateEnabled();
  const accountId = useActiveAccountId();
  const enabled = gateEnabled && isStpFolder(currentFolderId);
  const key = query.trim();
  const hasQuery = key !== "";
  const active = enabled && hasQuery;
  const [stored, setStored] = useState<StoredSearchResult | null>(null);

  const cached = useLiveQuery<CachedShows>(async () => {
    if (!enabled || !hasQuery) return { accountId, rows: NO_ROWS };
    try {
      const rows = await listStpShows(accountId);
      return { accountId, rows };
    } catch {
      // listStpShows already reported the failure via captureError; treat an
      // unreadable cache as empty so online search can still answer.
      return { accountId, rows: NO_ROWS };
    }
  }, [accountId, enabled, hasQuery]);

  const localItems = useMemo(() => {
    if (!active || cached === undefined || cached.accountId !== accountId) {
      return [];
    }
    return searchStpShowsLocal(cached.rows, key);
  }, [active, accountId, cached, key]);
  const hasLocal = localItems.length > 0;

  useEffect(() => {
    if (!enabled || key === "") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clearing the stored result on gate-off/folder-leave/empty query drops stale rows before the next search
      setStored(null);
      return;
    }
    if (hasLocal) {
      // Local cache answers this query; cleanup cancels any pending online
      // timer and marks an in-flight response stale. Drop any earlier online
      // result so it cannot resurface if the cache later changes.
      setStored(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      sieutamphimSearchShows(key)
        .then((items) => {
          if (!alive) return;
          setStored({ key, status: "success", items });
        })
        .catch(() => {
          if (!alive) return;
          setStored({ key, status: "error", items: [] });
        });
    }, STP_SEARCH_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [enabled, key, hasLocal]);

  if (!active) return IDLE;
  if (localItems.length > 0) return { status: "success", items: localItems };
  if (stored === null || stored.key !== key) {
    return { status: "loading", items: [] };
  }
  return stored.status === "success"
    ? { status: "success", items: stored.items }
    : { status: "error", items: [] };
}
