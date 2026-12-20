import React, { useRef, useEffect, useCallback, useState } from "react";
import type { Track } from "../../../types";
import { useTranslation } from "react-i18next";
import type { VirtualItem } from "@tanstack/react-virtual";
import { FolderSelectionScreen } from "../../FolderSelection/FolderSelectionScreen";

import { clearPrefetchedStreams } from "../../../utils/streamPrefetcher";
import { VIRTUAL_ROOT_ID, type TabKey } from "../../../utils/driveConstants";
import {
  buildWatchEntries,
  resetSourceFilter,
  resolveMainBodyView,
  shouldHideListChrome,
} from "../utils/mainContentSelection";

import {
  VirtualizedSongList,
  type SongListPosition,
  type VirtualizedSongListHandle,
} from "../components/VirtualizedSongList";
import { BulkDeleteConfirmModal } from "../components/BulkDeleteConfirmModal";
import { NewFolderModal } from "../components/NewFolderModal";

import { useDriveExplorer } from "../../../hooks/useDriveExplorer";
import { useMyDriveScope } from "../../../hooks/useMyDriveScope";
import { useBulkDownload } from "../../../hooks/useBulkDownload";
import { DownloadToast } from "../../components/MoreMenu/DownloadToast";
import { MainContentSurfaces } from "../components/MainContentSurfaces";
import { CircleAlert } from "lucide-react";
import { useDriveStore } from "../../../store/driveStore";
import type { SearchMode, SearchSort } from "../../../hooks/useDriveSearch";
import {
  useSkeletonRows,
  HEADER_CHROME_HEIGHT_PX,
} from "../hooks/useSkeletonRows";
import { useHighlightScroll } from "../hooks/useHighlightScroll";
import { useMainContentKeyboard } from "../hooks/useMainContentKeyboard";
import { useLibraryCommandBridge } from "../hooks/useLibraryCommandBridge";
import { useWatchBarProgress } from "../hooks/watchBarProgress";
import { useCurrentFolderPermissions } from "../../../hooks/useCurrentFolderPermissions";
import { useTelegramRootScan } from "../../../hooks/useTelegramRootScan";
import { canApplySelectionAction } from "../../../utils/rootPermissions";
import { rootSource, type RootSource } from "../../../utils/rootFolders";
import { useAuthStore } from "../../../store/authStore";
import { isTelegramTrack } from "../../../utils/telegram";
import { telegramCopyInputForTrack } from "../../../utils/telegramLinks";
import { enqueueTelegramCopyTracks } from "../../../utils/telegramCopyEnqueue";
import { appendTracksToQueue } from "../../../store/queueOps";
import { addTracksToPlaylist } from "../../../utils/playlistBulkAdd";
import { requestUploadPanel } from "../../../utils/uploadPanelRequest";
import { captureError } from "../../../utils/errorLog";
import { showErrorToast, showSuccessToast } from "../../../utils/simpleToast";

import { MainHeaderChrome } from "../components/MainHeaderChrome";
import { TelegramScanStatus } from "../components/TelegramScanStatus";
import { RootSourceFilterBar } from "../components/RootSourceFilterBar";
import { PaginationControls } from "../components/PaginationControls";
import { SkeletonRowList } from "../../components/Skeleton";
import { SkeletonTransition } from "../../components/SkeletonTransition";
import { DEBUG_EVENTS, onDebugEvent } from "../../debug/debugEvents";
import {
  searchSortToString,
  searchSortFromString,
} from "../utils/searchSortWire";
import { searchLoadingIndicator } from "../utils/searchStatus";
import {
  groupSearchResults,
  type SearchResultTreeInfo,
} from "../../../search/groupSearchResults";
import { useSearchFilePaths } from "../../../hooks/useSearchFilePaths";

interface MainContentProps {
  activeTab: TabKey;
  onPlay: (track: Track, contextQueue?: Track[]) => void;
  isLoading: boolean;
  onOpenFolder: (id: string, name: string) => void;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
  token: string | null;
  currentFolderId: string;
  highlightedFileId?: { id: string; ts: number; folderId: string } | null;
  onRefresh: () => void;
  onRemoveItem?: (id: string) => void;
  currentTrack?: Track | null;
  /** True while the current track is actually playing (vs paused). */
  isPlaying?: boolean | undefined;
  sortOption?: string;
  onSortChange?: (option: string) => void;
  // True while the fullscreen NowPlaying overlay is open (plumbed from App):
  // Backspace must not navigate behind it. Optional so existing call sites
  // and tests keep compiling; absent means "overlay closed".
  isNowPlayingOpen?: boolean;
}

