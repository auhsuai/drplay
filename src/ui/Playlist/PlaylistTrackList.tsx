import { useState } from "react";
import type { PointerEvent as ReactPointerEvent, RefObject } from "react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { Music, Play, GripVertical } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Track } from "../../types";
import type { SelectionClickModifiers } from "../../utils/selectionRange";
import { trackIdentityKey } from "../../utils/trackIdentity";
import { MoreMenu } from "../components/MoreMenu";
import { QueueRowCheckbox } from "../PlayerBar/QueueRow";
import type { ArrangeDragPreview } from "./usePlaylistArrange";
import { useKeyboardCardActivationEnabled } from "../../hooks/useKeyboardCardActivation";

interface PlaylistTrackListProps {
  tracks: Track[];
  virtualItems: VirtualItem[];
  totalSize: number;
  listRef: RefObject<HTMLDivElement | null>;
  arrangeMode: boolean;
  dragPreview: ArrangeDragPreview;
  suppressRowClickRef: RefObject<boolean>;
  selectionMode: boolean;
  selected: Set<string>;
  currentTrack?: Track | null | undefined;
  onPlay: (track: Track, contextQueue?: Track[]) => void;
  toggleSelected: (trackId: string) => void;
  /** Explains the click's Ctrl/Shift intent; true = handled as a selection. */
  onSelectionClick: (
    trackId: string,
    modifiers: SelectionClickModifiers,
  ) => boolean;
  handleRowPointerDown: (
    event: ReactPointerEvent<HTMLDivElement>,
    trackId: string,
  ) => void;
  removeTrackById: (trackId: string) => Promise<void>;
  enterSelection: (trackId?: string) => void;
}

