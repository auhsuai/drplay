import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, RefObject } from "react";
import { formatTime } from "../../utils/formatTime";
import { BUFFER_HEAD_PAD_PCT } from "../../utils/bufferedRange";
import { findChapterAt } from "../../utils/skipSegments/logic";
import { clamp01 } from "./seekMath";
import {
  SEEK_TOOLTIP_GAP_PX,
  placeFixedLabelAboveRail,
} from "./seekLabelPlacement";

export interface UseSeekHoverOptions {
  progressBarRef: RefObject<HTMLDivElement | null>;
  tooltipRef: RefObject<HTMLDivElement | null>;
  bufferPreviewRef: RefObject<HTMLDivElement | null>;
  playheadRef: RefObject<number>;
  duration: number;
  /**
   * Chapters of the current track, used ONLY for the tooltip's title.
   *
   * Passed as a plain array (not read from the store here) so the hook stays a
   * pure DOM machine with no subscriptions: the owning bar is already subscribed
   * to the store, and one more subscription inside the per-pointermove hook would
   * re-create the render closure on every chapter publish for nothing.
   *
   * EVERY chapter counts, including `kind: null`. The tooltip is a positional
   * read-out — "what is at 04:23" — not a skip affordance, so `Parte A` must be
   * named there just like an intro. Painting is the rail's decision, made from
   * `kind`; this is not.
   */
  chapters?:
    readonly { title: string; start: number; end: number }[] | undefined;
}

/**
 * The tooltip's line for one hover position: VLC's read-out shape,
 * `mm:ss - Title`, or the bare time where no chapter covers the position.
 *
 * Exported for the test, and because the exact separator is a contract with the
 * user's muscle memory: ` - ` (space hyphen space) is what VLC and mpv's own OSC
 * render, and a different separator would read as part of the title.
 *
 * A chapter with an EMPTY title degrades to the bare time rather than rendering
 * `04:23 - ` with a dangling separator — a container is allowed to store a
 * chapter with no display string, and a trailing dash is not information.
 */
export function formatTooltipLabel(
  time: number,
  chapters:
    readonly { title: string; start: number; end: number }[] | undefined,
): string {
  const stamp = formatTime(time);
  const chapter = findChapterAt(chapters ?? [], time);
  if (chapter === null || chapter.title.trim() === "") return stamp;
  return `${stamp} - ${chapter.title}`;
}

