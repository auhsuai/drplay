import { useCallback, useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import type { Source3ShowRow } from "../db/db";
import { useActiveAccountId } from "../utils/activeAccount";
import {
  source3SearchShows,
  type Source3ShowSummary,
} from "../utils/source3Api";
import { listSource3Shows } from "../utils/source3Index";
import { searchSource3ShowsLocal } from "../utils/source3LocalSearch";
import { matchesShowSearchFields } from "../utils/webShowSearchMatch";
import {
  SOURCE3_ROOT_ID,
  parseSource3ServerFolderId,
  parseSource3ShowFolderId,
} from "../utils/source3Root";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import { useSearchSources } from "./useSearchSources";

export const SOURCE3_SEARCH_DEBOUNCE_MS = 275;

export type Source3SearchStatus = "idle" | "loading" | "success" | "error";

export interface Source3SearchScope {
  /** Search from the Root Folders view even though its folder id is not source3's. */
  global?: boolean | undefined;
}

export interface Source3SearchState {
  status: Source3SearchStatus;
  items: Source3ShowSummary[];
  retry?: (() => void) | undefined;
}

interface StoredSearchResult {
  key: string;
  status: "success" | "error";
  items: Source3ShowSummary[];
}

interface CachedShows {
  accountId: string;
  rows: Source3ShowRow[];
}

const NO_ROWS: Source3ShowRow[] = [];

function isSource3Folder(folderId: string | null | undefined): boolean {
  if (typeof folderId !== "string" || folderId === "") return false;
  return (
    folderId === SOURCE3_ROOT_ID ||
    parseSource3ShowFolderId(folderId) !== null ||
    parseSource3ServerFolderId(folderId) !== null
  );
}

export function useSource3Search(
  query: string,
  currentFolderId?: string | null,
  scope?: Source3SearchScope,
): Source3SearchState {
  const gateEnabled = useHhpandaGateEnabled();
  const accountId = useActiveAccountId();
  const [searchSources] = useSearchSources();
  // The source filter gates only the Root Folders global scope; searching
  // inside a Rophim folder always runs.
  const enabled =
    gateEnabled &&
    (isSource3Folder(currentFolderId) ||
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
      const rows = await listSource3Shows(accountId);
      return { accountId, rows };
    } catch {
      return { accountId, rows: NO_ROWS };
    }
  }, [accountId, enabled, hasQuery]);

  const localItems = useMemo(() => {
    if (!active || cached === undefined || cached.accountId !== accountId) {
      return [];
    }
    return searchSource3ShowsLocal(cached.rows, key);
  }, [active, accountId, cached, key]);
  const hasLocal = localItems.length > 0;

  useEffect(() => {
    if (!enabled || key === "") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clearing stale rows on gate-off/folder-leave/empty query
      setStored(null);
      return;
    }
    if (hasLocal) {
      setStored(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      source3SearchShows(key)
        .then((items) => {
          if (!alive) return;
          const titleMatches = items.filter((item) =>
            matchesShowSearchFields([item.title, item.originTitle], key),
          );
          setStored({ key, status: "success", items: titleMatches });
        })
        .catch(() => {
          if (!alive) return;
          setStored({ key, status: "error", items: [] });
        });
    }, SOURCE3_SEARCH_DEBOUNCE_MS);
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
