import type {
  ChapterKind,
  ClassifiedChapter,
} from "../../utils/chapters/types";
import {
  findContiguousBufferedRun,
  updateBufferBar,
  type BufferedSource,
} from "../../utils/bufferedRange";
import { SKIP_CATEGORY_STYLE } from "../../utils/skipSegments/types";
import { clamp } from "./seekMath";

/** Gap between adjacent chapter pieces on the seek rail. Each side trims half. */
export const CHAPTER_SEGMENT_GAP_PX = 2;
const HALF_GAP_PX = CHAPTER_SEGMENT_GAP_PX / 2;
/** Minimum visible width of a short chapter piece (e.g. a 21s sponsor). */
export const CHAPTER_SEGMENT_MIN_WIDTH_PX = 2;
/** Rail thickness at rest and while hovered/dragged. */
export const CHAPTER_SEGMENT_HEIGHT_PX = 6;
export const CHAPTER_SEGMENT_HOVER_HEIGHT_PX = 10;
/**
 * Hover hit radius around a contiguous chapter boundary. The widest pill cap
 * radius (10px hover height / 2 = 5px) plus half the 2px gap: the pointer
 * anywhere in the rounded gap lens or on either adjacent cap thickens BOTH
 * neighbouring segments (symmetric 10px step, never a 10/6 lopsided edge).
 */
export const CHAPTER_BOUNDARY_HOVER_RADIUS_PX =
  CHAPTER_SEGMENT_HOVER_HEIGHT_PX / 2 + HALF_GAP_PX;
/** Duration of the 6px -> 10px height transition (ms). */
export const CHAPTER_SEGMENT_TRANSITION_MS = 150;
/** Tolerance for treating two chapter bounds as contiguous. */
const CONTIGUOUS_CHAPTER_EPSILON = 1e-6;

/** Layer-1 original rail base colour (HEAD SeekRail root track). */
export const CHAPTER_SEGMENT_BASE_CLASSES = "bg-gray-300 dark:bg-[#2A2A2A]";
/** Layer-1 original played-fill colour (HEAD: brand-primary pill, both ends). */
export const CHAPTER_SEGMENT_PLAYED_CLASSES = "bg-brand-primary rounded-full";
/**
 * Width the buffer seam-backing reaches under the rounded played cap (the
 * maximum cap radius at hover height: 10px / 2 = 5px). It only fills the two
 * geometric corner pockets under the cap; the played fill covers its body.
 */
export const CHAPTER_PLAYED_CAP_SEAM_PX = 5;

/**
 * Opacity utilities for the 3-state classified segment colour scale. The
 * colour is the configured category token (`SKIP_CATEGORY_STYLE[kind].bar`,
 * preserving its built-in `/85` light / `/75` dark alpha) at three opacity
 * states: played 100%, buffer-ahead 60%, unloaded 30% (the original chapter
 * colour mechanism, restored verbatim).
 */
export const CHAPTER_COLOR_OPACITY_CLASSES = {
  played: "opacity-100",
  buffered: "opacity-60",
  unloaded: "opacity-30",
} as const;
export type ChapterColorState = keyof typeof CHAPTER_COLOR_OPACITY_CLASSES;

const CHAPTER_COLOR_STATE_MIX: Record<ChapterColorState, number> = {
  played: 1,
  buffered: 0.6,
  unloaded: 0.3,
};

/** Mix ratio (0..1) of the category hue for each state. */
export function getChapterStateMix(state: ChapterColorState): number {
  return CHAPTER_COLOR_STATE_MIX[state];
}

/** Pill radius of a track piece: always half its height (3px@6, 5px@10). */
export function getPillRadius(heightPx: number): number {
  if (!Number.isFinite(heightPx) || heightPx <= 0) return 0;
  return heightPx / 2;
}

/** A light gap is visible only while frontier is strictly before the boundary. */
export function isChapterGapVisible(
  frontierSeconds: number,
  boundarySeconds: number,
): boolean {
  if (!Number.isFinite(frontierSeconds) || !Number.isFinite(boundarySeconds)) {
    return true;
  }
  return frontierSeconds < boundarySeconds;
}

/** Half the 12px seek thumb, used by the clamped-center helper. */
const THUMB_HALF_PX = 6;

/**
 * Clamp the centered thumb's left offset into the rail. Returns null when the
 * rail has no measurable width (caller keeps the plain % fallback). A rail
 * narrower than the 12px thumb centers the thumb instead of producing a
 * negative/out-of-range offset.
 */
export function clampThumbCenterPx(
  percent: number,
  railWidthPx: number,
  thumbHalfPx = THUMB_HALF_PX,
): number | null {
  if (!Number.isFinite(railWidthPx) || railWidthPx <= 0) return null;
  const p = clamp(Number.isFinite(percent) ? percent : 0, 0, 100);
  if (railWidthPx <= thumbHalfPx * 2) return railWidthPx / 2;
  return clamp((p / 100) * railWidthPx, thumbHalfPx, railWidthPx - thumbHalfPx);
}

