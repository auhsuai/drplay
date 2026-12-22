import { useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useSearchWorker } from "../../hooks/useSearchWorker";
import type { SearchQueryContext } from "../../hooks/useSearchWorker";
import { useDriveRemoteSearch } from "../../hooks/useDriveRemoteSearch";
import { mergeSearchHits } from "../../search/mergeSearchHits";
import { useDriveStore } from "../../store/driveStore";
import { rootSource } from "../../utils/rootFolders";
import type { RootSource } from "../../utils/rootFolders";
import { filterLanguageFromI18n } from "../../search/filterQuery";
import { useActiveAccountId } from "../../utils/activeAccount";
import { getValidToken } from "../../utils/apiClient";
import { showErrorToast } from "../../utils/simpleToast";
import { captureError } from "../../utils/errorLog";
import { isAbortError } from "../../hooks/player/utils";
import type { SearchMode } from "../../hooks/useDriveSearch";
import { FOLDER_MODULE, classifyFolderError } from "./folderSelectionHelpers";
import type { FolderItem } from "./folderSelectionHelpers";
import { useFolderSearchShortcut } from "./useFolderSearchShortcut";

// Same cap as the main hybrid search (useDriveSearch). The engine sorts
// folders-first for relevance, so folder-only hits never lose slots to files
// below the cap; only a >500-folder result set is truncated.
const FOLDER_SEARCH_LIMIT = 500;

const SEARCH_SORT = { field: "relevance", dir: "desc" } as const;

interface MoveSearchHitLike {
  id: string;
  parentId?: string | undefined;
  sourceKind?: string | undefined;
  source?: string | undefined;
}

// Move destinations are own Google Drive folders only: shared/Telegram roots
// and any hit attributed to them must never appear in the picker results.
function isOwnDriveHit(
  hit: MoveSearchHitLike,
  nonOwnRootIds: ReadonlySet<string>,
): boolean {
  const source = hit.sourceKind ?? hit.source;
  if (source === "shared" || source === "telegram") return false;
  if (nonOwnRootIds.has(hit.id)) return false;
  if (hit.parentId !== undefined && nonOwnRootIds.has(hit.parentId)) {
    return false;
  }
  return true;
}

export interface FolderMoveSearchState {
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  searchMode: SearchMode;
  setSearchMode: (mode: SearchMode) => void;
  /** Query empty → the current folder listing; non-empty → merged folder hits. */
  folderResults: FolderItem[];
  isSearching: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
}

