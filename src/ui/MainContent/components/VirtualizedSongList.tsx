import React from "react";
import { useTranslation } from "react-i18next";
import {
  useVirtualizer,
  type ScrollToOptions,
  type VirtualItem,
  type Virtualizer,
} from "@tanstack/react-virtual";
import type { Track } from "../../../types";
import type { DriveItem } from "../../../types";
import type { SelectionClickModifiers } from "../../../utils/selectionRange";
import { canActOnSharedItem } from "../../../utils/rootPermissions";
import { usePinnedIds } from "../../../hooks/usePinnedIds";
import type { SearchResultTreeInfo } from "../../../search/groupSearchResults";
import type { ListColumnsConfig } from "../../../utils/listColumnsConfig";
import { SongCard } from "./SongCard";
import { SportsMatchCard } from "./SportsMatchCard";
import { useKeyboardCardActivationEnabled } from "../../../hooks/useKeyboardCardActivation";

// Estimated height of one virtualized row: SongCard (48px icon + p-3 24px = 72px)
// + pb-3 wrapper (12px) = 84px, matching SkeletonRowList's 72px + gap-3 pitch so
// the skeleton→list crossfade has no per-row shift.
// Must match the real rendered height or the virtualizer miscalculates scroll
// offsets and scrollToIndex jumps to the wrong position.
const ROW_ESTIMATED_SIZE_PX = 84;

// One indentation step per folder depth in search results, plus the rail inset
// inside that step. Horizontal only, so the virtualizer's 84px row estimate and
// scroll restore stay unchanged.
const TREE_INDENT_STEP_PX = 24;
const TREE_RAIL_OFFSET_PX = 7;
const TREE_GUIDE_CLASS =
  "absolute top-0 bottom-0 border-l-2 border-gray-200 dark:border-[#2f3036]";

// PageUp/PageDown step. No viewport height is available here; 10 rows is a
// screenful, same step QueueList uses.
const PAGE_STEP = 10;

// How long the list waits after the last scroll notification before reporting
// its resting position to the parent. A scroll fires many notifications per
// frame and every one would otherwise allocate a measurements snapshot; the
// parent only needs the position at rest (and, on unmount, the final one).
const POSITION_REPORT_DEBOUNCE_MS = 200;

const rowId = (index: number): string => `song-row-${String(index)}`;

export type VirtualizedSongListHandle = {
  scrollToIndex: (index: number, options?: ScrollToOptions) => void;
  /** Jump to an exact scroll offset (locate-return context restore). */
  scrollToOffset: (offset: number) => void;
  /** Make the row the grid's active descendant and focus the grid on it. */
  focusRow: (index: number) => void;
};

/** The list position a parent needs to put the user back after a remount. */
export interface SongListPosition {
  /** scrollTop of the scrolling element (the virtualizer's scrollOffset). */
  offset: number;
  /** Measured rows, usable as the next instance's initialMeasurementsCache. */
  snapshot: VirtualItem[];
}

