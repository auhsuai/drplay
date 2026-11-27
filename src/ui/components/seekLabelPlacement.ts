import { createContext, useContext } from "react";
import { clamp } from "./seekMath";

/**
 * Width assumed when the browser cannot report a laid-out width.
 *
 * jsdom has no layout (`offsetWidth` is 0 for every element), and a zero-width
 * label would make the edge clamp meaningless. 44px approximates the shortest
 * real read-out ("0:00" at `text-xs` + `px-2`), so tests exercise the same
 * clamp arithmetic a browser does.
 */
export const SEEK_LABEL_FALLBACK_WIDTH_PX = 44;

/**
 * Gap between the rail's top edge and the hover tooltip — the spacing the
 * labels used to get from `mb-2` while they were laid out with `bottom-full`.
 */
export const SEEK_TOOLTIP_GAP_PX = 8;

/**
 * Rendered height of the hover tooltip: `text-xs` (16px line box) plus the base
 * label's `py-1` (4px top + 4px bottom). Measured in Chromium against the
 * shipped classes; kept here so the stacked prompt gap is derived from the
 * geometry rather than a number that has to be re-guessed whenever the label
 * style changes.
 */
export const SEEK_TOOLTIP_HEIGHT_PX = 24;

/** Breathing room between the stacked tooltip and the prompt above it. */
const STACKED_LABEL_SEPARATION_PX = 4;

/** Gap between the rail's top edge and the skip prompt when it stands alone. */
export const SEEK_PROMPT_GAP_PX = 16;

/**
 * Gap between the rail's top edge and the skip prompt while the hover tooltip is
 * ALSO up.
 *
 * Both labels hang off the rail's top edge, so with their natural gaps the pill
 * covers the upper two thirds of the read-out (16px gap vs a 24px label starting
 * 8px up). The pill is therefore lifted clear of the whole tooltip, which is why
 * this is derived from the tooltip's own geometry instead of being a second
 * hand-tuned constant.
 */
export const SEEK_PROMPT_STACKED_GAP_PX =
  SEEK_TOOLTIP_GAP_PX + SEEK_TOOLTIP_HEIGHT_PX + STACKED_LABEL_SEPARATION_PX;

/** The rail's own extent, in percent — the same range every band is clamped to. */
const RAIL_START_PCT = 0;
const RAIL_END_PCT = 100;

/**
 * Where a rail's floating labels (tooltip + skip prompt) portal, and whether
 * they may paint at all.
 *
 * WHY this is a context instead of an unconditional `document.body`: two
 * surfaces own a seek rail and only one of them is the app shell. The PlayerBar
 * lives in the shell, whose ancestors all clip — so it needs the body, where no
 * ancestor can. The full-screen view, however, is a `z-[9999]` overlay that
 * paints OVER the body; a body-level label would be hidden behind it, and the
 * overlay's own content is wrapped in `overflow-hidden` / `overflow-y-auto`
 * containers that clip exactly like the shell does. So that surface supplies a
 * host INSIDE its own stacking context: the label escapes the clippers while
 * staying in the layer order the panel already had.
 *
 * `enabled` exists because a portal ESCAPES the DOM subtree it came from — and
 * with it any `inert`. The shell collapses the PlayerBar (`h-0 overflow-hidden
 * pointer-events-none opacity-0` + `inert`) while Now Playing is open; an
 * in-tree label was invisible AND unfocusable there for free, whereas a
 * portalled one would sit behind the opaque overlay (invisible) yet still be
 * tabbable and announced. The shell's owner therefore says "don't paint" for
 * that state instead of relying on paint order.
 */
export interface SeekLabelHost {
  /** The element labels portal into. */
  element: HTMLElement | null;
  /** Whether labels may paint. `false` = the rail's owner is hidden. */
  enabled: boolean;
}

/**
 * `null` means "no provider": labels portal to `document.body` — always present
 * in this client-only app (the same assumption `simpleToast.tsx` documents), and
 * the only element no ancestor clip can reach.
 */
export const SeekLabelHostContext = createContext<SeekLabelHost | null>(null);

/** The portal target and paint permission for rail labels. */
export function useSeekLabelHost(): { element: HTMLElement; enabled: boolean } {
  const host = useContext(SeekLabelHostContext);
  return {
    element: host?.element ?? document.body,
    enabled: host?.enabled ?? true,
  };
}