/**
 * Light gap token: a clean uniform 2px-wide vertical pill strip in translucent
 * white (15% — within the 12–18% range) sitting in its own top-most, unmasked
 * layer exactly in the 2px gap between chapters. `rounded-full` on a 2px-wide
 * strip resolves to a 1px capsule radius (never a wide ellipse/blob).
 */
export const CHAPTER_LIGHT_GAP_CLASSES = "bg-white/15 rounded-full";

/**
 * Applies the inline `--chapter-gap-mask` gradient as a CSS mask on the few
 * remaining full-width layers (skip markers + hover preview).
 */
export const CHAPTER_GAP_MASK_CLASSES =
  "[mask-image:var(--chapter-gap-mask)] [-webkit-mask-image:var(--chapter-gap-mask)]";

export interface ChapterRailSegment {
  /** Stable key/identity: `chapter-<start>` (same identity as the old bands). */
  key: string;
  chapter: ClassifiedChapter;
  /** Clamped seconds into [0, duration]. */
  start: number;
  end: number;
  /** Exact chapter span on the rail, 0..100 (before the 2px boundary gap). */
  leftPct: number;
  widthPct: number;
  /** Gap trim in px for this segment's left/right edge (0 at the rail ends). */
  trimLeftPx: number;
  trimRightPx: number;
}

export interface ChapterLightGap {
  /** Stable key derived from the left segment: `gap-chapter-<start>`. */
  key: string;
  /** Boundary position on the rail, 0..100 (before the +/-1px gap trim). */
  boundaryPct: number;
  /** Boundary position in track seconds (same clock as playhead/buffered). */
  boundarySeconds: number;
  /** Adjacent segment keys — used to scale the gap when either side hovers. */
  leftKey: string;
  rightKey: string;
}

/**
 * Split the rail into one piece per chapter when there are at least two usable
 * chapters. No chapters / a single chapter explicitly returns [] so the rail
 * keeps its original look with no artificial gaps.
 */
export function buildChapterRailSegments(
  chapters: readonly ClassifiedChapter[] | undefined,
  duration: number,
): ChapterRailSegment[] {
  if (
    chapters === undefined ||
    chapters.length < 2 ||
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    return [];
  }

  const segments: ChapterRailSegment[] = [];
  for (const chapter of chapters) {
    if (!Number.isFinite(chapter.start) || !Number.isFinite(chapter.end)) {
      continue;
    }
    const start = clamp(chapter.start, 0, duration);
    const end = clamp(chapter.end, 0, duration);
    if (!(end > start)) continue;
    segments.push({
      key: `chapter-${String(chapter.start)}`,
      chapter,
      start,
      end,
      leftPct: (start / duration) * 100,
      widthPct: ((end - start) / duration) * 100,
      // Filled below: 1px on each side ONLY where two chapters actually touch
      // (a real contiguous boundary = 2px gap); uncovered gaps and rail ends
      // stay flush.
      trimLeftPx: 0,
      trimRightPx: 0,
    });
  }
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const prev = segments[i - 1];
    const next = segments[i + 1];
    if (segment === undefined) continue;
    if (
      prev !== undefined &&
      Math.abs(prev.end - segment.start) <= CONTIGUOUS_CHAPTER_EPSILON
    ) {
      segment.trimLeftPx = HALF_GAP_PX;
    }
    if (
      next !== undefined &&
      Math.abs(next.start - segment.end) <= CONTIGUOUS_CHAPTER_EPSILON
    ) {
      segment.trimRightPx = HALF_GAP_PX;
    }
  }
  return segments.length >= 2 ? segments : [];
}

/** Visible segment width in px at a given rail width, floored at 2px. */
export function getChapterVisibleWidthPx(
  segment: ChapterRailSegment,
  railWidthPx: number,
): number {
  const safeRail =
    Number.isFinite(railWidthPx) && railWidthPx > 0 ? railWidthPx : 0;
  const raw =
    (segment.widthPct / 100) * safeRail -
    segment.trimLeftPx -
    segment.trimRightPx;
  return Math.max(CHAPTER_SEGMENT_MIN_WIDTH_PX, raw);
}

/**
 * Classified chapters use the configured category token
 * (`SKIP_CATEGORY_STYLE[kind].bar`, with its existing light/dark alpha) at
 * opacity utilities 100/60/30. Main content returns null (layer 1 shows).
 */
export function chapterRailSegmentColorClass(
  kind: ChapterKind | null,
): string | null {
  return kind === null ? null : SKIP_CATEGORY_STYLE[kind].bar;
}

/** Combined category bar token + opacity utility string for one state. */
export function getChapterStateColor(
  kind: ChapterKind,
  state: ChapterColorState,
): string {
  return `${SKIP_CATEGORY_STYLE[kind].bar} ${CHAPTER_COLOR_OPACITY_CLASSES[state]}`;
}

