import { useLayoutEffect } from "react";
import type { RefObject } from "react";
import { placeFixedLabelAboveRail } from "./seekLabelPlacement";

export interface UseSeekLabelPlacementOptions {
  /** The rail the label is anchored to — the source of the geometry. */
  railRef: RefObject<HTMLDivElement | null>;
  /** The floating label. MUST be `position: fixed` and portalled out of the rail. */
  labelRef: RefObject<HTMLDivElement | null>;
  /** Anchor point along the rail, in rail percent (0 = left edge, 100 = right). */
  paintPercent: number;
  /** Vertical gap between the rail's top edge and the label's bottom edge. */
  gapPx: number;
  /** Whether the label is mounted at all — when false nothing is measured. */
  active: boolean;
}

/**
 * Keep a LONG-LIVED rail label anchored to its rail.
 *
 * The hover tooltip positions itself from inside `useSeekHover`'s pointermove
 * hot path, but the skip prompt stays up for as long as its band is offered, so
 * nothing would ever re-run its position. That used to be free: as an
 * `absolute` child of the rail, the browser re-resolved its percentage anchor
 * on every relayout. Now that it is portalled to the viewport (fixed
 * coordinates), it has to be TOLD when the rail moved:
 *
 * - the LAYOUT effect covers mount and any change of the anchor percent (a new
 *   prompt, a mid-track duration change) — layout, not passive, so the pill
 *   never paints at its resting corner for a frame;
 * - `ResizeObserver` on the rail covers the rail changing WIDTH without the
 *   window resizing: toggling the sidebar is the common case, and the prompt
 *   would otherwise stay anchored to the old width;
 * - `window.resize` covers the window changing under a rail whose own size did
 *   not (moving a window between displays, or a maximised window whose bar is
 *   unchanged).
 *
 * All three write the same two properties, so the last writer wins and they
 * cannot disagree about where the label belongs.
 */
export function useSeekLabelPlacement({
  railRef,
  labelRef,
  paintPercent,
  gapPx,
  active,
}: UseSeekLabelPlacementOptions): void {
  useLayoutEffect(() => {
    if (!active) return;
    const rail = railRef.current;
    const label = labelRef.current;
    if (!rail || !label) return;

    const place = (): void => {
      placeFixedLabelAboveRail({
        bounds: rail.getBoundingClientRect(),
        label,
        paintPercent,
        gapPx,
      });
    };

    place();

    // jsdom has no ResizeObserver (and no layout to observe), so the guard is
    // what lets this hook run in tests at all — the layout effect above is the
    // only path that matters there.
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    observer?.observe(rail);
    window.addEventListener("resize", place);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [active, gapPx, labelRef, paintPercent, railRef]);
}
