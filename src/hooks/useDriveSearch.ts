import { useState, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { Dispatch, SetStateAction } from "react";
import type { DriveItem } from "../types";
import { useSearchWorker } from "./useSearchWorker";
import type { SearchStatus } from "./useSearchWorker";
import { useDriveRemoteSearch } from "./useDriveRemoteSearch";
import type { SearchHit } from "../search/searchEngine";
import { mergeSearchHits } from "../search/mergeSearchHits";
import { usePinnedIds } from "./usePinnedIds";
import { useDriveStore } from "../store/driveStore";
import { normalizeDriveResourceKey } from "../utils/driveTypes";
import { rootSource } from "../utils/rootFolders";
import type { RootSource } from "../utils/rootFolders";
import { filterLanguageFromI18n } from "../search/filterQuery";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import { isHhpandaItem } from "../utils/hhpandaRoot";
import { isRootAllowedByHhpandaGate } from "../utils/hhpandaGate";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { isRootAllowedBySearchSources } from "../utils/searchSources";
import { useSearchSources } from "./useSearchSources";

const GLOBAL_SEARCH_LIMIT = 500;

// Search mode + sort model (I2). Sort string mapping (FileListHeader ↔ model,
// pinned for Phase B): "relevance" ↔ {relevance}; "name" ↔ {name, asc};
// "name desc" ↔ {name, desc}; "modifiedTime" ↔ {modifiedTime, asc};
// "modifiedTime desc" ↔ {modifiedTime, desc}; "size" ↔ {size, asc};
// "size desc" ↔ {size, desc}.
export type SearchMode = "global" | "recursive" | "folder";
export interface SearchSort {
  field: "relevance" | "name" | "modifiedTime" | "size";
  dir: "asc" | "desc";
}

const DEFAULT_SORT: SearchSort = { field: "relevance", dir: "desc" };

// Maps a worker SearchHit to the DriveItem shape the listing uses. The engine
// already resolved the display title (real metadata title when present, else
// filename minus extension; folders keep their full name) and artist (null
// when no real metadata exists) — this layer only adapts those into the Track
// contract. Module-level because the mapping is pure; keeps the hook body
// small.
export function mapSearchHitToDriveItem(
  hit: SearchHit,
  searchResultLabel: string,
): DriveItem {
  const resourceKey = normalizeDriveResourceKey(hit.resourceKey);
  const sourceKind = hit.sourceKind;
  const trackSource: RootSource = hit.source ?? sourceKind ?? "google";
  return {
    id: hit.id,
    title: hit.title,
    isFolder: hit.isFolder,
    ...(hit.size !== undefined ? { size: hit.size } : {}),
    ...(hit.createdTime !== undefined ? { createdTime: hit.createdTime } : {}),
    ...(hit.modifiedTime !== undefined
      ? { modifiedTime: hit.modifiedTime }
      : {}),
    ...(hit.md5Checksum !== undefined ? { md5Checksum: hit.md5Checksum } : {}),
    // Top-level parent (NOT in trackInfo): folder hits must keep
    // trackInfo === undefined, but navigation still needs the real parent to
    // tell a same-folder drill-down from a cross-branch search jump.
    parentId: hit.parentId,
    ...(sourceKind !== undefined ? { sourceKind } : {}),
    ...(hit.capabilities !== undefined
      ? { capabilities: { ...hit.capabilities } }
      : {}),
    ...(resourceKey !== undefined ? { resourceKey } : {}),
    trackInfo: hit.isFolder
      ? undefined
      : {
          id: hit.id,
          title: hit.title,
          artist: hit.artist ?? "",
          streamUrl: "",
          source: trackSource,
          ...(hit.size !== undefined ? { size: hit.size } : {}),
          ...(hit.durationSecs !== undefined
            ? { durationSecs: hit.durationSecs }
            : {}),
          // Same reason as the listing mapper: the search hit IS a Drive row
          // (or the Telegram index row), and the file version it carries is
          // what the chapter cache keys on for Drive.
          ...(hit.createdTime !== undefined
            ? { createdTime: hit.createdTime }
            : {}),
          ...(hit.modifiedTime !== undefined
            ? { modifiedTime: hit.modifiedTime }
            : {}),
          ...(hit.md5Checksum !== undefined
            ? { md5Checksum: hit.md5Checksum }
            : {}),
          originalName: hit.originalName ?? hit.name,
          ...(hit.topicId !== undefined ? { topicId: hit.topicId } : {}),
          ...(resourceKey !== undefined ? { resourceKey } : {}),
          parentId: hit.parentId,
          parentName: searchResultLabel,
        },
  };
}

export function useDriveSearch(
  currentFolderId?: string,
  token?: string | null,
  account?: string,
): {
  searchQuery: string;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  globalSearchItems: DriveItem[];
  searchStatus: SearchStatus;
  /** ONE loading flag for the search spinner: true while the local worker is
   * pending OR the remote Drive half is pending. False once both settled, or
   * when no remote request was ever issued (remote stays `idle` behind its
   * gate: no token, recursive mode, no roots, query under 2 chars, account not
   * hydrated). */
  searchLoading: boolean;
  /** Matches BEFORE the result cap, for the current search lifecycle only.
   * `undefined` when the answering frame did not report it (old frame). */
  searchTotalMatches: number | undefined;
  /** True when the cap dropped matches the user cannot see (S-05). */
  searchTruncated: boolean;
  searchMode: SearchMode;
  setSearchMode: (mode: SearchMode) => void;
  searchSort: SearchSort;
  setSearchSort: (sort: SearchSort) => void;
  /** Retry the primary (local worker) search for the current query. */
  retrySearch: () => void;
} {
  const translation = useTranslation();
  const t = translation.t;
  const filterLanguage = filterLanguageFromI18n(translation);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMode, setSearchMode] = useState<SearchMode>("global");
  const [searchSort, setSearchSort] = useState<SearchSort>(DEFAULT_SORT);
  // One live pins read for the whole result list; pinned hits are grouped
  // before the 500-row cap inside mergeSearchHits.
  const pinnedIds = usePinnedIds();

  // The configured roots live in the store (set by useDriveInit /
  // useDriveRootSelector). Read at render so a root change re-renders and the
  // context below carries the fresh ids on the next query frame.
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const hhpandaGateEnabled = useHhpandaGateEnabled();
  const [searchSources] = useSearchSources();
  const isVirtualRoot = currentFolderId === VIRTUAL_ROOT_ID;
  const visibleRoots = useMemo(
    () =>
      rootFolders.filter((root) =>
        hhpandaGateEnabled ? true : isRootAllowedByHhpandaGate(root),
      ),
    [rootFolders, hhpandaGateEnabled],
  );
  // Slice 2.3b: the source filter gates Root Folders search only. Internal
  // search inside a concrete folder/tree always keeps every configured root.
  const scopedRoots = useMemo(
    () =>
      isVirtualRoot
        ? visibleRoots.filter((root) =>
            isRootAllowedBySearchSources(rootSource(root), searchSources),
          )
        : visibleRoots,
    [visibleRoots, isVirtualRoot, searchSources],
  );
  const rootIds = useMemo(() => scopedRoots.map((r) => r.id), [scopedRoots]);
  const rootNames = useMemo<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const root of scopedRoots) out[root.id] = root.name;
    return out;
  }, [scopedRoots]);
  const rootSources = useMemo<Record<string, RootSource>>(() => {
    const out: Record<string, RootSource> = {};
    for (const root of scopedRoots) out[root.id] = rootSource(root);
    return out;
  }, [scopedRoots]);
  const localSearchEnabled = !isVirtualRoot || scopedRoots.length > 0;

  // NO reset on query change (user feedback 2026-10-31, replaces the old I2
  // reset rule): clearing the query only clears the RESULTS — mode AND sort
  // both survive and are re-applied on the next non-empty query. Each lives
  // for the hook's mount lifetime and changes ONLY through explicit user
  // clicks (icon toggle / header columns).

  // Query context: recursive mode narrows to the open folder's subtree and
  // folder mode to its DIRECT children; both REQUIRE a real folder id — the
  // engine and the worker wire guard both fail closed (no hits, no throw) when
  // such a frame has none, so a lost context never silently widens the search.
  // Only VIRTUAL_ROOT_ID is special: recursive there means every configured
  // root (the synthetic multi-root container has no subtree), and folder there
  // means the configured roots THEMSELVES (matched by name, no contents).
  const context = useMemo(
    () => ({
      mode: searchMode,
      rootIds,
      ...(currentFolderId !== undefined ? { currentFolderId } : {}),
      sortField: searchSort.field,
      sortDir: searchSort.dir,
      filterLanguage,
      rootNames,
      rootSources,
    }),
    [
      searchMode,
      rootIds,
      currentFolderId,
      searchSort,
      filterLanguage,
      rootNames,
      rootSources,
    ],
  );

  // Global search: results come from the worker-backed search engine, and
  // query dispatch is debounced. Hits are exposed only while they belong to
  // the current search identity AND lifecycle epoch, so any change to query,
  // scope, account or sorting hides the previous lifecycle's results in the
  // same render instead of keeping them visible while the next request runs.
  // Empty queries never reach the worker (return []), so the normal Drive
  // listing below wins.
  const {
    hits,
    status,
    totalMatches,
    truncated,
    retry: retrySearch,
  } = useSearchWorker(
    localSearchEnabled ? searchQuery : "",
    GLOBAL_SEARCH_LIMIT,
    context,
  );

  // Remote (Drive server-side) half of hybrid search. It gates itself: only
  // global mode with a token, at least one configured root and a 2+ char query
  // may hit the network; otherwise it stays idle and this merge degrades to
  // exactly the local-only list. Slice 2.3b adds the drive source gate at Root
  // Folders (shared roots count as Drive).
  const remote = useDriveRemoteSearch(searchQuery, {
    token: token ?? null,
    mode: searchMode,
    rootIds,
    account: account ?? "",
    filterLanguage,
    driveEnabled: !isVirtualRoot || searchSources.drive,
  });

  // The ONLY loading signal the view consumes. Both halves feed the same
  // spinner, so there is no provenance to report: an idle remote (gate closed)
  // never holds it open, and a settled local half does not hide the fact that
  // Drive is still answering.
  const searchLoading = status === "pending" || remote.status === "pending";

  // ONE merge point for both sources (S4). It dedupes by id with the local hit
  // winning, then hands the combined list to the SAME sorter the engine uses,
  // then applies the same 500-row cap — so nothing here re-sorts or re-ranks.
  //
  // Cap bookkeeping (S-05) keeps its old meaning: `totalMatches` stays
  // `undefined` while the worker has not reported a count AND the remote half
  // contributed nothing new, because `undefined` means "the answering frame did
  // not say", not 0. Once remote adds a hit the honest floor is known
  // (local count + added), which is what mergeSearchHits already computes.
  const merged = useMemo<{
    items: DriveItem[];
    totalMatches: number | undefined;
    truncated: boolean;
    addedFromRemote: number;
  }>(() => {
    if (searchQuery.trim() === "") {
      return {
        items: [],
        totalMatches: undefined,
        truncated: false,
        addedFromRemote: 0,
      };
    }
    const result = mergeSearchHits(
      hits,
      remote.hits,
      { field: searchSort.field, dir: searchSort.dir },
      GLOBAL_SEARCH_LIMIT,
      { localTotalMatches: totalMatches, localTruncated: truncated },
      pinnedIds,
    );
    const gateVisibleHits = hhpandaGateEnabled
      ? result.hits
      : result.hits.filter((hit) => !isHhpandaItem(hit));
    return {
      items: gateVisibleHits.map((hit) =>
        mapSearchHitToDriveItem(hit, t("drive.search_result")),
      ),
      totalMatches:
        totalMatches === undefined && result.addedFromRemote === 0
          ? undefined
          : result.totalMatches,
      truncated: result.truncated,
      addedFromRemote: result.addedFromRemote,
    };
  }, [
    hits,
    remote.hits,
    searchQuery,
    searchSort.field,
    searchSort.dir,
    totalMatches,
    truncated,
    t,
    pinnedIds,
    hhpandaGateEnabled,
  ]);

  return {
    searchQuery,
    setSearchQuery,
    globalSearchItems: merged.items,
    // Pass-through of the worker lifecycle so the view can tell an in-flight
    // request apart from a settled zero-hit result (S-03).
    searchStatus: status,
    searchLoading,
    // Cap bookkeeping (S-05). The 500-row cap is deliberate; these let the
    // view ADMIT the list is partial instead of presenting it as everything.
    searchTotalMatches: merged.totalMatches,
    searchTruncated: merged.truncated,
    searchMode,
    setSearchMode,
    searchSort,
    setSearchSort,
    retrySearch,
  };
}
