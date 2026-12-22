import React, { useCallback, useEffect, useRef } from "react";
import type { Track } from "../../../types";
import { useTranslation } from "react-i18next";
import { VIRTUAL_ROOT_ID, type TabKey } from "../../../utils/driveConstants";
import { clearPrefetchedStreams } from "../../../utils/streamPrefetcher";
import { resetSourceFilter } from "../utils/mainContentSelection";
import type { VirtualizedSongListHandle } from "../components/VirtualizedSongList";
import { useDriveExplorer } from "../../../hooks/useDriveExplorer";
import { useBulkDownload } from "../../../hooks/useBulkDownload";
import { useDriveRootSelector } from "../../../hooks/useDriveRootSelector";
import { useOmnibox } from "../../../hooks/useOmnibox";
import { useDriveStore } from "../../../store/driveStore";
import { useSkeletonRows } from "../hooks/useSkeletonRows";
import { useHighlightScroll } from "../hooks/useHighlightScroll";
import { useMainContentKeyboard } from "../hooks/useMainContentKeyboard";
import { useLibraryCommandBridge } from "../hooks/useLibraryCommandBridge";
import { hasBlockingOverlay } from "../hooks/keyboardOverlayGuard";
import { useCurrentFolderPermissions } from "../../../hooks/useCurrentFolderPermissions";
import { useTelegramRootScan } from "../../../hooks/useTelegramRootScan";
import { canApplySelectionAction } from "../../../utils/rootPermissions";
import {
  rootSource,
  type RootFolder,
  type RootSource,
} from "../../../utils/rootFolders";
import {
  buildTrackFromOmniboxTarget,
  canPlayOmniboxTarget,
} from "../../../omnibox/omniboxActions";
import { useAuthStore } from "../../../store/authStore";
import { isTelegramTrack } from "../../../utils/telegram";
import { telegramCopyInputForTrack } from "../../../utils/telegramLinks";
import { enqueueTelegramCopyTracks } from "../../../utils/telegramCopyEnqueue";
import { appendTracksToQueue } from "../../../store/queueOps";
import { addTracksToPlaylist } from "../../../utils/playlistBulkAdd";
import { requestUploadPanel } from "../../../utils/uploadPanelRequest";
import { captureError } from "../../../utils/errorLog";
import { showErrorToast, showSuccessToast } from "../../../utils/simpleToast";
import { DEBUG_EVENTS, onDebugEvent } from "../../debug/debugEvents";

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
  onPlay,
  onOpenFolder,
  onBack,
  hasHistory,
  folderHistory,
  currentFolderName,
  currentFolderId,
  token,
  highlightedFileId,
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
      // eslint-disable-next-line react-hooks/set-state-in-effect -- pre-existing display-filter reset, moved unchanged
      setSourceFilter((prev) => resetSourceFilter(prev));
    }
  }, [isVirtualRoot]);
  const effectiveSourceFilter = React.useMemo(
    () =>
      sourceFilter.filter((source) => availableRootSources.includes(source)),
    [sourceFilter, availableRootSources],
  );

  useEffect(() => {
    isInitialMount.current = false;
  }, []);

  const omnibox = useOmnibox({
    query: typeof explorer.searchQuery === "string" ? explorer.searchQuery : "",
    token,
  });
  const { commitRootFolders: commitRootFoldersFromSelector } =
    useDriveRootSelector();
  const commitRoots = onCommitRoots ?? commitRootFoldersFromSelector;

  const addOmniboxRoot = async (
    root: RootFolder | undefined,
  ): Promise<void> => {
    if (root === undefined) return;
    const currentRoots = useDriveStore.getState().rootFolders;
    if (currentRoots.some((entry) => entry.id === root.id)) return;
    try {
      const committed = await commitRoots([...currentRoots, root]);
      if (!committed) {
        showErrorToast(t("folder_selection.roots_commit_failed"));
      }
    } catch (err: unknown) {
      void captureError({
        level: "error",
        source: "MainContent",
        message: `omnibox-add-root-failed:${
          err instanceof Error ? err.name : typeof err
        }`,
      });
      showErrorToast(t("folder_selection.roots_commit_failed"));
    }
  };

  const handleOmniboxActivate = (): boolean => {
    const target = omnibox.target;
    if (target === null) return false;
    if (target.kind === "drive-folder" || target.kind === "drive-file") {
      if (!target.inRoot) {
        if (target.addRoot === undefined) return false;
        void addOmniboxRoot(target.addRoot);
        return true;
      }
      if (target.kind === "drive-folder") {
        const isConfiguredRoot = useDriveStore
          .getState()
          .rootFolders.some((root) => root.id === target.id);
        if (isConfiguredRoot) {
          onOpenFolder(target.id, target.name, VIRTUAL_ROOT_ID);
        } else if (target.parentId !== undefined) {
          onOpenFolder(target.id, target.name, target.parentId);
        } else {
          onOpenFolder(target.id, target.name);
        }
        return true;
      }
      window.dispatchEvent(
        new CustomEvent("locate-file", {
          detail: {
            fileId: target.id,
            ...(target.parentId !== undefined
              ? { parentId: target.parentId }
              : {}),
            ...(target.parentName !== undefined
              ? { parentName: target.parentName }
              : {}),
          },
        }),
      );
      return true;
    }
    window.dispatchEvent(
      new CustomEvent("locate-file", {
        detail: {
          fileId: target.id,
          ...(target.topicId !== undefined ? { topicId: target.topicId } : {}),
        },
      }),
    );
    return true;
  };

  const handleSearchEnter = (): boolean => {
    if (
      hasBlockingOverlay({
        showNewFolderModal,
        showBulkMoveScreen,
        showBulkDeleteConfirm,
        isNowPlayingOpen,
      })
    ) {
      return false;
    }
    return handleOmniboxActivate();
  };

  const handleOmniboxPlay = (): void => {
    const target = omnibox.target;
    if (target === null || target.kind !== "drive-file") return;
    if (!canPlayOmniboxTarget(target)) return;
    onPlay(buildTrackFromOmniboxTarget(target));
  };

  const handleOmniboxAddToRoot = (): void => {
    const target = omnibox.target;
    if (
      target === null ||
      target.kind === "telegram-track" ||
      target.addRoot === undefined
    ) {
      return;
    }
    void addOmniboxRoot(target.addRoot);
  };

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
    showNewFolderModal,
    showBulkMoveScreen,
    showBulkDeleteConfirm,
    isNowPlayingOpen,
    hasHistory,
    onBack,
  });

  // Virtualizer is now isolated inside VirtualizedSongList
  const virtualizedListRef = useRef<VirtualizedSongListHandle>(null);

  useHighlightScroll({
    mainRef,
    virtualizedListRef,
    currentFolderId,
    highlightedFileId,
    filteredItems: explorer.filteredItems,
    currentPage: explorer.currentPage,
    setCurrentPage: explorer.setCurrentPage,
  });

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
  // eslint-disable-next-line react-hooks/refs -- pre-existing latest-ref write during render, moved unchanged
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

  const handleBulkMoveCancel = (): void => {
    setShowBulkMoveScreen(false);
  };
  const handleBulkMoveSelectFolder = (destId: string): void => {
    if (!bulkPermissionRef.current.move) return;
    void explorer.handleBulkMove(destId, () => {
      setShowBulkMoveScreen(false);
    });
  };
  const handleBulkCopyCancel = (): void => {
    setShowBulkCopyScreen(false);
  };
  const handleBulkDeleteClose = (): void => {
    setShowBulkDeleteConfirm(false);
  };
  const handleBulkDeleteConfirm = (): void => {
    if (!bulkPermissionRef.current.delete) return;
    void explorer.handleBulkDelete(() => {
      setShowBulkDeleteConfirm(false);
    });
  };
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
    availableRootSources,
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
    isListingPending,
    omnibox,
    handleSearchEnter,
    handleOmniboxActivate,
    handleOmniboxPlay,
    handleOmniboxAddToRoot,
  };
}
