import React, { useState } from "react";
import {
  Folder,
  Music,
  Pause,
  RefreshCw,
  Square,
  SquareCheckBig,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Track } from "../../../../types";
import type { DriveItem } from "../../../../types";
import type { SelectionClickModifiers } from "../../../../utils/selectionRange";
import { isVideoFile } from "../../../../utils/audioQuery";
import { MoreMenu } from "../../../components/MoreMenu";
import type { MoreMenuVariant } from "../../../components/MoreMenu";
import { PinBadge } from "../../../components/PinBadge";
import { SourceIcon } from "../../../components/SourceIcon";
import { canActOnSharedItem } from "../../../../utils/rootPermissions";
import { formatDuration } from "../../utils/formatDuration";
import {
  LIST_ACTIONS_TRACK,
  LIST_GAP,
  LIST_ICON_TRACK,
  LIST_NAME_TRACK,
  LIST_ROW_PADDING,
} from "../listColumnLayout";
import { useHighlightFlash } from "../../hooks/useHighlightFlash";
import { useSongCardMetadata } from "../../hooks/useSongCardMetadata";
import { UnknownValue } from "../../../components/UnknownValue";
import {
  DEFAULT_LIST_COLUMNS_CONFIG,
  type ListColumnsConfig,
} from "../../../../utils/listColumnsConfig";
import {
  getListFieldDef,
  getListFieldValue,
  listFieldTrackClass,
} from "../listFieldRegistry";
import { cardStateClass } from "./songCardModel";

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
   * Column + metadata-line config shared with FileListHeader. Defaults to the
   * approved default (Date modified + Size visible, existing subtitle line).
   */
  columnsConfig?: ListColumnsConfig | undefined;
}

// The subtitle row under the filename (folder label, or a file's
// "artist • duration"): one shared slot so the two branches cannot drift.
const SUBTITLE_ROW_CLASS =
  "flex items-center gap-2 text-[13px] text-gray-500 dark:text-gray-400 mt-0.5 min-w-0";

