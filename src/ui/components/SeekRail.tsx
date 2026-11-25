import { useTranslation } from "react-i18next";
import { SkipForward, X } from "lucide-react";
import type { PointerEvent as ReactPointerEvent, RefObject } from "react";
import {
  SKIP_CATEGORY_LABEL_KEYS,
  SKIP_CATEGORY_STYLE,
} from "../../utils/skipSegments/types";
import type { ActiveSkipSegment } from "../../utils/skipSegments/types";
import { clamp } from "./seekMath";

/** The rail's own extent, in percent — every band is clamped into it. */
const RAIL_START_PCT = 0;
const RAIL_END_PCT = 100;

/**
 * The rail's tooltip class string, reused VERBATIM for the skip prompt: the
 * feature must not introduce a second floating label style. Deviations, each
 * one deliberate:
 * - `text-sm` and `py-2` instead of the tooltip's `text-xs`/`py-1`: the tooltip
 *   is a transient read-out, whereas this is a button whose label has to be
 *   legible at a glance;
 * - `z-20` keeps it above the bar's own read-outs it can overlap;
 * - `pointer-events-none` on the CONTAINER, with `pointer-events-auto` only on
 *   the two buttons. The pill sits where the bar paints its time read-out, so an
 *   auto container swallowed presses meant for it; with none on the wrapper a
 *   press on the padding falls through to whatever is behind, while both
 *   controls stay clickable.
 */
const PROMPT_CLASSES =
  "absolute bottom-full mb-4 left-0 -translate-x-1/2 z-20 px-2.5 py-2 rounded-lg bg-gray-800 text-white text-sm whitespace-nowrap shadow-lg pointer-events-none";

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

/** Seconds → rail percent, clamped: a stale row can outlive a shorter re-encode. */
function toRailPercent(seconds: number, duration: number): number {
  return clamp((seconds / duration) * 100, RAIL_START_PCT, RAIL_END_PCT);
}

/**
 * Turn resolved segments into paintable bands.
 *
 * A band with no width cannot be seen or hit, so it is dropped instead of being
 * rendered as a zero-width div that still ships a DOM node per segment. The
 * order is preserved: the store already returns segments sorted by start, and
 * overlapping bands paint in that order.
 */