/** Half the label's own rendered width, centred on its anchor by `-translate-x-1/2`. */
function halfLabelWidth(label: HTMLElement): number {
  return (label.offsetWidth || SEEK_LABEL_FALLBACK_WIDTH_PX) / 2;
}

/**
 * The horizontal anchor for a label centred on `paintPercent` of the rail,
 * already clamped to the VIEWPORT.
 *
 * WHY the viewport and not the rail: the rails these labels hang over are
 * pinned to the window's edges. The PlayerBar's "top" rail is
 * `absolute inset-x-0` on a bar that spans the window, so rail-percent 0 sits
 * on the window's left edge and 100 on its right edge — clamping against the
 * rail's own width then guarantees nothing, and a label wider than the rail (a
 * chapter title, or a centred pill at 0%) hangs half of itself outside the
 * window, where the app root's `overflow-hidden` used to eat it. That is the
 * reported bug. `window.innerWidth` is the only boundary that exists on screen.
 */
export function clampLabelAnchor({
  bounds,
  label,
  paintPercent,
}: {
  bounds: DOMRect;
  label: HTMLElement;
  paintPercent: number;
}): number {
  const percent = clamp(paintPercent, RAIL_START_PCT, RAIL_END_PCT) / 100;
  const halfWidth = halfLabelWidth(label);
  // `Math.max` guards the degenerate case (a window narrower than the label):
  // the low bound wins, so the label stays at the left edge instead of being
  // clamped to a negative position.
  return clamp(
    bounds.left + percent * bounds.width,
    halfWidth,
    Math.max(halfWidth, window.innerWidth - halfWidth),
  );
}

export interface FixedLabelPlacement {
  /** The rail's rect, read ONCE by the caller (per-pointermove writes must not re-read). */
  bounds: DOMRect;
  /** The label to place. MUST be `position: fixed`. */
  label: HTMLElement;
  /** Anchor point along the rail, in rail percent (0 = left edge, 100 = right). */
  paintPercent: number;
  /** Vertical gap between the rail's top edge and the label's bottom edge. */
  gapPx: number;
}

/**
 * Place a floating label directly ABOVE a point on the seek rail, in VIEWPORT
 * coordinates.
 *
 * WHY fixed + portal instead of `absolute bottom-full` inside the rail: every
 * ancestor the shell can offer is `overflow-hidden` — the App root, the shell's
 * grid, `#content-area`, the content row and (while Now Playing is open) the
 * collapsed PlayerBar wrapper — and that is load-bearing, not incidental: the
 * queue drawer's width transition, the sidebar and the modal blur all depend on
 * it. An absolutely positioned descendant is therefore clipped to whichever
 * ancestor it crosses. A `position: fixed` node cannot be clipped by ancestor
 * overflow at all, so the whole chain stops mattering.
 *
 * Writes only `left`/`bottom`: the hot path calls this per pointermove, so it
 * must stay DOM-direct and layout-stable (the caller already paid for the one
 * rect read).
 */
export function placeFixedLabelAboveRail({
  bounds,
  label,
  paintPercent,
  gapPx,
}: FixedLabelPlacement): void {
  // NO early return for a rail with no measurable rect. Two of them are real and
  // both are handled better by the arithmetic than by a guard:
  // - the PlayerBar is collapsed (`h-0 overflow-hidden`) while Now Playing is
  //   open, which puts the rail BELOW the viewport bottom → `bottom` comes out
  //   negative and the label parks off-screen, exactly the place the old
  //   `overflow-hidden` ancestor used to clip it to. A guard would have LEFT it
  //   at the page's origin instead, i.e. it would have painted over Now Playing.
  // - a rail in a `display:none` subtree measures all zeros → the label lands
  //   just past the viewport's bottom edge, likewise invisible.
  // So the honest computation is also the safe one.
  label.style.left = `${String(
    clampLabelAnchor({ bounds, label, paintPercent }),
  )}px`;
  // `bottom` (not `top`) because the label hangs off a rail near the window's
  // bottom edge: a rail whose top is T px above the viewport bottom puts the
  // label's bottom edge at T + gap, with no need to know the label's height.
  label.style.bottom = `${String(window.innerHeight - bounds.top + gapPx)}px`;
}