export function useSeekHover({
  progressBarRef,
  tooltipRef,
  bufferPreviewRef,
  playheadRef,
  duration,
  chapters,
}: UseSeekHoverOptions): {
  isHovering: boolean;
  handlePointerEnter: (e: ReactPointerEvent<HTMLDivElement>) => void;
  handlePointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  handlePointerLeave: () => void;
} {
  // Hover visibility is low-frequency (enter/leave) so React state is fine;
  // per-pixel tooltip/preview updates go straight to the DOM via refs (same
  // hot-path pattern as the timeupdate handler).
  const [isHovering, setIsHovering] = useState(false);

  // Latest pointer x, written synchronously inside the event handler (refs
  // commit instantly, unlike state) so the post-mount layout effect below can
  // position a tooltip whose node did not exist yet when enter/move fired.
  const lastClientXRef = useRef<number | null>(null);

  // Shared write-point for the hover preview (tooltip + buffer highlight),
  // used both by the per-move hot path (DOM-direct, no re-render) and by the
  // post-mount layout effect that repairs the edge-stop race.
  const applyHoverAt = useCallback(
    (clientX: number) => {
      if (duration === 0 || !progressBarRef.current) return;
      const bounds = progressBarRef.current.getBoundingClientRect();
      if (bounds.width <= 0) return;
      const percent = clamp01((clientX - bounds.left) / bounds.width);

      if (tooltipRef.current) {
        // The text is written here, DOM-direct, for the same reason the position
        // is: this runs per pointermove, and a `setState` per pixel would
        // re-render the whole player bar while the pointer sweeps the rail.
        // `chapters` arrives through the closure — the callback's dependency list
        // below is what refreshes it when a read lands mid-hover.
        tooltipRef.current.textContent = formatTooltipLabel(
          percent * duration,
          chapters,
        );
        // The tooltip is portalled to `document.body` and positioned in VIEWPORT
        // coordinates (see seekLabelPlacement): clamping against the rail's own
        // width — which is what the bug was — cannot keep a centred label
        // inside the window once the rail is pinned to the window edge. The
        // shared placement helper clamps against `window.innerWidth` using the
        // tooltip's own measured width, so a long chapter title is contained
        // too, and a `position: fixed` node is not clipped by the ancestor
        // `overflow-hidden` chain the shell needs.
        placeFixedLabelAboveRail({
          bounds,
          label: tooltipRef.current,
          paintPercent: percent * 100,
          gapPx: SEEK_TOOLTIP_GAP_PX,
        });
      }

      if (bufferPreviewRef.current) {
        // The highlight only makes sense ahead of the playhead ("would buffer to
        // here"); hovering behind the playhead shows nothing.
        // Playhead source: the mirrored UI playhead (throttled timeupdate / drag /
        // restore) — the SAME value the blue fill is showing. Reading the raw
        // media clock instead would start the preview ~200ms ahead of the fill
        // while playing (timeupdate is throttled), splitting the bar into a gap
        // or an overlap at the preview head.
        const playheadPercent = clamp01(playheadRef.current / duration);
        if (percent > playheadPercent) {
          // Negative head, same seam geometry as the buffered segments
          // (bufferedRange BUFFER_HEAD_PAD_PCT): the flat left edge is pulled
          // back 2% (clamped to the rail start) so it tucks UNDER the fill's
          // round cap — the fill drawn on top covers the padded strip, so the
          // seam shows only the fill's convex cap instead of a square corner.
          const headPercent = Math.max(
            0,
            playheadPercent * 100 - BUFFER_HEAD_PAD_PCT,
          );
          bufferPreviewRef.current.style.left = `${String(headPercent)}%`;
          bufferPreviewRef.current.style.width = `${String(
            percent * 100 - headPercent,
          )}%`;
        } else {
          bufferPreviewRef.current.style.width = "0%";
        }
      }
    },
    [
      duration,
      progressBarRef,
      tooltipRef,
      bufferPreviewRef,
      playheadRef,
      chapters,
    ],
  );

  // Hover preview: tooltip + buffer highlight + thumb visibility. Position and
  // text are written DOM-direct on every pointermove (hot path, no re-render);
  // only the visibility toggle (enter/leave) goes through React state.
  const handlePointerEnter = (e: ReactPointerEvent<HTMLDivElement>) => {
    lastClientXRef.current = e.clientX;
    setIsHovering(true);
  };
  const handlePointerLeave = () => {
    lastClientXRef.current = null;
    setIsHovering(false);
  };
  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    lastClientXRef.current = e.clientX;
    applyHoverAt(e.clientX);
  };

  // Edge-stop repair: when the cursor lands on the rail and stops, the
  // enter/move pair fires before React commits the tooltip's mount, so the
  // ref write above is skipped and the tooltip would stick at its "0:00" /
  // left-0 placeholder forever. Re-apply the last known position once the
  // tooltip exists. Layout (not passive) effect so the placeholder never
  // paints. Re-runs when the duration resolves mid-hover for the same reason,
  // and when the chapters land: a read that arrives while the pointer sits still
  // would otherwise leave the tooltip without its title until the user moved.
  useLayoutEffect(() => {
    if (isHovering && lastClientXRef.current !== null) {
      applyHoverAt(lastClientXRef.current);
    }
  }, [isHovering, applyHoverAt]);

  return {
    isHovering,
    handlePointerEnter,
    handlePointerMove,
    handlePointerLeave,
  };
}