export const VirtualizedSongList = React.memo(function VirtualizedSongList({
  items,
  scrollElementRef,
  onPlay,
  onOpenFolder,
  token,
  currentFolderId,
  currentFolderName,
  folderHistory,
  flashTarget,
  currentTrackId,
  isPlaying,
  onRefresh,
  onRemoveItem,
  isSelectionMode,
  selectedIds,
  onToggleSelection,
  onEnableSelectionMode,
  onSelectionClick,
  onBulkMoveClick,
  onBulkDeleteClick,
  onBulkDownloadClick,
  onBulkAddToQueueClick,
  onBulkAddToPlaylist,
  onBulkCopyClick,
  onBulkCopyToTelegramClick,
  hideRowMenus = false,
  hideRowColumns = false,
  sharedContext = false,
  restorePosition,
  onPositionChange,
  onActiveItemChange,
  watchProgressById,
  treeMetaById,
  filePathsById,
  columnsConfig,
  ariaBusy = false,
  ref,
}: {
  items: DriveItem[];
  scrollElementRef: React.RefObject<HTMLElement | null>;
  onPlay: (track: Track) => void;
  onOpenFolder: (id: string, name: string, parentId?: string) => void;
  token: string | null;
  currentFolderId: string;
  currentFolderName: string;
  folderHistory: { id: string; name: string }[];
  /** Locate flash cue, enabled by the controller only after scroll settles. */
  flashTarget?: { id: string; ts: number } | null | undefined;
  /** Id of the current track (row highlight), if any. */
  currentTrackId: string | undefined;
  /** True while that track is actually playing (vs paused). */
  isPlaying?: boolean | undefined;
  onRefresh: () => void;
  onRemoveItem?: ((id: string) => void) | undefined;
  isSelectionMode: boolean;
  selectedIds: Set<string>;
  // Selection mutations are OWNED by the explorer (it holds the ids, the anchor
  // and the displayed order): the list only forwards the non-modifier entry
  // paths, so every "select this row" path sets the anchor in one place.
  /** Keyboard Enter/Space in selection mode: toggle + anchor (Ctrl semantics). */
  onToggleSelection: (id: string) => void;
  /** Row menu → "Select multiple items": select only this row, anchored. */
  onEnableSelectionMode: (id: string) => void;
  /**
   * Windows Explorer multi-select click, owned by the explorer (it holds the
   * anchor and the displayed order). Optional so callers without selection
   * mode keep compiling; when present, a consumed click never plays/opens.
   */
  onSelectionClick?:
    ((id: string, modifiers: SelectionClickModifiers) => boolean) | undefined;
  onBulkMoveClick: () => void;
  onBulkDeleteClick: () => void;
  onBulkDownloadClick?: (() => void) | undefined;
  onBulkAddToQueueClick?: (() => void) | undefined;
  onBulkAddToPlaylist?: ((playlistId: string) => Promise<void>) | undefined;
  onBulkCopyClick?: (() => void) | undefined;
  onBulkCopyToTelegramClick?: (() => void) | undefined;
  // Hides each row's MoreMenu + context menu (virtual root: root rows are
  // navigation targets, never delete/move targets).
  hideRowMenus?: boolean;
  // Hides each row's Date/Size cells (virtual root: root rows carry no real
  // date/size, and the column header is hidden there — two "—" placeholders
  // would float with nothing above them).
  hideRowColumns?: boolean;
  /** True while browsing a shared root: gates play/download/menu actions. */
  sharedContext?: boolean;
  /**
   * Position captured before the previous unmount of this list (same folder
   * AND same page), restored through the virtualizer's one-shot mount options.
   * Only pass it when the rows it describes are the rows about to render.
   */
  restorePosition?: SongListPosition | null | undefined;
  /** Reports the resting list position (debounced) and the final one on unmount. */
  onPositionChange?: ((position: SongListPosition) => void) | undefined;
  /** Reports the active row id so locate can restore row focus. */
  onActiveItemChange?: ((itemId: string | null) => void) | undefined;
  /**
   * Per-row watch-bar percentages for this listing (id → 0-100), read once by
   * the parent and threaded down so a row never reads IDB itself. Absent means
   * "no bars" (same as a row without a percentage).
   */
  watchProgressById?: ReadonlyMap<string, number> | undefined;
  /**
   * Search-only folder tree metadata keyed by item id. Absent means a flat
   * listing; files never carry depth here.
   */
  treeMetaById?: ReadonlyMap<string, SearchResultTreeInfo> | undefined;
  /**
   * Search-only containing-folder paths for file rows (id → path). Folders
   * never read this; absent means no path is shown.
   */
  filePathsById?: ReadonlyMap<string, string> | undefined;
  /** Shared column/metadata config; rows re-render when it changes. */
  columnsConfig?: ListColumnsConfig | undefined;
  /** True while a background refresh/search runs over the visible list. */
  ariaBusy?: boolean | undefined;
  ref?: React.Ref<VirtualizedSongListHandle>;
}) {
  const { t } = useTranslation();
  const keyboardCardNavEnabled = useKeyboardCardActivationEnabled();
  // One live pins read for the whole list (My Drive listing + search results);
  // rows never subscribe to the pin table themselves.
  const pinnedIds = usePinnedIds();

  // --- Position reporting (debounced) -------------------------------------
  // The virtualizer notifies on every observed offset change (many times per
  // frame while scrolling). Taking a measurements snapshot there would
  // allocate on every notification, so the notification only parks the
  // instance in a ref and (re)arms a timer; the snapshot is taken once, when
  // the list comes to rest. Nothing here touches React state, so a scroll can
  // never trigger a re-render loop.
  const onPositionChangeRef = React.useRef(onPositionChange);
  React.useEffect(() => {
    onPositionChangeRef.current = onPositionChange;
  });
  const instanceRef = React.useRef<Virtualizer<HTMLElement, Element> | null>(
    null,
  );
  const reportTimerRef = React.useRef<number | null>(null);

  // Deliver the parked position now: on unmount the parent is about to be
  // destroyed but its callback is still valid, and the store write is exactly
  // what has to survive the teardown.
  const flushPosition = React.useCallback(() => {
    if (reportTimerRef.current !== null) {
      window.clearTimeout(reportTimerRef.current);
      reportTimerRef.current = null;
    }
    const instance = instanceRef.current;
    if (instance === null) return;
    onPositionChangeRef.current?.({
      offset: instance.scrollOffset ?? 0,
      snapshot: instance.takeSnapshot(),
    });
  }, []);

  const rowVirtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollElementRef.current,
    estimateSize: () => ROW_ESTIMATED_SIZE_PX,
    overscan: 15,
    getItemKey: (index: number) => items[index]?.id ?? index,
    useFlushSync: false,
    directDomUpdates: true,
    // Both are consumed by the virtualizer's FIRST measurement pass only, so
    // they can never fight a later user scroll: the initial offset is what
    // _willUpdate feeds to _scrollToOffset on mount, and pairing it with the
    // measurements cache is what makes the restored pixel exact
    // (virtual-core index.d.ts:72 initialOffset, :78 initialMeasurementsCache).
    initialOffset: restorePosition?.offset ?? 0,
    initialMeasurementsCache: restorePosition?.snapshot ?? [],
    onChange: (instance) => {
      // Runs outside React's render path (useFlushSync is off). Only the
      // instance is parked here — no state, so no re-render per frame; the
      // snapshot is taken when the list comes to rest, see the timer effect.
      instanceRef.current = instance;
      if (reportTimerRef.current !== null) {
        window.clearTimeout(reportTimerRef.current);
      }
      reportTimerRef.current = window.setTimeout(() => {
        reportTimerRef.current = null;
        flushPosition();
      }, POSITION_REPORT_DEBOUNCE_MS);
    },
  });

  const gridRef = React.useRef<HTMLDivElement | null>(null);
  const virtualizerContainerRef: unknown = rowVirtualizer.containerRef;
  const setGridElement = React.useCallback(
    (node: HTMLDivElement | null) => {
      gridRef.current = node;
      if (typeof virtualizerContainerRef === "function") {
        (virtualizerContainerRef as (node: HTMLElement | null) => void)(node);
      }
    },
    [virtualizerContainerRef],
  );
  const [activeIndex, setActiveIndex] = React.useState(-1);
  const [containerFocused, setContainerFocused] = React.useState(false);

  React.useImperativeHandle(ref, () => ({
    scrollToIndex: (index, options) => {
      rowVirtualizer.scrollToIndex(index, options);
    },
    scrollToOffset: (offset) => {
      rowVirtualizer.scrollToOffset(offset, { align: "start" });
    },
    focusRow: (index) => {
      setActiveIndex(index);
      gridRef.current?.focus({ preventScroll: true });
    },
  }));

  // Unmount capture. React runs cleanups BEFORE removing the nodes, and the
  // virtualizer instance (a stable state value) still holds its last observed
  // scrollOffset + measurements, so the list can report where it stood even
  // though the scroll container is about to disappear. This is the moment the
  // tab switch destroys the view; the store write is what survives it.
  // The deps are the identity of this list: a different folder/page remounts
  // through the parent, but flushing on those changes too keeps the record
  // pointing at rows that really were on screen.
  React.useEffect(() => {
    return () => {
      flushPosition();
    };
  }, [flushPosition]);

  const virtualItems = rowVirtualizer.getVirtualItems();

  // ARIA composite widget (APG layout grid): the container owns the keyboard
  // and keeps `aria-activedescendant` on the active row. Rows outside the
  // render window have no DOM node, so arrow navigation goes through the
  // virtualizer (scrollToIndex) instead of real focus — this is what makes
  // every row keyboard-reachable without dropping virtualization.
  // The ring is the keyboard-navigation indicator only (App.css removes the
  // native outline). A click on the non-focusable padding gap between rows
  // focuses this container as the nearest focusable ancestor — no keyboard
  // involved. The flag covers exactly the focus event the browser fires
  // synchronously during the mousedown task; the timeout drops it before any
  // later focus, so a subsequent keyboard focus still rings (no stale flag).
  const pointerFocusRef = React.useRef(false);
  const markPointerFocus = () => {
    pointerFocusRef.current = true;
    window.setTimeout(() => {
      pointerFocusRef.current = false;
    }, 0);
  };

  const playingIndex = currentTrackId
    ? items.findIndex((item) => item.trackInfo?.id === currentTrackId)
    : -1;

  // Items change (search filter, navigation, data churn) while an index is
  // active — an out-of-range index simply has no active row.
  const effectiveActiveIndex =
    activeIndex >= 0 && activeIndex < items.length ? activeIndex : -1;

  const activeItemId =
    effectiveActiveIndex >= 0
      ? (items[effectiveActiveIndex]?.id ?? null)
      : null;
  React.useEffect(() => {
    onActiveItemChange?.(activeItemId);
  }, [activeItemId, onActiveItemChange]);

  // Visible active-row marker while the grid owns the keyboard focus.
  const rowClassName = (index: number): string =>
    keyboardCardNavEnabled && containerFocused && effectiveActiveIndex === index
      ? "pb-3 rounded-xl ring-2 ring-inset ring-brand-primary/50"
      : "pb-3";

  // Keyboard activation mirrors SongCard's click exactly: selection mode
  // toggles, folder opens (parentId rides along for search folder hits),
  // track plays through the same onPlay handler the click path uses.
  const activate = (index: number) => {
    const item = items[index];
    if (!item || item.needsLogin === true) return;
    if (isSelectionMode) {
      onToggleSelection(item.id);
      return;
    }
    if (item.sportsMatch !== undefined) {
      // Sports-B2: match rows open the synthetic match detail folder.
      if (item.parentId !== undefined) {
        onOpenFolder(item.id, item.title, item.parentId);
      } else {
        onOpenFolder(item.id, item.title);
      }
      return;
    }
    if (item.isFolder) {
      if (item.parentId !== undefined) {
        onOpenFolder(item.id, item.title, item.parentId);
      } else {
        onOpenFolder(item.id, item.title);
      }
      return;
    }
    const track = item.trackInfo;
    if (!track) return;
    if (!canActOnSharedItem(item, "canDownload", sharedContext)) return;
    onPlay(track);
  };

  const moveTo = (index: number) => {
    setActiveIndex(index);
    rowVirtualizer.scrollToIndex(index, { align: "auto" });
  };

  const moveActive = (next: number) => {
    if (items.length === 0) return;
    moveTo(Math.max(0, Math.min(items.length - 1, next)));
  };

  // ArrowUp/ArrowDown wrap around the ends (keyboard model for this list).
  const moveActiveWrapped = (delta: 1 | -1) => {
    if (items.length === 0) return;
    moveTo(
      effectiveActiveIndex < 0
        ? delta > 0
          ? 0
          : items.length - 1
        : (effectiveActiveIndex + delta + items.length) % items.length,
    );
  };

  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // Inner controls (MoreMenu trigger, selection checkbox) own their keys.
    if (target !== e.currentTarget && target.closest("button, input")) return;

    if (e.key === "Enter" || e.key === " ") {
      // A focused card activates itself (bubbled keys must not double-fire).
      if (target !== e.currentTarget || effectiveActiveIndex < 0) return;
      e.preventDefault();
      activate(effectiveActiveIndex);
      return;
    }

    const base =
      effectiveActiveIndex >= 0 ? effectiveActiveIndex : playingIndex;
    switch (e.key) {
      case "ArrowDown":
        moveActiveWrapped(1);
        break;
      case "ArrowUp":
        moveActiveWrapped(-1);
        break;
      case "PageDown":
        moveActive(base + PAGE_STEP);
        break;
      case "PageUp":
        moveActive(base - PAGE_STEP);
        break;
      case "Home":
        moveActive(0);
        break;
      case "End":
        moveActive(items.length - 1);
        break;
      default:
        return;
    }
    e.preventDefault();
    // Keys pressed on a card hand focus back to the grid owner: the
    // activedescendant model only announces while the grid has focus.
    e.currentTarget.focus();
  };

  return (
    <div
      ref={setGridElement}
      role="grid"
      aria-label={t("drive.song_list")}
      aria-busy={ariaBusy ? "true" : undefined}
      aria-rowcount={items.length}
      aria-colcount={1}
      aria-multiselectable={isSelectionMode || undefined}
      tabIndex={keyboardCardNavEnabled ? 0 : -1}
      data-keyboard-card-nav={keyboardCardNavEnabled ? undefined : "off"}
      aria-activedescendant={
        keyboardCardNavEnabled && effectiveActiveIndex >= 0
          ? rowId(effectiveActiveIndex)
          : undefined
      }
      onKeyDown={keyboardCardNavEnabled ? onListKeyDown : undefined}
      onPointerDownCapture={markPointerFocus}
      onFocus={(e) => {
        if (!keyboardCardNavEnabled) return;
        if (e.target !== e.currentTarget) return;
        if (!pointerFocusRef.current) setContainerFocused(true);
        // First focus lands on the playing row (or the top); focus returning
        // mid-navigation keeps the existing active row.
        setActiveIndex((prev) =>
          prev >= 0 && prev < items.length
            ? prev
            : playingIndex >= 0
              ? playingIndex
              : items.length > 0
                ? 0
                : -1,
        );
      }}
      onBlur={(e) => {
        if (!keyboardCardNavEnabled) return;
        if (e.target === e.currentTarget) setContainerFocused(false);
      }}
      style={{
        position: "relative",
        width: "100%",
        pointerEvents: rowVirtualizer.isScrolling ? "none" : "auto",
      }}
    >
      {virtualItems.map((virtualRow) => {
        // The virtualizer can briefly report a stale index while the items
        // list is being filtered/replaced (count changes async), so the
        // runtime guard stays even though the array type says non-null.
        const item = items[virtualRow.index];
        if (!item) return null;
        const treeMeta = item.isFolder ? treeMetaById?.get(item.id) : undefined;
        const treeDepth = treeMeta?.depth ?? 0;
        const hasTreeParent = treeDepth > 0;
        return (
          <div
            key={virtualRow.key}
            ref={rowVirtualizer.measureElement}
            data-index={virtualRow.index}
            data-tree-depth={hasTreeParent ? treeDepth : undefined}
            id={rowId(virtualRow.index)}
            role="row"
            aria-rowindex={virtualRow.index + 1}
            aria-level={hasTreeParent ? treeDepth + 1 : undefined}
            aria-selected={
              isSelectionMode
                ? selectedIds.has(item.id)
                : selectedIds.has(item.id) ||
                  (!!currentTrackId && item.trackInfo?.id === currentTrackId)
            }
            onFocus={() => {
              setActiveIndex(virtualRow.index);
            }}
            className={rowClassName(virtualRow.index)}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
            }}
          >
            {hasTreeParent && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0"
              >
                {Array.from({ length: treeDepth }, (_, level) => (
                  <span
                    key={level}
                    data-tree-guide=""
                    className={TREE_GUIDE_CLASS}
                    style={{
                      left: `${String(level * TREE_INDENT_STEP_PX + TREE_RAIL_OFFSET_PX)}px`,
                    }}
                  />
                ))}
              </div>
            )}
            <div
              role="gridcell"
              style={
                hasTreeParent
                  ? {
                      paddingLeft: `${String(treeDepth * TREE_INDENT_STEP_PX)}px`,
                    }
                  : undefined
              }
            >
              {item.sportsMatch !== undefined ? (
                <SportsMatchCard
                  match={item.sportsMatch}
                  onOpen={() => {
                    if (item.parentId !== undefined) {
                      onOpenFolder(item.id, item.title, item.parentId);
                    } else {
                      onOpenFolder(item.id, item.title);
                    }
                  }}
                />
              ) : (
                <SongCard
                  item={item}
                  onPlay={onPlay}
                  onOpenFolder={onOpenFolder}
                  token={token}
                  currentFolderId={currentFolderId}
                  currentFolderName={currentFolderName}
                  folderHistory={folderHistory}
                  isHighlighted={item.id === flashTarget?.id}
                  highlightTrigger={
                    item.id === flashTarget?.id ? flashTarget.ts : undefined
                  }
                  isCurrent={
                    !!currentTrackId && item.trackInfo?.id === currentTrackId
                  }
                  isPlaying={isPlaying}
                  onRefresh={onRefresh}
                  onRemoveItem={onRemoveItem}
                  isSelectionMode={isSelectionMode}
                  isSelected={selectedIds.has(item.id)}
                  onToggleSelection={onToggleSelection}
                  onEnableSelectionMode={onEnableSelectionMode}
                  onSelectionClick={onSelectionClick}
                  onBulkMoveClick={onBulkMoveClick}
                  onBulkDeleteClick={onBulkDeleteClick}
                  onBulkDownloadClick={onBulkDownloadClick}
                  onBulkAddToQueueClick={onBulkAddToQueueClick}
                  onBulkAddToPlaylist={onBulkAddToPlaylist}
                  onBulkCopyClick={onBulkCopyClick}
                  onBulkCopyToTelegramClick={onBulkCopyToTelegramClick}
                  hideMenu={hideRowMenus}
                  hideColumns={hideRowColumns}
                  sharedContext={sharedContext}
                  isPinned={pinnedIds.has(item.id)}
                  watchProgress={watchProgressById?.get(item.id)}
                  filePath={
                    item.isFolder ? undefined : filePathsById?.get(item.id)
                  }
                  columnsConfig={columnsConfig}
                />
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
});
