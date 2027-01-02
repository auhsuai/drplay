import React, { useState } from "react";
import { Square, SquareCheckBig } from "lucide-react";
import type { Track } from "../../../../types";
import type { DriveItem } from "../../../../types";
import type { SelectionClickModifiers } from "../../../../utils/selectionRange";
import { MoreMenu } from "../../../components/MoreMenu";
import type { MoreMenuVariant } from "../../../components/MoreMenu";
import {
  LIST_ACTIONS_TRACK,
  LIST_GAP,
  LIST_NAME_TRACK,
  LIST_ROW_PADDING,
} from "../listColumnLayout";
import { useHighlightFlash } from "../../hooks/useHighlightFlash";
import { useSongCardMetadata } from "../../hooks/useSongCardMetadata";
import {
  DEFAULT_LIST_COLUMNS_CONFIG,
  type ListColumnsConfig,
} from "../../../../utils/listColumnsConfig";
import { cardStateClass } from "./songCardModel";
import { createSongCardActivation } from "./songCardActivation";
import { useKeyboardCardActivationEnabled } from "../../../../hooks/useKeyboardCardActivation";
import { SongCardColumns } from "./SongCardColumns";
import { SongCardMedia } from "./SongCardMedia";
import { SongCardSubtitle } from "./SongCardSubtitle";

interface SongCardProps {
  item: DriveItem;
  onPlay: (track: Track) => void;
  // Optional parentId: search folder hits carry their real Drive parent so
  // navigation can rebuild a cross-branch breadcrumb; listing rows and legacy
  // callers omit it (plain drill-down append). Kept optional so the 2-arg
  // call shape stays valid where the parent is unknown.
  onOpenFolder: (id: string, name: string, parentId?: string) => void;
  token?: string | null;
  currentFolderId: string;
  currentFolderName: string;
  isHighlighted?: boolean;
  highlightTrigger?: number | undefined;
  folderHistory: { id: string; name: string }[];
  onRefresh: () => void;
  onRemoveItem?: ((id: string) => void) | undefined;
  /** This row is the current track. */
  isCurrent?: boolean | undefined;
  /** True while the current track is actually playing (vs paused). */
  isPlaying?: boolean | undefined;
  isSelectionMode?: boolean;
  isSelected?: boolean;
  onToggleSelection?: (id: string) => void;
  onEnableSelectionMode?: (id: string) => void;
  /**
   * Windows Explorer multi-select click (Ctrl / Shift / Ctrl+Shift). Returns
   * true when the click was consumed as a selection gesture — the card must
   * then NOT play/open. Absent means "no modifier support here" (views with
   * no selection mode, e.g. Recent Files), which keeps the old behaviour.
   */
  onSelectionClick?:
    ((id: string, modifiers: SelectionClickModifiers) => boolean) | undefined;
  hideMenu?: boolean;
  /** True while browsing a shared root: gates play/download/menu actions. */
  sharedContext?: boolean | undefined;
  /** True when this Drive item is pinned for the current account. */
  isPinned?: boolean | undefined;
  // Virtual root ("Root Folders") rows are navigation targets with no real
  // date/size, and the column header is hidden there — so the two "—"
  // placeholders would float with no header above them. When true, both
  // column cells are omitted; everything else renders unchanged.
  hideColumns?: boolean;
  menuVariant?: MoreMenuVariant;
  onBulkMoveClick?: (() => void) | undefined;
  onBulkDeleteClick?: (() => void) | undefined;
  onBulkDownloadClick?: (() => void) | undefined;
  onBulkAddToQueueClick?: (() => void) | undefined;
  onBulkAddToPlaylist?: ((playlistId: string) => Promise<void>) | undefined;
  onBulkCopyClick?: (() => void) | undefined;
  onBulkCopyToTelegramClick?: (() => void) | undefined;
  /**
   * Fill percentage (0-100) of the thin watch bar along the card's top edge —
   * "where the user last was in this file". Only Recent Files passes it; every
   * other caller omits it, which renders no bar at all. `| undefined` is
   * required by exactOptionalPropertyTypes.
   */
  watchProgress?: number | undefined;
  /**
   * Containing-folder path shown after the metadata on search file rows
   * (e.g. "My Drive / Music / Bolero"). Absent outside search; folders never
   * render it. `| undefined` is required by exactOptionalPropertyTypes.
   */
  filePath?: string | undefined;
  /**
   * Full resolved containing-folder path used by the Recently Added metadata
   * line and by Recent history rows for Drive/Shared/Telegram. Displayed
   * compacted (last 4 levels) with the full path in the tooltip.
   */
  resolvedFolderPath?: string | undefined;
  /**
   * Column + metadata-line config shared with FileListHeader. Defaults to the
   * approved default (Date modified + Size visible, existing subtitle line).
   */
  columnsConfig?: ListColumnsConfig | undefined;
  /**
   * Recent Files rows show the history metadata line ("show/folder · source")
   * instead of the default artist • duration line.
   */
  historyMetadata?: boolean | undefined;
}