/**
 * Which internal chapter boundaries get the light gap highlight:
 * - uncoloured | uncoloured → yes
 * - uncoloured | coloured   → yes (either side uncoloured)
 * - coloured | coloured     → NO (two distinct hues already separate them;
 *   the old 2px transparent gap stays as before, no light line)
 * Only contiguous chapter boundaries are included (chapters with an uncovered
 * gap between them have no shared boundary to highlight).
 */
export function buildChapterLightGaps(
  segments: readonly ChapterRailSegment[],
): ChapterLightGap[] {
  const gaps: ChapterLightGap[] = [];
  for (let i = 0; i < segments.length - 1; i++) {
    const prev = segments[i];
    const next = segments[i + 1];
    if (prev === undefined || next === undefined) continue;
    if (Math.abs(prev.end - next.start) > 1e-6) continue;
    const prevColoured = prev.chapter.kind !== null;
    const nextColoured = next.chapter.kind !== null;
    if (prevColoured && nextColoured) continue;
    gaps.push({
      key: `gap-${prev.key}`,
      boundaryPct: prev.leftPct + prev.widthPct,
      boundarySeconds: prev.end,
      leftKey: prev.key,
      rightKey: next.key,
    });
  }
  return gaps;
}

/**
 * CSS mask used for the few remaining full-width layers (skip-marker layer and
 * the hover buffer preview) so they stay inside each chapter's trimmed visual
 * span and cannot bridge a chapter gap. Per-segment layers are clipped by
 * their own overflow-hidden rounded-full container instead.
 */
export function buildChapterLayersMask(
  segments: readonly ChapterRailSegment[],
): string | undefined {
  if (segments.length < 2) return undefined;
  const stops: string[] = [];
  for (const segment of segments) {
    const start = `calc(${String(segment.leftPct)}% + ${String(segment.trimLeftPx)}px)`;
    const end = `calc(${String(segment.leftPct + segment.widthPct)}% - ${String(segment.trimRightPx)}px)`;
    stops.push(
      `transparent ${start}`,
      `black ${start}`,
      `black ${end}`,
      `transparent ${end}`,
    );
  }
  return `linear-gradient(to right, ${stops.join(", ")})`;
}

/**
 * Furthest point covered by the played fill (start..playhead) or the visible
 * buffer-ahead (playhead..buffered end), in seconds.
 *
 * Mirrors `updateBufferBar`'s visible-buffer policy exactly: only a buffered
 * range containing the playhead (`start <= playhead < end`) extends coverage;
 * past ranges are already played and disjoint future ranges are stale cache.
 */
export function computeChapterBufferFrontier(
  source: BufferedSource,
  playheadSeconds?: number,
): number {
  const playhead = playheadSeconds ?? source.currentTime;
  const buffered = source.buffered;
  if (!Number.isFinite(playhead)) {
    let maxEnd = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < buffered.length; i++) {
      maxEnd = Math.max(maxEnd, buffered.end(i));
    }
    return maxEnd;
  }
  const run = findContiguousBufferedRun(buffered, playhead);
  return run === null ? playhead : Math.max(playhead, run.end);
}

/**
 * Effective frontier for light-gap visibility: the real buffer/played frontier
 * (`computeChapterBufferFrontier`), extended to the hover preview target when
 * the pointer previews ahead of the playhead. The hover preview paints the same
 * buffer state up to its target, so any boundary the preview has reached must
 * hide its gap marker immediately; leaving hover / hovering behind the playhead
 * falls back to the real frontier.
 */
export function computeChapterGapFrontier(
  source: BufferedSource,
  playheadSeconds: number | undefined,
  hoverSeconds: number | null | undefined,
): number {
  const playhead = playheadSeconds ?? source.currentTime;
  const actualFrontier = computeChapterBufferFrontier(source, playheadSeconds);
  if (
    hoverSeconds === null ||
    hoverSeconds === undefined ||
    !Number.isFinite(hoverSeconds) ||
    !Number.isFinite(playhead) ||
    hoverSeconds <= playhead
  ) {
    return actualFrontier;
  }
  return Math.max(actualFrontier, hoverSeconds);
}

function baseSegmentElements(railEl: HTMLElement): NodeListOf<HTMLElement> {
  return railEl.querySelectorAll<HTMLElement>(
    '[data-chapter-segment="true"][data-chapter-base="true"]',
  );
}

function segmentAtTime(
  segments: readonly HTMLElement[],
  time: number,
): string | null {
  for (const el of segments) {
    const start = Number(el.dataset["chapterStartSeconds"]);
    const end = Number(el.dataset["chapterEndSeconds"]);
    if (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      start <= time &&
      time < end
    ) {
      return el.dataset["chapterStart"] ?? null;
    }
  }
  return null;
}

function setStyleProp(
  el: HTMLElement,
  prop: "left" | "right" | "width",
  value: string,
): void {
  if (prop === "left") {
    if (el.style.left !== value) el.style.left = value;
  } else if (prop === "right") {
    if (el.style.right !== value) el.style.right = value;
  } else if (el.style.width !== value) {
    el.style.width = value;
  }
}