export const MainContent = React.memo(function MainContent({
  activeTab,
  onPlay,
  isLoading,
  onOpenFolder,
  onBack,
  hasHistory,
  folderHistory,
  currentFolderName,
  currentFolderId,
  onBreadcrumbClick,
  token,
  highlightedFileId,
  onRefresh,
  onRemoveItem,
  currentTrack,
  isPlaying = false,
  sortOption = "name_natural",
  onSortChange,
  isNowPlayingOpen = false,
}: MainContentProps) {
  const { t } = useTranslation();
  const isInitialMount = useRef(true);
  const mainRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [showNewFolderModal, setShowNewFolderModal] = React.useState(false);
  const [showBulkMoveScreen, setShowBulkMoveScreen] = React.useState(false);
  const [showBulkCopyScreen, setShowBulkCopyScreen] = React.useState(false);
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] =
    React.useState(false);
  const googleConnected = useAuthStore((state) => state.googleConnected);
  const telegramConnected = useAuthStore((state) => state.telegramConnected);
  const googleAvailable = googleConnected && token !== null;
  // DEV-only override (Ctrl+Shift+D panel → "Pagination"): totalPages is
  // DERIVED from real data (Math.ceil(filteredItems.length / ITEMS_PER_PAGE)),
  // so it cannot be set directly — a local override forces the controls to
  // render while the real setCurrentPage stays wired underneath.
  const [debugTotalPages, setDebugTotalPages] = React.useState<number | null>(
    null,
  );

  const skeletonRows = useSkeletonRows();
  // A failed folder listing is an error state, not an empty folder — the
  // empty branch below renders the retry UI from this flag.
  const listingError = useDriveStore((state) => state.listingError);

  const explorer = useDriveExplorer(
    currentFolderId,
    currentFolderName,
    token,
    onRefresh,
    onRemoveItem,
    sortOption,
  );
  const isVirtualRoot = explorer.isVirtualRoot;
  // S-04: the empty-state label must use the SAME trimmed condition the data
  // selection uses — a whitespace-only query is not a search. The cast matches
  // the `searchSort` precedent below: typed always-present, sometimes absent
  // on mocked explorers, so the fallback keeps them on today's behavior.
  const hasSearchQueryField = explorer.hasSearchQuery as boolean | undefined;
  const hasSearchQuery =
    hasSearchQueryField ?? explorer.searchQuery.trim() !== "";

  // Shared-root capability gating (non-shared roots stay unrestricted).
  const permissions = useCurrentFolderPermissions(
    currentFolderId,
    folderHistory,
  );
  const telegramScan = useTelegramRootScan(currentFolderId);
  const currentRootFolder = useDriveStore((state) =>
    state.rootFolders.find((entry) => entry.id === currentFolderId),
  );
  const isTelegramForumListing =
    currentRootFolder?.source === "telegram" &&
    currentRootFolder.telegramForum === true;
  const canBulkMoveSelection = canApplySelectionAction(
    permissions,
    "canEdit",
    explorer.selectedIds,
    explorer.filteredItems,
  );
  const canBulkDeleteSelection = canApplySelectionAction(
    permissions,
    "canDelete",
    explorer.selectedIds,
    explorer.filteredItems,
  );
  const canBulkDownloadSelection = canApplySelectionAction(
    permissions,
    "canDownload",
    explorer.selectedIds,
    explorer.filteredItems,
  );
  // Latest-ref mirror for the stable bulk callbacks: SongCard's memo
  // comparator ignores callback props, so a mounted card can hold an older
  // callback after the selection/capabilities change. Same trap as
  // playContextRef below — the guard must read the CURRENT permission.
  const bulkPermissionRef = useRef({
    move: canBulkMoveSelection,
    delete: canBulkDeleteSelection,
    download: canBulkDownloadSelection,
  });
  useEffect(() => {
    bulkPermissionRef.current = {
      move: canBulkMoveSelection,
      delete: canBulkDeleteSelection,
      download: canBulkDownloadSelection,
    };
  });

  const rootFolders = useDriveStore((state) => state.rootFolders);
  const availableRootSources = React.useMemo(() => {
    const present = new Set<RootSource>();
    for (const root of rootFolders) present.add(rootSource(root));
    return [...present];
  }, [rootFolders]);

  // Display-only source filter for the virtual root (never persisted).
  // Empty array = no filter (all roots); otherwise a non-empty selected set.
  const [sourceFilter, setSourceFilter] = React.useState<RootSource[]>([]);
  useEffect(() => {
    if (!isVirtualRoot) {
      setSourceFilter((prev) => resetSourceFilter(prev));
    }
  }, [isVirtualRoot]);
  const effectiveSourceFilter = React.useMemo(
    () =>
      sourceFilter.filter((source) => availableRootSources.includes(source)),
    [sourceFilter, availableRootSources],
  );
  const displayedItems = React.useMemo(() => {
    const filtered =
      !isVirtualRoot || effectiveSourceFilter.length === 0
        ? explorer.currentItems
        : explorer.currentItems.filter((item) =>
            effectiveSourceFilter.includes(item.sourceKind ?? "google"),
          );
    if (!isVirtualRoot) return filtered;
    return filtered.map((item) => {
      if (!item.isFolder || item.parentId !== VIRTUAL_ROOT_ID) return item;
      const source = item.sourceKind ?? "google";
      const needsLogin =
        (source === "google" && !googleConnected) ||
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
  const displayedSearchEntries = React.useMemo(
    () => (hasSearchQuery ? groupSearchResults(displayedItems) : null),
    [displayedItems, hasSearchQuery],
  );
  const listItems = React.useMemo(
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
  const treeMetaById = React.useMemo<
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
  const watchEntries = React.useMemo(
    () => buildWatchEntries(explorer.currentItems),
    [explorer.currentItems],
  );
  const watchProgressById = useWatchBarProgress("myDrive", watchEntries);

  useEffect(() => {
    isInitialMount.current = false;
  }, []);

  useMainContentKeyboard({
    searchInputRef,
    setSearchQuery: explorer.setSearchQuery,
    searchMode: explorer.searchMode,
    setSearchMode: explorer.setSearchMode,
    isSelectionMode: explorer.isSelectionMode,
    setSelectedIds: explorer.setSelectedIds,
    setIsSelectionMode: explorer.setIsSelectionMode,
    setSelectionAnchorId: explorer.setSelectionAnchorId,
    onSelectAll: explorer.handleSelectAll,
    showNewFolderModal,
    showBulkMoveScreen,
    showBulkDeleteConfirm,
    isNowPlayingOpen,
    hasHistory,
    onBack,
  });

  // Virtualizer is now isolated inside VirtualizedSongList
  const virtualizedListRef = useRef<VirtualizedSongListHandle>(null);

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
  useEffect(() => {
    if (hasListRows) restoreConsumedRef.current = true;
  }, [hasListRows]);
  const restoreStillApplies =
    !restoreConsumedRef.current &&
    restoreCandidate !== null &&
    restoreCandidate.scope === myDriveScope &&
    restoreCandidate.page === explorer.currentPage &&
    restoreCandidate.sortOption === sortOption;
  const restoreForList = restoreStillApplies
    ? { offset: restoreCandidate.offset, snapshot: restoreCandidate.snapshot }
    : null;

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

  useHighlightScroll({
    mainRef,
    virtualizedListRef,
    currentFolderId,
    highlightedFileId,
    filteredItems: explorer.filteredItems,
    currentPage: explorer.currentPage,
    setCurrentPage: explorer.setCurrentPage,
  });

  // Library chords (Ctrl+Shift+N, Ctrl+ArrowLeft/Right) come through the command
  // registry so Settings can list and rebind them; the registry runs at App
  // level and cannot see this list's state, so the guard lives on this side.
  useLibraryCommandBridge({
    explorer,
    token,
    isVirtualRoot,
    debugTotalPages,
    showNewFolderModal,
    showBulkMoveScreen,
    showBulkDeleteConfirm,
    isNowPlayingOpen,
    listRef: virtualizedListRef,
    canCreateFolder: permissions.canAddChildren,
    onNewFolder: () => {
      if (!permissions.canAddChildren) return;
      setShowNewFolderModal(true);
    },
  });

  useEffect(() => {
    clearPrefetchedStreams();
  }, [currentFolderId]);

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
  useEffect(() => {
    playContextRef.current = {
      filteredItems: explorer.filteredItems,
      onPlay,
    };
  });
  const handlePlay = useCallback((t: Track) => {
    const { filteredItems, onPlay: play } = playContextRef.current;
    play(
      t,
      filteredItems
        .filter((f) => !f.isFolder && f.trackInfo)
        .map((f) => f.trackInfo as Track),
    );
  }, []);

  const handleBulkMoveClick = useCallback(() => {
    if (!bulkPermissionRef.current.move) return;
    setShowBulkMoveScreen(true);
  }, []);
  const handleBulkDeleteClick = useCallback(() => {
    if (!bulkPermissionRef.current.delete) return;
    setShowBulkDeleteConfirm(true);
  }, []);

  // Selection-driven bulk download: the Download button in the selection
  // toolbar (and ⋯ → Download on a bulk-selected row) downloads exactly
  // the selected items — files as files, folders as whole trees. The hook
  // lives here, not in a per-row menu, so the job survives row unmounts
  // and folder navigation; its only feedback surface is the existing
  // DownloadToast below.
  //
  // The click handler MUST be stable (useCallback []) and read the
  // selection through a ref: SongCard's memo comparator deliberately
  // ignores callback props, so a mounted card keeps the callback from its
  // last render — closing over `explorer.selectedIds` directly would
  // download a stale selection (same trap as handlePlay/playContextRef).
  const bulkDownload = useBulkDownload(t);
  const bulkSelectionRef = useRef({
    filteredItems: explorer.filteredItems,
    selectedIds: explorer.selectedIds,
  });
  useEffect(() => {
    bulkSelectionRef.current = {
      filteredItems: explorer.filteredItems,
      selectedIds: explorer.selectedIds,
    };
  });
  const bulkDownloadRef = useRef(bulkDownload);
  useEffect(() => {
    bulkDownloadRef.current = bulkDownload;
  });
  const googleAvailableRef = useRef(googleAvailable);
  googleAvailableRef.current = googleAvailable;

  const selectedTelegramTracks = React.useCallback((): Track[] => {
    const { filteredItems, selectedIds } = bulkSelectionRef.current;
    return filteredItems
      .filter(
        (item) =>
          selectedIds.has(item.id) &&
          item.trackInfo !== undefined &&
          isTelegramTrack(item.trackInfo),
      )
      .map((item) => item.trackInfo as Track);
  }, []);

  const handleBulkAddToQueue = useCallback(() => {
    const tracks = selectedTelegramTracks();
    if (tracks.length === 0) return;
    const added = appendTracksToQueue(tracks);
    if (added > 0) {
      showSuccessToast(t("queue.added_toast", { count: added }));
    }
  }, [selectedTelegramTracks, t]);

  const handleBulkAddToPlaylist = useCallback(
    async (playlistId: string) => {
      const tracks = selectedTelegramTracks();
      if (tracks.length === 0) return;
      try {
        await addTracksToPlaylist(playlistId, tracks);
      } catch (err: unknown) {
        void captureError({
          level: "error",
          source: "MainContent",
          message: `bulk-add-to-playlist-failed:${
            err instanceof Error ? err.name : typeof err
          }`,
        });
      }
    },
    [selectedTelegramTracks],
  );

  const handleBulkCopyClick = useCallback(() => {
    if (!googleAvailableRef.current) return;
    if (selectedTelegramTracks().length === 0) return;
    setShowBulkCopyScreen(true);
  }, [selectedTelegramTracks]);

  const handleBulkCopyFolder = (folderId: string): void => {
    const inputs = selectedTelegramTracks()
      .map(telegramCopyInputForTrack)
      .filter((input): input is NonNullable<typeof input> => input !== null);
    setShowBulkCopyScreen(false);
    if (inputs.length === 0) return;
    try {
      enqueueTelegramCopyTracks(inputs, folderId);
      requestUploadPanel();
      explorer.exitSelection();
    } catch (err: unknown) {
      void captureError({
        level: "error",
        source: "MainContent",
        message: `bulk-copy-to-google-failed:${
          err instanceof Error ? err.name : typeof err
        }`,
      });
      showErrorToast(t("menu.copy_failed"));
    }
  };

  // DownloadPanel state: which preview files are ticked. The ref mirror
  // exists for the same stale-closure reason as bulkSelectionRef (the
  // panel's Download button must read the CURRENT ticks, not the set from
  // the render that created the callback).
  const [isDownloadPanelOpen, setIsDownloadPanelOpen] = React.useState(false);
  const [panelSelected, setPanelSelectedState] = React.useState<
    ReadonlySet<number>
  >(new Set());
  const panelSelectedRef = useRef<ReadonlySet<number>>(panelSelected);
  const setPanelSelected = (next: ReadonlySet<number>): void => {
    panelSelectedRef.current = next;
    setPanelSelectedState(next);
  };

  // Opening the panel scans the selection into a preview (file count +
  // tree) instead of starting the download blind. While a job runs, the
  // panel just reopens onto the live job — no re-scan.
  const openDownloadPanel = useCallback(() => {
    if (!bulkPermissionRef.current.download) return;
    if (bulkDownloadRef.current.isBulkDownloading) {
      setIsDownloadPanelOpen(true);
      return;
    }
    const { filteredItems, selectedIds } = bulkSelectionRef.current;
    const items = filteredItems.filter((i) => selectedIds.has(i.id));
    if (items.length === 0) return;
    setIsDownloadPanelOpen(true);
    void bulkDownloadRef.current.previewBulkSelection(items).then((plan) => {
      if (plan) {
        setPanelSelected(new Set(plan.files.map((_, index) => index)));
      }
    });
  }, []);

  const closeDownloadPanel = useCallback(() => {
    setIsDownloadPanelOpen(false);
    // A closed preview is stale the moment the selection changes; drop
    // it so the next open re-scans. A running job's states live in the
    // hook, not the preview, so closing mid-job loses nothing.
    if (!bulkDownloadRef.current.isBulkDownloading) {
      bulkDownloadRef.current.clearPreview();
    }
  }, []);

  const handlePanelDownload = useCallback(() => {
    const plan = bulkDownloadRef.current.previewPlan;
    if (!plan) return;
    const files = [...panelSelectedRef.current]
      .sort((a, b) => a - b)
      .map((index) => plan.files[index])
      .filter((f): f is NonNullable<typeof f> => f !== undefined);
    if (files.length === 0) return;
    const subset = {
      ...plan,
      files,
      totalBytes: files.reduce((sum, f) => sum + (f.file.size ?? 0), 0),
      totalFiles: files.length,
    };
    void bulkDownloadRef.current.startPlannedDownload(subset);
  }, []);

  const handleBulkDownloadClick = useCallback(() => {
    // Download no longer starts the job directly: it opens the panel,
    // which shows the file count and lets the user untick files first.
    openDownloadPanel();
  }, [openDownloadPanel]);

  // Search sort wiring (Phase B2): while a search is active the header's
  // sortOption/onSortChange route through the SEARCH sort model, never the
  // listing sortOption (B2-3 isolation). FileListHeader's native toggle
  // semantics carry over unchanged (Name→asc, Date/Size→desc, active column
  // flips the " desc" suffix). Default stays relevance (Phase A default),
  // which the header tolerates as an unknown base (all aria-sort "none").
  // The runtime searchSort guard exists for mocked explorers in tests that
  // predate the Phase A members (typed always-present, sometimes absent at
  // runtime — defensive, same spirit as the onSortChange guard).
  const searchSort = explorer.searchSort as SearchSort | undefined;
  const isSearchActive =
    explorer.searchQuery.trim() !== "" && searchSort !== undefined;
  // S-03 / hybrid search: ONE loading flag for the search spinner. The hook
  // already collapsed "local worker pending OR remote Drive pending" into it,
  // so the view needs no provenance (which source answered) and must never
  // derive a second one. Runtime guard (`as boolean | undefined`, `=== true`)
  // keeps mocked explorers that predate the field rendering as settled.
  const searchLoadingField = explorer.searchLoading as boolean | undefined;
  const isSearchLoading = searchLoadingField === true;
  // Transition identity for the content area. Folder view keys on the folder;
  // the active search view keys on the visible result generation (trimmed
  // query + mode + sort + ordered ids) so results appearing/replacing replay
  // the shared fade/slide, while the pending spinner keeps ONE stable key so
  // typing does not replay on every keystroke and a settled zero-hit view
  // still animates when the query changes. Unrelated re-renders (selection,
  // metadata) keep the same ids/query and never replay.
  const trimmedSearchQuery = explorer.searchQuery.trim();
  const searchResultsSignature = React.useMemo(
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
    : explorer.filteredItems.length > 0
      ? `search-results:${trimmedSearchQuery}:${searchModeKey}:${searchSortKey}:${searchResultsSignature}`
      : isSearchLoading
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
  const isSearchTruncated =
    hasSearchQuery &&
    searchTruncatedField === true &&
    typeof searchTotalMatchesField === "number";
  const headerSortOption = isSearchActive
    ? searchSortToString(searchSort)
    : sortOption;
  const headerOnSortChange = isSearchActive
    ? (option: string) => {
        explorer.setSearchSort(searchSortFromString(option));
      }
    : onSortChange;

  // DEV-only debug triggers (Ctrl+Shift+D panel → "Loading / MainContent"):
  // bulk-delete modal and selection toolbar drive the SAME local/explorer
  // state the real flows use, so every subsequent interaction (close modal,
  // exit selection, bulk action) keeps working unchanged. onDebugEvent no-ops
  // in production builds; the listeners never run there.
  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.BULK_DELETE, () => {
      setShowBulkDeleteConfirm(true);
    });
  }, []);

  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.SELECTION_MODE, () => {
      explorer.setIsSelectionMode(true);
    });
    // The hook returns a fresh explorer object every render; the setter itself
    // is the stable useState setter, so only the member dep is meaningful.
    // Same shape as the highlight-scroll effect above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [explorer.setIsSelectionMode]);

  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.PAGINATION, () => {
      setDebugTotalPages(2);
    });
  }, []);

  // "The Dexie mirror has not answered for this folder yet" — an independent
  // signal from both `isLoading` (whose lifetime is the fetch effect, and which
  // therefore survives a tab-switch unmount as a stale false) and from
  // `filteredItems.length === 0` (which also describes a folder that really is
  // empty). Without this, the frame between a remount and the first liveQuery
  // answer rendered the empty-folder copy over a populated folder.
  // Three exclusions, each mirroring a state that owns its own copy:
  // - hasSearchQuery: a search answers from its own result set, so the listing
  //   has nothing to add (and must not hide "no results").
  // - listingError: a failed listing renders the retry UI, never a skeleton.
  const hasTelegramSelection =
    explorer.selectedIds.size > 0 &&
    explorer.filteredItems.some(
      (item) =>
        explorer.selectedIds.has(item.id) &&
        item.trackInfo !== undefined &&
        isTelegramTrack(item.trackInfo),
    );
  const showTelegramBulkQueue =
    permissions.isTelegramContext === true || hasTelegramSelection;
  const showTelegramBulkCopy =
    googleAvailable &&
    (permissions.isTelegramContext === true || hasTelegramSelection);

  const listingPendingField = explorer.isListingPending as boolean | undefined;
  const isListingPending =
    listingPendingField === true && !hasSearchQuery && !listingError;

  const bodyView = resolveMainBodyView({
    activeTab,
    isSearchLoading,
    filteredItemCount: explorer.filteredItems.length,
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
    // Non-scrolling column around the list. The floating surfaces are
    // `absolute`, so they anchor to this `relative` box: inside <main> they
    // anchored to the SCROLL CONTAINER and rode the content off screen as the
    // user scrolled the list.
    <div
      data-testid="content-column"
      // The non-scrolling frame around the list: `[data-drop-host]` anchors the
      // drop outline (see UploadDropZone). Its edges are the sidebar, the window
      // and the player bar, and they do not move when the list scrolls.
      data-drop-host
      className="relative flex-1 min-h-0 flex flex-col"
    >
      <main
        data-testid="main-scroll"
        ref={mainRef}
        className="flex-1 min-h-0 bg-white dark:bg-[#121212] overflow-y-auto overscroll-none relative transition-colors duration-300"
      >
        {showBulkMoveScreen && token && (
          <FolderSelectionScreen
            token={token}
            onCancel={() => {
              setShowBulkMoveScreen(false);
            }}
            onSelectFolder={(destId) => {
              if (!bulkPermissionRef.current.move) return;
              void explorer.handleBulkMove(destId, () => {
                setShowBulkMoveScreen(false);
              });
            }}
            title={t("folder_selection.bulk_move_title")}
            searchModesEnabled
          />
        )}

        {showBulkCopyScreen && googleAvailable && token && (
          <FolderSelectionScreen
            token={token}
            onCancel={() => {
              setShowBulkCopyScreen(false);
            }}
            onSelectFolder={handleBulkCopyFolder}
            startAtDriveRoot
            title={t("menu.copy_to")}
            subtitle={t("menu.copy_to_desc")}
            searchModesEnabled
          />
        )}

        <MainHeaderChrome
          explorer={explorer}
          bulkDownload={bulkDownload}
          onBack={onBack}
          hasHistory={hasHistory}
          folderHistory={folderHistory}
          currentFolderName={currentFolderName}
          onBreadcrumbClick={onBreadcrumbClick}
          onSelectSearchMode={explorer.setSearchMode}
          sortOption={sortOption}
          onSortChange={onSortChange}
          token={token}
          onNewFolderClick={() => {
            if (!permissions.canAddChildren) return;
            setShowNewFolderModal(true);
          }}
          isInitialMount={isInitialMount}
          searchInputRef={searchInputRef}
          onBulkMoveClick={handleBulkMoveClick}
          onBulkDeleteClick={handleBulkDeleteClick}
          onBulkDownloadClick={handleBulkDownloadClick}
          onBulkAddToQueueClick={handleBulkAddToQueue}
          onBulkCopyClick={handleBulkCopyClick}
          canAddChildren={permissions.canAddChildren}
          canBulkMove={canBulkMoveSelection}
          canBulkDelete={canBulkDeleteSelection}
          canBulkDownload={canBulkDownloadSelection}
          showBulkAddToQueue={showTelegramBulkQueue}
          showBulkCopyToGoogle={showTelegramBulkCopy}
          headerSortOption={headerSortOption}
          headerOnSortChange={headerOnSortChange}
          isSearchActive={isSearchActive}
          sourceFilterBar={
            isVirtualRoot ? (
              <RootSourceFilterBar
                selectedSources={effectiveSourceFilter}
                availableSources={availableRootSources}
                onToggleSource={(source, additive) => {
                  setSourceFilter(() => {
                    const prev = effectiveSourceFilter;
                    if (!additive) {
                      return prev.length === 1 && prev[0] === source
                        ? []
                        : [source];
                    }
                    if (prev.includes(source)) {
                      // Last-one guard: keep the last selected source instead
                      // of allowing an empty selection.
                      if (prev.length === 1) return prev;
                      return prev.filter((item) => item !== source);
                    }
                    return [...prev, source];
                  });
                }}
              />
            ) : null
          }
        />

        <div
          data-drop-region
          className="pl-8 pr-4 pb-6 pt-4"
          style={{
            minHeight: `calc(100% - ${String(HEADER_CHROME_HEIGHT_PX)}px)`,
          }}
        >
          {!hasSearchQuery && <TelegramScanStatus scan={telegramScan} />}
          {bodyView.kind === "settings" ? (
            <div className="text-gray-500">{t("settings.coming_soon")}</div>
          ) : (
            // Deterministic skeleton: SkeletonRowList keeps its natural row
            // height (72px) + 12px gap and useSkeletonRows() already returns
            // enough rows to cover the region. No percentage-derived wrapper
            // and no flex-1 stretching — that relied on the WebView resolving
            // min-height:calc(100% - 140px) inside the auto-height
            // [data-drop-region] container. isListingPending (Dexie mirror not
            // answered yet) shares the same skeleton contract as isLoading and
            // crossfades to the list without remounting the scroll container.
            <SkeletonTransition
              loading={isLoading || isListingPending}
              contentKey={contentKey}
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
                // (S-03) — one spinner instead (same markup as the one the
                // populated branch renders, and the branches exclude each other).
                bodyView.reason === "search-loading" ? (
                  searchLoadingIndicator(t, "py-10")
                ) : (
                  <div className="text-gray-500 py-10 text-center">
                    {bodyView.reason === "search-empty" ? (
                      t("drive.no_search_results")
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
                    ) : bodyView.reason === "telegram-scanning" ? null : (
                      t("drive.no_audio")
                    )}
                  </div>
                )
              ) : (
                <>
                  {/* Local hits never wait for Drive: the merged list renders right
                    away and the remaining half only keeps this single spinner
                    alive. */}
                  {isSearchLoading ? searchLoadingIndicator(t, "pb-3") : null}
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
                    highlightedFileId={highlightedFileId}
                    currentTrackId={currentTrack?.id}
                    isPlaying={isPlaying}
                    onRefresh={onRefresh}
                    onRemoveItem={onRemoveItem}
                    restorePosition={restoreForList}
                    onPositionChange={handlePositionChange}
                    watchProgressById={watchProgressById}
                    isSelectionMode={explorer.isSelectionMode}
                    selectedIds={explorer.selectedIds}
                    onToggleSelection={explorer.handleToggleSelection}
                    onEnableSelectionMode={explorer.handleEnableSelectionMode}
                    onSelectionClick={explorer.handleSelectionClick}
                    onBulkMoveClick={handleBulkMoveClick}
                    onBulkDeleteClick={handleBulkDeleteClick}
                    onBulkDownloadClick={handleBulkDownloadClick}
                    onBulkAddToQueueClick={handleBulkAddToQueue}
                    onBulkAddToPlaylist={handleBulkAddToPlaylist}
                    onBulkCopyClick={handleBulkCopyClick}
                    hideRowMenus={hideListChrome}
                    hideRowColumns={hideListChrome}
                    sharedContext={permissions.isSharedContext}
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
          )}
        </div>

        <BulkDeleteConfirmModal
          isOpen={showBulkDeleteConfirm}
          onClose={() => {
            setShowBulkDeleteConfirm(false);
          }}
          onConfirm={() => {
            if (!bulkPermissionRef.current.delete) return;
            void explorer.handleBulkDelete(() => {
              setShowBulkDeleteConfirm(false);
            });
          }}
          isOperating={explorer.isBulkOperating}
          selectedCount={explorer.selectedIds.size}
        />

        {/* Bulk-download feedback reuses the single-file DownloadToast: one
          line (progress, then the final counts), auto-dismissed after 5 s.
          The kind picks the icon: progress/cancelled are neutral, a fatal
          or partial finish is the red "!", a clean finish the check. */}
        {bulkDownload.bulkMessage && (
          <DownloadToast
            message={bulkDownload.bulkMessage}
            kind={bulkDownload.bulkMessageKind}
          />
        )}

        <NewFolderModal
          isOpen={showNewFolderModal}
          onClose={() => {
            setShowNewFolderModal(false);
          }}
          onCreate={(name) => {
            if (!permissions.canAddChildren) return;
            void explorer.handleCreateFolder(name, () => {
              setShowNewFolderModal(false);
            });
          }}
          isCreating={explorer.isCreatingFolder}
        />
      </main>

      <MainContentSurfaces
        isDownloadPanelOpen={isDownloadPanelOpen}
        setIsDownloadPanelOpen={setIsDownloadPanelOpen}
        isBulkDownloading={bulkDownload.isBulkDownloading}
        bulkProgress={bulkDownload.bulkProgress}
        panelSelected={panelSelected}
        setPanelSelected={setPanelSelected}
        previewPlan={bulkDownload.previewPlan}
        isPreviewing={bulkDownload.isPreviewing}
        previewError={bulkDownload.previewError}
        bulkFileStates={bulkDownload.bulkFileStates}
        closeDownloadPanel={closeDownloadPanel}
        handlePanelDownload={handlePanelDownload}
        cancelBulkDownload={bulkDownload.cancelBulkDownload}
        cancelBulkFile={bulkDownload.cancelBulkFile}
        canUpload={permissions.canAddChildren}
        t={t}
      />
    </div>
  );
});