export const SongCard = React.memo(
  function SongCard({
    item,
    onPlay,
    onOpenFolder,
    token,
    currentFolderId,
    currentFolderName,
    isHighlighted,
    highlightTrigger,
    folderHistory,
    onRefresh,
    onRemoveItem,
    isCurrent,
    isPlaying,
    isSelectionMode,
    isSelected,
    onToggleSelection,
    onEnableSelectionMode,
    onSelectionClick,
    hideMenu,
    sharedContext = false,
    isPinned = false,
    hideColumns = false,
    menuVariant,
    onBulkMoveClick,
    onBulkDeleteClick,
    onBulkDownloadClick,
    onBulkAddToQueueClick,
    onBulkAddToPlaylist,
    onBulkCopyClick,
    onBulkCopyToTelegramClick,
    watchProgress,
    filePath,
    resolvedFolderPath,
    columnsConfig = DEFAULT_LIST_COLUMNS_CONFIG,
    historyMetadata,
  }: SongCardProps) {
    const cardRef = React.useRef<HTMLDivElement>(null);
    const imgRef = React.useRef<HTMLImageElement>(null);
    const { meta, coverUrl, clearCover, retry } = useSongCardMetadata({
      item,
      token,
      imgRef,
    });
    const isFlashOn = useHighlightFlash({
      isHighlighted,
      highlightTrigger,
    });
    const keyboardCardNavEnabled = useKeyboardCardActivationEnabled();
    const [isContextMenuOpen, setIsContextMenuOpen] = useState(false);
    const [isThreeDotsMenuOpen, setIsThreeDotsMenuOpen] = useState(false);
    const [contextMenuPos, setContextMenuPos] = useState<{
      x: number;
      y: number;
    } | null>(null);
    const needsLogin = item.needsLogin === true;
    const titleClass = needsLogin
      ? "font-semibold text-[15px] transition-colors truncate leading-tight mb-0.5 text-gray-500 dark:text-gray-400"
      : `font-semibold text-[15px] transition-colors truncate leading-tight mb-0.5 ${isFlashOn || isCurrent ? "text-brand-text!" : "text-gray-800 dark:text-gray-200"} group-hover:text-brand-text`;

    // Full Drive filename (extension included) for files; folders have no
    // trackInfo and keep the listing title. The ID3 title from the async
    // metadata deliberately does NOT replace the displayed name — the user
    // wants rows to read exactly like the Drive filename (Trash parity).
    const displayName = item.isFolder
      ? item.title
      : (item.trackInfo?.originalName ?? item.title);

    const { handleCardKeyDown, handleCardClick, handleCardMouseDown } =
      createSongCardActivation({
        item,
        needsLogin,
        isSelectionMode,
        sharedContext,
        metaArtist: meta.artist,
        onPlay,
        onOpenFolder,
        onToggleSelection,
        onSelectionClick,
      });

    // B7/S9: a RETRYABLE placeholder — a transient network failure or an
    // app-wide circuit-breaker rejection — is PROVISIONAL: the metadata layer
    // never pins it, so a fresh network read can still succeed for this same
    // mount. The card therefore offers an explicit "Refresh metadata" badge
    // whose click calls the hook's retry() (the ONLY allowed caller: retry()
    // always bypasses the cache/cooldown, A3). Final placeholders (unsupported /
    // no_metadata / disabled) and real entries never show it — retrying them
    // cannot change the answer. Folders never fetch, so never qualify.
    const isRetryablePlaceholder =
      !item.isFolder &&
      (meta.outcome === "transient_failure" || meta.outcome === "circuit_open");

    return (
      <div className="relative w-full">
        <div
          ref={cardRef}
          role="button"
          tabIndex={needsLogin || !keyboardCardNavEnabled ? -1 : 0}
          aria-disabled={needsLogin ? "true" : undefined}
          data-folder-id={item.isFolder ? item.id : undefined}
          data-keyboard-card-nav={keyboardCardNavEnabled ? undefined : "off"}
          onClick={handleCardClick}
          onMouseDown={handleCardMouseDown}
          onKeyDown={keyboardCardNavEnabled ? handleCardKeyDown : undefined}
          onContextMenu={(e) => {
            if (hideMenu || needsLogin) return;
            e.preventDefault();
            setContextMenuPos({ x: e.clientX, y: e.clientY });
            setIsContextMenuOpen(true);
          }}
          // Hover lift lives on this focusable root (not the inner card) so the
          // App.css :focus-visible outline painted on this box travels with the
          // lifted card; lifting the inner card covered the ring's top edge.
          className={`group w-full rounded-xl transition-all duration-300 hover:-translate-y-1 ${needsLogin ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
        >
          <div
            className={
              needsLogin
                ? `relative ${LIST_ROW_PADDING} rounded-xl transition-all duration-300 flex items-center ${LIST_GAP} active:scale-[0.98] w-full hover:shadow-md bg-[#F8F9FA] dark:bg-[#202124]`
                : `relative ${LIST_ROW_PADDING} rounded-xl transition-all duration-300 flex items-center ${LIST_GAP} active:scale-[0.98] w-full hover:shadow-md ${cardStateClass(isFlashOn, isSelected, isCurrent)} ${isFlashOn ? "flash-highlight" : ""}`
            }
          >
            {/* Watch bar: "where the user last was in this file".
                Reuses the PlayerBar seek rail's visual language (SeekRail.tsx):
                a gray TRACK painted behind a brand-primary FILL, both clipped
                by one overflow-hidden container so the ends follow the card's
                rounded-top contour instead of spilling past it.

                WHY THE CLIPPER IS TALLER THAN THE BAR (h-3 vs the bar's h-1):
                CSS Backgrounds 3 §4.5 only scales radii when two ADJACENT radii
                overflow the box dimension they share. The top corners share the
                box WIDTH (12+12 << any card width), so they are never scaled —
                but a box SHORTER than the radius clamps it down to the box
                height instead. A 4px clipper therefore paints a 4px corner while
                the card below paints a real 12px one, and the bar's square-ish
                ends stick out past the card's curve (the reported bug).
                Measured: 4px box -> 4px corner; 12px box -> 12px (== card);
                24px box -> 12px. h-3 (12px = `rounded-xl`) is the minimum that
                restores the true 12px curve, and it is exactly the card's own
                `p-3` top padding, so it never reaches the content.

                Placement is the INNER card so the bar lifts with it on hover;
                the inner card gets no overflow-hidden of its own (that would
                clip the hover shadow) — this clipper is the only clip. */}
            {watchProgress !== undefined && (
              <div
                aria-hidden="true"
                data-testid="song-card-watch-progress"
                className="pointer-events-none absolute inset-x-0 top-0 h-3 overflow-hidden rounded-t-xl"
              >
                {/* Track groove: the not-yet-watched part still reads as a
                    trough (same tokens as SeekRail's rail root). Only the top
                    4px are painted — the rest of the clipper is transparent,
                    and `overflow-hidden` clips without filling. */}
                <div
                  data-testid="song-card-watch-progress-track"
                  className="absolute inset-x-0 top-0 h-1 bg-gray-300 transition-[height] duration-200 group-hover:h-1.5 dark:bg-[#2A2A2A]"
                />
                {/* Fill: identical class recipe to SeekRail's progress-fill —
                    flat head, rounded-r-sm tail, GPU-composited width. */}
                <div
                  data-testid="song-card-watch-progress-fill"
                  className="absolute top-0 left-0 h-1 rounded-r-sm bg-brand-primary transition-[height,width] duration-200 group-hover:h-1.5 transform-gpu will-change-[width]"
                  style={{ width: `${String(watchProgress)}%` }}
                />
              </div>
            )}
            {isSelectionMode && (
              <div className="flex-shrink-0 flex items-center justify-center animate-in zoom-in duration-200">
                {isSelected ? (
                  <SquareCheckBig className="w-5 h-5 text-brand-text" />
                ) : (
                  <Square className="w-5 h-5 text-gray-400 dark:text-gray-500 group-hover:text-gray-500 dark:group-hover:text-gray-400" />
                )}
              </div>
            )}
            <SongCardMedia
              item={item}
              coverUrl={coverUrl}
              displayName={displayName}
              imgRef={imgRef}
              needsLogin={needsLogin}
              isFlashOn={isFlashOn}
              isCurrent={isCurrent}
              isPlaying={isPlaying}
              isPinned={isPinned}
              isRetryablePlaceholder={isRetryablePlaceholder}
              onClearCover={clearCover}
              onRetry={retry}
            />
            <div
              className={`${LIST_NAME_TRACK} overflow-hidden flex flex-col justify-center pr-2`}
            >
              <h3 className={titleClass} title={displayName}>
                {displayName}
              </h3>
              <SongCardSubtitle
                item={item}
                meta={meta}
                columnsConfig={columnsConfig}
                filePath={filePath}
                resolvedFolderPath={resolvedFolderPath}
                needsLogin={needsLogin}
                historyMetadata={historyMetadata}
              />
            </div>
            {!hideColumns && (
              <SongCardColumns
                item={item}
                meta={meta}
                columnsConfig={columnsConfig}
              />
            )}
            {!hideMenu && (
              // Same fixed actions box as the header's trailing spacer (36px);
              // the parent gap-4 provides the spacing, so no ml-2 here.
              <div
                className={`${LIST_ACTIONS_TRACK} flex items-center justify-end shrink-0 transition-opacity ${isThreeDotsMenuOpen || isContextMenuOpen || isFlashOn ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}`}
              >
                <MoreMenu
                  track={item.trackInfo}
                  driveItem={item}
                  token={token}
                  currentFolderId={currentFolderId}
                  currentFolderName={currentFolderName}
                  folderHistory={folderHistory}
                  onRefresh={onRefresh}
                  onRemoveItem={onRemoveItem}
                  variant={menuVariant}
                  sharedContext={sharedContext}
                  forceOpen={isContextMenuOpen}
                  onClose={() => {
                    setIsContextMenuOpen(false);
                    setContextMenuPos(null);
                  }}
                  anchorPoint={contextMenuPos}
                  onOpenChange={setIsThreeDotsMenuOpen}
                  onSelectMultiple={() => {
                    onEnableSelectionMode?.(item.id);
                  }}
                  isBulkSelected={isSelectionMode && isSelected}
                  onBulkMoveClick={onBulkMoveClick}
                  onBulkDeleteClick={onBulkDeleteClick}
                  onBulkDownloadClick={onBulkDownloadClick}
                  onBulkAddToQueueClick={onBulkAddToQueueClick}
                  onBulkAddToPlaylist={onBulkAddToPlaylist}
                  onBulkCopyClick={onBulkCopyClick}
                  onBulkCopyToTelegramClick={onBulkCopyToTelegramClick}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    );
  },
  (prev, next) => {
    return (
      prev.item.id === next.item.id &&
      prev.item.title === next.item.title &&
      prev.item.isFolder === next.item.isFolder &&
      // Show folders swap the folder icon for the local cover once coverPath
      // is persisted (async live-query re-emit), so a late coverUrl must pass.
      prev.item.coverUrl === next.item.coverUrl &&
      prev.item.sourceKind === next.item.sourceKind &&
      prev.item.needsLogin === next.item.needsLogin &&
      prev.item.capabilities === next.item.capabilities &&
      prev.item.parentId === next.item.parentId &&
      prev.item.trackInfo?.id === next.item.trackInfo?.id &&
      prev.item.trackInfo?.queueItemId === next.item.trackInfo?.queueItemId &&
      // The h3 renders trackInfo.originalName (full filename with extension).
      // Without this check a rename that keeps the extension-stripped title
      // identical (e.g. extension case change) would leave the stale name.
      prev.item.trackInfo?.originalName === next.item.trackInfo?.originalName &&
      prev.item.size === next.item.size &&
      // The Date column renders modifiedTime — without this check a
      // delta-sync update that changes it re-sorts the list but leaves the
      // mounted card rendering the stale date.
      prev.item.modifiedTime === next.item.modifiedTime &&
      prev.item.hhpandaNewCount === next.item.hhpandaNewCount &&
      prev.item.trackInfo?.hhpanda?.isNew ===
        next.item.trackInfo?.hhpanda?.isNew &&
      prev.item.stpNewCount === next.item.stpNewCount &&
      prev.item.trackInfo?.stp?.isNew === next.item.trackInfo?.stp?.isNew &&
      prev.isCurrent === next.isCurrent &&
      prev.isPlaying === next.isPlaying &&
      prev.isSelected === next.isSelected &&
      prev.isSelectionMode === next.isSelectionMode &&
      prev.isHighlighted === next.isHighlighted &&
      prev.highlightTrigger === next.highlightTrigger &&
      prev.isPinned === next.isPinned &&
      prev.sharedContext === next.sharedContext &&
      // The top watch bar's width is derived from watchProgress alone — without
      // this check a position update (e.g. after a replay) would leave the
      // mounted card showing the stale fill.
      prev.watchProgress === next.watchProgress &&
      // Search file rows render the containing-folder path on the metadata
      // line; a late-resolved path must reach the mounted card.
      prev.filePath === next.filePath &&
      prev.resolvedFolderPath === next.resolvedFolderPath &&
      // Column/metadata-line config changes must reach mounted rows.
      prev.columnsConfig === next.columnsConfig &&
      prev.historyMetadata === next.historyMetadata &&
      // Late-resolved Rophim show title must reach the mounted row.
      prev.item.trackInfo?.showTitle === next.item.trackInfo?.showTitle
    );
  },
);