function colorStateElement(
  container: HTMLElement,
  state: ChapterColorState,
): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    `[data-chapter-color-state="${state}"]`,
  );
}

function colorBackingElement(
  container: HTMLElement,
  key: "played-buffered" | "played-unloaded" | "buffered-unloaded",
): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    `[data-chapter-color-backing="${key}"]`,
  );
}

function colorCapElement(
  container: HTMLElement,
  cap: "played" | "buffered",
): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    `[data-chapter-color-cap="${cap}"]`,
  );
}

function setBackingVisible(el: HTMLElement | null, visible: boolean): void {
  if (el === null) return;
  const display = visible ? "" : "none";
  if (el.style.display !== display) el.style.display = display;
}

/**
 * Split a classified segment into its three non-overlapping colour regions:
 * played [0, playedPct], buffer-ahead [playedPct, bufferEndPct], unloaded
 * [bufferEndPct, 100]. Each region stays a direct layer (same token, opacity
 * utility) — the body geometry/colour is untouched.
 *
 * The right tail of each region is a small opaque-base pill wrapper (width =
 * height/2 via `--chapter-cap-r`, `overflow-hidden rounded-r-full`) painted
 * over the body's last radius pixels, so the cap is a true semicircle exactly
 * like the filled blue played cap. A rectangle backing behind that wrapper
 * (same strip, opaque base + next-state colour) shows the next state only in
 * the two corner pockets outside the cap (played cap → buffered if
 * buffer-ahead exists else unloaded; buffered cap → unloaded).
 */
function applyColorRegions(
  container: HTMLElement,
  playedPct: number,
  bufferEndPct: number,
): void {
  const played = colorStateElement(container, "played");
  const buffered = colorStateElement(container, "buffered");
  const unloaded = colorStateElement(container, "unloaded");
  if (played === null || buffered === null || unloaded === null) return;
  const p = clamp(playedPct, 0, 100);
  const b = clamp(bufferEndPct, p, 100);
  setStyleProp(played, "left", "0%");
  setStyleProp(played, "width", `${String(p)}%`);
  setStyleProp(buffered, "left", `${String(p)}%`);
  setStyleProp(buffered, "width", `${String(b - p)}%`);
  setStyleProp(unloaded, "left", `${String(b)}%`);
  setStyleProp(unloaded, "width", `${String(100 - b)}%`);
  const eps = 1e-6;
  const hasBufferAhead = b > p + eps;
  const hasPlayed = p > eps;
  const hasBuffered = b > p + eps;
  const rightAtPlayed = `${String(100 - p)}%`;
  const rightAtBuffered = `${String(100 - b)}%`;
  const playedCap = colorCapElement(container, "played");
  if (playedCap !== null) {
    setStyleProp(playedCap, "right", rightAtPlayed);
    setBackingVisible(playedCap, hasPlayed);
  }
  const bufferedCap = colorCapElement(container, "buffered");
  if (bufferedCap !== null) {
    setStyleProp(bufferedCap, "right", rightAtBuffered);
    setBackingVisible(bufferedCap, hasBuffered);
  }
  const playedBuffered = colorBackingElement(container, "played-buffered");
  if (playedBuffered !== null) {
    setStyleProp(playedBuffered, "right", rightAtPlayed);
    setBackingVisible(playedBuffered, hasPlayed && hasBufferAhead);
  }
  const playedUnloaded = colorBackingElement(container, "played-unloaded");
  if (playedUnloaded !== null) {
    setStyleProp(playedUnloaded, "right", rightAtPlayed);
    setBackingVisible(playedUnloaded, hasPlayed && !hasBufferAhead);
  }
  const bufferedUnloaded = colorBackingElement(container, "buffered-unloaded");
  if (bufferedUnloaded !== null) {
    setStyleProp(bufferedUnloaded, "right", rightAtBuffered);
    setBackingVisible(bufferedUnloaded, hasBuffered);
  }
}

function applyGapVisibility(
  railEl: HTMLElement,
  frontierSeconds: number,
): void {
  const gaps = railEl.querySelectorAll<HTMLElement>(
    '[data-chapter-gap-highlight="true"]',
  );
  for (const gap of gaps) {
    const boundary = Number(gap.dataset["chapterGapBoundary"]);
    // A light gap ONLY exists while neither played fill nor buffer-ahead has
    // reached/crossed the boundary (strict frontier < boundary).
    const hidden =
      Number.isFinite(boundary) &&
      !isChapterGapVisible(frontierSeconds, boundary);
    const display = hidden ? "none" : "";
    if (gap.style.display !== display) gap.style.display = display;
  }
}

/**
 * Paint the played layer of every chapter segment DOM-direct.
 * - Uncoloured segments: `data-chapter-played-layer` width (layer-1 blue).
 * - Coloured segments: the played colour region width; buffer/unloaded are
 *   reset to start at the playhead until `syncChapterSegmentBuffer` refines
 *   them with real buffered data (immediately after at every write-point).
 * Everything sits inside the segment container (which scales 6→10px on hover
 * /drag), so the whole 10px shows the right state.
 */
