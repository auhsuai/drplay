import { useCallback, useEffect, useRef } from "react";
import type { BufferedRangePayload } from "../lib/pipWindow";
import type { PipPlayhead } from "./PipWindow/pipPlayhead";
import { formatTime } from "../utils/formatTime";
import { updateBufferBar } from "../utils/bufferedRange";
import { SeekClock } from "./components/SeekClock";
import { SeekRail } from "./components/SeekRail";
import {
  clampThumbCenterPx,
  syncChapterSegmentBuffer,
  syncChapterSegmentPlayed,
} from "./components/chapterRailSegments";
import { clamp } from "./components/seekMath";
import { seekTimeLabelMinWidth } from "./components/seekTimeLabel";
import { usePipSeekDrag } from "./components/usePipSeekDrag";
import { useSeekHover } from "./components/useSeekHover";
import type { ActiveSkipSegment } from "../utils/skipSegments/types";
import type { ClassifiedChapter } from "../utils/chapters/types";

/** Half the seek thumb's width. Mirrored from SeekBar (the shared rail's
 *  w-3 thumb is centered on its `left`), so the PiP thumb clamps identically
 *  and the two bars stay visually indistinguishable. Duplicating the constant
 *  is intentional: SeekBar does not export it, and the value belongs to the
 *  rail design, not to either bar's state machine. */
const THUMB_HALF_PX = 6;

/**
 * Adapt the IPC-friendly `{start,end}[]` payload to the structural
 * `TimeRanges` shape `updateBufferBar` consumes.
 *
 * The PiP window never has a media element, so there is no real `TimeRanges`
 * to pass: this thin view is the ONLY adapter, keeping `bufferedRange.ts` (the
 * single source of segment geometry) engine-agnostic. Out-of-range indexes
 * return 0 â€” same defensive shape as the engine's own wrapper â€” so a stale
 * index can never paint a NaN segment.
 */
export function toTimeRanges(
  ranges: readonly BufferedRangePayload[],
): TimeRanges {
  return {
    length: ranges.length,
    start: (index: number): number => ranges[index]?.start ?? 0,
    end: (index: number): number => ranges[index]?.end ?? 0,
  };
}

export interface PipSeekBarProps {
  /**
   * The playhead CHANNEL, not a value (see `PipPlayhead`).
   *
   * A `currentTime` prop re-rendered this bar four times a second; the bar's
   * fill, thumb, buffer and `aria-*` are all DOM writes anyway, so this
   * subscribes and writes them directly — exactly what the main window's
   * `SeekBar` does with the engine's `timeupdate`.
   */
  playhead: PipPlayhead;
  duration: number;
  buffered: BufferedRangePayload[];
  /** ended / errored / unknown duration: the rail reads as non-seekable. */
  disabled: boolean;
  onSeek: (time: number) => void;
  /** Compact rows hide the clocks: the hover tooltip is the timestamp
   *  read-out, exactly like the PlayerBar's "top" rail. */
  showClocks?: boolean;
  className?: string;
  /**
   * Skip segments and the manual-mode prompt, as PUBLISHED DATA.
   *
   * They are props â€” not store reads â€” because this component also renders in
   * the PiP document, which is a separate webview: it never mounts `usePlayer`,
   * so its skip store is permanently empty. The window that DOES own the store
   * (main) publishes them in `pip-state`, and the PiP view passes them down.
   * Optional so a caller that only wants a plain seek rail still compiles.
   */
  segments?: readonly ActiveSkipSegment[] | undefined;
  /**
   * Chapters of the playing file, as PUBLISHED DATA (same rationale as
   * `segments`: the PiP document mounts no store). They paint bands on the same
   * rail layer and name the position in the hover tooltip.
   */
  chapters?: readonly ClassifiedChapter[] | undefined;
  activePrompt?: ActiveSkipSegment | null | undefined;
  onSkipPrompt?: (() => void) | undefined;
  /** Dismiss the prompt without skipping (PiP sends `dismissSkip`). */
  onDismissPrompt?: (() => void) | undefined;
  /**
   * Whether the prompt may be painted â€” the engine has produced real audio for
   * the current load, published by main as `canSkip`.
   *
   * A prop for the same reason as everything else on this rail: this document
   * is a separate webview with no player store, so it cannot read
   * `hasRealPlayback` itself. `undefined` keeps the legacy "paint it" behaviour
   * for callers that publish nothing.
   */
  canPrompt?: boolean | undefined;
}

/**
 * Seek bar for the PiP window.
 *
 * Presentational by contract: it owns no playback state and imports no engine.
 * Everything it draws comes from the `pip-state` payload, and the only way out
 * is `onSeek` â€” the window's `sendAction("seek", â€¦)`. The rail, hover
 * behaviour and buffer geometry are the SHARED components
 * (`SeekRail` / `useSeekHover` / `bufferedRange`), not a copy: the full-screen,
 * PlayerBar and PiP bars must remain one design with one source of truth.
 */