export function PlaylistTrackList({
  tracks,
  virtualItems,
  totalSize,
  listRef,
  arrangeMode,
  dragPreview,
  suppressRowClickRef,
  selectionMode,
  selected,
  currentTrack,
  onPlay,
  toggleSelected,
  onSelectionClick,
  handleRowPointerDown,
  removeTrackById,
  enterSelection,
}: PlaylistTrackListProps) {
  const { t } = useTranslation();
  const keyboardCardNavEnabled = useKeyboardCardActivationEnabled();
  const [contextMenu, setContextMenu] = useState<{
    index: number;
    x: number;
    y: number;
  } | null>(null);

  return (
    <div
      ref={listRef}
      data-testid="playlist-track-list"
      className={`flex flex-col relative w-full ${arrangeMode ? "select-none" : ""}`}
      style={{
        height: `${String(totalSize)}px`,
        // `strict` includes paint containment, which clips the row hover lift
        // (hover:-translate-y-1) and its shadow at the container's top/bottom
        // edge — the first and last rows would visibly lose them. Dropping only
        // `paint` (keeping size/layout/style) restores MyDrive's unclipped
        // hover. `size` still pins the box to the explicit `height` above, so
        // getTotalSize/scroll offsets are unchanged; `position: relative` here
        // already provides the containing block the absolutely positioned rows
        // rely on, so paint containment was not positioning them.
        contain: "size layout style",
      }}
    >
      {arrangeMode && dragPreview.indicatorY !== null && (
        <div
          data-testid="playlist-drop-indicator"
          aria-hidden="true"
          className="absolute left-0 right-0 h-0.5 bg-brand-primary z-20 pointer-events-none rounded-full"
          style={{ top: `${String(dragPreview.indicatorY)}px` }}
        />
      )}
      {virtualItems.map((virtualRow) => {
        const track = tracks[virtualRow.index];
        if (track === undefined) return null;
        const identity = trackIdentityKey(track);
        const isCurrent =
          currentTrack !== undefined &&
          currentTrack !== null &&
          trackIdentityKey(currentTrack) === identity;
        const isContextTarget =
          contextMenu !== null && contextMenu.index === virtualRow.index;
        const isSelected = selected.has(identity);
        const isDragGhost = dragPreview.active && isSelected;
        return (
          <div
            key={`${identity}:${String(virtualRow.key)}`}
            style={{
              position: "absolute",
              left: 0,
              width: "100%",
              height: `${String(virtualRow.size)}px`,
              transform: `translateY(${String(virtualRow.start)}px)`,
            }}
          >
            <div
              role="button"
              tabIndex={keyboardCardNavEnabled ? 0 : -1}
              data-keyboard-card-nav={
                keyboardCardNavEnabled ? undefined : "off"
              }
              onClick={(e) => {
                // A completed drag must not fall through to the click.
                if (suppressRowClickRef.current) {
                  suppressRowClickRef.current = false;
                  return;
                }
                // Ctrl/Shift are a multi-select gesture resolved by the
                // selection hook (the ONE entry point); a consumed click must
                // never play the row.
                const consumed = onSelectionClick(identity, {
                  ctrlKey: e.ctrlKey,
                  metaKey: e.metaKey,
                  shiftKey: e.shiftKey,
                });
                if (consumed) return;
                onPlay(track, tracks);
              }}
              onMouseDown={(e) => {
                // Shift+click would paint a text selection across the row
                // (titles are real text). preventDefault cancels ONLY that
                // default: the click still fires, and the arrange drag starts
                // on pointerdown, which mousedown never touches.
                if (e.shiftKey) e.preventDefault();
              }}
              onPointerDown={(e) => {
                handleRowPointerDown(e, identity);
              }}
              onKeyDown={
                keyboardCardNavEnabled
                  ? (e) => {
                      if (e.key !== "Enter" && e.key !== " ") return;
                      // Nested controls (checkbox, ⋯ trigger) own their keys.
                      if (e.target !== e.currentTarget) return;
                      e.preventDefault();
                      if (selectionMode) toggleSelected(identity);
                      else onPlay(track, tracks);
                    }
                  : undefined
              }
              onContextMenu={(e) => {
                e.preventDefault();
                // Selection mode replaces per-row actions entirely.
                if (selectionMode) return;
                setContextMenu({
                  index: virtualRow.index,
                  x: e.clientX,
                  y: e.clientY,
                });
              }}
              className={`group relative w-full rounded-lg ${
                arrangeMode && isSelected
                  ? "cursor-grab touch-none"
                  : "cursor-pointer"
              } ${isDragGhost ? "opacity-50" : ""}`}
            >
              <div className="relative flex items-center gap-4 p-2 pb-3 rounded-lg transition-all duration-300 hover:shadow-md group-hover:-translate-y-1 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] active:scale-[0.99]">
                <div
                  className={`w-8 text-center text-sm ${selectionMode ? "flex items-center justify-center" : isCurrent ? "text-brand-text hidden group-hover:block" : "text-gray-400 group-hover:hidden"}`}
                >
                  {selectionMode ? (
                    <QueueRowCheckbox
                      checked={isSelected}
                      label={track.title}
                      onToggle={() => {
                        toggleSelected(identity);
                      }}
                    />
                  ) : isCurrent ? (
                    <Music className="w-4 h-4 mx-auto" />
                  ) : (
                    virtualRow.index + 1
                  )}
                </div>
                <div
                  className={`w-8 text-center items-center justify-center ${selectionMode ? "flex" : isCurrent ? "flex group-hover:hidden" : "hidden group-hover:flex"}`}
                >
                  {!selectionMode && (
                    <Play
                      className={`w-4 h-4 ${isCurrent ? "text-brand-text" : "text-gray-900 dark:text-white"}`}
                      fill="currentColor"
                    />
                  )}
                  {/* Arrange mode: grip marks the draggable (selected)
                    group items; non-selected keep the slot empty so the
                    row layout never shifts (§7.2). */}
                  {arrangeMode && isSelected && (
                    <GripVertical
                      aria-hidden="true"
                      className="w-4 h-4 text-gray-400 dark:text-gray-500"
                    />
                  )}
                </div>

                <div
                  className={`w-10 h-10 rounded-md flex items-center justify-center shrink-0 overflow-hidden ${isCurrent ? "bg-brand-primary/10 text-brand-text" : "bg-gray-200 dark:bg-gray-800"}`}
                >
                  <Music
                    className={`w-5 h-5 ${isCurrent ? "text-brand-text" : "text-gray-400"}`}
                  />
                </div>

                <div className="flex-1 min-w-0 flex flex-col justify-center">
                  <h4
                    className={`text-[15px] font-semibold truncate transition-colors leading-tight mb-0.5 ${isCurrent ? "text-brand-text" : "text-gray-900 dark:text-white group-hover:text-brand-text"}`}
                    title={track.title}
                  >
                    {track.title}
                  </h4>
                  <p className="text-[13px] text-gray-500 truncate leading-tight">
                    {track.artist || t("unknown_artist")}
                  </p>
                </div>

                {!selectionMode && (
                  <div className="absolute right-2 top-1/2 z-10 -translate-y-1/2 opacity-0 pointer-events-none group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 transition-opacity">
                    <MoreMenu
                      variant="playlist"
                      track={track}
                      forceOpen={isContextTarget}
                      anchorPoint={
                        isContextTarget
                          ? { x: contextMenu.x, y: contextMenu.y }
                          : null
                      }
                      onClose={() => {
                        setContextMenu(null);
                      }}
                      onRemoveFromPlaylist={() => {
                        void removeTrackById(identity);
                      }}
                      onSelectMultiple={() => {
                        enterSelection(identity);
                      }}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
