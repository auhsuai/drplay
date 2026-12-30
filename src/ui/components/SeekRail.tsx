import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import { SkipForward, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import type {
  CSSProperties,
  PointerEvent as ReactPointerEvent,
  RefObject,
} from "react";
import {
  SKIP_CATEGORY_LABEL_KEYS,
  SKIP_CATEGORY_STYLE,
} from "../../utils/skipSegments/types";
import type { ActiveSkipSegment } from "../../utils/skipSegments/types";
import type { ClassifiedChapter } from "../../utils/chapters/types";
import { clamp } from "./seekMath";
import {
  CHAPTER_COLOR_OPACITY_CLASSES,
  CHAPTER_GAP_MASK_CLASSES,
  CHAPTER_LIGHT_GAP_CLASSES,
  CHAPTER_PLAYED_CAP_SEAM_PX,
  CHAPTER_SEGMENT_BASE_CLASSES,
  CHAPTER_SEGMENT_GAP_PX,
  CHAPTER_SEGMENT_MIN_WIDTH_PX,
  CHAPTER_SEGMENT_PLAYED_CLASSES,
  buildChapterLayersMask,
  buildChapterLightGaps,
  buildChapterRailSegments,
  chapterRailSegmentColorClass,
  clearHoveredChapterSegment,
  syncChapterSegmentPlayed,
  syncHoveredChapterSegment,
  type ChapterRailSegment,
} from "./chapterRailSegments";
import {
  SEEK_PROMPT_GAP_PX,
  SEEK_PROMPT_STACKED_GAP_PX,
  useSeekLabelHost,
} from "./seekLabelPlacement";
import { useSeekLabelPlacement } from "./useSeekLabelPlacement";

/** The rail's own extent, in percent — every band is clamped into it. */
const RAIL_START_PCT = 0;
const RAIL_END_PCT = 100;
/**
 * The rail's floating-label class string, shared VERBATIM by the hover tooltip
 * and the skip prompt: the feature must not introduce a second label style.
 * Both are portalled out of the rail and positioned in VIEWPORT coordinates by
 * `seekLabelPlacement`, which is why the base carries `fixed` (not
 * `absolute bottom-full`): the shell clips every ancestor a label could cross,
 * so an in-tree absolute node is cut off in a windowed app.
 *
 * Deviations inside the prompt, each one deliberate:
 * - `text-sm` and `py-2` instead of the tooltip's `text-xs`/`py-1`: the tooltip
 *   is a transient read-out, whereas this is a button whose label has to be
 *   legible at a glance;
 * - `z-20` keeps it above the bar's own read-outs it can overlap (the same layer
 *   as the tooltip, and still below the `z-[9999]` modal family);
 * - `pointer-events-none` on the CONTAINER, with `pointer-events-auto` only on
 *   the two buttons. The pill sits where the bar paints its time read-out, so an
 *   auto container swallowed presses meant for it; with none on the wrapper a
 *   press on the padding falls through to whatever is behind, while both
 *   controls stay clickable.
 */
const LABEL_BASE_CLASSES =
  "fixed left-0 bottom-0 -translate-x-1/2 z-20 px-2 py-1 rounded bg-gray-800 text-white text-xs whitespace-nowrap shadow pointer-events-none select-none";

/** The prompt's own additions on top of the shared label base. */
const PROMPT_CLASSES = "px-2.5 py-2 rounded-lg text-sm shadow-lg";

/** `hover:bg-*` / `focus-visible:outline-none` are the app's existing button language. */
const PROMPT_BUTTON_CLASSES =
  "flex items-center gap-1.5 rounded px-1 -mx-1 hover:bg-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 pointer-events-auto";

/** The keycap: a muted chip on the prompt's own dark surface. */
const PROMPT_KEY_CLASSES =
  "rounded bg-white/20 px-1.5 py-0.5 text-[11px] font-semibold leading-4";

/** The secondary control's divider + spacing, per the mockup's prompt row. */
const PROMPT_SECONDARY_CLASSES =
  "flex items-center gap-1 border-l border-white/20 pl-2 ml-0.5 pointer-events-auto";

/** One band, already reduced to rail percentages. */
interface MarkerBand {
  segment: ActiveSkipSegment;
  left: number;
  width: number;
}

/**
 * One CHAPTER band. Separate from `MarkerBand` because a chapter is not a
 * `SkipSegment`: it has no id, no scope and no user label, and pretending it has
 * one would mean inventing fields at the point of painting.
 */
interface ChapterBand {
  /** Stable React key: the container's start time is unique per chapter. */
  key: string;
  title: string;
  left: number;
  width: number;
  /** `SKIP_CATEGORY_STYLE[kind].bar` — reused, never re-invented. */
  barClass: string;
}

/** Seconds → rail percent, clamped: a stale row can outlive a shorter re-encode. */
function toRailPercent(seconds: number, duration: number): number {
  return clamp((seconds / duration) * 100, RAIL_START_PCT, RAIL_END_PCT);
}

/**
 * Absolute geometry shared by a chapter segment. `minWidth` keeps a short
 * chapter (e.g. a 21s sponsor) visible on narrow rails; the inverse-width
 * z-index paints the narrower piece above a wider neighbour when the minimum
 * width makes them overlap.
 */
function chapterSegmentInlineStyle(segment: ChapterRailSegment): CSSProperties {
  // All segment corners keep the full pill radius from `rounded-full` (3px at
  // 6px, 5px at 10px) — including the two edges facing a contiguous chapter
  // gap. The gap shape is handled by the gap-highlight backing layer instead
  // of flattening/shrinking the segment corner radius.
  return {
    left: `calc(${String(segment.leftPct)}% + ${String(segment.trimLeftPx)}px)`,
    width: `calc(${String(segment.widthPct)}% - ${String(
      segment.trimLeftPx + segment.trimRightPx,
    )}px)`,
    minWidth: `${String(CHAPTER_SEGMENT_MIN_WIDTH_PX)}px`,
    zIndex: Math.max(1, Math.round(1000 - segment.widthPct * 10)),
  };
}

/**
 * Gap highlight backing: the segments keep full pill radius, so the physical
 * gap between two rounded ends widens from 2px at the center to ~4.7px at the
 * top/bottom rows. A 2px strip alone leaves that lens showing the dark track
 * base ("black wedge"). This wider pill renders BEHIND the segments and is
 * clipped by them, so only the real gap/lens shows the white/15 highlight.
 */
const CHAPTER_GAP_HIGHLIGHT_CLASSES = `${CHAPTER_LIGHT_GAP_CLASSES} before:absolute before:top-0 before:bottom-0 before:left-1/2 before:-translate-x-1/2 before:w-2 before:rounded-full before:bg-white/15 before:content-[''] before:pointer-events-none`;

/**
 * Tail cap wrapper/backing geometry: explicit radius width — 3px at rest (6px
 * height) and 5px while hovered/dragged (10px height), matching the filled
 * cap radius. Same 150ms ease-out timing as the segment height transition so
 * width stays exactly height/2 throughout, with no CSS var/aspect-ratio.
 */
const CHAPTER_COLOR_TAIL_WIDTH_CLASSES =
  "w-[3px] group-data-[hovered=true]:w-[5px] transition-[width] duration-150 ease-out";
const CHAPTER_COLOR_TAIL_STYLE: CSSProperties = {
  height: "100%",
  right: "100%",
  display: "none",
};

/**
 * Turn resolved segments into paintable bands.
 *
 * A band with no width cannot be seen or hit, so it is dropped instead of being
 * rendered as a zero-width div that still ships a DOM node per segment. The
 * order is preserved: the store already returns segments sorted by start, and
 * overlapping bands paint in that order.
 *
 * ## Why chapter candidates are skipped here
 *
 * `segments` is the ONE list the player acts on, so it now also carries a
 * candidate per classified chapter (`source: "chapter"`). Their BANDS are drawn
 * from the `chapters` prop instead, by `buildChapterBands` below, which is the
 * only list that knows a chapter's title and which chapters must never paint at
 * all (`kind: null`). Painting them here too would draw every metadata band
 * twice — same range, same colour, two DOM nodes, and the second one silently
 * hiding a real defect in whichever layer stopped working.
 */
function buildMarkerBands(
  segments: readonly ActiveSkipSegment[],
  duration: number,
): MarkerBand[] {
  const bands: MarkerBand[] = [];
  for (const segment of segments) {
    if (segment.source === "chapter") continue;
    const left = toRailPercent(segment.start, duration);
    const width = toRailPercent(segment.end, duration) - left;
    if (width <= 0) continue;
    bands.push({ segment, left, width });
  }
  return bands;
}

/**
 * Turn classified chapters into paintable bands.
 *
 * The SAME arithmetic as `buildMarkerBands` (and deliberately the same
 * `toRailPercent`/clamp/drop-zero-width rules), because these bands are painted
 * by the same layer machinery — see the JSX: they go into the same
 * `skip-marker-layer` clipper, ordered AFTER the segment bands so metadata paints
 * on top of the user's drawing.
 *
 * Two filters, both load-bearing:
 * - `kind === null` never paints. That is the classifier's "main content or not
 *   sure" verdict, and painting `Parte A` as a skip band is the exact bug the
 *   classifier exists to prevent.
 * - `kind === "other"` cannot occur (`ChapterKind` excludes it), so the style
 *   lookup below is a total function over what actually reaches it.
 */
function buildChapterBands(
  chapters: readonly ClassifiedChapter[] | undefined,
  duration: number,
): ChapterBand[] {
  const bands: ChapterBand[] = [];
  for (const chapter of chapters ?? []) {
    if (chapter.kind === null) continue;
    const left = toRailPercent(chapter.start, duration);
    const width = toRailPercent(chapter.end, duration) - left;
    if (width <= 0) continue;
    bands.push({
      // Start time, not array index: a chapter list can be re-read mid-track,
      // and an index key would let React reuse a node for a different chapter.
      key: `chapter-${String(chapter.start)}`,
      title: chapter.title,
      left,
      width,
      barClass: SKIP_CATEGORY_STYLE[chapter.kind].bar,
    });
  }
  return bands;
}

export interface SeekRailProps {
  progressBarRef: RefObject<HTMLDivElement | null>;
  bufferFillRef: RefObject<HTMLDivElement | null>;
  progressFillRef: RefObject<HTMLDivElement | null>;
  thumbRef: RefObject<HTMLDivElement | null>;
  tooltipRef: RefObject<HTMLDivElement | null>;
  bufferPreviewRef: RefObject<HTMLDivElement | null>;
  isHovering: boolean;
  isDragging: boolean;
  duration: number;
  /** Shared playhead value for the active chapter; read at write time and on
   *  segment mount so the 4/s ticks never need a React render. Optional so
   *  presentational callers/tests without a player clock still compile. */
  playheadRef?: RefObject<number> | undefined;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerEnter: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerLeave: () => void;
  /** Only the hit area differs per variant: the "top" (PlayerBar) rail's grows
   *  DOWNWARD only — the default 9px overhang would steal clicks from the content
   *  above the bar. The rail's own look is shared; see the rail classes below. */
  variant?: "default" | "top";
  /** Coloured bands for the user's skip segments, drawn under the fill.
   *  Optional so every non-player caller (and every existing test) keeps
   *  compiling against a pure display rail. */
  segments?: readonly ActiveSkipSegment[] | undefined;
  /**
   * Chapters read out of the FILE, painted by the SAME marker layer.
   *
   * Optional for the same reason as `segments`: a caller that knows nothing
   * about chapters (and every existing test) keeps rendering exactly as before.
   * Only entries with a non-null `kind` paint; `null` is main content.
   */
  chapters?: readonly ClassifiedChapter[] | undefined;
  /** The manual-mode prompt, when one is offered at the current position. */
  activePrompt?: ActiveSkipSegment | null | undefined;
  /** Called when the user activates the prompt. Without it the rail stays a
   *  pure display — the prompt is not rendered at all. */
  onSkipPrompt?: (() => void) | undefined;
  /** Called to dismiss the prompt without skipping. */
  onDismissPrompt?: (() => void) | undefined;
  /**
   * Whether the prompt may be painted at all — the engine has produced real
   * audio for the current load. `false` hides it; `undefined` (the default for
   * every caller that does not know about playback) keeps the legacy
   * behaviour, so this stays an opt-in gate rather than a new requirement.
   *
   * WHY the bands are NOT gated with it: the markers are static geometry of the
   * track, whereas the pill is an AFFORDANCE — a button the user can press to
   * move the playhead. Advertising a pressable skip before anything can play
   * was the reported bug.
   */
  canPrompt?: boolean | undefined;
}

export function SeekRail({
  progressBarRef,
  bufferFillRef,
  progressFillRef,
  thumbRef,
  tooltipRef,
  bufferPreviewRef,
  isHovering,
  isDragging,
  duration,
  playheadRef,
  onPointerDown,
  onPointerEnter,
  onPointerMove,
  onPointerLeave,
  variant = "default",
  segments,
  chapters,
  activePrompt,
  onSkipPrompt,
  onDismissPrompt,
  canPrompt,
}: SeekRailProps) {
  const { t } = useTranslation();
  const labelHost = useSeekLabelHost();
  // The prompt is the only label that outlives a pointer move, so it owns its
  // placement (the tooltip's is written by `useSeekHover`'s hot path).
  const promptRef = useRef<HTMLDivElement>(null);
  // Pointer state for chapter thickness cleanup: a drag that leaves the rail
  // keeps its piece active; pointerup inside keeps hover; window blur /
  // pointercancel / unexpected lostpointercapture clear it.
  const lastClientXRef = useRef<number | null>(null);
  const pointerInsideRef = useRef(false);
  const pointerUpInsideRef = useRef(false);
  const pointerReleasedRef = useRef(false);

  // No known duration = nothing to seek: keep the rail in its idle look
  // (default cursor, no thumb) instead of advertising an interaction that
  // cannot resolve to a position. NaN > 0 is false.
  const seekable = duration > 0;

  // Legacy A2 thickening (no/one chapter): the WHOLE rail scales 6px → 10px
  // around its centre axis, and the 12px thumb counter-scales to stay a
  // circle. Segmented chapter rails deliberately do NOT scale the root: only
  // the hovered/dragged piece scales (data-hovered CSS), so the other pieces
  // keep their normal 6px and the thumb needs no counter-scale.
  const isLegacyRailExpanded = seekable && (isHovering || isDragging);

  // ONE rail design everywhere: a 6px rounded pill (`h-1.5 rounded-full`). The
  // rail never changes thickness: the hover affordance is the thumb plus the
  // timestamp tooltip, and a track that resized under the pointer would move
  // every band and the fill seam for one frame.
  //
  // What still differs per variant is NOT visual and NOT layout — only the
  // HIT AREA direction. A rail pinned to a bar's top edge must not steal clicks
  // from the content ABOVE it, so its pseudo-element grows only downward; the
  // in-flow rail keeps the roomier 9px pad on both sides. Neither is visible,
  // so every view draws the identical bar.
  const railClasses =
    variant === "top" ? "before:top-0 before:h-3" : "before:-inset-y-[9px]";

  // Bands need a real track length to become percentages. Without one the whole
  // layer is omitted rather than rendered empty: a 0-duration rail has no
  // positionable geometry, and an empty clipper would still be a DOM node in
  // every rail on screen.
  const bands = seekable ? buildMarkerBands(segments ?? [], duration) : [];
  // Chapter structure. With two or more usable chapters the rail is split into
  // one segment per chapter (2px gaps at boundaries); with zero/one chapter the
  // legacy single-band path keeps the rail exactly as before.
  const chapterSegments = seekable
    ? buildChapterRailSegments(chapters, duration)
    : [];
  const usesChapterSegments = chapterSegments.length >= 2;
  // Light gap highlights: only eligible boundaries (at least one uncoloured
  // side); visibility is toggled DOM-direct by the playhead/buffer write-points.
  const chapterLightGaps = usesChapterSegments
    ? buildChapterLightGaps(chapterSegments)
    : [];
  const chapterBands =
    seekable && !usesChapterSegments
      ? buildChapterBands(chapters, duration)
      : [];
  const scaleRootRail = !usesChapterSegments && isLegacyRailExpanded;
  // Full-width legacy layers (buffer/fill/preview/marker layer) stay visible
  // and keep their original geometry, but this mask cuts the exact 2px chapter
  // gaps out of them so they can never paint across a boundary — including
  // across the played and buffered portions.
  const chapterGapMask = usesChapterSegments
    ? buildChapterLayersMask(chapterSegments)
    : undefined;
  const chapterMaskStyle =
    chapterGapMask === undefined
      ? undefined
      : ({ "--chapter-gap-mask": chapterGapMask } as CSSProperties);
  const chapterMaskClass = usesChapterSegments
    ? ` ${CHAPTER_GAP_MASK_CLASSES}`
    : "";

  // The prompt is anchored on the MIDDLE of its band (not its start) so the
  // pill sits over the range it is offering, and clamped to the WINDOW so a
  // segment at either edge cannot push a half-pill off screen.
  //
  // `canPrompt !== false` is written as a negation so an ABSENT prop (every
  // caller that knows nothing about playback readiness) keeps painting: the
  // gate only ever withholds, it never becomes a requirement.
  const prompt =
    seekable &&
    canPrompt !== false &&
    onSkipPrompt !== undefined &&
    activePrompt !== null &&
    activePrompt !== undefined
      ? activePrompt
      : null;

  /**
   * The hover read-out is painted whenever the pointer is on the rail.
   *
   * It is NOT suppressed while a prompt is offered. That guard was written when
   * a prompt was a rare event, and it is wrong now: every classified chapter is
   * a skip candidate, and a chapter list TILES the track, so with a category on
   * `ask` a prompt is offered at essentially every instant. Keeping the guard
   * meant the read-out vanished for the whole track — the reported "no tooltip
   * at all". The two labels are stacked instead (see the gap below), so the pill
   * never hides the time.
   *
   * The host gate stays: a collapsed PlayerBar (`enabled: false`) must not paint
   * a portalled label over the Now Playing overlay.
   */
  const showTooltip = labelHost.enabled && isHovering && duration > 0;

  // When both labels are up, the pill moves ABOVE the read-out rather than
  // overlapping it: they share the strip over the rail, and the tooltip is the
  // thing the pointer is asking for at that moment.
  const promptGapPx =
    showTooltip && prompt !== null
      ? SEEK_PROMPT_STACKED_GAP_PX
      : SEEK_PROMPT_GAP_PX;
  const promptCentrePct =
    prompt === null
      ? RAIL_START_PCT
      : clamp(
          ((prompt.start + prompt.end) / 2 / duration) * 100,
          RAIL_START_PCT,
          RAIL_END_PCT,
        );
  // User text (`label`) outranks the category name when the segment has one:
  // what the user typed is more specific than the bucket they picked. The
  // category stays visible as a secondary span so the band's colour still has
  // a name next to it. `defaultValue` keeps a missing translation visible as
  // the generic fallback instead of an empty pill.
  const promptCategory =
    prompt === null
      ? ""
      : t(SKIP_CATEGORY_LABEL_KEYS[prompt.category], {
          defaultValue: t("skip_segments.prompt.fallback"),
        });
  // A label of only spaces is "no label" to a reader: falling back to the
  // category keeps the pill's primary text non-empty (the editor can save an
  // empty field, and `label` is optional rather than `null`).
  const customLabel = prompt?.label?.trim();
  const hasCustomLabel = customLabel !== undefined && customLabel.length > 0;
  const promptLabel = hasCustomLabel ? customLabel : promptCategory;

  // The pill is portalled for the same reason as the tooltip, so it has to be
  // re-anchored whenever the rail moves — see the hook's rationale.
  useSeekLabelPlacement({
    railRef: progressBarRef,
    labelRef: promptRef,
    paintPercent: promptCentrePct,
    gapPx: promptGapPx,
    active: labelHost.enabled && prompt !== null,
  });

  // Re-apply the active chapter after the segment nodes mount/change (chapters
  // arrive late; a render may replace the DOM nodes). Time ticks keep updating
  // this through the bars' setFillWidth write-point, without a re-render.
  useLayoutEffect(() => {
    if (!usesChapterSegments || playheadRef === undefined) return;
    syncChapterSegmentPlayed(
      progressBarRef.current,
      playheadRef.current,
      duration,
    );
  }, [usesChapterSegments, chapters, duration, playheadRef, progressBarRef]);

  // Window blur always clears the hovered/dragged chapter thickness. Window
  // pointerup marks the drag released so a later pointerleave (even during
  // the 150ms release guard) clears the thickness; lostpointercapture is
  // listened natively because it does not bubble.
  useEffect(() => {
    const onWindowBlur = () => {
      pointerInsideRef.current = false;
      pointerUpInsideRef.current = false;
      lastClientXRef.current = null;
      clearHoveredChapterSegment(progressBarRef.current);
    };
    const onWindowPointerUp = () => {
      pointerReleasedRef.current = true;
      if (!pointerInsideRef.current) {
        clearHoveredChapterSegment(progressBarRef.current);
      }
    };
    const railEl = progressBarRef.current;
    const onLostCapture = () => {
      if (
        pointerUpInsideRef.current ||
        (pointerReleasedRef.current && pointerInsideRef.current)
      ) {
        // Normal release inside the rail: keep the synced hover state.
        pointerUpInsideRef.current = false;
        return;
      }
      pointerInsideRef.current = false;
      clearHoveredChapterSegment(progressBarRef.current);
    };
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("pointerup", onWindowPointerUp);
    railEl?.addEventListener("lostpointercapture", onLostCapture);
    return () => {
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("pointerup", onWindowPointerUp);
      railEl?.removeEventListener("lostpointercapture", onLostCapture);
    };
  }, [progressBarRef]);

  // If a drag ends without a pointerup on the rail (failsafe timeout etc.)
  // while the pointer is outside, drop any sticky hover thickness.
  useEffect(() => {
    if (isDragging || pointerInsideRef.current) return;
    clearHoveredChapterSegment(progressBarRef.current);
  }, [isDragging, progressBarRef]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Highlight the pressed chapter (touch has no hover) before the drag
    // machine takes over; the seek position itself is untouched.
    pointerUpInsideRef.current = false;
    pointerReleasedRef.current = false;
    pointerInsideRef.current = true;
    lastClientXRef.current = e.clientX;
    // Snapshot the playhead's chapter BEFORE the drag machine writes the draft
    // time into playheadRef: the seek range runs from where playback currently
    // is to where the pointer drags.
    syncHoveredChapterSegment(e.currentTarget, e.clientX, duration, {
      playheadSeconds: playheadRef?.current ?? 0,
      beginDrag: true,
    });
    onPointerDown(e);
  };
  const handlePointerEnter = (e: ReactPointerEvent<HTMLDivElement>) => {
    pointerInsideRef.current = true;
    lastClientXRef.current = e.clientX;
    onPointerEnter(e);
    // Hover range runs from the playhead's chapter to the chapter under the
    // pointer (so hovering a far chapter expands the whole span).
    syncHoveredChapterSegment(e.currentTarget, e.clientX, duration, {
      playheadSeconds: playheadRef?.current ?? 0,
    });
  };
  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    lastClientXRef.current = e.clientX;
    // Read the rail rect BEFORE the hover machine writes the tooltip/preview
    // styles (read-then-write, no forced reflow between the two reads).
    syncHoveredChapterSegment(e.currentTarget, e.clientX, duration, {
      playheadSeconds: playheadRef?.current ?? 0,
    });
    onPointerMove(e);
  };
  const handlePointerLeave = () => {
    pointerInsideRef.current = false;
    lastClientXRef.current = null;
    // While dragging, leaving the rail must NOT collapse the active piece;
    // once the pointer is released, leaving clears as usual.
    if (!isDragging || pointerReleasedRef.current) {
      clearHoveredChapterSegment(progressBarRef.current);
    }
    onPointerLeave();
  };
  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width > 0 && e.clientX >= rect.left && e.clientX <= rect.right) {
      pointerUpInsideRef.current = true;
      // Release ends the drag range and re-anchors to the (new) playhead
      // chapter; a later seek commit refresh updates it again if it changed.
      syncHoveredChapterSegment(e.currentTarget, e.clientX, duration, {
        playheadSeconds: playheadRef?.current ?? 0,
        endDrag: true,
      });
    } else {
      pointerUpInsideRef.current = false;
      clearHoveredChapterSegment(e.currentTarget);
    }
  };
  const handlePointerCancel = () => {
    pointerInsideRef.current = false;
    pointerUpInsideRef.current = false;
    lastClientXRef.current = null;
    clearHoveredChapterSegment(progressBarRef.current);
  };

  return (
    <div
      ref={progressBarRef}
      role="slider"
      tabIndex={0}
      aria-label={t("now_playing.progress")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
      className={`flex-1 h-1.5 ${CHAPTER_SEGMENT_BASE_CLASSES} rounded-full group relative flex items-center origin-center transition-[scale] duration-150 ease-out ${
        scaleRootRail ? "scale-y-[1.6667]" : "scale-y-100"
      } before:absolute before:inset-x-0 before:content-[''] ${
        seekable ? "cursor-pointer" : "cursor-default"
      } ${railClasses}`}
      onPointerDown={handlePointerDown}
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
    >
      {/* Skip-segment bands. This layer sits BELOW the buffer layer and BELOW
          the fill, so the blue fill covers the part already played and the
          buffered run stays visible where it crosses a band: the bands
          advertise what is still COMING, not what was skipped.
          Same painting technique as `bufferedRange.ts` (inline % + static
          Tailwind classes) and the SAME `overflow-hidden rounded-full` clipper
          as the buffer/fill layers, so a band at either rail end is cut to the
          pill contour instead of showing square corners against the rounded
          track.
          The head (left edge) is deliberately flat and only the tail carries
          `rounded-r-full` — the SAME full radius as the rail pill — for the
          same reason as the buffer segment's "negative head" (see
          `BUFFER_SEGMENT_BG` in bufferedRange.ts): a convex cap at the seam
          where the fill meets a band would show the rail through above/below
          it. */}
      {(bands.length > 0 || chapterBands.length > 0) && (
        <div
          data-testid="skip-marker-layer"
          className={`absolute inset-0 overflow-hidden rounded-full pointer-events-none${chapterMaskClass}`}
          style={chapterMaskStyle}
        >
          {bands.map(({ segment, left, width }) => (
            <div
              key={segment.id}
              data-testid="skip-marker"
              className={`absolute top-0 bottom-0 rounded-r-full pointer-events-none ${
                SKIP_CATEGORY_STYLE[segment.category].bar
              }`}
              style={{ left: `${String(left)}%`, width: `${String(width)}%` }}
            />
          ))}
          {!usesChapterSegments &&
            chapterBands.map((band) => (
              // Zero/one-chapter legacy path: unchanged single band (or
              // nothing for main content) with no gap trim.
              <div
                key={band.key}
                data-testid="chapter-marker"
                data-chapter-start={band.key}
                title={band.title}
                className={`absolute top-0 bottom-0 rounded-r-full pointer-events-none ${band.barClass}`}
                style={{
                  left: `${String(band.left)}%`,
                  width: `${String(band.width)}%`,
                }}
              />
            ))}
        </div>
      )}
      {usesChapterSegments && chapterLightGaps.length > 0 && (
        // Gap highlight backing: sits BEHIND the full-radius chapter segments.
        // Its 2px center pill is kept in inline geometry, while the before:
        // pseudo-element paints an 8px-wide, 6px-tall rounded pill behind the
        // segment edges so the entire physical lens of the gap is covered by
        // white/15 instead of showing a dark wedge around a floating strip.
        // Segments clip the excess, so only the real gap/lens is visible.
        <div
          data-testid="chapter-gap-layer"
          className="absolute inset-0 pointer-events-none"
        >
          {chapterLightGaps.map((gap) => (
            <div
              key={gap.key}
              data-testid="chapter-gap-highlight"
              data-chapter-gap-highlight="true"
              data-chapter-gap-boundary={String(gap.boundarySeconds)}
              data-chapter-gap-left={gap.leftKey}
              data-chapter-gap-right={gap.rightKey}
              className={`absolute top-1/2 -translate-y-1/2 h-1.5 pointer-events-none ${CHAPTER_GAP_HIGHLIGHT_CLASSES}`}
              style={{
                left: `calc(${String(gap.boundaryPct)}% - ${String(
                  CHAPTER_SEGMENT_GAP_PX / 2,
                )}px)`,
                width: `${String(CHAPTER_SEGMENT_GAP_PX)}px`,
              }}
            />
          ))}
        </div>
      )}
      {usesChapterSegments && (
        // Final 2-layer design: each chapter is one clipped rail piece with
        // exact [start, end) percentage span, trimmed 1px on each internal
        // side so adjacent pieces show a 2px gap at EVERY boundary (played,
        // buffered or unplayed). The gap is reserved inside each chapter's own
        // allocation — no min-width grows a piece over it.
        //   Layer 1 (inside every segment, clipped by overflow-hidden):
        //     original base (gray-300/#2A2A2A) → original buffer
        //     (gray-400/gray-500) → original played fill (brand-primary).
        //     Scaling the container 6→10px on hover/kéo scales the WHOLE
        //     layer-1 stack, so the extra thickness is painted with the true
        //     played/buffer/unplayed state at that x.
        //   Layer 2 (classified chapters only): the configured category token
        //     (SKIP_CATEGORY_STYLE[kind].bar) at opacity 100/60/30; main
        //     content has no layer 2 and simply shows layer 1.
        // There is NO active/hover highlight overlay or brightness anymore.
        <div
          data-testid="chapter-segment-layer"
          className="absolute inset-0 z-0 pointer-events-none"
        >
          {chapterSegments.map((segment) => {
            const colorClass = chapterRailSegmentColorClass(
              segment.chapter.kind,
            );
            // Hover/drag thickens by animating REAL height (6px→10px,
            // centered on the rail axis) instead of scaleY: a vertical scale
            // stretches a 3px border-radius into a 3×5 ellipse (bevel-looking
            // edge), while real height keeps rounded-full a true circular pill
            // radius (5px at 10px) for the container clip and every child
            // layer in all states.
            const containerClasses = `group absolute top-1/2 -translate-y-1/2 h-1.5 overflow-hidden rounded-full pointer-events-none transition-[height] duration-150 ease-out ${CHAPTER_SEGMENT_BASE_CLASSES} data-[hovered=true]:h-2.5`;
            return (
              <div
                key={segment.key}
                data-testid="chapter-segment"
                data-chapter-segment="true"
                data-chapter-base="true"
                data-chapter-start={segment.key}
                data-chapter-start-seconds={String(segment.start)}
                data-chapter-end-seconds={String(segment.end)}
                data-chapter-kind={segment.chapter.kind ?? "main"}
                title={segment.chapter.title}
                className={containerClasses}
                style={chapterSegmentInlineStyle(segment)}
              >
                {/* Content coordinate span: expand by the segment's trimmed
                    edges so children percentages resolve over the chapter's
                    full [start, end] time span (linear rail axis) while the
                    overflow-hidden container clips only the 2px visual gap. */}
                <div
                  data-chapter-span="true"
                  className="absolute top-0 bottom-0 pointer-events-none"
                  style={{
                    left: `${String(-segment.trimLeftPx)}px`,
                    right: `${String(-segment.trimRightPx)}px`,
                  }}
                >
                  {colorClass === null ? (
                    // Uncoloured main content: layer 1 (original base on the
                    // container → original buffer → original played fill). All
                    // children are inside the thickened container so hover/drag
                    // 10px shows the true base/buffer/played state.
                    <>
                      <div
                        data-testid="chapter-segment-seam"
                        data-chapter-seam="true"
                        aria-hidden="true"
                        className="absolute top-0 bottom-0 bg-gray-400 dark:bg-gray-500 pointer-events-none"
                        style={{
                          left: `calc(0% - ${String(CHAPTER_PLAYED_CAP_SEAM_PX)}px)`,
                          width: `${String(CHAPTER_PLAYED_CAP_SEAM_PX)}px`,
                          display: "none",
                        }}
                      />
                      <div
                        data-testid="chapter-segment-buffer"
                        data-chapter-buffer-layer="true"
                        className="absolute inset-0 pointer-events-none"
                      />
                      <div
                        data-testid="chapter-segment-played"
                        data-chapter-played-layer="true"
                        className={`absolute left-0 top-0 h-full w-0 pointer-events-none ${CHAPTER_SEGMENT_PLAYED_CLASSES}`}
                        style={{ width: "0%" }}
                      />
                    </>
                  ) : (
                    // Classified chapter: original category `.bar` token +
                    // opacity 100/60/30 direct layers over the track base
                    // (unchanged colour mechanism). Each state tail gets a
                    // small opaque-base pill cap wrapper (width = height/2,
                    // overflow-hidden rounded-r-full) painted over the last
                    // radius of its body, with a plain next-state backing
                    // rectangle behind it: the cap hides the backing inside the
                    // semicircle and the two corner pockets show the next state
                    // (played → buffered/unloaded, buffered → unloaded). No masks.
                    <>
                      <div
                        data-testid="chapter-segment-color-unloaded"
                        data-chapter-color-layer="true"
                        data-chapter-color-state="unloaded"
                        className={`absolute top-0 h-full pointer-events-none ${CHAPTER_COLOR_OPACITY_CLASSES.unloaded} ${colorClass}`}
                        style={{ left: "0%", width: "100%" }}
                      />
                      <div
                        data-testid="chapter-segment-color-buffered"
                        data-chapter-color-layer="true"
                        data-chapter-color-state="buffered"
                        className={`absolute top-0 h-full pointer-events-none ${CHAPTER_COLOR_OPACITY_CLASSES.buffered} ${colorClass}`}
                        style={{ left: "0%", width: "0%" }}
                      />
                      <div
                        data-testid="chapter-segment-color-backing-buffered-unloaded"
                        data-chapter-color-backing="buffered-unloaded"
                        aria-hidden="true"
                        className={`absolute top-0 h-full pointer-events-none ${CHAPTER_COLOR_TAIL_WIDTH_CLASSES} ${CHAPTER_SEGMENT_BASE_CLASSES}`}
                        style={CHAPTER_COLOR_TAIL_STYLE}
                      >
                        <div
                          className={`absolute inset-0 pointer-events-none ${CHAPTER_COLOR_OPACITY_CLASSES.unloaded} ${colorClass}`}
                        />
                      </div>
                      <div
                        data-testid="chapter-segment-color-cap-buffered"
                        data-chapter-color-cap="buffered"
                        aria-hidden="true"
                        className={`absolute top-0 h-full overflow-hidden rounded-r-full pointer-events-none ${CHAPTER_COLOR_TAIL_WIDTH_CLASSES} ${CHAPTER_SEGMENT_BASE_CLASSES}`}
                        style={CHAPTER_COLOR_TAIL_STYLE}
                      >
                        <div
                          data-testid="chapter-segment-color-cap-buffered-fill"
                          className={`absolute inset-0 pointer-events-none ${CHAPTER_COLOR_OPACITY_CLASSES.buffered} ${colorClass}`}
                        />
                      </div>
                      <div
                        data-testid="chapter-segment-color-played"
                        data-chapter-color-layer="true"
                        data-chapter-color-state="played"
                        className={`absolute top-0 h-full pointer-events-none ${CHAPTER_COLOR_OPACITY_CLASSES.played} ${colorClass}`}
                        style={{ left: "0%", width: "0%" }}
                      />
                      <div
                        data-testid="chapter-segment-color-backing-played-buffered"
                        data-chapter-color-backing="played-buffered"
                        aria-hidden="true"
                        className={`absolute top-0 h-full pointer-events-none ${CHAPTER_COLOR_TAIL_WIDTH_CLASSES} ${CHAPTER_SEGMENT_BASE_CLASSES}`}
                        style={CHAPTER_COLOR_TAIL_STYLE}
                      >
                        <div
                          className={`absolute inset-0 pointer-events-none ${CHAPTER_COLOR_OPACITY_CLASSES.buffered} ${colorClass}`}
                        />
                      </div>
                      <div
                        data-testid="chapter-segment-color-backing-played-unloaded"
                        data-chapter-color-backing="played-unloaded"
                        aria-hidden="true"
                        className={`absolute top-0 h-full pointer-events-none ${CHAPTER_COLOR_TAIL_WIDTH_CLASSES} ${CHAPTER_SEGMENT_BASE_CLASSES}`}
                        style={CHAPTER_COLOR_TAIL_STYLE}
                      >
                        <div
                          className={`absolute inset-0 pointer-events-none ${CHAPTER_COLOR_OPACITY_CLASSES.unloaded} ${colorClass}`}
                        />
                      </div>
                      <div
                        data-testid="chapter-segment-color-cap-played"
                        data-chapter-color-cap="played"
                        aria-hidden="true"
                        className={`absolute top-0 h-full overflow-hidden rounded-r-full pointer-events-none ${CHAPTER_COLOR_TAIL_WIDTH_CLASSES} ${CHAPTER_SEGMENT_BASE_CLASSES}`}
                        style={CHAPTER_COLOR_TAIL_STYLE}
                      >
                        <div
                          data-testid="chapter-segment-color-cap-played-fill"
                          className={`absolute inset-0 pointer-events-none ${CHAPTER_COLOR_OPACITY_CLASSES.played} ${colorClass}`}
                        />
                      </div>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {/* Legacy full-width buffer/fill layers stay mounted for refs and drag
          write-points, but are display:none in segmented mode — layer 1 is
          painted/clipped per segment above. Hover preview stays visible but
          gap-masked; skip-marker layer is gap-masked too. */}
      <div
        ref={bufferFillRef}
        data-testid="buffer-fill"
        className={`absolute inset-0 overflow-hidden rounded-full pointer-events-none${
          usesChapterSegments ? " hidden" : ""
        }`}
      ></div>
      {isHovering && !usesChapterSegments && (
        // Legacy 0/1-chapter only: segmented rails paint the hover preview in
        // the SAME per-segment buffer layers as the real buffer (no overlay).
        // Clip wrapper for the hover preview - mirrors buffer-fill's
        // `overflow-hidden rounded-full` so the preview's flat head is rounded
        // to the rail when its negative-head pad clamps to 0 (otherwise the
        // head renders as a square corner on the rounded track). The wrapper
        // is a SIBLING of progress-fill on purpose: clipping the track itself
        // would cut the thumb's deliberate translate-x-1/2 overhang. Masked
        // with the chapter gaps so it cannot bridge a boundary either.
        <div
          className={`absolute inset-0 overflow-hidden rounded-full pointer-events-none${chapterMaskClass}`}
          style={chapterMaskStyle}
        >
          <div
            ref={bufferPreviewRef}
            data-testid="buffer-preview"
            className="absolute top-0 left-0 h-full bg-gray-400 dark:bg-gray-500 rounded-r-sm pointer-events-none"
            style={{ left: "0%", width: "0%" }}
          ></div>
        </div>
      )}
      {/* The fill sits inside an overflow-hidden rounded-full clipper: the
          clipper cuts the fill to the track's rounded contour at ANY width,
          so the fill keeps its true percent width with no min-width clamp
          (the old 6px clamp jumped the fill 0→6px the moment progress > 0,
          reading as a notch while seeking). Hidden in segmented mode (layer 1
          played lives per segment). */}
      <div
        className={`absolute inset-0 overflow-hidden rounded-full pointer-events-none${
          usesChapterSegments ? " hidden" : ""
        }`}
      >
        <div
          data-testid="chapter-legacy-seam"
          data-chapter-legacy-seam="true"
          aria-hidden="true"
          className="absolute top-0 bottom-0 bg-gray-400 dark:bg-gray-500 pointer-events-none"
          style={{
            left: `calc(0% - ${String(CHAPTER_PLAYED_CAP_SEAM_PX)}px)`,
            width: `${String(CHAPTER_PLAYED_CAP_SEAM_PX)}px`,
            display: "none",
          }}
        />
        <div
          ref={progressFillRef}
          data-testid="progress-fill"
          className="absolute left-0 h-full bg-brand-primary rounded-full transform-gpu will-change-[width]"
        ></div>
      </div>
      {/* Rail-anchored thumb (NOT inside the clipper): positioned from the
          rail's left edge via inline `left` % — at the same percent as the
          fill width this renders at the fill's end edge, identical visual
           position to the old fill-anchored right-0, but it survives 0%/100%
           where the clipper would cut the half-overhang (YT Music half-dot
           convention). Hidden by default, visible only while the user
           interacts (hover or drag) AND the track is actually seekable —
           hover over a not-yet-loaded track must not reveal it. Tailwind v4
           emits translate/scale as INDEPENDENT CSS properties, so
           -translate-* and scale-* compose without conflict and the
           transition must list translate/scale explicitly for the fade +
           scale-in to animate. */}
      <div
        ref={thumbRef}
        data-testid="seek-thumb"
        // Counter-scale the rail's 10/6 Y scale (1 / 1.6667 = 0.6) so the
        // 12px thumb stays a 12px circle while the rail thickens. Uses the
        // independent `transform` property so the show/hide `scale-*`
        // classes keep composing.
        style={{
          left: "0%",
          transform: scaleRootRail ? "scaleY(0.6)" : undefined,
        }}
        className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 bg-white rounded-full shadow ring-1 ring-black/20 shrink-0 pointer-events-none transition-[opacity,transform,translate,scale] duration-150 ease-out ${
          isDragging || (isHovering && seekable)
            ? "opacity-100 scale-100"
            : "opacity-0 scale-75"
        }`}
      ></div>
      {/* The manual-mode prompt. It shares LABEL_BASE_CLASSES with the tooltip
          (one floating-label style in the app) and adds the flex row that holds
          the skip action plus its secondary dismiss control. The row is a
          container rather than the button itself: a button cannot nest the
          dismiss button, and the two actions are genuinely separate.
          Portalled for the SAME reason as the tooltip — a pill clipped by the
          shell in a small window is the same bug, and at a band near either end
          of the rail it is the more visible one (the reported screenshot shows
          it with its left side cut off). No `onPointerDown` stopPropagation is
          needed any more: the pill is no longer a DOM descendant of the rail, so
          a press on it cannot start the rail's seek drag in the first place. */}
      {labelHost.enabled &&
        prompt !== null &&
        onSkipPrompt !== undefined &&
        createPortal(
          <div
            ref={promptRef}
            data-testid="skip-prompt"
            className={`${LABEL_BASE_CLASSES} ${PROMPT_CLASSES} flex items-center gap-1.5`}
          >
            <button
              type="button"
              // The command's own key is shown here, so the action is discoverable
              // without opening the shortcut list.
              onClick={onSkipPrompt}
              aria-label={t("skip_segments.prompt.skip")}
              className={PROMPT_BUTTON_CLASSES}
            >
              <SkipForward className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="max-w-[14rem] truncate">{promptLabel}</span>
              {hasCustomLabel && (
                // The picked category stays readable next to the user's own text —
                // it is what the band's colour means.
                <span className="text-white/60">{promptCategory}</span>
              )}
              <span className={PROMPT_KEY_CLASSES}>
                {t("skip_segments.prompt.key")}
              </span>
            </button>
            {onDismissPrompt !== undefined && (
              // Dismiss without skipping. Sits to the RIGHT of the skip action so
              // the primary affordance keeps the reading position, and records a
              // suppression so the range is not offered again this load.
              <button
                type="button"
                data-testid="skip-prompt-dismiss"
                onClick={onDismissPrompt}
                aria-label={t("skip_segments.prompt.dismiss")}
                className={`${PROMPT_SECONDARY_CLASSES} rounded hover:bg-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60`}
              >
                <X aria-hidden="true" className="w-4 h-4 shrink-0" />
              </button>
            )}
          </div>,
          labelHost.element,
        )}
      {/* Hover tooltip. Portalled out of the rail and positioned in VIEWPORT
          coordinates: it must hang ABOVE the rail, and every ancestor between
          the rail and the body clips (the App root, the shell grid,
          `#content-area`, the content row and, while Now Playing is open, the
          collapsed PlayerBar wrapper are all `overflow-hidden` — load-bearing
          for the queue drawer/sidebar/modal blur). An in-tree `absolute
          bottom-full` node is therefore cut off in a windowed app, which is the
          reported bug; a `position: fixed` node cannot be clipped by ancestor
          overflow at all. `useSeekHover` owns the text AND the position writes
          (per pointermove, DOM-direct — this component only supplies the node).

          It stays up while the skip prompt is offered. Standing it down here
          used to be harmless because prompts were rare; now that every
          classified chapter is a skip candidate and a chapter list tiles the
          whole track, a category on `ask` offers a prompt at nearly every
          instant, and the guard hid the read-out for the entire track. The pill
          is lifted above the tooltip instead (see `promptGapPx`), so neither
          label occludes the other. */}
      {showTooltip &&
        createPortal(
          <div
            ref={tooltipRef}
            data-testid="seek-tooltip"
            // `fixed` (not `absolute`) is the whole point: it escapes the
            // ancestor clippers. `z-20` sits above the bar's own chrome (the
            // PlayerBar is `z-10`, its sticky rows `z-20`) and below the
            // `z-[9999]` family every modal/overlay uses, so a dialog still
            // covers the tooltip instead of the reverse.
            className={`${LABEL_BASE_CLASSES} tabular-nums`}
          >
            0:00
          </div>,
          labelHost.element,
        )}
    </div>
  );
}