// Inline film icon for files the shared isVideoFile allowlist classifies as
// video. Exact lucide `film` artwork (lucide.dev/icons/film, ISC license) —
// rendered inline so the classification and artwork live next to the card's
// other icons without a second lucide import. Same artwork TrashItemRow
// ships; w-6 h-6 because this card's tile is w-12 (Trash's tile is w-8 with
// w-4 icons — same proportion).
function FilmIcon(): React.JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="lucide lucide-film w-6 h-6"
    >
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M7 3v18" />
      <path d="M3 7.5h4" />
      <path d="M3 12h18" />
      <path d="M3 16.5h4" />
      <path d="M17 3v18" />
      <path d="M17 7.5h4" />
      <path d="M17 16.5h4" />
    </svg>
  );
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
    watchProgress,
    filePath,
    columnsConfig = DEFAULT_LIST_COLUMNS_CONFIG,
  }: SongCardProps) {
    const { t } = useTranslation();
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
      cardRef,
    });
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

    const handleCardActivate = () => {
      if (needsLogin) return;
      if (isSelectionMode) {
        onToggleSelection?.(item.id);
        return;
      }
      if (item.isFolder) {
        // Folders keep the breadcrumb name from the listing; only the
        // parentId plumbing is special here. Two-arg call when the parent is
        // unknown preserves the drill-down path exactly.
        if (item.parentId !== undefined) {
          onOpenFolder(item.id, item.title, item.parentId);
        } else {
          onOpenFolder(item.id, item.title);
        }
        return;
      }
      const track = item.trackInfo;
      if (!track) return;
      // Shared context: play/download requires an explicit canDownload grant.
      if (!canActOnSharedItem(item, "canDownload", sharedContext)) return;
      // The queue entry keeps the full filename as its display title so the
      // player bar reads like the Drive row it was started from; ID3 only
      // fills the artist.
      onPlay({
        ...track,
        title: track.originalName || track.title,
        artist: meta.artist || track.artist,
      });
    };

    const handleCardKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (needsLogin) return;
      if (e.target !== e.currentTarget) return;
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      handleCardActivate();
    };

    // Mouse path: Ctrl/Shift are a multi-select gesture resolved by the listing
    // (the ONE entry point is useDriveExplorer.handleSelectionClick, which owns
    // the anchor and the range math). A consumed click must never play/open.
    const handleCardClick = (e: React.MouseEvent<HTMLDivElement>) => {
      if (needsLogin) return;
      const consumed = onSelectionClick?.(item.id, {
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
      });
      if (consumed === true) return;
      handleCardActivate();
    };

    // Shift+click would otherwise paint a text selection across the row (the
    // filename is real text). preventDefault on mousedown cancels ONLY that
    // default: the click event still fires, and the list's focus tracking uses
    // pointerdown/capture, which mousedown never touches.
    const handleCardMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.shiftKey) e.preventDefault();
    };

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

    // Subtitle for FILES: the artist next to the duration on one line. The
    // artist comes from the same source the play path uses (meta.artist, then
    // the listing's trackInfo.artist — see onPlay in handleCardActivate), so
    // the row and the player bar can never disagree; whitespace-only counts as
    // absent. A 0/estimated duration is UNKNOWN and is simply omitted instead
    // of rendering a fake "–". Both halves unknown → no subtitle line at all
    // (no gap, no placeholder).
    const artistText =
      item.sourceKind === "telegram"
        ? (item.trackInfo?.artist.trim() ?? "")
        : meta.loaded
          ? meta.artist?.trim() || item.trackInfo?.artist.trim() || ""
          : "";
    const durationText =
      meta.loaded && meta.duration > 0 && !meta.durationEstimated
        ? formatDuration(meta.duration)
        : "";
    const subtitle = [artistText, durationText].filter(Boolean).join(" • ");
    const trimmedFilePath = item.isFolder ? "" : (filePath?.trim() ?? "");
    // Configured metadata line replaces the default artist • duration line
    // (no duplicate fields); empty config keeps the existing subtitle exactly.
    const metadataEntries =
      !item.isFolder && columnsConfig.metadataFields.length > 0
        ? columnsConfig.metadataFields.map((fieldId) => ({
            fieldId,
            value: getListFieldValue(fieldId, { item, meta, t }),
          }))
        : [];
    const modifiedTrack = listFieldTrackClass(
      getListFieldDef("modified"),
      "fixed",
    );
    const sizeTrack = listFieldTrackClass(getListFieldDef("size"), "fixed");

    return (
      <div className="relative w-full">
        <div
          ref={cardRef}
          role="button"
          tabIndex={needsLogin ? -1 : 0}
          aria-disabled={needsLogin ? "true" : undefined}
          data-folder-id={item.isFolder ? item.id : undefined}
          onClick={handleCardClick}
          onMouseDown={handleCardMouseDown}
          onKeyDown={handleCardKeyDown}
          onContextMenu={(e) => {
            if (hideMenu || needsLogin) return;
            e.preventDefault();
            setContextMenuPos({ x: e.clientX, y: e.clientY });
            setIsContextMenuOpen(true);
          }}
          className={`group w-full rounded-xl ${needsLogin ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
        >
          <div
            className={
              needsLogin
                ? `relative ${LIST_ROW_PADDING} rounded-xl transition-all duration-300 flex items-center ${LIST_GAP} active:scale-[0.98] w-full hover:shadow-md group-hover:-translate-y-1 bg-[#F8F9FA] dark:bg-[#202124]`
                : `relative ${LIST_ROW_PADDING} rounded-xl transition-all duration-300 flex items-center ${LIST_GAP} active:scale-[0.98] w-full hover:shadow-md group-hover:-translate-y-1 ${cardStateClass(isFlashOn, isSelected, isCurrent)}`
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
            <div
              className={`relative ${LIST_ICON_TRACK} h-12 rounded-lg flex items-center justify-center shrink-0 overflow-hidden transition-colors ${item.isFolder ? `bg-amber-100 dark:bg-amber-900/30 ${needsLogin ? "text-gray-400 dark:text-gray-500" : "text-amber-500"}` : `bg-gray-200 dark:bg-[#121212] group-hover:bg-brand-primary/10 group-hover:text-brand-text ${isFlashOn || isCurrent ? "bg-brand-primary/10! text-brand-text!" : "text-gray-400"}`}`}
            >
              {coverUrl && !item.isFolder ? (
                <img
                  ref={imgRef}
                  src={coverUrl}
                  alt={displayName}
                  loading="lazy"
                  decoding="async"
                  width={48}
                  height={48}
                  // The src is already a blob URL built from the picture
                  // bytes — an error here means those bytes are corrupt, so
                  // drop to the Music icon (no retry chain exists anymore).
                  onError={clearCover}
                  className="w-full h-full object-cover"
                />
              ) : item.isFolder ? (
                item.sourceKind !== undefined ? (
                  <SourceIcon source={item.sourceKind} className="w-6 h-6" />
                ) : (
                  <Folder className="w-6 h-6" fill="currentColor" />
                )
              ) : isVideoFile(undefined, item.trackInfo?.originalName ?? "") ? (
                <FilmIcon />
              ) : (
                <Music className="w-6 h-6 opacity-80" />
              )}
              {isPinned && <PinBadge />}
              {isRetryablePlaceholder && (
                // S9 fix: a SMALL corner BADGE, not a full-cover overlay. The
                // first cut used `absolute inset-0 opacity-0 group-hover:*`,
                // which still received clicks while invisible — so tapping the
                // cover of a placeholder card retried instead of playing, and
                // touch (no hover) saw nothing yet got blocked. The badge is
                // ALWAYS visible (that is also what distinguishes this card
                // from a permanently-failed one), never covers the play area,
                // and borrows the pause badge's exact visual language below.
                <button
                  type="button"
                  aria-label={t("common.retry")}
                  title={t("common.retry")}
                  data-testid="song-card-metadata-retry"
                  onClick={(e) => {
                    e.stopPropagation();
                    retry();
                  }}
                  className="absolute bottom-1 right-1 z-10 rounded-full bg-black/60 p-1 text-white transition-colors hover:bg-black/80 focus-visible:ring-2 focus-visible:ring-white/80"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
              {isCurrent && !isPlaying && (
                <span
                  aria-label={t("player.pause")}
                  className="absolute bottom-1 right-1 rounded-full bg-black/60 p-1 text-white"
                >
                  <Pause className="w-3 h-3" fill="currentColor" />
                </span>
              )}
            </div>
            <div
              className={`${LIST_NAME_TRACK} overflow-hidden flex flex-col justify-center`}
            >
              <h3 className={titleClass} title={displayName}>
                {displayName}
              </h3>
              {item.isFolder ? (
                <div className={SUBTITLE_ROW_CLASS}>
                  <span className="truncate">
                    {needsLogin ? t("drive.needs_login") : t("drive.folders")}
                  </span>
                </div>
              ) : metadataEntries.length > 0 ||
                subtitle !== "" ||
                trimmedFilePath !== "" ? (
                // One line: configured metadata fields joined by " · " when
                // any are chosen, else the existing "artist • duration" (or
                // whichever half is known), followed by the containing-folder
                // path on search file rows.
                <div
                  data-testid="song-card-subtitle"
                  className={SUBTITLE_ROW_CLASS}
                >
                  {metadataEntries.length > 0 ? (
                    <span
                      data-testid="song-card-metadata-line"
                      className="truncate text-[11px] font-medium tracking-wide min-w-0"
                    >
                      {metadataEntries.map((entry, index) => (
                        <React.Fragment key={entry.fieldId}>
                          {index > 0 ? " · " : null}
                          <UnknownValue value={entry.value} />
                        </React.Fragment>
                      ))}
                    </span>
                  ) : subtitle !== "" ? (
                    <span
                      data-testid="song-card-metadata"
                      className="truncate text-[11px] font-medium tracking-wide shrink-0"
                    >
                      {subtitle}
                    </span>
                  ) : null}
                  {trimmedFilePath !== "" ? (
                    <span
                      data-testid="song-card-file-path"
                      title={trimmedFilePath}
                      className="truncate text-[11px] font-normal min-w-0"
                    >
                      {trimmedFilePath}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
            {/* Configured info columns. Typography matches the filename
                (text-sm font-medium) with its exact color tokens
                (text-gray-800 dark:text-gray-200 via titleClass) — one tone
                dimmer, not a separate secondary style. Tracks come from the
                shared column grid (listColumnLayout.ts) so this row and the
                FileListHeader stay pixel-aligned. Hidden columns keep their
                exact width as an empty placeholder so other columns never
                shift; virtual-root rows hide all columns (hideColumns). */}
            {!hideColumns && (
              <>
                {columnsConfig.optionalColumns.map((slot, slotIndex) => {
                  if (slot.field === null) return null;
                  const def = getListFieldDef(slot.field);
                  const trackClass = listFieldTrackClass(
                    def,
                    slotIndex === 0 ? 0 : 1,
                  );
                  const cellClass = `${trackClass} text-sm font-medium${
                    def.align === "right" ? " tabular-nums" : " truncate"
                  }`;
                  if (!slot.visible) {
                    return (
                      <span
                        key={`optional-${String(slotIndex)}`}
                        aria-hidden="true"
                        data-column-placeholder={slot.field}
                        className={cellClass}
                      />
                    );
                  }
                  const value = getListFieldValue(slot.field, {
                    item,
                    meta,
                    t,
                  });
                  return (
                    <UnknownValue
                      key={`optional-${String(slotIndex)}`}
                      dataColumn={slot.field}
                      value={value}
                      title={value}
                      className={cellClass}
                      knownClassName="text-gray-700 dark:text-gray-300"
                    />
                  );
                })}
                {columnsConfig.modifiedVisible ? (
                  <UnknownValue
                    dataColumn="modified"
                    value={getListFieldValue("modified", { item, meta, t })}
                    className={`${modifiedTrack} text-sm font-medium tabular-nums`}
                    knownClassName="text-gray-700 dark:text-gray-300"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    data-column-placeholder="modified"
                    className={`${modifiedTrack} text-sm font-medium tabular-nums`}
                  />
                )}
                {columnsConfig.sizeVisible ? (
                  <UnknownValue
                    dataColumn="size"
                    value={getListFieldValue("size", { item, meta, t })}
                    className={`${sizeTrack} text-sm font-medium tabular-nums`}
                    knownClassName="text-gray-700 dark:text-gray-300"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    data-column-placeholder="size"
                    className={`${sizeTrack} text-sm font-medium tabular-nums`}
                  />
                )}
              </>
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
      // Column/metadata-line config changes must reach mounted rows.
      prev.columnsConfig === next.columnsConfig
    );
  },
);