function updateBufferSeam(
  container: HTMLElement,
  playedPct: number,
  show: boolean,
): void {
  const seam = container.querySelector<HTMLElement>(
    '[data-chapter-seam="true"]',
  );
  if (seam === null) return;
  const left = `calc(${String(clamp(playedPct, 0, 100))}% - ${String(
    CHAPTER_PLAYED_CAP_SEAM_PX,
  )}px)`;
  setStyleProp(seam, "left", left);
  const display = show ? "" : "none";
  if (seam.style.display !== display) seam.style.display = display;
}

function syncLegacyPlayedSeam(
  railEl: HTMLElement,
  source: BufferedSource,
  playheadSeconds?: number,
  hoverSeconds?: number | null,
): void {
  const seam = railEl.querySelector<HTMLElement>(
    '[data-chapter-legacy-seam="true"]',
  );
  if (seam === null) return;
  const playhead = playheadSeconds ?? source.currentTime;
  const duration = source.duration;
  const hasPlayhead = Number.isFinite(playhead);
  const playable = hasPlayhead && Number.isFinite(duration) && duration > 0;
  const run = playable
    ? findContiguousBufferedRun(source.buffered, playhead)
    : null;
  const hoverAhead =
    playable &&
    hoverSeconds !== null &&
    hoverSeconds !== undefined &&
    Number.isFinite(hoverSeconds) &&
    hoverSeconds > playhead;
  const playedPct = playable ? clamp((playhead / duration) * 100, 0, 100) : 0;
  const show = playable && playedPct > 0 && (run !== null || hoverAhead);
  const left = `calc(${String(playedPct)}% - ${String(
    CHAPTER_PLAYED_CAP_SEAM_PX,
  )}px)`;
  setStyleProp(seam, "left", left);
  const display = show ? "" : "none";
  if (seam.style.display !== display) seam.style.display = display;
}

export function syncChapterSegmentPlayed(
  railEl: HTMLElement | null,
  time: number,
  duration: number,
): void {
  if (railEl === null) return;
  const containers = baseSegmentElements(railEl);
  if (containers.length === 0) return;
  const validTime = Number.isFinite(time);
  const validDuration = Number.isFinite(duration) && duration > 0;
  for (const container of containers) {
    const start = Number(container.dataset["chapterStartSeconds"]);
    const end = Number(container.dataset["chapterEndSeconds"]);
    let pct = 0;
    if (
      validTime &&
      validDuration &&
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end > start
    ) {
      pct = clamp((time - start) / (end - start), 0, 1) * 100;
    }
    const width = `${String(pct)}%`;
    const played = container.querySelector<HTMLElement>(
      '[data-chapter-played-layer="true"]',
    );
    if (played !== null) setStyleProp(played, "width", width);
    if (colorStateElement(container, "played") !== null) {
      applyColorRegions(container, pct, pct);
    }
  }
  refreshHoveredAnchor(railEl, time);
}

function emptyTimeRanges(): TimeRanges {
  return {
    length: 0,
    start: () => 0,
    end: () => 0,
  };
}

/**
 * Paint the ahead-of-playhead buffer for every segment and toggle the light
 * gap highlights, DOM-direct at the shared write-points.
 *
 * - Uncoloured segments reuse the exact legacy `updateBufferBar` policy on a
 *   segment-local time axis (`duration = segment span`, `currentTime =
 *   clamp(playhead - start)`, buffered intersected with the segment) so buffer
 *   never needs a duplicated algorithm, never paints across a gap, and (after
 *   the ahead-only buffer fix) never paints behind the playhead.
 * - Coloured segments get their 3 intensity regions: played [0, playhead],
 *   buffer-ahead [playhead, buffered end in segment], unloaded the rest.
 * - Light gaps hide as soon as the effective frontier (actual played/buffer,
 *   or the hover preview target when ahead of playhead) reaches the boundary.
 */
