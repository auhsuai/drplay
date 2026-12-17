import type { Frame, FrameTimelineView } from "../../audioEditor/timeline";

/** Thumb metrics for the editor's horizontal scrollbar. */
export interface EditorScrollMetrics {
  contentWidth: number;
  maxScroll: number;
  scrollX: number;
  thumbWidthPct: number;
  thumbLeftPct: number;
  maxStartFrame: Frame;
}

/** Keyboard scroll step on the focused editor scrollbar (10% of viewport). */
export const SCROLLBAR_KEY_STEP_RATIO = 0.1;
/** PageUp/PageDown scroll step on the focused editor scrollbar (90% of viewport). */
export const SCROLLBAR_PAGE_STEP_RATIO = 0.9;

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return value < min ? min : value > max ? max : value;
}

function safeFramesPerPixel(framesPerPixel: number): number {
  return Number.isFinite(framesPerPixel) && framesPerPixel > 0
    ? framesPerPixel
    : 1;
}

function safeViewportWidth(viewportWidth: number): number {
  return Number.isFinite(viewportWidth) && viewportWidth > 0
    ? viewportWidth
    : 1;
}

/** Last valid timeline start frame for the current zoom + viewport. */
export function maxViewStartFrame(
  contentFrames: Frame,
  viewportWidth: number,
  framesPerPixel: number,
): Frame {
  const fpp = safeFramesPerPixel(framesPerPixel);
  const viewportFrames = BigInt(
    Math.max(0, Math.round(safeViewportWidth(viewportWidth) * fpp)),
  );
  return contentFrames > viewportFrames ? contentFrames - viewportFrames : 0n;
}

/** Clamp a timeline start frame to [0, maxViewStartFrame]. */
export function clampViewStartFrame(
  frame: Frame,
  contentFrames: Frame,
  viewportWidth: number,
  framesPerPixel: number,
): Frame {
  const maxStart = maxViewStartFrame(
    contentFrames,
    viewportWidth,
    framesPerPixel,
  );
  if (frame <= 0n) return 0n;
  return frame >= maxStart ? maxStart : frame;
}

/** Compute thumb size (viewport/content) and position (offset/maxScroll). */
export function computeEditorScrollMetrics(
  view: FrameTimelineView,
  contentFrames: Frame,
  viewportWidth: number,
): EditorScrollMetrics {
  const fpp = safeFramesPerPixel(view.framesPerPixel);
  const viewport = safeViewportWidth(viewportWidth);
  const contentWidth = Math.max(0, Number(contentFrames) / fpp);
  const maxScroll = Math.max(0, contentWidth - viewport);
  const maxStartFrame = maxViewStartFrame(contentFrames, viewport, fpp);
  if (maxScroll <= 0) {
    return {
      contentWidth,
      maxScroll: 0,
      scrollX: 0,
      thumbWidthPct: 100,
      thumbLeftPct: 0,
      maxStartFrame,
    };
  }
  const scrollX = clampNumber(Number(view.viewStartFrame) / fpp, 0, maxScroll);
  const thumbWidthPct = clampNumber((viewport / contentWidth) * 100, 0, 100);
  const travelPct = 100 - thumbWidthPct;
  const thumbLeftPct =
    travelPct > 0 && maxScroll > 0
      ? clampNumber((scrollX / maxScroll) * travelPct, 0, travelPct)
      : 0;
  return {
    contentWidth,
    maxScroll,
    scrollX,
    thumbWidthPct,
    thumbLeftPct,
    maxStartFrame,
  };
}

/** Scroll relative to the current view by CSS pixels, clamped to the bounds. */
export function scrollViewByPixels(
  view: FrameTimelineView,
  contentFrames: Frame,
  viewportWidth: number,
  deltaPx: number,
): FrameTimelineView {
  const fpp = safeFramesPerPixel(view.framesPerPixel);
  const deltaFrames = BigInt(Math.round(deltaPx * fpp));
  const nextStart = clampViewStartFrame(
    view.viewStartFrame + deltaFrames,
    contentFrames,
    viewportWidth,
    fpp,
  );
  return nextStart === view.viewStartFrame
    ? view
    : { framesPerPixel: view.framesPerPixel, viewStartFrame: nextStart };
}

/**
 * Scroll to an absolute scrollX offset in CSS pixels. The returned view keeps
 * the same zoom and clamps the start frame to the current bounds.
 */
export function scrollViewToScrollX(
  view: FrameTimelineView,
  contentFrames: Frame,
  viewportWidth: number,
  scrollX: number,
): FrameTimelineView {
  const fpp = safeFramesPerPixel(view.framesPerPixel);
  const metrics = computeEditorScrollMetrics(
    view,
    contentFrames,
    viewportWidth,
  );
  const clampedScrollX = clampNumber(scrollX, 0, metrics.maxScroll);
  const nextStart = clampViewStartFrame(
    BigInt(Math.round(clampedScrollX * fpp)),
    contentFrames,
    viewportWidth,
    fpp,
  );
  return nextStart === view.viewStartFrame
    ? view
    : { framesPerPixel: view.framesPerPixel, viewStartFrame: nextStart };
}

/** Scroll to a 0..1 ratio of the scrollable range (used by track clicks). */
export function scrollViewToRatio(
  view: FrameTimelineView,
  contentFrames: Frame,
  viewportWidth: number,
  ratio: number,
): FrameTimelineView {
  const fpp = safeFramesPerPixel(view.framesPerPixel);
  const maxStart = maxViewStartFrame(contentFrames, viewportWidth, fpp);
  const clampedRatio = clampNumber(ratio, 0, 1);
  const nextStart = BigInt(Math.round(clampedRatio * Number(maxStart)));
  return nextStart === view.viewStartFrame
    ? view
    : { framesPerPixel: view.framesPerPixel, viewStartFrame: nextStart };
}
