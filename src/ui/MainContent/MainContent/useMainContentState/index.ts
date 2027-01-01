import React, { useCallback, useEffect, useRef } from "react";
import type { Track } from "../../../../types";
import { useTranslation } from "react-i18next";
import type { TabKey } from "../../../../utils/driveConstants";
import { clearPrefetchedStreams } from "../../../../utils/streamPrefetcher";
import type { VirtualizedSongListHandle } from "../../components/VirtualizedSongList";
import { useDriveExplorer } from "../../../../hooks/useDriveExplorer";
import { useDriveStore } from "../../../../store/driveStore";
import { useSkeletonRows } from "../../hooks/useSkeletonRows";
import { useHighlightScroll } from "../../hooks/useHighlightScroll";
import { useMainContentKeyboard } from "../../hooks/useMainContentKeyboard";
import { useLibraryCommandBridge } from "../../hooks/useLibraryCommandBridge";
import { useCurrentFolderPermissions } from "../../../../hooks/useCurrentFolderPermissions";
import { useTelegramRootScan } from "../../../../hooks/useTelegramRootScan";
import {
  registerLocateReturnViewProvider,
  type LocateMyDriveSnapshot,
  type LocateReturnContext,
} from "../../../../utils/locateReturn";
import { canApplySelectionAction } from "../../../../utils/rootPermissions";
import { showErrorToast } from "../../../../utils/simpleToast";
import type { RootFolder } from "../../../../utils/rootFolders";
import { useAuthStore } from "../../../../store/authStore";
import { isTelegramTrack } from "../../../../utils/telegram";
import {
  driveToTelegramFileInputForItem,
  isDriveToTelegramFolderItem,
} from "../../../../utils/driveToTelegram";
import { DEBUG_EVENTS, onDebugEvent } from "../../../debug/debugEvents";
import { useSourceFilter } from "./useSourceFilter";
import { useOmniboxActions } from "./useOmniboxActions";
import { useBulkActions } from "./useBulkActions";
import { useHhpandaSearch } from "../../../../hooks/useHhpandaSearch";
import { useSieutamphimSearch } from "../../../../hooks/useSieutamphimSearch";
import { getActiveAccountId } from "../../../../utils/activeAccount";
import {
  HHPANDA_ROOT_ID,
  hhpandaShowFolderId,
} from "../../../../utils/hhpandaRoot";
import { upsertHhpandaShowSummary } from "../../../../utils/hhpandaIndex";
import type { HhpandaShowSummary } from "../../../../utils/hhpandaApi";
import {
  STP_ROOT_ID,
  stpShowFolderId,
} from "../../../../utils/sieutamphimRoot";
import { upsertStpShowSummary } from "../../../../utils/sieutamphimIndex";
import type { StpShowSummary } from "../../../../utils/sieutamphimApi";
import { useSource3Search } from "../../../../hooks/useSource3Search";
import {
  SOURCE3_ROOT_ID,
  source3ShowFolderId,
} from "../../../../utils/source3Root";
import { upsertSource3ShowSummary } from "../../../../utils/source3Index";
import type { Source3ShowSummary } from "../../../../utils/source3Api";

export interface MainContentProps {
  activeTab: TabKey;
  onPlay: (track: Track, contextQueue?: Track[]) => void;
  isLoading: boolean;
  onOpenFolder: (id: string, name: string, parentId?: string) => void;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
  token: string | null;
  currentFolderId: string;
  highlightedFileId?: { id: string; ts: number; folderId: string } | null;
  clearHighlightedFile?: (() => void) | undefined;
  /** Restores the pre-locate context on the first Esc/Backspace; null = none. */
  onRestoreLocateOrigin?: (() => LocateReturnContext | null) | undefined;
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
  // Root-list commit used by the omnibox shared-link "Add to root" action
  // (App threads commitRootFolders here; tests may omit → selector fallback).
  onCommitRoots?: ((roots: RootFolder[]) => Promise<boolean>) | undefined;
}