export function syncChapterSegmentBuffer(
  railEl: HTMLElement | null,
  source: BufferedSource,
  playheadSeconds?: number,
  hoverSeconds?: number | null,
): void {
  if (railEl === null) return;
  syncLegacyPlayedSeam(railEl, source, playheadSeconds, hoverSeconds);
  const containers = baseSegmentElements(railEl);
  if (containers.length === 0) return;
  const globalPlayhead = playheadSeconds ?? source.currentTime;
  const hasPlayhead = Number.isFinite(globalPlayhead);
  const buffered = source.buffered;
  // Resolve the GLOBAL contiguous visible run ONCE before splitting per
  // segment. Clipping raw ranges to each segment first would turn a
  // disconnected future range's start into local 0 == localPlayhead for a
  // segment ahead of the playhead, wrongly passing the local start<=playhead
  // filter (the bug where a detached buffer segment stayed visible after a
  // seek). With the global run, only the continuous span from the playhead to
  // the loaded end intersects segments; everything else is empty.
  const visibleRun = hasPlayhead
    ? findContiguousBufferedRun(buffered, globalPlayhead)
    : null;
  // Hover preview is unified with the real buffer state: it extends the SAME
  // contiguous ahead run from the playhead to max(bufferedEnd, hoverTime).
  // Hover behind/at the playhead never creates a preview.
  let effectiveEnd: number | null = visibleRun !== null ? visibleRun.end : null;
  if (
    hasPlayhead &&
    hoverSeconds !== null &&
    hoverSeconds !== undefined &&
    Number.isFinite(hoverSeconds) &&
    hoverSeconds > globalPlayhead
  ) {
    effectiveEnd = Math.max(effectiveEnd ?? globalPlayhead, hoverSeconds);
  }

  for (const container of containers) {
    const layer = container.querySelector<HTMLElement>(
      '[data-chapter-buffer-layer="true"]',
    );
    const coloredPlayed = colorStateElement(container, "played");
    const isColored = coloredPlayed !== null;
    if (!isColored && layer === null) continue;
    const start = Number(container.dataset["chapterStartSeconds"]);
    const end = Number(container.dataset["chapterEndSeconds"]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      if (isColored) applyColorRegions(container, 0, 0);
      if (layer !== null) {
        if (layer.childElementCount > 0) layer.innerHTML = "";
        layer.removeAttribute("data-buffer-signature");
        layer.removeAttribute("data-buffer-render-signature");
      }
      if (!isColored) updateBufferSeam(container, 0, false);
      continue;
    }
    const span = end - start;
    const ranges: Array<[number, number]> = [];
    if (effectiveEnd !== null && hasPlayhead) {
      const sGlobal = Math.max(globalPlayhead, start);
      const eGlobal = Math.min(effectiveEnd, end);
      if (eGlobal > sGlobal) {
        ranges.push([sGlobal - start, eGlobal - start]);
      }
    }
    const localPlayhead = hasPlayhead
      ? clamp(globalPlayhead - start, 0, span)
      : clamp(
          (Number.isFinite(source.currentTime) ? source.currentTime : 0) -
            start,
          0,
          span,
        );
    const playedPct = clamp((localPlayhead / span) * 100, 0, 100);

    if (isColored) {
      // Same visible-range filter as updateBufferBar: ranges ending at/before
      // the playhead are played; ranges starting after it are stale ahead.
      // The buffer-ahead region is only [playhead, max surviving end].
      let bufferEnd = localPlayhead;
      for (const [s, e] of ranges) {
        if (e <= localPlayhead) continue;
        if (s > localPlayhead) continue;
        bufferEnd = Math.max(bufferEnd, e);
      }
      bufferEnd = clamp(bufferEnd, localPlayhead, span);
      applyColorRegions(container, playedPct, (bufferEnd / span) * 100);
      continue;
    }

    if (layer === null) continue;
    const signature = `${localPlayhead.toFixed(4)}|${ranges
      .map(([s, e]) => `${s.toFixed(4)}-${e.toFixed(4)}`)
      .join(",")}`;
    // Seam backing is shown ONLY when a real buffer-ahead segment starts at
    // the playhead inside this segment; no buffer → no fake backing (pockets
    // show the segment's natural base).
    const showBufferSeam =
      ranges.length > 0 && localPlayhead > 0 && localPlayhead < span;
    updateBufferSeam(container, playedPct, showBufferSeam);
    if (layer.getAttribute("data-buffer-signature") === signature) continue;
    layer.setAttribute("data-buffer-signature", signature);
    const localBuffered =
      ranges.length === 0
        ? emptyTimeRanges()
        : {
            length: ranges.length,
            start: (i: number) => ranges[i]?.[0] ?? 0,
            end: (i: number) => ranges[i]?.[1] ?? 0,
          };
    updateBufferBar(
      layer,
      { duration: span, currentTime: localPlayhead, buffered: localBuffered },
      hasPlayhead ? localPlayhead : undefined,
    );
  }

  applyGapVisibility(
    railEl,
    computeChapterGapFrontier(source, playheadSeconds, hoverSeconds),
  );
  refreshHoveredAnchor(railEl, playheadSeconds ?? source.currentTime);
}

/** Clear per-segment buffer children and reset colour regions (track switch). */
export function clearChapterSegmentBuffer(railEl: HTMLElement | null): void {
  if (railEl === null) return;
  for (const container of baseSegmentElements(railEl)) {
    if (colorStateElement(container, "played") !== null) {
      applyColorRegions(container, 0, 0);
    }
  }
  const layers = railEl.querySelectorAll<HTMLElement>(
    '[data-chapter-buffer-layer="true"]',
  );
  for (const layer of layers) {
    if (layer.childElementCount > 0) layer.innerHTML = "";
    layer.removeAttribute("data-buffer-signature");
    layer.removeAttribute("data-buffer-render-signature");
  }
  const seams = railEl.querySelectorAll<HTMLElement>(
    '[data-chapter-seam="true"], [data-chapter-legacy-seam="true"]',
  );
  for (const seam of seams) {
    if (seam.style.display !== "none") seam.style.display = "none";
  }
}

