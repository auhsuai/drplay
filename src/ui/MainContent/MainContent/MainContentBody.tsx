import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RefObject } from "react";
import type { ParseKeys } from "i18next";
import type { Track } from "../../../types";
import type { VirtualItem } from "@tanstack/react-virtual";
import type { TabKey } from "../../../utils/driveConstants";
import { VIRTUAL_ROOT_ID } from "../../../utils/driveConstants";
import type { useDriveExplorer } from "../../../hooks/useDriveExplorer";
import type { SearchMode, SearchSort } from "../../../hooks/useDriveSearch";
import type { TelegramRootScanState } from "../../../hooks/useTelegramRootScan";
import { useMyDriveScope } from "../../../hooks/useMyDriveScope";
import { useDriveStore } from "../../../store/driveStore";
import { clearLocateReturnContext } from "../../../utils/locateReturn";
import {
  rootSource,
  rootSourceCategory,
  type RootSourceCategory,
} from "../../../utils/rootFolders";
import { useSearchSources } from "../../../hooks/useSearchSources";
import { isRootAllowedBySearchSources } from "../../../utils/searchSources";
import {
  buildWatchEntries,
  resolveMainBodyView,
  shouldHideListChrome,
} from "../utils/mainContentSelection";
import {
  VirtualizedSongList,
  type SongListPosition,
  type VirtualizedSongListHandle,
} from "../components/VirtualizedSongList";
import { TelegramScanStatus } from "../components/TelegramScanStatus";
import { HhpandaListingStatus } from "../components/HhpandaListingStatus";
import { SieutamphimListingStatus } from "../components/SieutamphimListingStatus";
import { Source3ListingStatus } from "../components/Source3ListingStatus";
import { SportsListingStatus } from "../components/SportsListingStatus";
import type { HhpandaListingRefreshState } from "../../../hooks/useHhpandaListingRefresh";
import type { StpListingRefreshState } from "../../../hooks/useSieutamphimListingRefresh";
import type { Source3ListingRefreshState } from "../../../hooks/useSource3ListingRefresh";
import type { SportsListingRefreshState } from "../../../hooks/useSportsListingRefresh";
import { useHhpandaGateEnabled } from "../../../hooks/useHhpandaGateEnabled";
import {
  parseSportsMatchFolderId,
  SPORTS_ROOT_ID,
} from "../../../utils/sportsRoot";
import { notifySportsHalftimeOnEnter } from "../../../utils/sportsNotification";
import { SportsMatchDetail } from "../components/SportsMatchDetail";
import { SportsRecordingsPanel } from "../../components/SportsRecordingsPanel";
import { SportsRootTabs } from "../../components/SportsRootTabs";
import {
  setSportsRootTab,
  useSportsRootTab,
} from "../../../utils/sportsRootTab";
import { OmniboxResultRow } from "../components/OmniboxResultRow";
import type { OmniboxState } from "../../../hooks/useOmnibox";
import { HhpandaSearchSection } from "../components/HhpandaSearchSection";
import { SearchErrorBox } from "../components/SearchErrorBox";
import type { HhpandaSearchState } from "../../../hooks/useHhpandaSearch";
import type { HhpandaShowSummary } from "../../../utils/hhpandaApi";
import { SieutamphimSearchSection } from "../components/SieutamphimSearchSection";
import type { StpSearchState } from "../../../hooks/useSieutamphimSearch";
import type { StpShowSummary } from "../../../utils/sieutamphimApi";
import { Source3SearchSection } from "../components/Source3SearchSection";
import type { Source3SearchState } from "../../../hooks/useSource3Search";
import type { Source3ShowSummary } from "../../../utils/source3Api";
import { PaginationControls } from "../components/PaginationControls";
import { SkeletonRowList } from "../../components/Skeleton";
import { SkeletonTransition } from "../../components/SkeletonTransition";
import { searchLoadingIndicator } from "../utils/searchStatus";
import { useListLiveAnnouncement } from "./useListLiveAnnouncement";
import {
  groupSearchResults,
  type SearchResultTreeInfo,
} from "../../../search/groupSearchResults";
import { useSearchFilePaths } from "../../../hooks/useSearchFilePaths";
import { useWatchBarProgress } from "../hooks/watchBarProgress";
import { useListColumnsConfig } from "../../../hooks/useListColumnsConfig";
import { HEADER_CHROME_HEIGHT_PX } from "../hooks/useSkeletonRows";
import { CircleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";

interface ListingRefreshA11yState {
  active: boolean;
  loading: boolean;
  error: boolean;
  refreshing: boolean;
  unopenable?: boolean | undefined;
  openFailed?: boolean | undefined;
}

function listingRefreshBusy(
  refresh: ListingRefreshA11yState | undefined,
): boolean {
  return refresh?.active === true && (refresh.loading || refresh.refreshing);
}

function listingRefreshErrorKey(
  refresh: ListingRefreshA11yState | undefined,
  keys: {
    loadFailed: ParseKeys;
    unopenable?: ParseKeys | undefined;
    openFailed?: ParseKeys | undefined;
  },
): ParseKeys | null {
  if (refresh?.active !== true) return null;
  if (refresh.unopenable === true && keys.unopenable !== undefined) {
    return keys.unopenable;
  }
  if (refresh.openFailed === true && keys.openFailed !== undefined) {
    return keys.openFailed;
  }
  return refresh.error ? keys.loadFailed : null;
}

interface MainContentBodyProps {
  activeTab: TabKey;
  explorer: ReturnType<typeof useDriveExplorer>;
  telegramScan: TelegramRootScanState;
  hasSearchQuery: boolean;
  isLoading: boolean;
  isListingPending: boolean;
  listingError: boolean;
  skeletonRows: number;
  isVirtualRoot: boolean;
  isTelegramForumListing: boolean;
  effectiveSourceFilter: RootSourceCategory[];
  googleConnected: boolean;
  telegramConnected: boolean;
  token: string | null;
  currentFolderId: string;
  currentFolderName: string;
  folderHistory: { id: string; name: string }[];
  highlightedFileId?:
    { id: string; ts: number; folderId: string } | null | undefined;
  flashTarget?: { id: string; ts: number } | null | undefined;
  currentTrack?: Track | null | undefined;
  isPlaying: boolean;
  sortOption: string;
  debugTotalPages: number | null;
  sharedContext: boolean;
  mainRef: RefObject<HTMLElement | null>;
  virtualizedListRef: RefObject<VirtualizedSongListHandle | null>;
  onActiveItemChange?: ((itemId: string | null) => void) | undefined;
  omnibox: OmniboxState;
  onOmniboxActivate: () => void;
  onOmniboxAddToRoot: () => void;
  hhpandaSearch: HhpandaSearchState;
  onHhpandaShowSelect: (show: HhpandaShowSummary) => void;
  stpSearch: StpSearchState;
  onStpShowSelect: (show: StpShowSummary) => void;
  source3Search: Source3SearchState;
  onSource3ShowSelect: (show: Source3ShowSummary) => void;
  hhpandaRefresh?: HhpandaListingRefreshState | undefined;
  stpRefresh?: StpListingRefreshState | undefined;
  source3Refresh?: Source3ListingRefreshState | undefined;
  sportsRefresh?: SportsListingRefreshState | undefined;
  onPlay: (track: Track, contextQueue?: Track[]) => void;
  onOpenFolder: (id: string, name: string) => void;
  onRefresh: () => void;
  onRemoveItem?: ((id: string) => void) | undefined;
  onBulkMoveClick: () => void;
  onBulkDeleteClick: () => void;
  onBulkDownloadClick: () => void;
  onBulkAddToQueueClick: () => void;
  onBulkAddToPlaylist: (playlistId: string) => Promise<void>;
  onBulkCopyClick: () => void;
  onBulkCopyToTelegramClick?: (() => void) | undefined;
  onOpenSearchSettings: () => void;
}

export function MainContentBody({
  activeTab,
  explorer,
  telegramScan,
  hasSearchQuery,
  isLoading,
  isListingPending,
  listingError,
  skeletonRows,
  isVirtualRoot,
  isTelegramForumListing,
  effectiveSourceFilter,
  googleConnected,
  telegramConnected,
  token,
  currentFolderId,
  currentFolderName,
  folderHistory,
  highlightedFileId,
  flashTarget,
  currentTrack,
  isPlaying,
  sortOption,
  debugTotalPages,
  sharedContext,
  mainRef,
  virtualizedListRef,
  onActiveItemChange,
  omnibox,
  onOmniboxActivate,
  onOmniboxAddToRoot,
  hhpandaSearch,
  onHhpandaShowSelect,
  stpSearch,
  onStpShowSelect,
  source3Search,
  onSource3ShowSelect,
  hhpandaRefresh,
  stpRefresh,
  source3Refresh,
  sportsRefresh,
  onPlay,
  onOpenFolder,
  onRefresh,
  onRemoveItem,
  onBulkMoveClick,
  onBulkDeleteClick,
  onBulkDownloadClick,
  onBulkAddToQueueClick,
  onBulkAddToPlaylist,
  onBulkCopyClick,
  onBulkCopyToTelegramClick,
  onOpenSearchSettings,
}: MainContentBodyProps) {
  const { t } = useTranslation();
  const [columnsConfig] = useListColumnsConfig();
  const hhpandaGateEnabled = useHhpandaGateEnabled();
  const [searchSources] = useSearchSources();
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const allSearchSourcesOff =
    !searchSources.web && !searchSources.drive && !searchSources.telegram;
  const noSearchSources =
    isVirtualRoot && hasSearchQuery && allSearchSourcesOff;
  const webSourceEnabled = !isVirtualRoot || searchSources.web;
  const isSportsRootView =
    hhpandaGateEnabled && currentFolderId === SPORTS_ROOT_ID;
  const sportsTab = useSportsRootTab();
  const sportsMatchDetailId =
    hhpandaGateEnabled && !hasSearchQuery
      ? parseSportsMatchFolderId(currentFolderId)
      : null;

  // Entering the sports root during half-time shows one notice per match
  // (deduped in sportsNotification; gate OFF never toasts).
  const sportsMatches = useMemo(
    () =>
      explorer.currentItems
        .map((item) => item.sportsMatch)
        .filter((match) => match !== undefined),
    [explorer.currentItems],
  );
  useEffect(() => {
    if (!isSportsRootView || sportsMatches.length === 0) return;
    notifySportsHalftimeOnEnter(sportsMatches);
  }, [isSportsRootView, sportsMatches]);

  const displayedItems = useMemo(() => {
    const filtered =
      !isVirtualRoot || effectiveSourceFilter.length === 0
        ? explorer.currentItems
        : explorer.currentItems.filter((item) =>
            effectiveSourceFilter.includes(
              rootSourceCategory(item.sourceKind ?? "google"),
            ),
          );
    if (!isVirtualRoot) return filtered;
    return filtered.map((item) => {
      if (!item.isFolder || item.parentId !== VIRTUAL_ROOT_ID) return item;
      const source = item.sourceKind ?? "google";
      const needsLogin =
        ((source === "google" || source === "shared") && !googleConnected) ||
        (source === "telegram" && !telegramConnected);
      if (!needsLogin) return item;
      return { ...item, needsLogin: true };
    });
  }, [
    explorer.currentItems,
    isVirtualRoot,
    effectiveSourceFilter,
    googleConnected,
    telegramConnected,
  ]);
  // Search-only display structure: nest child folders under parents present
  // in the same result set without changing the ranking of top-level groups.
  // Files are always flat and keep their ranked top-level position.
  const displayedSearchEntries = useMemo(
    () => (hasSearchQuery ? groupSearchResults(displayedItems) : null),
    [displayedItems, hasSearchQuery],
  );
  const listItems = useMemo(
    () =>
      displayedSearchEntries === null
        ? displayedItems
        : displayedSearchEntries.map((entry) => entry.item),
    [displayedSearchEntries, displayedItems],
  );
  // Containing-folder paths for search file rows (resolved async from the
  // mirror/root boundary; display-only, ranking and tree grouping untouched).
  const filePathsById = useSearchFilePaths(
    displayedItems,
    hasSearchQuery,
    token,
  );
  const treeMetaById = useMemo<
    ReadonlyMap<string, SearchResultTreeInfo> | undefined
  >(() => {
    if (displayedSearchEntries === null) return undefined;
    const meta = new Map<string, SearchResultTreeInfo>();
    for (const entry of displayedSearchEntries) {
      meta.set(entry.item.id, {
        depth: entry.depth,
        hasParent: entry.hasParent,
        hasChildren: entry.hasChildren,
        isLastChild: entry.isLastChild,
      });
    }
    return meta;
  }, [displayedSearchEntries]);

  // Watch bar for the listing: ONE bulk IDB read for the whole page (the hook
  // keys on the id set, so liveQuery churn does not re-read), gated by the My
  // Drive / media toggles. Folders have no watch position and are skipped.
  const watchEntries = useMemo(
    () => buildWatchEntries(explorer.currentItems),
    [explorer.currentItems],
  );
  const watchProgressById = useWatchBarProgress("myDrive", watchEntries);

  // --- Tab-switch scroll restore (My Drive) ------------------------------
  // TabContentRouter unmounts this whole view when the user opens another tab,
  // so the `<main>` scroller and the virtualizer die with it. The list reports
  // its resting position (debounced) plus a final one on unmount; this record
  // is the only thing that survives, and the next mount replays it through the
  // virtualizer's one-shot initialOffset / initialMeasurementsCache options.
  const myDriveScope = useMyDriveScope(currentFolderId);
  const setMyDriveScroll = useDriveStore((state) => state.setMyDriveScroll);

  // Read the record ONCE per mount, before anything can write to it: the
  // virtualizer consumes these options on its own first measurement pass, and
  // a value produced later by this same mount must never feed back into the
  // instance that is already alive. The identity it was captured for rides
  // along, so a folder/page/sort change BEFORE the rows arrive cannot replay a
  // position that belongs to a listing the user already left.
  const [restoreCandidate] = useState<{
    scope: string;
    page: number;
    sortOption: string;
    offset: number;
    snapshot: VirtualItem[];
  } | null>(() => {
    const record = useDriveStore.getState().myDriveScroll;
    if (record === null) return null;
    // Restore only when the record describes exactly the rows about to be
    // rendered: same account+folder, same page, same sort, plain listing.
    if (
      record.scope !== myDriveScope ||
      record.page !== explorer.currentPage ||
      record.sortOption !== sortOption ||
      record.searchQuery !== "" ||
      record.offset <= 0
    ) {
      return null;
    }
    // A live highlight for THIS folder owns the viewport: the user asked to be
    // taken to a specific row, which outranks a remembered offset.
    if (
      highlightedFileId != null &&
      highlightedFileId.folderId === currentFolderId
    ) {
      return null;
    }
    return {
      scope: record.scope,
      page: record.page,
      sortOption: record.sortOption,
      offset: record.offset,
      snapshot: record.snapshot,
    };
  });

  // The saved position is for the FIRST list this mount renders. Once that
  // list is on screen it has already consumed the options, so later renders
  // (and any later remount of the list — an empty folder that fills in, or a
  // result-set change) must not resurrect a position the user has left. An
  // empty folder at mount keeps the value, so "rows arrive late" still
  // restores. A ref, not state: handing the position over is not a reason to
  // re-render.
  const restoreConsumedRef = useRef(false);
  const hasListRows = explorer.filteredItems.length > 0;
  React.useEffect(() => {
    if (hasListRows) restoreConsumedRef.current = true;
  }, [hasListRows]);
  /* eslint-disable react-hooks/refs -- pre-existing consume-once latch read during render, moved unchanged */
  const restoreStillApplies =
    !restoreConsumedRef.current &&
    restoreCandidate !== null &&
    restoreCandidate.scope === myDriveScope &&
    restoreCandidate.page === explorer.currentPage &&
    restoreCandidate.sortOption === sortOption;
  const restoreForList = restoreStillApplies
    ? { offset: restoreCandidate.offset, snapshot: restoreCandidate.snapshot }
    : null;
  /* eslint-enable react-hooks/refs */

  const handlePositionChange = useCallback(
    (position: SongListPosition) => {
      setMyDriveScroll({
        scope: myDriveScope,
        page: explorer.currentPage,
        sortOption,
        // A search result set is a different listing: record it verbatim so a
        // restore can tell it apart from the plain folder listing ("").
        searchQuery: explorer.searchQuery,
        offset: position.offset,
        snapshot: position.snapshot,
      });
    },
    [
      myDriveScope,
      explorer.currentPage,
      explorer.searchQuery,
      setMyDriveScroll,
      sortOption,
    ],
  );

  // Latest-ref pattern: card rows are memoized and SongCard's comparator
  // deliberately ignores callback props (SongCard.tsx:258-273), so a mounted
  // card keeps the callback from its last render. Keeping handlePlay identity
  // stable (deps []) and reading the listing through a ref updated on every
  // commit means the queue is built from the CURRENT filteredItems at click
  // time instead of a stale closure snapshot (Dexie writes / delta sync
  // re-emit filteredItems as a new array without changing the mounted cards).
  const playContextRef = useRef({
    filteredItems: explorer.filteredItems,
    onPlay,
  });
  React.useEffect(() => {
    playContextRef.current = {
      filteredItems: explorer.filteredItems,
      onPlay,
    };
  });
  const handlePlay = useCallback((t: Track) => {
    // Opening/playing a file is manual navigation: the pre-locate context is
    // stale now.
    clearLocateReturnContext();
    const { filteredItems, onPlay: play } = playContextRef.current;
    play(
      t,
      filteredItems
        .filter((f) => !f.isFolder && f.trackInfo)
        .map((f) => f.trackInfo as Track),
    );
  }, []);

  const searchSort = explorer.searchSort as SearchSort | undefined;
  // S-03 / hybrid search: ONE loading flag for the search spinner. The hook
  // already collapsed "local worker pending OR remote Drive pending" into it,
  // so the view needs no provenance (which source answered) and must never
  // derive a second one. Runtime guard (`as boolean | undefined`, `=== true`)
  // keeps mocked explorers that predate the field rendering as settled.
  const searchLoadingField = explorer.searchLoading as boolean | undefined;
  const isSearchLoading = searchLoadingField === true;
  // Slice 2.3b: a filtered-off local source must not light the one indicator.
  // Drive/Telegram are always possible when enabled; web-only roots count via
  // the configured root list (default Root Folders search is web-only).
  const localSearchSourceEnabled =
    !isVirtualRoot ||
    searchSources.drive ||
    searchSources.telegram ||
    rootFolders.some((root) =>
      isRootAllowedBySearchSources(rootSource(root), searchSources),
    );
  const effectiveSearchLoading =
    (isSearchLoading && localSearchSourceEnabled) || omnibox.isPending;
  const hasOmniboxRow = omnibox.target !== null || omnibox.errorCode !== null;
  const hasHhpandaSearch =
    webSourceEnabled &&
    hhpandaSearch.status === "success" &&
    hhpandaSearch.items.length > 0;
  const hasStpSearch =
    webSourceEnabled &&
    stpSearch.status === "success" &&
    stpSearch.items.length > 0;
  const hasSource3Search =
    webSourceEnabled &&
    source3Search.status === "success" &&
    source3Search.items.length > 0;
  // One search indicator for the whole view: primary local/Drive/Telegram
  // search plus all three web searches, OR-ed only for sources still enabled.
  const webSearchLoading =
    webSourceEnabled &&
    (hhpandaSearch.status === "loading" ||
      stpSearch.status === "loading" ||
      source3Search.status === "loading");
  const anySearchLoading = effectiveSearchLoading || webSearchLoading;
  const isGlobalSearch = isVirtualRoot && hasSearchQuery;
  const anyWebSearchError =
    webSourceEnabled &&
    (hhpandaSearch.status === "error" ||
      stpSearch.status === "error" ||
      source3Search.status === "error");
  const anySearchHits =
    explorer.filteredItems.length > 0 ||
    hasOmniboxRow ||
    hasHhpandaSearch ||
    hasStpSearch ||
    hasSource3Search;
  // Global web search shows ONE shared error only when nothing at all arrived
  // and every search settled; if any source has hits the user has something to
  // view instead of an error box.
  const showGlobalWebError =
    isGlobalSearch && anyWebSearchError && !anySearchHits && !anySearchLoading;
  const retryPrimarySearch = explorer.retrySearch as (() => void) | undefined;
  const handleRetryAllSearches = () => {
    hhpandaSearch.retry?.();
    stpSearch.retry?.();
    source3Search.retry?.();
    retryPrimarySearch?.();
  };

  // Slice 3.4: background refresh/search is silent visually, so expose it as
  // aria-busy on the list grid and announce only the settled outcome.
  const activeRefreshErrorKey =
    listingRefreshErrorKey(hhpandaRefresh, {
      loadFailed: "hhpanda.load_failed",
    }) ??
    listingRefreshErrorKey(stpRefresh, {
      loadFailed: "stp.load_failed",
      unopenable: "stp.show_unopenable",
      openFailed: "stp.show_open_failed",
    }) ??
    listingRefreshErrorKey(source3Refresh, {
      loadFailed: "source3.load_failed",
      unopenable: "source3.show_unopenable",
      openFailed: "source3.show_open_failed",
    }) ??
    listingRefreshErrorKey(sportsRefresh, {
      loadFailed: "sports.load_failed",
    });
  const listingRefreshIsBusy =
    listingRefreshBusy(hhpandaRefresh) ||
    listingRefreshBusy(stpRefresh) ||
    listingRefreshBusy(source3Refresh) ||
    listingRefreshBusy(sportsRefresh);
  const telegramScanInProgress =
    telegramScan.isTelegramRoot &&
    telegramScan.peerId !== null &&
    (telegramScan.phase === "scanning" ||
      telegramScan.phase === "waiting" ||
      telegramScan.phase === "paused");
  const isListBusy =
    listingRefreshIsBusy || anySearchLoading || telegramScanInProgress;
  const liveErrorKey: ParseKeys | null =
    activeRefreshErrorKey ??
    (listingError ? "drive.listing_error" : null) ??
    (anyWebSearchError || explorer.searchStatus === "error"
      ? "drive.search_error"
      : null) ??
    (telegramScan.isTelegramRoot &&
    telegramScan.peerId !== null &&
    telegramScan.phase === "error"
      ? "telegram_root.error"
      : null);
  const liveAnnouncement = useListLiveAnnouncement({
    busy: isListBusy,
    errorKey: liveErrorKey,
    updatedKey: "common.updated",
  });
  // Transition identity for the content area. Folder view keys on the folder;
  // the active search view keys on the visible result generation (trimmed
  // query + mode + sort + ordered ids) so results appearing/replacing replay
  // the shared fade/slide, while the pending spinner keeps ONE stable key so
  // typing does not replay on every keystroke and a settled zero-hit view
  // still animates when the query changes. Unrelated re-renders (selection,
  // metadata) keep the same ids/query and never replay.
  const trimmedSearchQuery = explorer.searchQuery.trim();
  const searchResultsSignature = useMemo(
    () => explorer.filteredItems.map((item) => item.id).join("\u0000"),
    [explorer.filteredItems],
  );
  const searchModeField = explorer.searchMode as SearchMode | undefined;
  const searchModeKey = searchModeField ?? "global";
  const searchSortKey = searchSort
    ? `${searchSort.field}:${searchSort.dir}`
    : "relevance:desc";
  const contentKey = !hasSearchQuery
    ? `folder:${currentFolderId}`
    : noSearchSources
      ? `search-sources-empty:${trimmedSearchQuery}`
      : explorer.filteredItems.length > 0
        ? `search-results:${trimmedSearchQuery}:${searchModeKey}:${searchSortKey}:${searchResultsSignature}`
        : anySearchLoading
          ? `search-pending:${searchModeKey}`
          : `search-empty:${trimmedSearchQuery}:${searchModeKey}:${searchSortKey}`;
  // S-05: the result cap is deliberate, so the UI must ADMIT that the list is
  // partial instead of presenting the derived page count as everything. Both
  // members are runtime-guarded (`as boolean | undefined`) so mocked explorers
  // that predate them render exactly as today.
  const searchTruncatedField = explorer.searchTruncated as boolean | undefined;
  const searchTotalMatchesField = explorer.searchTotalMatches;
  // The notice only makes sense for an ACTIVE search with a known total: a
  // missing total means the frame did not report one, and inventing a number
  // would be worse than saying nothing.
  // The worker's total counts pre-display-filter matches; while a persistent
  // display filter is active that figure would leak a hidden count.
  const displayFilterActiveField = explorer.displayFilterActive as
    boolean | undefined;
  const isSearchTruncated =
    hasSearchQuery &&
    searchTruncatedField === true &&
    typeof searchTotalMatchesField === "number" &&
    displayFilterActiveField !== true;

  const bodyView = resolveMainBodyView({
    activeTab,
    isSearchLoading: noSearchSources ? false : anySearchLoading,
    filteredItemCount: noSearchSources
      ? 0
      : explorer.filteredItems.length +
        (hasOmniboxRow ? 1 : 0) +
        (hasHhpandaSearch ? 1 : 0) +
        (hasStpSearch ? 1 : 0) +
        (hasSource3Search ? 1 : 0),
    hasSearchQuery,
    listingError,
    isTelegramRoot: telegramScan.isTelegramRoot,
    telegramPeerId: telegramScan.peerId,
    telegramPhase: telegramScan.phase,
  });
  const hideListChrome = shouldHideListChrome(
    isVirtualRoot,
    isTelegramForumListing,
    hasSearchQuery,
  );

  return (
    <div
      data-drop-region
      className="pl-8 pr-4 pb-6 pt-4"
      style={{
        minHeight: `calc(100% - ${String(HEADER_CHROME_HEIGHT_PX)}px)`,
      }}
    >
      <div
        aria-live="polite"
        aria-atomic="true"
        data-testid="main-content-live-status"
        className="sr-only"
      >
        {liveAnnouncement}
      </div>
      {!hasSearchQuery && (
        <TelegramScanStatus scan={telegramScan} hasRows={hasListRows} />
      )}
      {sportsMatchDetailId !== null ? (
        <SportsMatchDetail
          key={sportsMatchDetailId}
          matchId={sportsMatchDetailId}
          fallbackName={currentFolderName}
          onPlay={onPlay}
        />
      ) : (
        <>
          {isSportsRootView && !hasSearchQuery ? (
            <SportsRootTabs value={sportsTab} onChange={setSportsRootTab} />
          ) : null}
          {isSportsRootView && !hasSearchQuery && sportsTab === "recordings" ? (
            <SportsRecordingsPanel onPlay={handlePlay} />
          ) : (
            <>
              {!hasSearchQuery && (
                <>
                  <HhpandaListingStatus
                    currentFolderId={currentFolderId}
                    refresh={hhpandaRefresh}
                  />
                  <SieutamphimListingStatus
                    currentFolderId={currentFolderId}
                    refresh={stpRefresh}
                  />
                  <Source3ListingStatus
                    currentFolderId={currentFolderId}
                    refresh={source3Refresh}
                  />
                  <SportsListingStatus
                    currentFolderId={currentFolderId}
                    refresh={sportsRefresh}
                  />
                </>
              )}
              {bodyView.kind === "settings" ? (
                <div className="text-gray-500">{t("settings.coming_soon")}</div>
              ) : (
                <>
                  {hasSearchQuery ? (
                    // Fixed-height slot so showing/hiding the ONE search indicator
                    // never shifts the list below it.
                    <div
                      data-testid="search-loading-slot"
                      className="h-7 flex items-center justify-center"
                    >
                      {anySearchLoading ? searchLoadingIndicator(t, "") : null}
                    </div>
                  ) : null}
                  {/* Deterministic skeleton: SkeletonRowList keeps its natural row
                height (72px) + 12px gap and useSkeletonRows() already returns
                enough rows to cover the region. No percentage-derived wrapper
                and no flex-1 stretching — that relied on the WebView resolving
                min-height:calc(100% - 140px) inside the auto-height
                [data-drop-region] container. isListingPending (Dexie mirror not
                answered yet) shares the same skeleton contract as isLoading and
                crossfades to the list without remounting the scroll container. */}
                  <SkeletonTransition
                    loading={
                      (isLoading || isListingPending) && !noSearchSources
                    }
                    contentKey={contentKey}
                    onRetry={onRefresh}
                    data-testid="main-content-transition"
                    skeleton={
                      <div role="status" aria-label={t("loading")}>
                        <SkeletonRowList rows={skeletonRows} />
                      </div>
                    }
                  >
                    {bodyView.kind === "empty" ? (
                      // A search half still in flight owns this frame: the result set
                      // is unknown, so neither "no results" nor "no audio" is truthful
                      // (S-03) — skeleton rows plus the single indicator above.
                      bodyView.reason === "search-loading" ? (
                        <div role="status" aria-label={t("loading")}>
                          <SkeletonRowList rows={skeletonRows} />
                        </div>
                      ) : (
                        <div className="text-gray-500 py-10 text-center">
                          {bodyView.reason === "search-empty" ? (
                            noSearchSources ? (
                              <div
                                data-testid="search-sources-empty"
                                className="flex flex-col items-center gap-3"
                              >
                                <p>{t("search.sources_empty")}</p>
                                <p className="text-sm text-gray-400 dark:text-gray-500">
                                  {t("search.sources_empty_hint")}
                                </p>
                                <button
                                  type="button"
                                  data-testid="search-sources-open-settings"
                                  onClick={onOpenSearchSettings}
                                  className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-colors"
                                >
                                  {t("search.open_settings")}
                                </button>
                              </div>
                            ) : showGlobalWebError ? (
                              <SearchErrorBox
                                testId="web-search-error"
                                message={t("drive.search_error")}
                                onRetry={handleRetryAllSearches}
                              />
                            ) : (
                              t("drive.no_search_results")
                            )
                          ) : bodyView.reason === "listing-error" ? (
                            <div className="flex flex-col items-center gap-3">
                              <p className="flex items-center gap-2 text-red-500">
                                <CircleAlert
                                  className="w-4 h-4 shrink-0"
                                  aria-hidden
                                />
                                {t("drive.listing_error")}
                              </p>
                              <button
                                type="button"
                                onClick={onRefresh}
                                className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-colors"
                              >
                                {t("common.retry")}
                              </button>
                            </div>
                          ) : bodyView.reason === "telegram-empty" ? (
                            t("telegram_root.empty")
                          ) : bodyView.reason ===
                            "telegram-scanning" ? null : isSportsRootView ? (
                            t("sports.empty")
                          ) : (
                            t("drive.no_audio")
                          )}
                        </div>
                      )
                    ) : (
                      <>
                        {isSearchTruncated ? (
                          // S-05: the cap is deliberate (perf), so the counter above is NOT
                          // a total. Say so explicitly instead of letting "10 pages" read
                          // as "everything". `filteredItems.length` is the number of hits
                          // that actually arrived (the capped set).
                          <div
                            data-testid="search-truncated-notice"
                            role="status"
                            className="text-gray-500 pb-3 text-center text-sm"
                          >
                            {t("drive.results_truncated", {
                              shown: explorer.filteredItems.length,
                              total: searchTotalMatchesField,
                              count: searchTotalMatchesField,
                            })}
                          </div>
                        ) : null}
                        {hasOmniboxRow ? (
                          <OmniboxResultRow
                            target={omnibox.target}
                            errorCode={omnibox.errorCode}
                            onActivate={onOmniboxActivate}
                            onAddToRoot={onOmniboxAddToRoot}
                          />
                        ) : null}
                        {hasHhpandaSearch ||
                        (!isGlobalSearch &&
                          hhpandaSearch.status === "error") ? (
                          <HhpandaSearchSection
                            state={hhpandaSearch}
                            onSelect={onHhpandaShowSelect}
                            onRetry={hhpandaSearch.retry}
                            showSourceBadge={isGlobalSearch}
                          />
                        ) : null}
                        {hasStpSearch ||
                        (!isGlobalSearch && stpSearch.status === "error") ? (
                          <SieutamphimSearchSection
                            state={stpSearch}
                            onSelect={onStpShowSelect}
                            onRetry={stpSearch.retry}
                            showSourceBadge={isGlobalSearch}
                          />
                        ) : null}
                        {hasSource3Search ||
                        (!isGlobalSearch &&
                          source3Search.status === "error") ? (
                          <Source3SearchSection
                            state={source3Search}
                            onSelect={onSource3ShowSelect}
                            onRetry={source3Search.retry}
                            showSourceBadge={isGlobalSearch}
                          />
                        ) : null}
                        <VirtualizedSongList
                          ref={virtualizedListRef}
                          scrollElementRef={mainRef}
                          items={listItems}
                          treeMetaById={treeMetaById}
                          filePathsById={filePathsById}
                          onPlay={handlePlay}
                          onOpenFolder={onOpenFolder}
                          token={token}
                          currentFolderId={currentFolderId}
                          currentFolderName={currentFolderName}
                          folderHistory={folderHistory}
                          flashTarget={flashTarget}
                          currentTrackId={currentTrack?.id}
                          isPlaying={isPlaying}
                          onRefresh={onRefresh}
                          onRemoveItem={onRemoveItem}
                          restorePosition={restoreForList}
                          onPositionChange={handlePositionChange}
                          onActiveItemChange={onActiveItemChange}
                          watchProgressById={watchProgressById}
                          isSelectionMode={explorer.isSelectionMode}
                          selectedIds={explorer.selectedIds}
                          onToggleSelection={explorer.handleToggleSelection}
                          onEnableSelectionMode={
                            explorer.handleEnableSelectionMode
                          }
                          onSelectionClick={explorer.handleSelectionClick}
                          onBulkMoveClick={onBulkMoveClick}
                          onBulkDeleteClick={onBulkDeleteClick}
                          onBulkDownloadClick={onBulkDownloadClick}
                          onBulkAddToQueueClick={onBulkAddToQueueClick}
                          onBulkAddToPlaylist={onBulkAddToPlaylist}
                          onBulkCopyClick={onBulkCopyClick}
                          onBulkCopyToTelegramClick={onBulkCopyToTelegramClick}
                          hideRowMenus={hideListChrome}
                          hideRowColumns={hideListChrome}
                          sharedContext={sharedContext}
                          columnsConfig={columnsConfig}
                          ariaBusy={isListBusy}
                        />

                        <div
                          data-testid="main-pagination-chrome"
                          className="sticky bottom-0 py-1 transition-opacity duration-200"
                        >
                          <PaginationControls
                            currentPage={explorer.currentPage}
                            totalPages={debugTotalPages ?? explorer.totalPages}
                            setCurrentPage={explorer.setCurrentPage}
                            onScrollTop={() =>
                              virtualizedListRef.current?.scrollToIndex(0, {
                                align: "start",
                              })
                            }
                          />
                        </div>
                      </>
                    )}
                  </SkeletonTransition>
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