export function useMainContentState({
  onOpenFolder,
  onBack,
  hasHistory,
  folderHistory,
  currentFolderName,
  currentFolderId,
  token,
  highlightedFileId,
  clearHighlightedFile,
  onRestoreLocateOrigin,
  onRefresh,
  onRemoveItem,
  sortOption = "name_natural",
  isNowPlayingOpen = false,
  onCommitRoots,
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
  const [pendingLocateRestore, setPendingLocateRestore] =
    React.useState<LocateMyDriveSnapshot | null>(null);
  const [scrollRestoreTarget, setScrollRestoreTarget] =
    React.useState<LocateMyDriveSnapshot | null>(null);
  const scrollRestoreAppliedRef = useRef<number | null>(null);
  const locateActiveItemIdRef = useRef<string | null>(null);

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
    pendingLocateRestore,
  );
  const isVirtualRoot = explorer.isVirtualRoot;

  // Publish the live My Drive view so a locate started from here captures the
  // exact page/scroll/selection/focus to return to.
  useEffect(() => {
    return registerLocateReturnViewProvider(() => ({
      folderId: currentFolderId,
      page: explorer.currentPage,
      searchQuery:
        typeof explorer.searchQuery === "string" ? explorer.searchQuery : "",
      sortOption,
      selectedIds: Array.from(explorer.selectedIds),
      isSelectionMode: explorer.isSelectionMode,
      selectionAnchorId:
        typeof explorer.selectionAnchorId === "string"
          ? explorer.selectionAnchorId
          : null,
      focusedItemId: locateActiveItemIdRef.current,
      scrollOffset: mainRef.current?.scrollTop ?? 0,
    }));
  }, [
    currentFolderId,
    explorer.currentPage,
    explorer.searchQuery,
    explorer.isSelectionMode,
    explorer.selectedIds,
    explorer.selectionAnchorId,
    sortOption,
  ]);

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

  const {
    availableCategories,
    categoryCounts,
    effectiveSourceFilter,
    setSourceFilter,
  } = useSourceFilter(isVirtualRoot);

  useEffect(() => {
    isInitialMount.current = false;
  }, []);

  const {
    omnibox,
    handleSearchEnter,
    handleOmniboxActivate,
    handleOmniboxAddToRoot,
  } = useOmniboxActions({
    query: typeof explorer.searchQuery === "string" ? explorer.searchQuery : "",
    token,
    onCommitRoots,
    onOpenFolder,
    t,
    showNewFolderModal,
    showBulkMoveScreen,
    showBulkDeleteConfirm,
    isNowPlayingOpen,
  });

  const searchQuery =
    typeof explorer.searchQuery === "string" ? explorer.searchQuery : "";
  const hhpandaSearch = useHhpandaSearch(searchQuery, currentFolderId, {
    global: isVirtualRoot,
  });
  const stpSearch = useSieutamphimSearch(searchQuery, currentFolderId, {
    global: isVirtualRoot,
  });
  const source3Search = useSource3Search(searchQuery, currentFolderId, {
    global: isVirtualRoot,
  });
  const explorerSetSearchQuery = explorer.setSearchQuery;
  const handleHhpandaShowSelect = useCallback(
    (show: HhpandaShowSummary): void => {
      // Best-effort cache upsert so the show row exists before navigation; the
      // show folder refresh still fetches video_source_1_fetch_show for its episodes.
      void upsertHhpandaShowSummary(getActiveAccountId(), show).catch(() => {
        // Already logged by hhpandaIndex; navigation still proceeds.
      });
      explorerSetSearchQuery("");
      onOpenFolder(hhpandaShowFolderId(show.slug), show.title, HHPANDA_ROOT_ID);
    },
    [explorerSetSearchQuery, onOpenFolder],
  );
  const handleStpShowSelect = useCallback(
    (show: StpShowSummary): void => {
      // Best-effort cache upsert so the show row exists before navigation; the
      // show folder refresh still fetches video_source_2_fetch_show for episodes.
      void upsertStpShowSummary(getActiveAccountId(), show).catch(() => {
        // Already logged by sieutamphimIndex; navigation still proceeds.
      });
      explorerSetSearchQuery("");
      onOpenFolder(stpShowFolderId(show.slug), show.title, STP_ROOT_ID);
    },
    [explorerSetSearchQuery, onOpenFolder],
  );
  const handleSource3ShowSelect = useCallback(
    (show: Source3ShowSummary): void => {
      void upsertSource3ShowSummary(getActiveAccountId(), show).catch(() => {
        // Already logged by source3Index; navigation still proceeds.
      });
      explorerSetSearchQuery("");
      onOpenFolder(source3ShowFolderId(show.slug), show.title, SOURCE3_ROOT_ID);
    },
    [explorerSetSearchQuery, onOpenFolder],
  );

  const handleRestoreLocateOrigin = useCallback((): boolean => {
    if (onRestoreLocateOrigin === undefined) return false;
    const context = onRestoreLocateOrigin();
    if (context === null) return false;
    if (context.myDrive !== null) {
      setPendingLocateRestore(context.myDrive);
      setScrollRestoreTarget(context.myDrive);
    }
    return true;
  }, [onRestoreLocateOrigin]);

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
    onSearchEnter: handleSearchEnter,
    onRestoreLocateOrigin: handleRestoreLocateOrigin,
    showNewFolderModal,
    showBulkMoveScreen,
    showBulkDeleteConfirm,
    isNowPlayingOpen,
    hasHistory,
    onBack,
  });

  // Virtualizer is now isolated inside VirtualizedSongList
  const virtualizedListRef = useRef<VirtualizedSongListHandle>(null);
  const handleActiveItemChange = useCallback((itemId: string | null) => {
    locateActiveItemIdRef.current = itemId;
  }, []);

  const handleLocateTimeout = useCallback(() => {
    showErrorToast(t("locate.row_timeout"));
  }, [t]);

  const locateFlashTarget = useHighlightScroll({
    mainRef,
    virtualizedListRef,
    currentFolderId,
    highlightedFileId,
    filteredItems: explorer.filteredItems,
    currentPage: explorer.currentPage,
    setCurrentPage: explorer.setCurrentPage,
    setSelectedIds: explorer.setSelectedIds,
    clearHighlightedFile,
    onLocateTimeout: handleLocateTimeout,
    locateRestore: scrollRestoreTarget,
  });

  // Scroll + row focus run after useDriveExplorer has settled the restored
  // page/search/selection for this render.
  useEffect(() => {
    if (scrollRestoreTarget === null) return;
    if (scrollRestoreAppliedRef.current === scrollRestoreTarget.restoreId) {
      return;
    }
    if (currentFolderId !== scrollRestoreTarget.folderId) return;
    if (explorer.currentPage !== scrollRestoreTarget.page) return;
    const currentSearch =
      typeof explorer.searchQuery === "string" ? explorer.searchQuery : "";
    if (currentSearch !== scrollRestoreTarget.searchQuery) return;
    const focusId = scrollRestoreTarget.focusedItemId;
    const rowIndex =
      focusId === null
        ? -1
        : explorer.currentItems.findIndex((item) => item.id === focusId);
    if (
      focusId !== null &&
      rowIndex === -1 &&
      explorer.filteredItems.length === 0
    ) {
      return;
    }
    if (
      scrollRestoreTarget.scrollOffset > 0 &&
      explorer.currentItems.length === 0
    ) {
      return;
    }
    const list = virtualizedListRef.current;
    scrollRestoreAppliedRef.current = scrollRestoreTarget.restoreId;
    if (scrollRestoreTarget.scrollOffset > 0) {
      if (list !== null && typeof list.scrollToOffset === "function") {
        list.scrollToOffset(scrollRestoreTarget.scrollOffset);
      } else {
        mainRef.current?.scrollTo({
          top: scrollRestoreTarget.scrollOffset,
          behavior: "auto",
        });
      }
    }
    if (rowIndex >= 0) list?.focusRow(rowIndex);
  }, [
    scrollRestoreTarget,
    currentFolderId,
    explorer.currentPage,
    explorer.searchQuery,
    explorer.currentItems,
    explorer.filteredItems,
    mainRef,
    virtualizedListRef,
  ]);

  const handleNewFolderClick = (): void => {
    if (!permissions.canAddChildren) return;
    setShowNewFolderModal(true);
  };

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
    onNewFolder: handleNewFolderClick,
  });

  useEffect(() => {
    clearPrefetchedStreams();
  }, [currentFolderId]);

  const {
    bulkDownload,
    handleBulkMoveClick,
    handleBulkDeleteClick,
    handleBulkDownloadClick,
    handleBulkAddToQueue,
    handleBulkAddToPlaylist,
    handleBulkCopyClick,
    handleBulkCopyFolder,
    showBulkTelegramCopyDialog,
    handleBulkCopyToTelegramClick,
    handleBulkCopyToTelegramTarget,
    handleBulkCopyToTelegramCancel,
    handleBulkMoveCancel,
    handleBulkMoveSelectFolder,
    handleBulkCopyCancel,
    handleBulkDeleteClose,
    handleBulkDeleteConfirm,
    isDownloadPanelOpen,
    setIsDownloadPanelOpen,
    panelSelected,
    setPanelSelected,
    closeDownloadPanel,
    handlePanelDownload,
  } = useBulkActions({
    t,
    explorer,
    token,
    googleAvailable,
    canBulkMoveSelection,
    canBulkDeleteSelection,
    canBulkDownloadSelection,
    setShowBulkMoveScreen,
    setShowBulkCopyScreen,
    setShowBulkDeleteConfirm,
  });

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
  const showDriveToTelegramBulkCopy =
    explorer.selectedIds.size > 0 &&
    explorer.filteredItems.some(
      (item) =>
        explorer.selectedIds.has(item.id) &&
        (driveToTelegramFileInputForItem(item) !== null ||
          isDriveToTelegramFolderItem(item)),
    );

  const listingPendingField = explorer.isListingPending as boolean | undefined;
  const isListingPending =
    listingPendingField === true && !hasSearchQuery && !listingError;

  const handleNewFolderClose = (): void => {
    setShowNewFolderModal(false);
  };
  const handleNewFolderCreate = (name: string): void => {
    if (!permissions.canAddChildren) return;
    void explorer.handleCreateFolder(name, () => {
      setShowNewFolderModal(false);
    });
  };

  return {
    t,
    isInitialMount,
    mainRef,
    searchInputRef,
    virtualizedListRef,
    locateFlashTarget,
    handleActiveItemChange,
    showNewFolderModal,
    showBulkMoveScreen,
    showBulkCopyScreen,
    showBulkDeleteConfirm,
    debugTotalPages,
    skeletonRows,
    googleConnected,
    telegramConnected,
    googleAvailable,
    explorer,
    telegramScan,
    listingError,
    isVirtualRoot,
    hasSearchQuery,
    isTelegramForumListing,
    permissions,
    canBulkMoveSelection,
    canBulkDeleteSelection,
    canBulkDownloadSelection,
    availableCategories,
    categoryCounts,
    effectiveSourceFilter,
    setSourceFilter,
    bulkDownload,
    handleBulkMoveClick,
    handleBulkDeleteClick,
    handleBulkDownloadClick,
    handleBulkAddToQueue,
    handleBulkAddToPlaylist,
    handleBulkCopyClick,
    handleBulkCopyFolder,
    showBulkTelegramCopyDialog,
    handleBulkCopyToTelegramClick,
    handleBulkCopyToTelegramTarget,
    handleBulkCopyToTelegramCancel,
    handleBulkMoveCancel,
    handleBulkMoveSelectFolder,
    handleBulkCopyCancel,
    handleBulkDeleteClose,
    handleBulkDeleteConfirm,
    handleNewFolderClick,
    handleNewFolderClose,
    handleNewFolderCreate,
    isDownloadPanelOpen,
    setIsDownloadPanelOpen,
    panelSelected,
    setPanelSelected,
    closeDownloadPanel,
    handlePanelDownload,
    showTelegramBulkQueue,
    showTelegramBulkCopy,
    showDriveToTelegramBulkCopy,
    isListingPending,
    omnibox,
    handleSearchEnter,
    handleOmniboxActivate,
    handleOmniboxAddToRoot,
    hhpandaSearch,
    handleHhpandaShowSelect,
    stpSearch,
    handleStpShowSelect,
    source3Search,
    handleSource3ShowSelect,
  };
}