/** Last pointer state per rail DOM, so hover range can be re-derived when the playhead moves. */
interface HoverAnchorState {
  clientX: number;
  duration: number;
  playheadSeconds: number;
  currentKeys: Set<string>;
  dragging: boolean;
  frozenAnchorKeys: Set<string> | null;
}
const hoverAnchorByRail = new WeakMap<HTMLElement, HoverAnchorState>();

/** Chapter keys currently under the pointer (boundary can yield both/tied neighbours). */
function currentChapterKeys(
  segmentList: readonly HTMLElement[],
  bounds: DOMRect,
  clientX: number,
  duration: number,
): Set<string> {
  const keys = new Set<string>();
  if (!(bounds.width > 0) || !Number.isFinite(duration) || duration <= 0) {
    return keys;
  }
  const first = segmentList[0];
  const last = segmentList[segmentList.length - 1];
  if (clientX <= bounds.left) {
    // Dragging outside the left edge keeps the first chapter active.
    const key = first?.dataset["chapterStart"];
    if (key !== undefined) keys.add(key);
    return keys;
  }
  if (clientX >= bounds.right) {
    // Dragging outside the right edge keeps the last chapter active.
    const key = last?.dataset["chapterStart"];
    if (key !== undefined) keys.add(key);
    return keys;
  }
  // Pointer on a contiguous chapter boundary (the 2px gap or either adjacent
  // rounded pill cap): both neighbouring segments thicken together (symmetric
  // 10px step, never a 10/6 lopsided edge). A very narrow chapter can put two
  // boundaries inside the radius; pick the nearest one (exact tie = union) so
  // the wrong neighbour is never picked just because it is earlier in the list.
  let nearestDistance = Number.POSITIVE_INFINITY;
  const boundaryKeys = new Set<string>();
  for (let i = 0; i < segmentList.length - 1; i++) {
    const left = segmentList[i];
    const right = segmentList[i + 1];
    if (left === undefined || right === undefined) continue;
    const leftEnd = Number(left.dataset["chapterEndSeconds"]);
    const rightStart = Number(right.dataset["chapterStartSeconds"]);
    if (
      !Number.isFinite(leftEnd) ||
      !Number.isFinite(rightStart) ||
      Math.abs(leftEnd - rightStart) > CONTIGUOUS_CHAPTER_EPSILON
    ) {
      continue;
    }
    const boundaryX = bounds.left + (leftEnd / duration) * bounds.width;
    const distance = Math.abs(clientX - boundaryX);
    if (distance > CHAPTER_BOUNDARY_HOVER_RADIUS_PX) continue;
    if (distance < nearestDistance - 0.01) {
      nearestDistance = distance;
      boundaryKeys.clear();
    } else if (Math.abs(distance - nearestDistance) > 0.01) {
      continue;
    }
    const leftKey = left.dataset["chapterStart"];
    const rightKey = right.dataset["chapterStart"];
    if (leftKey !== undefined) boundaryKeys.add(leftKey);
    if (rightKey !== undefined) boundaryKeys.add(rightKey);
  }
  if (boundaryKeys.size > 0) {
    for (const key of boundaryKeys) keys.add(key);
  } else {
    const fraction = clamp((clientX - bounds.left) / bounds.width, 0, 1);
    const segment = segmentAtTime(segmentList, fraction * duration);
    if (segment !== null) keys.add(segment);
  }
  return keys;
}

/** Chapter key(s) containing `time`; nearest segment outside/clamped at gaps. */
function chapterKeysAtTime(
  segmentList: readonly HTMLElement[],
  time: number,
): Set<string> {
  const keys = new Set<string>();
  if (segmentList.length === 0) return keys;
  const t = Number.isFinite(time) ? time : 0;
  let nearestKey: string | undefined;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const el of segmentList) {
    const start = Number(el.dataset["chapterStartSeconds"]);
    const end = Number(el.dataset["chapterEndSeconds"]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      continue;
    }
    const key = el.dataset["chapterStart"];
    if (key === undefined) continue;
    if (start <= t && t < end) {
      keys.add(key);
      return keys;
    }
    // End-exclusive at the exact track end: clamp to the last chapter.
    if (t >= end && Math.abs(t - end) <= CONTIGUOUS_CHAPTER_EPSILON) {
      keys.add(key);
      return keys;
    }
    const distance = t < start ? start - t : t - end;
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestKey = key;
    }
  }
  if (keys.size === 0 && nearestKey !== undefined) keys.add(nearestKey);
  return keys;
}

