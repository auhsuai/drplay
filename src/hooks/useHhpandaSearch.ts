import { useCallback, useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import type { HhpandaShowRow } from "../db/db";
import { useActiveAccountId } from "../utils/activeAccount";
import {
  hhpandaSearchShows,
  type HhpandaShowSummary,
} from "../utils/hhpandaApi";
import { listHhpandaShows } from "../utils/hhpandaIndex";
import { searchHhpandaShowsLocal } from "../utils/hhpandaLocalSearch";
import { matchesShowSearchFields } from "../utils/webShowSearchMatch";
import {
  HHPANDA_ROOT_ID,
  parseHhpandaShowFolderId,
} from "../utils/hhpandaRoot";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import { useSearchSources } from "./useSearchSources";

export const HHPANDA_SEARCH_DEBOUNCE_MS = 275;

export type HhpandaSearchStatus = "idle" | "loading" | "success" | "error";

export interface HhpandaSearchScope {
  /** Search from the Root Folders view even though its folder id is not HHPanda's. */
  global?: boolean | undefined;
}

export interface HhpandaSearchState {
  status: HhpandaSearchStatus;
  items: HhpandaShowSummary[];
  retry?: (() => void) | undefined;
}

interface StoredSearchResult {
  key: string;
  status: "success" | "error";
  items: HhpandaShowSummary[];
}

interface CachedShows {
  accountId: string;
  rows: HhpandaShowRow[];
}

const NO_ROWS: HhpandaShowRow[] = [];

// HHPanda show search runs while the user is browsing the HHPanda tree
// (its root or a show folder), or from Root Folders when the caller passes
// the global scope; everywhere else it stays idle.
function isHhpandaFolder(folderId: string | null | undefined): boolean {
  if (typeof folderId !== "string" || folderId === "") return false;
  return (
    folderId === HHPANDA_ROOT_ID || parseHhpandaShowFolderId(folderId) !== null
  );
}

// Local-first show search: cached HHPanda rows for the active account answer
// the query when they match; only a local miss falls back to the online
// command after a debounce. The stored online result is keyed by the trimmed
// query so a late answer from an older query is never displayed, and the
// effect cleanup marks in-flight work stale on query, folder or gate change,
// local hit or unmount (no state writes after unmount). Online results are
// post-filtered by title/enName so description-only server hits are dropped.
export function useHhpandaSearch(
  query: string,
  currentFolderId?: string | null,
  scope?: HhpandaSearchScope,
): HhpandaSearchState {
  const gateEnabled = useHhpandaGateEnabled();
  const accountId = useActiveAccountId();
  const [searchSources] = useSearchSources();
  // The source filter gates only the Root Folders global scope; searching
  // inside a HHPanda folder always runs.
  const enabled =
    gateEnabled &&
    (isHhpandaFolder(currentFolderId) ||
      (scope?.global === true && searchSources.web));
  const key = query.trim();
  const hasQuery = key !== "";
  const active = enabled && hasQuery;
  const [stored, setStored] = useState<StoredSearchResult | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const retry = useCallback(() => {
    setStored(null);
    setRetryNonce((nonce) => nonce + 1);
  }, []);

  const cached = useLiveQuery<CachedShows>(async () => {
    if (!enabled || !hasQuery) return { accountId, rows: NO_ROWS };
    try {
      const rows = await listHhpandaShows(accountId);
      return { accountId, rows };
    } catch {
      // listHhpandaShows already reported the failure via captureError;
      // treat an unreadable cache as empty so online search can still answer.
      return { accountId, rows: NO_ROWS };
    }
  }, [accountId, enabled, hasQuery]);

  const localItems = useMemo(() => {
    if (!active || cached === undefined || cached.accountId !== accountId) {
      return [];
    }
    return searchHhpandaShowsLocal(cached.rows, key);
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
      hhpandaSearchShows(key)
        .then((items) => {
          if (!alive) return;
          const titleMatches = items.filter((item) =>
            matchesShowSearchFields([item.title, item.enName], key),
          );
          setStored({ key, status: "success", items: titleMatches });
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
  }, [enabled, key, hasLocal, retryNonce]);

  if (!active) return { status: "idle", items: [], retry };
  if (localItems.length > 0) {
    return { status: "success", items: localItems, retry };
  }
  if (stored === null || stored.key !== key) {
    return { status: "loading", items: [], retry };
  }
  return stored.status === "success"
    ? { status: "success", items: stored.items, retry }
    : { status: "error", items: [], retry };
}
