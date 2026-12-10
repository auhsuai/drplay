import React, { useRef, useEffect, useCallback, useState } from "react";
import type { Track } from "../../types";
import { useTranslation } from "react-i18next";
import type { VirtualItem } from "@tanstack/react-virtual";
import { FolderSelectionScreen } from "../FolderSelection/FolderSelectionScreen";

import { clearPrefetchedStreams } from "../../utils/streamPrefetcher";
import { TABS, type TabKey } from "../../utils/driveConstants";

import {
  VirtualizedSongList,
  type SongListPosition,
  type VirtualizedSongListHandle,
} from "./components/VirtualizedSongList";
import { BulkDeleteConfirmModal } from "./components/BulkDeleteConfirmModal";
import { NewFolderModal } from "./components/NewFolderModal";

import { useDriveExplorer } from "../../hooks/useDriveExplorer";
import { useMyDriveScope } from "../../hooks/useMyDriveScope";
import { useBulkDownload } from "../../hooks/useBulkDownload";
import { DownloadToast } from "../components/MoreMenu/DownloadToast";
import { DownloadFab } from "./components/DownloadFab";
import { DownloadPanel } from "./components/DownloadPanel";
import { UploadSurfaces } from "./components/upload/UploadSurfaces";
import { LoaderCircle, CircleAlert } from "lucide-react";
import { useDriveStore } from "../../store/driveStore";
import type { SearchSort } from "../../hooks/useDriveSearch";
import type { DriveSearchStatus } from "../../hooks/useDriveRemoteSearch";
import {
  useSkeletonRows,
  HEADER_CHROME_HEIGHT_PX,
} from "./hooks/useSkeletonRows";
import { useHighlightScroll } from "./hooks/useHighlightScroll";
import { useMainContentKeyboard } from "./hooks/useMainContentKeyboard";
import { useLibraryCommandBridge } from "./hooks/useLibraryCommandBridge";

import { TopNavigationBar } from "./components/TopNavigationBar";
import { SelectionToolbar } from "./components/SelectionToolbar";
import { FileListHeader } from "./components/FileListHeader";
import { PaginationControls } from "./components/PaginationControls";
import { SkeletonRowList } from "../components/Skeleton";
import { DEBUG_EVENTS, onDebugEvent } from "../debug/debugEvents";

// Search sort string mapping (Phase B2). Two-way adapter between the
// FileListHeader sort-string contract and the search sort model — one source
// of truth is the pin comment in useDriveSearch.ts:11-15:
//   "relevance" ↔ {relevance}; "name" ↔ {name, asc}; "name desc" ↔ {name,
//   desc}; "modifiedTime" ↔ {modifiedTime, asc}; "modifiedTime desc" ↔
//   {modifiedTime, desc}; "size" ↔ {size, asc}; "size desc" ↔ {size, desc}.
// The listing sortOption and the search sort NEVER cross (B2-3): while a
// search is active the header sorts through searchSort only.
type SearchSortString =
  | "relevance"
  | "name"
  | "name desc"
  | "modifiedTime"
  | "modifiedTime desc"
  | "size"
  | "size desc";

function searchSortToString(sort: SearchSort): SearchSortString {
  return sort.field === "relevance"
    ? "relevance"
    : sort.dir === "desc"
      ? `${sort.field} desc`
      : sort.field;
}