function buildMarkerBands(
  segments: readonly ActiveSkipSegment[],
  duration: number,
): MarkerBand[] {
  const bands: MarkerBand[] = [];
  for (const segment of segments) {
    const left = toRailPercent(segment.start, duration);
    const width = toRailPercent(segment.end, duration) - left;
    if (width <= 0) continue;
    bands.push({ segment, left, width });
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
  onPointerDown,
  onPointerEnter,
  onPointerMove,
  onPointerLeave,
  variant = "default",
  segments,
  activePrompt,
  onSkipPrompt,
  onDismissPrompt,
  canPrompt,
}: SeekRailProps) {
  const { t } = useTranslation();

  // No known duration = nothing to seek: keep the rail in its idle look
  // (default cursor, no hover grow, no thumb) instead of advertising an
  // interaction that cannot resolve to a position. NaN > 0 is false.
  const seekable = duration > 0;

  // ONE rail design everywhere: a 4px square track that thickens to 6px under
  // the pointer. The PlayerBar's bar is the reference and is now the single
  // source — the default variant (NowPlaying + the full-screen video bar) used
  // to ship its own 6px rounded pill, which is exactly why those screens did
  // not match the collapsed bar.
  //
  // What still differs per variant is NOT visual. Only two things, both
  // behavioural: the ROOT layout (pinned to the bar's top edge vs in flow
  // between the two clocks — see SeekBar) and the hit-area direction. A rail
  // pinned to the top edge must not steal clicks from the content ABOVE it, so
  // its pseudo-element grows only downward; the in-flow rail keeps the roomier
  // 9px pad on both sides. Neither is visible, so both views now draw the
  // identical bar.
  const railClasses =
    `h-1 transition-[height]${seekable ? " hover:h-1.5" : ""} ` +
    (variant === "top" ? "before:top-0 before:h-3" : "before:-inset-y-[9px]");

  // Bands need a real track length to become percentages. Without one the whole
  // layer is omitted rather than rendered empty: a 0-duration rail has no
  // positionable geometry, and an empty clipper would still be a DOM node in
  // every rail on screen.
  const bands = seekable ? buildMarkerBands(segments ?? [], duration) : [];

  // The prompt is anchored on the MIDDLE of its band (not its start) so the
  // pill sits over the range it is offering, and clamped to the rail so a
  // segment at either edge cannot push a half-pill out of view.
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

  return (
    <div
      ref={progressBarRef}
      role="slider"
      tabIndex={0}
      aria-label={t("now_playing.progress")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
      className={`flex-1 bg-gray-300 dark:bg-[#2A2A2A] group relative flex items-center before:absolute before:inset-x-0 before:content-[''] ${
        seekable ? "cursor-pointer" : "cursor-default"
      } ${railClasses}`}
      onPointerDown={onPointerDown}
      onPointerEnter={onPointerEnter}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
    >
      <div
        ref={bufferFillRef}
        data-testid="buffer-fill"
        className="absolute inset-0 overflow-hidden pointer-events-none"
      ></div>
      {/* Skip-segment bands. This layer sits directly ABOVE the buffer layer and
          BELOW the fill, so the blue fill covers the part already played: the
          bands advertise what is still COMING, not what was skipped. Same
          painting technique as `bufferedRange.ts` (inline % + static Tailwind
          classes) and the same overflow-hidden clipper, so a band at 100% is cut
          to the rail contour instead of spilling past its end.
          The head (left edge) is deliberately flat and only the tail carries
          `rounded-r-sm` — identical reasoning to the buffer segment's
          "negative head" (see `BUFFER_SEGMENT_BG` in bufferedRange.ts): a convex
          cap at the seam where the fill meets a band would show the rail through
          above/below it. */}
      {bands.length > 0 && (
        <div
          data-testid="skip-marker-layer"
          className="absolute inset-0 overflow-hidden pointer-events-none"
        >
          {bands.map(({ segment, left, width }) => (
            <div
              key={segment.id}
              data-testid="skip-marker"
              className={`absolute top-0 bottom-0 rounded-r-sm pointer-events-none ${
                SKIP_CATEGORY_STYLE[segment.category].bar
              }`}
              style={{ left: `${String(left)}%`, width: `${String(width)}%` }}
            />
          ))}
        </div>
      )}
      {isHovering && (
        // Clip wrapper for the hover preview — mirrors buffer-fill's
        // overflow-hidden clipper so the preview's flat head follows the rail
        // contour when its negative-head pad clamps to 0. The wrapper is a
        // SIBLING of progress-fill on purpose: clipping the track itself would
        // cut the thumb's deliberate translate-x-1/2 overhang.
        <div className="absolute inset-0 overflow-hidden pointer-events-none">
          <div
            ref={bufferPreviewRef}
            data-testid="buffer-preview"
            className="absolute top-0 left-0 h-full bg-gray-400 dark:bg-gray-500 rounded-r-sm pointer-events-none"
            style={{ left: "0%", width: "0%" }}
          ></div>
        </div>
      )}
      {/* The fill sits inside an overflow-hidden clipper: the clipper cuts the
          fill to the rail's contour at ANY width, so the fill keeps its true
          percent width with no min-width clamp (the old 6px clamp jumped the
          fill 0→6px the moment progress > 0, reading as a notch while seeking).
          https://iifx.dev/en/articles/460222310 (rounded CSS progress bar —
          track overflow-hidden clips the fill to the rounded contour)
          https://stackoverflow.com/questions/77801099 (rounded corner
          overlap — radius scaling breaks on narrow children, fix via
          clipping the parent). */}
      <div className="absolute inset-0 overflow-hidden pointer-events-none">
        <div
          ref={progressFillRef}
          data-testid="progress-fill"
          className="absolute left-0 h-full bg-brand-primary transform-gpu will-change-[width]"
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
        style={{ left: "0%" }}
        className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 bg-white rounded-full shadow shrink-0 pointer-events-none transition-[opacity,transform,translate,scale] duration-150 ${
          isDragging || (isHovering && seekable)
            ? "opacity-100 scale-100"
            : "opacity-0 scale-75"
        }`}
      ></div>
      {prompt !== null && onSkipPrompt !== undefined && (
        // The manual-mode prompt. The pill reuses the tooltip's class string
        // verbatim (one floating-label style in the app) with two additions:
        // `pointer-events-auto` because this one is clickable, and the flex row
        // that holds the skip action plus its secondary dismiss control. The row
        // is a container rather than the button itself: a button cannot nest the
        // dismiss button, and the two actions are genuinely separate.
        <div
          data-testid="skip-prompt"
          style={{ left: `${String(promptCentrePct)}%` }}
          className={`${PROMPT_CLASSES} flex items-center gap-1.5`}
          // The pill floats ABOVE the rail but is a DOM descendant of it, so a
          // press would also start the rail's seek drag and jump the playhead to
          // the pointer before the click lands. Stop the press here: the rail's
          // gesture belongs to the track, not to a control drawn over it.
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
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
        </div>
      )}
      {/* Hover tooltip. Hidden while the skip prompt is offered: both anchor to
          `bottom-full` above the rail, so showing them together stacked the
          time read-out behind - and partly occluded by - the pill. The pill
          already carries the position's meaning, and the clocks are visible. */}
      {isHovering && duration > 0 && prompt === null && (
        <div
          ref={tooltipRef}
          data-testid="seek-tooltip"
          className="absolute bottom-full mb-2 left-0 -translate-x-1/2 z-10 px-2 py-1 rounded bg-gray-800 text-white text-xs whitespace-nowrap tabular-nums shadow pointer-events-none select-none"
        >
          0:00
        </div>
      )}
    </div>
  );
}