// Move-dialog search: reuses the main search pipeline (local worker engine +
// remote Drive half + merge) with ONE folder-only projection. The picker's
// currentFolderId drives the engine's recursive/folder scope, so "this folder"
// always means the folder open in the picker breadcrumb, never the explorer.
export function useFolderMoveSearch({
  token,
  folders,
  currentFolderId,
}: {
  token: string;
  folders: FolderItem[];
  currentFolderId: string;
}): FolderMoveSearchState {
  const translation = useTranslation();
  const t = translation.t;
  const filterLanguage = filterLanguageFromI18n(translation);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMode, setSearchMode] = useState<SearchMode>("global");
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Same reactive owner source as useDriveSearch/useDriveExplorer: the auth
  // store is live, localStorage is only the pre-hydration fallback.
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const ownDriveRoots = useMemo(
    () => rootFolders.filter((root) => rootSource(root) === "google"),
    [rootFolders],
  );
  const rootIds = useMemo(
    () => ownDriveRoots.map((root) => root.id),
    [ownDriveRoots],
  );
  const rootNames = useMemo<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const root of ownDriveRoots) out[root.id] = root.name;
    return out;
  }, [ownDriveRoots]);
  const rootSources = useMemo<Record<string, RootSource>>(() => {
    const out: Record<string, RootSource> = {};
    for (const root of ownDriveRoots) out[root.id] = rootSource(root);
    return out;
  }, [ownDriveRoots]);
  const nonOwnRootIds = useMemo(
    () =>
      new Set(
        rootFolders
          .filter((root) => rootSource(root) !== "google")
          .map((root) => root.id),
      ),
    [rootFolders],
  );
  const accountEmail = useActiveAccountId();

  // React "adjusting state during render" pattern (same as useFolderSearch):
  // a folder change resets the query synchronously; the mode survives.
  const [lastFolderId, setLastFolderId] = useState(currentFolderId);
  if (lastFolderId !== currentFolderId) {
    setLastFolderId(currentFolderId);
    setSearchQuery("");
  }

  // Fresh-token source parity with the legacy picker search: getValidToken
  // refreshes an expired prop token; a refresh failure is logged with context
  // and the prop token stays as the fallback (remote will fail/report itself).
  const [searchToken, setSearchToken] = useState(token);
  const [lastPropToken, setLastPropToken] = useState(token);
  if (lastPropToken !== token) {
    setLastPropToken(token);
    setSearchToken(token);
  }
  const trimmedQuery = searchQuery.trim();
  useEffect(() => {
    if (trimmedQuery === "" || searchMode !== "global") return;
    const controller = new AbortController();
    let cancelled = false;
    getValidToken(false, controller.signal)
      .then((freshToken) => {
        if (cancelled || !freshToken) return;
        setSearchToken(freshToken);
      })
      .catch((err: unknown) => {
        if (cancelled || isAbortError(err)) return;
        void captureError({
          level: "warn",
          source: FOLDER_MODULE,
          message: `token-refresh-failed: ${classifyFolderError(err)}`,
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [trimmedQuery, searchMode]);

  const context = useMemo<SearchQueryContext>(
    () => ({
      mode: searchMode,
      rootIds,
      currentFolderId,
      sortField: "relevance",
      sortDir: "desc",
      filterLanguage,
      rootNames,
      rootSources,
    }),
    [
      searchMode,
      rootIds,
      currentFolderId,
      filterLanguage,
      rootNames,
      rootSources,
    ],
  );

  const { hits, status } = useSearchWorker(
    searchQuery,
    FOLDER_SEARCH_LIMIT,
    context,
  );

  // Remote half is gated inside the shared hook (global only + token + roots +
  // account + query >= 2). foldersOnly filters before its 100-row cap so files
  // cannot consume folder slots.
  const remote = useDriveRemoteSearch(searchQuery, {
    token: searchToken,
    mode: searchMode,
    rootIds,
    account: accountEmail,
    foldersOnly: true,
    filterLanguage,
  });

  // Folder-only projection BEFORE the merge (files cannot win a local id clash
  // or consume merged slots). mergeSearchHits keeps local winning on id clashes
  // and applies the shared relevance ordering + cap.
  const localFolderHits = useMemo(
    () =>
      hits.filter((hit) => hit.isFolder && isOwnDriveHit(hit, nonOwnRootIds)),
    [hits, nonOwnRootIds],
  );
  const remoteFolderHits = useMemo(
    () =>
      remote.hits.filter(
        (hit) => hit.isFolder && isOwnDriveHit(hit, nonOwnRootIds),
      ),
    [remote.hits, nonOwnRootIds],
  );
  const folderResults = useMemo<FolderItem[]>(() => {
    if (trimmedQuery === "") return folders;
    const merged = mergeSearchHits(
      localFolderHits,
      remoteFolderHits,
      SEARCH_SORT,
      FOLDER_SEARCH_LIMIT,
    );
    return merged.hits.map((hit) => {
      const sourceKind = hit.sourceKind ?? hit.source;
      return {
        id: hit.id,
        name: hit.name,
        parentId: hit.parentId,
        ...(sourceKind !== undefined ? { sourceKind } : {}),
      };
    });
  }, [trimmedQuery, folders, localFolderHits, remoteFolderHits]);

  const isSearching =
    trimmedQuery !== "" &&
    (status === "pending" || remote.status === "pending");

  // Shared error toast: the worker/remote hooks already own captureError with
  // their specific context; this adds the user-facing surface. A remote error
  // still leaves the local folder results visible (merge gets [] from remote).
  const hasSearchError =
    trimmedQuery !== "" && (status === "error" || remote.status === "error");
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  useEffect(() => {
    if (!hasSearchError) return;
    showErrorToast(tRef.current("folder_selection.search_error"));
  }, [hasSearchError, trimmedQuery, searchMode]);

  useFolderSearchShortcut({
    searchInputRef,
    setSearchQuery,
    searchMode,
    setSearchMode,
  });

  return {
    searchQuery,
    setSearchQuery,
    searchMode,
    setSearchMode,
    folderResults,
    isSearching,
    searchInputRef,
  };
}