function applyHoverRange(
  segmentList: readonly HTMLElement[],
  currentKeys: ReadonlySet<string>,
  anchorKeys: ReadonlySet<string>,
): void {
  const keyToIndex = new Map<string, number>();
  for (let i = 0; i < segmentList.length; i++) {
    const key = segmentList[i]?.dataset["chapterStart"];
    if (key !== undefined) keyToIndex.set(key, i);
  }
  const anchorIndices = Array.from(anchorKeys).flatMap((key) => {
    const index = keyToIndex.get(key);
    return index === undefined ? [] : [index];
  });
  const currentIndices = Array.from(currentKeys).flatMap((key) => {
    const index = keyToIndex.get(key);
    return index === undefined ? [] : [index];
  });
  const hasRange = anchorIndices.length > 0 && currentIndices.length > 0;
  const minIndex = hasRange ? Math.min(...anchorIndices, ...currentIndices) : 0;
  const maxIndex = hasRange
    ? Math.max(...anchorIndices, ...currentIndices)
    : -1;
  for (let i = 0; i < segmentList.length; i++) {
    const el = segmentList[i];
    if (el === undefined) continue;
    const should = hasRange && i >= minIndex && i <= maxIndex;
    if (should) {
      if (el.getAttribute("data-hovered") !== "true") {
        el.setAttribute("data-hovered", "true");
      }
    } else if (el.hasAttribute("data-hovered")) {
      el.removeAttribute("data-hovered");
    }
  }
}

export interface HoverSyncOptions {
  /** Current playhead time in seconds — its chapter is the range anchor. */
  playheadSeconds?: number;
  /** Pointerdown/start drag: snapshot the playhead chapter and freeze it for the drag. */
  beginDrag?: boolean;
  /** Pointerup/release: end drag and re-anchor from the current playhead. */
  endDrag?: boolean;
}

/**
 * Highlight the chapter range between the playhead's chapter (the position a
 * seek would start FROM) and the current pointer chapter (where it would land),
 * inclusive, DOM-direct so pointermove stays render-free. Only the thickness
 * state changes — no active/hover colour overlay or brightness. On drag the
 * anchor is the playhead chapter snapshotted at pointerdown; during hover it
 * follows the playhead as it moves. Outside any chapter (uncovered rail)
 * clears the highlight while keeping the anchor state.
 */
export function syncHoveredChapterSegment(
  railEl: HTMLElement | null,
  clientX: number,
  duration: number,
  options?: HoverSyncOptions,
): void {
  if (railEl === null) return;
  const baseSegments = baseSegmentElements(railEl);
  if (baseSegments.length === 0) return;
  const segmentList = Array.from(baseSegments);
  const bounds = railEl.getBoundingClientRect();
  const currentKeys = currentChapterKeys(
    segmentList,
    bounds,
    clientX,
    duration,
  );
  const existing = hoverAnchorByRail.get(railEl);
  const playheadSeconds =
    options?.playheadSeconds ?? existing?.playheadSeconds ?? 0;
  let state: HoverAnchorState;
  if (options?.beginDrag === true) {
    state = {
      clientX,
      duration,
      playheadSeconds,
      currentKeys,
      dragging: true,
      frozenAnchorKeys: chapterKeysAtTime(segmentList, playheadSeconds),
    };
    hoverAnchorByRail.set(railEl, state);
  } else if (options?.endDrag === true) {
    state = {
      clientX,
      duration,
      playheadSeconds,
      currentKeys,
      dragging: false,
      frozenAnchorKeys: null,
    };
    hoverAnchorByRail.set(railEl, state);
  } else if (existing !== undefined) {
    existing.clientX = clientX;
    existing.duration = duration;
    existing.playheadSeconds = playheadSeconds;
    existing.currentKeys = currentKeys;
    if (!existing.dragging && options?.playheadSeconds !== undefined) {
      existing.frozenAnchorKeys = null;
    }
    state = existing;
  } else {
    state = {
      clientX,
      duration,
      playheadSeconds,
      currentKeys,
      dragging: false,
      frozenAnchorKeys: null,
    };
    hoverAnchorByRail.set(railEl, state);
  }
  const anchorKeys =
    state.dragging && state.frozenAnchorKeys !== null
      ? state.frozenAnchorKeys
      : chapterKeysAtTime(segmentList, playheadSeconds);
  applyHoverRange(segmentList, currentKeys, anchorKeys);
}

/**
 * Re-derive the hover range when the playhead moves (playback tick, seek commit)
 * while the pointer stays on the rail. During a drag the anchor snapshot stays
 * frozen until release. No-op when no hover state exists.
 */
function refreshHoveredAnchor(
  railEl: HTMLElement | null,
  playheadSeconds: number,
): void {
  if (railEl === null) return;
  const state = hoverAnchorByRail.get(railEl);
  if (state === undefined || state.dragging) return;
  const baseSegments = baseSegmentElements(railEl);
  if (baseSegments.length === 0) return;
  const segmentList = Array.from(baseSegments);
  state.playheadSeconds = playheadSeconds;
  applyHoverRange(
    segmentList,
    state.currentKeys,
    chapterKeysAtTime(segmentList, playheadSeconds),
  );
}

export function clearHoveredChapterSegment(railEl: HTMLElement | null): void {
  if (railEl === null) return;
  hoverAnchorByRail.delete(railEl);
  for (const el of baseSegmentElements(railEl)) {
    if (el.hasAttribute("data-hovered")) el.removeAttribute("data-hovered");
  }
}
