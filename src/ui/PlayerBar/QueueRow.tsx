import { useCallback, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { Check, Music } from "lucide-react";
import type { Track } from "../../types";
import type { SelectionClickModifiers } from "../../utils/selectionRange";
import { V_PLACEHOLDER } from "../../utils/metadata";
import type { CachedMetadata } from "../../utils/metadata";
import { formatBytes } from "../../utils/formatBytes";
import { useAuthStore } from "../../store/authStore";
import { captureError } from "../../utils/errorLog";
import {
  useTrackMetadata,
  TRACK_METADATA_DEBOUNCE_MS,
} from "../../hooks/useTrackMetadata";
import { MoreMenu } from "../components/MoreMenu";
import { formatDuration } from "../MainContent/utils/formatDuration";
import { isTelegramTrack } from "../../utils/telegram";
import { isHhpandaTrack } from "../../utils/hhpandaRoot";

// Fixed row height: the virtualizer (QueueList) uses it as the exact estimate
// (no measureElement round-trips) and the row style pins it, so offsets can
// never drift from the rendered height. 84 = 72px card (48px SongCard cover
// tile + p-3 vertical padding 12+12) + 12px gap, mirroring the file tab's
// pb-3 row spacing (VirtualizedSongList). Single source of truth: QueueList
// estimateSize + row style consume this constant.
export const QUEUE_ROW_HEIGHT = 84;

const QUEUE_ROW_MODULE = "QueueRow";

export interface QueueRowProps {
  track: Track;
  isCurrent: boolean;
  isChecked: boolean;
  selectionMode: boolean;
  onActivate: (modifiers: SelectionClickModifiers) => void;
  onToggleSelected: () => void;
  onRemoveFromQueue: () => void;
  onRemoveFolderFromQueue?: (() => void) | undefined;
}

export function QueueRowCheckbox({
  checked,
  label,
  onToggle,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <span className="relative inline-flex shrink-0">
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        onClick={(e) => {
          // The row's click is a separate activation — a checkbox click must
          // only toggle the checkbox, never also select the row.
          e.stopPropagation();
        }}
        aria-label={label}
        className="peer appearance-none w-4 h-4 rounded border-2 border-gray-400 dark:border-gray-500 bg-white dark:bg-[#2a2b2f] checked:bg-brand-primary checked:border-brand-primary cursor-pointer transition-colors"
      />
      <Check
        className="absolute inset-0 m-auto w-3 h-3 text-white opacity-0 peer-checked:opacity-100 pointer-events-none"
        strokeWidth={3}
      />
    </span>
  );
}

/**
 * One queue entry: SongCard-cloned card (48px cover tile, 15px semibold
 * title, duration • size subtitle) with the queue semantics kept — the
 * playing row is not a control (aria-current, no select/removal) and the
 * row menu stays always visible (no hover-reveal: 400px drawer + touch).
 */
export function QueueRow({
  track,
  isCurrent,
  isChecked,
  selectionMode,
  onActivate,
  onToggleSelected,
  onRemoveFromQueue,
  onRemoveFolderFromQueue,
}: QueueRowProps) {
  const imgRef = useRef<HTMLImageElement>(null);
  // Token via the store (the TrackInfo path: the login gate mounts the player
  // only after auth, so no prop drilling through QueuePanel/QueueList is
  // needed) — as a REACTIVE selector, not a getState() snapshot (B9): the
  // token is an effect dep, so a rotated token aborts the stale run and
  // re-fetches with the new bearer instead of keeping a 401-pinned placeholder.
  const authToken = useAuthStore((s) => s.accessToken);
  const [meta, setMeta] = useState({
    duration: 0,
    durationEstimated: false,
    size: track.size ?? 0,
    loaded: false,
  });
  const [isContextMenuOpen, setIsContextMenuOpen] = useState(false);
  const [contextMenuPos, setContextMenuPos] = useState<{
    x: number;
    y: number;
  } | null>(null);

  const onMetadata = useCallback(
    (metadata: CachedMetadata) => {
      // D23: parity with SongCard — `loaded` means "REAL metadata resolved".
      // A v:9 placeholder still resolves (filename title, "–" duration) but is
      // NOT a completed load, so the duration/size line must stay hidden
      // instead of claiming a load it never had.
      const isPlaceholder =
        typeof metadata.v === "number" && metadata.v >= V_PLACEHOLDER;
      const next = {
        duration: metadata.duration || 0,
        durationEstimated: metadata.durationEstimated,
        // Old cached placeholders carry no size — fall back to the Track
        // size (SongCard adapter parity); a true 0-byte file keeps "0 B".
        size: metadata.size ?? track.size ?? 0,
        loaded: !isPlaceholder,
      };
      setMeta((prev) =>
        prev.duration === next.duration &&
        prev.durationEstimated === next.durationEstimated &&
        prev.size === next.size &&
        prev.loaded === next.loaded
          ? prev
          : next,
      );
    },
    [track.size],
  );

  const onError = useCallback(
    (error: unknown) => {
      void captureError({
        level: "warn",
        source: QUEUE_ROW_MODULE,
        message: `metadata-load-failed (fileId=${track.id}): ${error instanceof Error ? error.message : String(error)}`,
      });
    },
    [track.id],
  );

  // The shared debounced + mem-cached pipeline (SongCard grid parity: the
  // 150ms window exists for multi-card mounts; mem-cache + inflight dedup in
  // getTrackMetadata coalesce the rest) — no fetch per render, no new layer.
  const { coverUrl, setCoverUrl } = useTrackMetadata({
    fileId: track.id,
    token: authToken,
    size: track.size,
    originalName: track.originalName,
    enabled: !!authToken && !isTelegramTrack(track) && !isHhpandaTrack(track),
    debounceMs: TRACK_METADATA_DEBOUNCE_MS,
    coverVariant: "thumb",
    imgRef,
    onMetadata,
    onError,
  });

  const clearCover = useCallback(() => {
    setCoverUrl(null);
  }, [setCoverUrl]);

  // SongCard title parity (no flash state in the queue): brand when current,
  // brand on hover.
  const titleClass = `font-semibold text-[15px] transition-colors truncate leading-tight mb-0.5 ${isCurrent ? "text-brand-text!" : "text-gray-800 dark:text-gray-200"} group-hover:text-brand-text`;

  const handleContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    // Selection mode hides the row menu (same as the trigger path); leaving
    // the native menu untouched there mirrors SongCard's hideMenu guard.
    if (selectionMode) return;
    e.preventDefault();
    setContextMenuPos({ x: e.clientX, y: e.clientY });
    setIsContextMenuOpen(true);
  };

  const content = (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- QR-2: keyboard activation is owned by the QueueList listbox (aria-activedescendant + Enter/Space -> activate); the card is not an independent control or tab stop. Mouse-only click here.
    <div
      onClick={
        isCurrent
          ? undefined
          : (e) => {
              onActivate({
                ctrlKey: e.ctrlKey,
                metaKey: e.metaKey,
                shiftKey: e.shiftKey,
              });
            }
      }
      onMouseDown={
        isCurrent
          ? undefined
          : (e) => {
              // Shift+click would paint a text selection across the row; the
              // click itself (and the list's pointerdown focus tracking) is
              // untouched.
              if (e.shiftKey) e.preventDefault();
            }
      }
      className={`p-3 rounded-xl transition-all duration-300 flex items-center gap-4 w-full ${
        isCurrent
          ? "bg-gray-100 dark:bg-[#2a2b2f] shadow-sm"
          : "bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] hover:shadow-md group-hover:-translate-y-1 active:scale-[0.98]"
      }`}
    >
      {selectionMode && !isCurrent && (
        <QueueRowCheckbox
          checked={isChecked}
          label={track.title}
          onToggle={onToggleSelected}
        />
      )}

      <div
        className={`relative w-12 h-12 rounded-lg flex items-center justify-center shrink-0 overflow-hidden transition-colors bg-gray-200 dark:bg-[#121212] group-hover:bg-brand-primary/10 group-hover:text-brand-text ${isCurrent ? "bg-brand-primary/10! text-brand-text!" : "text-gray-400"}`}
      >
        {coverUrl ? (
          <img
            ref={imgRef}
            src={coverUrl}
            alt={track.title}
            loading="lazy"
            decoding="async"
            width={48}
            height={48}
            // The src is already a blob URL built from the picture bytes —
            // an error here means those bytes are corrupt, so drop to the
            // Music icon (SongCard parity, no retry chain).
            onError={clearCover}
            className="w-full h-full object-cover"
          />
        ) : (
          <Music className="w-6 h-6 opacity-80" />
        )}
      </div>

      <div
        className={`overflow-hidden flex-1 flex flex-col justify-center ${selectionMode ? "" : "mr-11"}`}
      >
        <h3 className={titleClass} title={track.title}>
          {track.title}
        </h3>
        <div className="flex items-center gap-2 text-[13px] text-gray-500 dark:text-gray-400 mt-0.5 min-w-0">
          <div className="flex items-center truncate">
            {meta.loaded && (
              <>
                <span className="text-[11px] font-medium tracking-wide">
                  {/* A 0/estimated duration is unknown — render "–" instead
                      of the fake "00:00:00" (SongCard parity). */}
                  {meta.duration > 0 && !meta.durationEstimated
                    ? formatDuration(meta.duration)
                    : "–"}
                </span>
                <span className="mx-2 text-gray-300 dark:text-gray-600">•</span>
                <span className="text-[11px] font-medium tracking-wide">
                  {formatBytes(meta.size)}
                </span>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  // Menu lives outside the card (sibling, QueueFolderRow parity): the card is
  // the only click/activation target, the trigger is not nested inside it.
  // Because it is a sibling it must lift itself to stay glued to the card on
  // hover; the current row's card never lifts, so its menu must not either.
  // The lift re-states the -50% centering: Tailwind v4 compiles every
  // translate utility to the same --tw-translate-y, so a bare
  // group-hover:-translate-y-1 would overwrite the centering instead of
  // adding to it.
  const menuLift = isCurrent
    ? ""
    : " transition-all duration-300 group-hover:translate-y-[calc(-50%-0.25rem)]";
  const menu = !selectionMode && (
    <div className={`absolute right-3 top-1/2 -translate-y-1/2${menuLift}`}>
      <MoreMenu
        variant="queue"
        track={track}
        disableRemoveFromQueue={isCurrent}
        onRemoveFromQueue={onRemoveFromQueue}
        onRemoveFolderFromQueue={onRemoveFolderFromQueue}
        forceOpen={isContextMenuOpen}
        onClose={() => {
          setIsContextMenuOpen(false);
          setContextMenuPos(null);
        }}
        anchorPoint={contextMenuPos}
      />
    </div>
  );

  if (isCurrent) {
    return (
      // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- QR-2: keyboard focus/activation is owned by the QueueList grid (aria-activedescendant + Enter/Space), not the row; no tabIndex so click focus stays on the grid owner. Right-click menu is pointer-only (SongCard parity).
      <div
        data-testid="queue-row"
        role="gridcell"
        aria-current="true"
        className="group relative w-full rounded-xl cursor-default"
        style={{ height: QUEUE_ROW_HEIGHT }}
        onContextMenu={handleContextMenu}
      >
        {content}
        {menu}
      </div>
    );
  }

  return (
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- QR-2: keyboard focus/activation is owned by the QueueList grid (aria-activedescendant + Enter/Space), not the row; no tabIndex so click focus stays on the grid owner. Right-click menu is pointer-only (SongCard parity).
    <div
      data-testid="queue-row"
      role="gridcell"
      className="group relative w-full rounded-xl cursor-pointer"
      style={{ height: QUEUE_ROW_HEIGHT }}
      onContextMenu={handleContextMenu}
    >
      {content}
      {menu}
    </div>
  );
}