function searchSortFromString(option: string): SearchSort {
  if (option === "name") return { field: "name", dir: "asc" };
  if (option === "modifiedTime") return { field: "modifiedTime", dir: "asc" };
  if (option === "size") return { field: "size", dir: "asc" };
  if (option === "name desc") return { field: "name", dir: "desc" };
  if (option === "modifiedTime desc")
    return { field: "modifiedTime", dir: "desc" };
  if (option === "size desc") return { field: "size", dir: "desc" };
  return { field: "relevance", dir: "desc" };
}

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
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] =
    React.useState(false);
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
    onNewFolder: () => {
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
    playContextRef.current = { filteredItems: explorer.filteredItems, onPlay };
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
    setShowBulkMoveScreen(true);
  }, []);
  const handleBulkDeleteClick = useCallback(() => {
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
  // S-03: a request in flight must not claim "no results" while the debounce
  // and the worker round-trip are still running. Runtime guards (`===`-style
  // comparisons, `??`) keep mocked explorers that predate these fields on
  // today's behavior.
  const isSearchPending = explorer.searchStatus === "pending";
  // S-04: the empty-state label must use the SAME trimmed condition the data
  // selection uses — a whitespace-only query is not a search. The cast matches
  // the `searchSort` precedent above: typed always-present, sometimes absent
  // on mocked explorers, so the fallback keeps them on today's behavior.
  const hasSearchQueryField = explorer.hasSearchQuery as boolean | undefined;
  const hasSearchQuery =
    hasSearchQueryField ?? explorer.searchQuery.trim() !== "";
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
  // S6: the result list must say WHICH source answered. The Drive half is a
  // separate lifecycle from the local one (pending / error / idle), plus two
  // loss counters — all runtime-guarded (`as X | undefined`) so mocked
  // explorers that predate them render exactly as today.
  const driveSearchStatus = explorer.driveSearchStatus as
    DriveSearchStatus | undefined;
  const driveSearchHiddenField = explorer.driveSearchHidden as
    number | undefined;
  const driveSearchCountField = explorer.driveSearchCount as number | undefined;
  const driveSearchIncompleteField = explorer.driveSearchIncomplete as
    boolean | undefined;
  const driveSearchHiddenCount =
    typeof driveSearchHiddenField === "number" ? driveSearchHiddenField : 0;
  // "Includes Drive matches" only when Drive actually ADDED a visible row
  // (dedupe already excluded by the hook) — a settled Drive half that matched
  // nothing but local rows must not claim credit for them.
  const driveSearchIncludesDrive =
    driveSearchStatus === "success" &&
    typeof driveSearchCountField === "number" &&
    driveSearchCountField > 0;
  const driveSearchIsPending = driveSearchStatus === "pending";
  // One band, never more than one headline (pending > error > included), and it
  // shows for the two disclosures even when the headline list has nothing to
  // say (all Drive matches hidden, or a partial page) — that is exactly the
  // case where staying silent would misrepresent the result set. No query means
  // no search: the listing owns the screen then.
  const showDriveSearchBand =
    hasSearchQuery &&
    (driveSearchIsPending ||
      driveSearchStatus === "error" ||
      driveSearchIncludesDrive ||
      driveSearchHiddenCount > 0 ||
      driveSearchIncompleteField === true);
  const headerSortOption = isSearchActive
    ? searchSortToString(searchSort)
    : sortOption;
  const headerOnSortChange = isSearchActive
    ? (option: string) => {
        explorer.setSearchSort(searchSortFromString(option));
      }
    : onSortChange;
  const handleToggleSearchMode = useCallback(() => {
    explorer.setSearchMode(
      explorer.searchMode === "global" ? "recursive" : "global",
    );
    // The hook returns a fresh explorer object every render; both read members
    // are plain useState setters/values, same exhaustive-deps tradeoff as the
    // debug-trigger effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [explorer.searchMode, explorer.setSearchMode]);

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
  // - isSearchPending / hasSearchQuery: a search answers from its own result
  //   set, so the listing has nothing to add (and must not hide "no results").
  // - listingError: a failed listing renders the retry UI, never a skeleton.
  const listingPendingField = explorer.isListingPending as boolean | undefined;
  const isListingPending =
    listingPendingField === true && !hasSearchQuery && !listingError;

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
              void explorer.handleBulkMove(destId, () => {
                setShowBulkMoveScreen(false);
              });
            }}
            title={t("folder_selection.bulk_move_title")}
          />
        )}

        <div
          data-testid="main-header-chrome"
          data-view-header
          className="sticky top-0 pl-8 pr-4 pt-8 pb-4 shrink-0 z-20 bg-white/95 dark:bg-[#121212]/95 shadow-[0_4px_20px_rgba(0,0,0,0.02)] dark:shadow-[0_4px_20px_rgba(0,0,0,0.1)] transition-opacity duration-200"
        >
          <TopNavigationBar
            isSelectionMode={explorer.isSelectionMode}
            selectedCount={explorer.selectedIds.size}
            onClearSelection={() => {
              explorer.setIsSelectionMode(false);
              explorer.setSelectedIds(new Set());
            }}
            onBack={onBack}
            hasHistory={hasHistory}
            folderHistory={folderHistory}
            currentFolderName={currentFolderName}
            onBreadcrumbClick={onBreadcrumbClick}
            searchQuery={explorer.searchQuery}
            onSearchChange={explorer.setSearchQuery}
            searchMode={explorer.searchMode}
            onToggleSearchMode={handleToggleSearchMode}
            sortOption={sortOption}
            onSortChange={onSortChange}
            token={token}
            onNewFolderClick={() => {
              setShowNewFolderModal(true);
            }}
            showNewFolderButton={!isVirtualRoot}
            isInitialMount={isInitialMount}
            searchInputRef={searchInputRef}
          />

          <SelectionToolbar
            isSelectionMode={explorer.isSelectionMode}
            selectedCount={explorer.selectedIds.size}
            totalCount={explorer.filteredItems.length}
            isBulkOperating={explorer.isBulkOperating}
            onToggleSelectAll={() => {
              explorer.setSelectedIds((prev) => {
                if (prev.size === explorer.filteredItems.length)
                  return new Set();
                return new Set(explorer.filteredItems.map((i) => i.id));
              });
            }}
            onBulkMoveClick={handleBulkMoveClick}
            onBulkDeleteClick={handleBulkDeleteClick}
            onBulkDownloadClick={handleBulkDownloadClick}
            onBulkDownloadCancel={() => {
              void bulkDownload.cancelBulkDownload();
            }}
            isBulkDownloading={bulkDownload.isBulkDownloading}
          />

          {/* Trash-style sortable column header, living INSIDE the sticky
            chrome so it inherits stickiness with zero offset math (a second
            sticky band would double the sticky offset for rows). Guards,
            each mirroring an existing precedent:
            - isVirtualRoot (ONLY while no search is active): root rows are all
              folders with no date/size (precedent: showNewFolderButton). A
              search returns real files at any location, so the guard lifts and
              the header also sorts the RESULTS there through searchSort
              (global/recursive/0-results alike).
            - isSelectionMode: selection checkboxes lead every row and would
              misalign the columns, so the header hides (it is the only sort
              control in this view now — the toolbar dropdown was removed).
            - onSortChange: render only when a callback is wired (defensive,
              mirrors the prop's optionality). The list-branch guards (not
              loading skeleton, not empty) come from the render site below.
            Phase B: the old `searchQuery.trim() === ""` guard is GONE —
            during a search the header stays visible and sorts the RESULTS
            through explorer.searchSort (relevance default → all aria-sort
            "none" via the tolerant unknown-base path). The listing
            sortOption is untouched by search sorting (B2-3).
            Changing the sort clears selection and resets the page — the
            existing useDriveExplorer contract. */}
          {!explorer.isSelectionMode &&
            headerOnSortChange !== undefined &&
            (isSearchActive || !isVirtualRoot) && (
              <>
                {/* Toolbar divider. Edges are pinned to the toolbar's own
                  elements, not to the chrome padding: the Back icon starts
                  6px inside its p-1.5 button, so ml-[6px] lands the divider's
                  left edge exactly on the icon; the New Folder button is the
                  toolbar's last child (justify-between) and its right edge is
                  the chrome's pr-4, so mr-0 is exact. Change this if the
                  toolbar's leading/trailing furniture changes. */}
                <div
                  aria-hidden="true"
                  className="mt-2 ml-[6px] h-px shrink-0 bg-gray-200 dark:bg-[#2A2A2A]"
                />
                <FileListHeader
                  sortOption={headerSortOption}
                  onSortChange={headerOnSortChange}
                />
              </>
            )}
        </div>

        <div
          data-drop-region
          className="pl-8 pr-4 pb-6 pt-4"
          style={{
            minHeight: `calc(100% - ${String(HEADER_CHROME_HEIGHT_PX)}px)`,
          }}
        >
          {/* S6 source band: sits ABOVE the loading/pending/no-results ternary
            so it survives every one of those frames (including the empty
            list). Its pending line is a "status" like the search skeleton; the
            error line is gray, not red — the local results above it are still
            correct, this is information about a missing half, not a failure of
            the search. */}
          {showDriveSearchBand ? (
            <div data-testid="drive-search-status" className="pb-3 text-center">
              {driveSearchIsPending ? (
                <div
                  role="status"
                  className="flex items-center justify-center gap-2 text-gray-500 text-sm"
                >
                  <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
                  {t("drive.searching_drive")}
                </div>
              ) : driveSearchStatus === "error" ? (
                <div className="text-gray-500 text-sm">
                  {t("drive.search_drive_error")}
                </div>
              ) : driveSearchIncludesDrive ? (
                <div className="text-gray-500 text-sm">
                  {t("drive.search_drive_included")}
                </div>
              ) : null}
              {driveSearchHiddenCount > 0 ? (
                <div className="text-xs text-gray-500">
                  {t("drive.search_drive_hidden", {
                    count: driveSearchHiddenCount,
                  })}
                </div>
              ) : null}
              {driveSearchIncompleteField === true ? (
                <div className="text-xs text-gray-500">
                  {t("drive.search_drive_incomplete")}
                </div>
              ) : null}
            </div>
          ) : null}
          {activeTab === TABS.settings ? (
            <div className="text-gray-500">{t("settings.coming_soon")}</div>
          ) : isLoading ? (
            // Deterministic skeleton: SkeletonRowList keeps its natural row
            // height (72px) + 12px gap and useSkeletonRows() already returns
            // enough rows to cover the region. No percentage-derived wrapper
            // and no flex-1 stretching — that relied on the WebView resolving
            // min-height:calc(100% - 140px) inside the auto-height
            // [data-drop-region] container.
            <div role="status" aria-label={t("loading")}>
              <SkeletonRowList rows={skeletonRows} />
            </div>
          ) : isSearchPending ? (
            // In-flight search: the result set is unknown yet, so neither
            // "no results" nor "no audio" is truthful (S-03). Mirrors the
            // skeleton's role="status" precedent.
            <div
              role="status"
              aria-label={t("drive.searching")}
              className="flex items-center justify-center gap-2 text-gray-500 py-10 text-center"
            >
              <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
              {t("drive.searching")}
            </div>
          ) : isListingPending ? (
            // The Dexie mirror has not answered for this folder yet, so
            // `filteredItems` is empty because nothing is known — NOT because the
            // folder holds no playable file. Rendering the empty copy here was the
            // intermittent "No playable files in this folder." defect: on a tab
            // remount the store's isLoadingTracks is still the `false` a previous
            // mount left behind, while the fresh liveQuery needs at least one
            // IndexedDB round trip (Dexie schedules the querier from
            // setTimeout(doQuery, 0)). Same skeleton contract as `isLoading`, so
            // the two loading windows are indistinguishable to the user.
            <div role="status" aria-label={t("loading")}>
              <SkeletonRowList rows={skeletonRows} />
            </div>
          ) : explorer.filteredItems.length === 0 ? (
            <div className="text-gray-500 py-10 text-center">
              {hasSearchQuery ? (
                t("drive.no_search_results")
              ) : listingError ? (
                <div className="flex flex-col items-center gap-3">
                  <p className="flex items-center gap-2 text-red-500">
                    <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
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
              ) : (
                t("drive.no_audio")
              )}
            </div>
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
              <VirtualizedSongList
                ref={virtualizedListRef}
                scrollElementRef={mainRef}
                items={explorer.currentItems}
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
                isSelectionMode={explorer.isSelectionMode}
                selectedIds={explorer.selectedIds}
                setSelectedIds={explorer.setSelectedIds}
                setIsSelectionMode={explorer.setIsSelectionMode}
                onBulkMoveClick={handleBulkMoveClick}
                onBulkDeleteClick={handleBulkDeleteClick}
                onBulkDownloadClick={handleBulkDownloadClick}
                hideRowMenus={isVirtualRoot}
                hideRowColumns={isVirtualRoot}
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
        </div>

        <BulkDeleteConfirmModal
          isOpen={showBulkDeleteConfirm}
          onClose={() => {
            setShowBulkDeleteConfirm(false);
          }}
          onConfirm={() => {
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
            void explorer.handleCreateFolder(name, () => {
              setShowNewFolderModal(false);
            });
          }}
          isCreating={explorer.isCreatingFolder}
        />
      </main>

      {/* `contents` so this group owns no box: the `absolute` children anchor
          to `content-column` above, not to the scroller. It exists to keep the
          four surfaces in one place that can be asserted to be outside the
          scroll container. */}
      <div data-testid="floating-surfaces" className="contents">
        {/* Floating download bubble: only while a bulk job runs (hidden
            otherwise). Dragging is clamped to the content column — the area
            inside the sidebar's inner edge - and the panel below is where the
            job is watched/cancelled per file. */}
        <DownloadFab
          visible={bulkDownload.isBulkDownloading && !isDownloadPanelOpen}
          onClick={() => {
            setIsDownloadPanelOpen(true);
          }}
          badge={`${String(bulkDownload.bulkProgress.completed)}/${String(bulkDownload.bulkProgress.total)}`}
          label={t("menu.download_panel_title")}
        />

        {/* Upload bubble + panel. Mounted here (not in App) for the same reason
            the download pair is: the panel is positioned inside the content
            area, and it must outlive a folder change — the surfaces read the
            queue, not the listing. `t` is threaded through so the panel renders
            with the same instance the rest of this tree uses. */}
        <UploadSurfaces t={t} />

        <DownloadPanel
          open={isDownloadPanelOpen}
          onClose={closeDownloadPanel}
          isDownloading={bulkDownload.isBulkDownloading}
          previewPlan={bulkDownload.previewPlan}
          isPreviewing={bulkDownload.isPreviewing}
          previewError={bulkDownload.previewError}
          fileStates={bulkDownload.bulkFileStates}
          selectedIndices={panelSelected}
          onToggleFile={(index) => {
            setPanelSelected(
              new Set(
                panelSelected.has(index)
                  ? [...panelSelected].filter((i) => i !== index)
                  : [...panelSelected, index],
              ),
            );
          }}
          onToggleFolder={(fileIndices) => {
            const allTicked = fileIndices.every((i) => panelSelected.has(i));
            setPanelSelected(
              new Set(
                allTicked
                  ? [...panelSelected].filter((i) => !fileIndices.includes(i))
                  : [...panelSelected, ...fileIndices],
              ),
            );
          }}
          onSelectAll={() => {
            const plan = bulkDownload.previewPlan;
            if (plan) {
              setPanelSelected(new Set(plan.files.map((_, index) => index)));
            }
          }}
          onSelectNone={() => {
            setPanelSelected(new Set());
          }}
          onDownloadSelected={handlePanelDownload}
          onCancelJob={() => {
            void bulkDownload.cancelBulkDownload();
          }}
          onCancelFile={(index) => {
            void bulkDownload.cancelBulkFile(index);
          }}
          t={t}
        />
      </div>
    </div>
  );
});
