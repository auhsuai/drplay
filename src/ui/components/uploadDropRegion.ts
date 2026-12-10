/**
 * Where the dashed "drop here" outline may draw, in viewport CSS pixels.
 *
 * The region `MainContent` marks with `[data-drop-region]` is as tall as the
 * whole listing, so its raw rect is the listing's rect: once the user scrolls,
 * `top` goes negative and `height` counts thousands of pixels. The outline has
 * to hug the part of the list that is actually on screen instead, i.e. the rect
 * clipped to its scrollport - a clipped box's top/bottom do not move when the
 * content scrolls underneath it.
 */

/** The list container `MainContent` marks as the one visible drop target. */
export const DROP_REGION_SELECTOR = "[data-drop-region]";

/** `MainContent`'s sticky chrome: the outline must not slide under it. */
const VIEW_HEADER_SELECTOR = "[data-view-header]";

export interface DropRegionRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** The nearest ancestor that scrolls the region - `MainContent`'s <main>. */
function findScrollport(region: Element, doc: Document): Element | null {
  const view = doc.defaultView;
  if (!view) return null;
  for (let node = region.parentElement; node; node = node.parentElement) {
    // Only these two values create a scroll container; `hidden` clips without
    // scrolling, which would freeze the outline on the wrong band.
    const { overflowY } = view.getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

/**
 * The sticky header's lower edge, or -Infinity when there is no header to
 * respect.
 *
 * A header only shadows the scrollport it is pinned in: a `[data-view-header]`
 * from another scroller (or one scrolled out of its own) says nothing about
 * this band, so the outline must not be pushed down by it.
 */
function stickyHeaderBottom(
  doc: Document,
  scrollport: Element | null,
  scrollportRect: DOMRect | null,
  viewportHeight: number,
): number {
  const header = doc.querySelector(VIEW_HEADER_SELECTOR);
  if (!header) return Number.NEGATIVE_INFINITY;
  if (scrollport && !scrollport.contains(header)) {
    return Number.NEGATIVE_INFINITY;
  }
  const rect = header.getBoundingClientRect();
  const bandTop = scrollportRect ? scrollportRect.top : 0;
  const bandBottom = scrollportRect ? scrollportRect.bottom : viewportHeight;
  if (rect.bottom <= bandTop || rect.top >= bandBottom) {
    return Number.NEGATIVE_INFINITY;
  }
  return rect.bottom;
}

/**
 * The box the drop would land in, or null when nothing of it is on screen.
 *
 * Null is a NORMAL state: a view with no list (Home / Liked / Settings / a
 * playlist), and a list scrolled completely out of its scrollport. Both mean
 * "no target here" - the caller draws no outline and ignores the drop.
 */
export function measureDropRegion(
  doc: Document = document,
): DropRegionRect | null {
  const region = doc.querySelector(DROP_REGION_SELECTOR);
  if (!region) return null;

  const rect = region.getBoundingClientRect();
  const scrollport = findScrollport(region, doc);
  const port = scrollport?.getBoundingClientRect() ?? null;
  const view = doc.defaultView;
  const viewportHeight = view ? view.innerHeight : rect.bottom;
  const viewportWidth = view ? view.innerWidth : rect.right;

  const top = Math.max(
    rect.top,
    port ? port.top : Number.NEGATIVE_INFINITY,
    stickyHeaderBottom(doc, scrollport, port, viewportHeight),
  );
  const bottom = Math.min(
    rect.bottom,
    port ? port.bottom : Number.POSITIVE_INFINITY,
    viewportHeight,
  );
  const left = Math.max(rect.left, port ? port.left : Number.NEGATIVE_INFINITY);
  const right = Math.min(
    rect.right,
    port ? port.right : Number.POSITIVE_INFINITY,
    viewportWidth,
  );

  // No visible sliver: the outline would be a line on an edge it does not
  // describe, and a drop there would file into a list the user cannot see.
  if (bottom <= top || right <= left) return null;

  return { top, left, width: right - left, height: bottom - top };
}