export function PipSeekBar({
  playhead,
  duration,
  buffered,
  disabled,
  onSeek,
  showClocks = true,
  className = "",
  segments,
  chapters,
  activePrompt,
  onSkipPrompt,
  onDismissPrompt,
  canPrompt,
}: PipSeekBarProps) {
  // High-frequency DOM handles: every sync/drag tick writes through these
  // instead of React state, so the 4/s publisher never re-renders the view.
  const progressBarRef = useRef<HTMLDivElement>(null);
  const bufferFillRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const bufferPreviewRef = useRef<HTMLDivElement>(null);
  const currentTimeTextRef = useRef<HTMLSpanElement>(null);
  // The playhead the blue fill is CURRENTLY showing (not the raw payload
  // value). Written at the same single point as the fill width so the hover
  // preview always starts exactly where the fill ends.
  const playheadRef = useRef(0);
  // Hover preview target in seconds (null = none) for the unified segmented
  // buffer layers; kept in a ref so publishes keep the preview instead of
  // flickering back to the real buffer.
  const hoverPreviewSecondsRef = useRef<number | null>(null);
  // Shared with usePipSeekDrag (closure-safe guard) and this file's prop-sync
  // effect: while a drag is live, incoming pip-state must not move the fill â€”
  // the seek round-trip means the payload can still carry the OLD position.
  const isDraggingRef = useRef(false);
  // Latest duration for the drag math: the window listeners outlive the render
  // closure, so a mid-drag duration change must re-scale the drag.
  const durationRef = useRef(0);
  // Latest published buffered ranges for the fill/segment writers: the drag
  // callbacks captured at pointerdown must still use fresh buffer data.
  const bufferedRef = useRef<BufferedRangePayload[]>(buffered);

  const setFillWidth = (percent: number): void => {
    if (!progressFillRef.current) return;
    // Clamp at the single write-point: the payload can overshoot the duration
    // (a VBR durationchange shrinks under a running clock), so
    // width/thumb/aria-valuenow must never leave 0..100.
    const p = clamp(percent, 0, 100);
    // Read the rail width BEFORE any style write: write-then-read would force
    // a synchronous reflow. One read per call.
    const railWidth = progressBarRef.current?.clientWidth ?? 0;
    progressFillRef.current.style.width = `${String(p)}%`;
    if (thumbRef.current) {
      const center = clampThumbCenterPx(p, railWidth, THUMB_HALF_PX);
      if (center !== null) {
        thumbRef.current.style.left = `${String(center)}px`;
      } else {
        // No layout yet (jsdom): keep the plain % so the thumb still tracks.
        thumbRef.current.style.left = `${String(p)}%`;
      }
    }
    progressBarRef.current?.setAttribute(
      "aria-valuenow",
      String(Math.round(p)),
    );
    progressBarRef.current?.setAttribute(
      "aria-valuetext",
      formatTime(playheadRef.current),
    );
    // Same write-point as the fill/thumb: keep each segment's layer-1 played
    // and buffer pieces in sync on PiP publishes and drag previews, no re-render.
    syncChapterSegmentPlayed(
      progressBarRef.current,
      playheadRef.current,
      durationRef.current,
    );
    syncChapterSegmentBuffer(
      progressBarRef.current,
      {
        duration: durationRef.current,
        currentTime: playheadRef.current,
        buffered: toTimeRanges(bufferedRef.current),
      },
      playheadRef.current,
      hoverPreviewSecondsRef.current,
    );
  };

  // Single write-point for the drag draft: playhead â†’ fill â†’ clock, the same
  // order SeekBar documents, so aria-valuetext (read from playheadRef inside
  // setFillWidth) always matches the width being written.
  const applyDraftTime = (time: number): void => {
    playheadRef.current = time;
    setFillWidth(
      clamp(
        durationRef.current > 0 ? (time / durationRef.current) * 100 : 0,
        0,
        100,
      ),
    );
    if (currentTimeTextRef.current) {
      currentTimeTextRef.current.textContent = formatTime(time);
    }
  };

  const {
    isHovering,
    handlePointerEnter,
    handlePointerMove,
    handlePointerLeave,
  } = useSeekHover({
    progressBarRef,
    tooltipRef,
    bufferPreviewRef,
    playheadRef,
    duration,
    chapters,
    onHoverBufferChange: useCallback((hoverSeconds: number | null): void => {
      hoverPreviewSecondsRef.current = hoverSeconds;
      syncChapterSegmentBuffer(
        progressBarRef.current,
        {
          duration: durationRef.current,
          currentTime: playheadRef.current,
          buffered: toTimeRanges(bufferedRef.current),
        },
        playheadRef.current,
        hoverSeconds,
      );
    }, []),
  });

  const { isDragging, handlePointerDown } = usePipSeekDrag({
    progressBarRef,
    playheadRef,
    durationRef,
    isDraggingRef,
    duration,
    disabled,
    onDraftTime: applyDraftTime,
    onCommit: onSeek,
  });

  // Sync the whole bar from the published playhead. This is a SUBSCRIPTION,
  // not a prop-driven effect, because the playhead is the ONE value that moves
  // on every `pip-state` publish (~4/s): re-rendering this bar — and with it
  // the rail's chapter bands — four times a second for one number was the
  // churn this removes. Every write below is a DOM write, the same single
  // write-point SeekBar uses for the engine's `timeupdate`.
  //
  // `buffered` and `duration` stay dependencies: the publisher flattens
  // TimeRanges per tick, and a publish that carries the same array must not
  // force a rewrite while a new one has to repaint even if the position held
  // still.
  useEffect(() => {
    durationRef.current = duration;
    bufferedRef.current = buffered;

    const paint = (publishedTime: number): void => {
      // A drag in flight owns the fill: the seek has not round-tripped yet, so
      // the payload can still carry the pre-drag position and would fight the
      // user's finger. Do NOT return before subscribing - a buffered/duration
      // change during a drag must keep the playhead subscription alive.
      if (isDraggingRef.current) return;
      const time = Number.isFinite(publishedTime) ? publishedTime : 0;
      if (currentTimeTextRef.current) {
        currentTimeTextRef.current.textContent = formatTime(time);
      }
      playheadRef.current = time;
      // The fill/aria write goes through the shared writer so the thumb clamp
      // and the a11y attributes can never drift from the visual bar.
      const paintDuration = durationRef.current;
      setFillWidth(
        clamp(paintDuration > 0 ? (time / paintDuration) * 100 : 0, 0, 100),
      );
      const source = {
        duration: paintDuration,
        currentTime: time,
        buffered: toTimeRanges(bufferedRef.current),
      };
      updateBufferBar(bufferFillRef.current, source, playheadRef.current);
      syncChapterSegmentBuffer(
        progressBarRef.current,
        source,
        playheadRef.current,
        hoverPreviewSecondsRef.current,
      );
    };

    const unsubscribe = playhead.subscribe(paint);
    // Replay the CURRENT position once per (re)subscribe, so this effect also
    // repaints when only `buffered`/`duration` changed — the same one-shot
    // resync SeekBar does when its engine subscription is re-created, which is
    // what keeps a bar correct when it mounts between two publishes.
    paint(playhead.read());
    return unsubscribe;
    // setFillWidth is a stable-per-render closure over refs/props, so it is
    // deliberately not a dependency (it would re-run this effect on every
    // render for no behavioural gain).
  }, [playhead, duration, buffered, chapters]);

  // After the drag release guard ends, repaint the current draft position with
  // the latest buffered/duration props so a publish that landed during the
  // guard is not left stale. Uses playheadRef (draft), never the stale channel.
  useEffect(() => {
    if (isDragging) return;
    const time = playheadRef.current;
    const paintDuration = durationRef.current;
    if (paintDuration <= 0) return;
    setFillWidth(clamp((time / paintDuration) * 100, 0, 100));
    const source = {
      duration: paintDuration,
      currentTime: time,
      buffered: toTimeRanges(bufferedRef.current),
    };
    updateBufferBar(bufferFillRef.current, source, time);
    syncChapterSegmentBuffer(
      progressBarRef.current,
      source,
      time,
      hoverPreviewSecondsRef.current,
    );
    // setFillWidth is a per-render closure reading refs; only drag end should
    // trigger this resync.
  }, [isDragging]);

  // SeekRail gates every interactive affordance on `duration > 0` (cursor,
  // hover grow, thumb, tooltip). A finished/failed track still HAS a duration,
  // so the rail must be told "not seekable" â€” 0 â€” while the duration CLOCK and
  // the fill keep using the real value. This is why the rail gets a separate
  // prop instead of the component lying to itself everywhere.
  const railDuration = disabled ? 0 : duration;

  // Both clocks reserve the width of the longest string this bar can print, so
  // a ticking digit ("9:59" -> "10:00") cannot move the rail beside it (see
  // seekTimeLabel). The layout, the classes and the wrapper stay exactly as
  // they are — only the reserved width and the label identity are added.
  const totalText = duration > 0 ? formatTime(duration) : "--:--";
  const labelMinWidth = seekTimeLabelMinWidth(totalText);

  return (
    <div className={`w-full flex items-center gap-2 ${className}`.trim()}>
      {showClocks && (
        <SeekClock timeTextRef={currentTimeTextRef} minWidth={labelMinWidth} />
      )}
      <SeekRail
        progressBarRef={progressBarRef}
        bufferFillRef={bufferFillRef}
        progressFillRef={progressFillRef}
        thumbRef={thumbRef}
        tooltipRef={tooltipRef}
        bufferPreviewRef={bufferPreviewRef}
        isHovering={isHovering}
        isDragging={isDragging}
        duration={railDuration}
        playheadRef={playheadRef}
        onPointerDown={handlePointerDown}
        onPointerEnter={handlePointerEnter}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        variant="default"
        segments={segments}
        chapters={chapters}
        activePrompt={activePrompt}
        onSkipPrompt={onSkipPrompt}
        onDismissPrompt={onDismissPrompt}
        canPrompt={canPrompt}
      />
      {showClocks && (
        <span
          data-testid="seek-total"
          style={{ minWidth: labelMinWidth }}
          className="text-xs text-gray-500 min-w-[52px] tabular-nums"
        >
          {totalText}
        </span>
      )}
    </div>
  );
}
