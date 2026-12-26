import { useCallback, useEffect, useRef, useState } from "react";
import { formatTime } from "../../utils/formatTime";
import { updateBufferBar, clearBufferBar } from "../../utils/bufferedRange";
import type { AudioController } from "../../lib/AudioController";
import { isForeignTrackEvent } from "../../lib/audioNativeEvents";
import {
  applyEngineDuration,
  createDisplayDuration,
  syncDisplayDuration,
  type DisplayDurationState,
} from "../../lib/displayDuration";
import type { Track } from "../../types";
import { SeekClock } from "./SeekClock";
import { SeekRail } from "./SeekRail";
import {
  clampThumbCenterPx,
  clearChapterSegmentBuffer,
  syncChapterSegmentBuffer,
  syncChapterSegmentPlayed,
} from "./chapterRailSegments";
import { clamp } from "./seekMath";
import {
  SEEK_TIME_LABEL_CLASSES,
  seekTimeLabelMinWidth,
} from "./seekTimeLabel";
import { useSeekDrag } from "./useSeekDrag";
import { useSeekHover } from "./useSeekHover";
import {
  dismissPrompt,
  skipPromptNow,
} from "../../hooks/player/usePlayerSkipSegments";
import { useSkipSegmentsStore } from "../../store/skipSegmentsStore";

/** Half the seek thumb's width. The thumb is w-3 (12px) in SeekRail and is
 *  centered on its `left` position (-translate-x-1/2), so the whole thumb
 *  stays inside a rail of width W only while its center sits in
 *  [THUMB_HALF_PX, W - THUMB_HALF_PX] — the same half-thumb padding Android
 *  SeekBar uses, applied to the thumb position instead of the track so the
 *  rail itself can stay edge-to-edge. */
const THUMB_HALF_PX = 6;

export interface SeekBarProps {
  currentTrack: Track | null;
  audio: AudioController;
  /** Gate the 4/s timeupdate subscription (NowPlaying passes isOpen). The
   *  progress/durationchange subscriptions stay live while inactive so the
   *  buffer bar and duration pre-populate before the view opens. */
  active?: boolean;
  /** Only two things follow from the variant, and NEITHER is the read-out:
   *  - PLACEMENT: "top" pins the row to the caller's top edge (the bar is the
   *    positioned ancestor) and aligns its children to that edge, so the rail's
   *    top edge IS the bar's top edge with a 0px gap. The default stays in flow
   *    and centred. Only VideoPlayerBar (a one-row flex bar) still uses "top";
   *    the collapsed PlayerBar reserves the row in flow instead (its bar grows
   *    to pay for the line) and uses the default.
   *  - the rail's HIT AREA direction (see SeekRail): "top" grows downward only,
   *    so a rail on a bar's top edge cannot steal a click from the content
   *    above it.
   *  The labels and the rail itself are identical everywhere. */
  variant?: "default" | "top";
  /** Paint the two time labels? Default `true` — the labels are this component's
   *  read-out. A caller that already shows the time (the video bar's
   *  `VideoTimeDisplay`, the PiP bar's compact rows) passes `false` instead of
   *  duplicating the numbers.
   *
   *  `false` HIDES the spans; it never unmounts them. `currentTimeTextRef` is
   *  written DOM-direct on the timeupdate/drag paths, so a missing node would
   *  silently drop every tick (and the rail's drag read-out with it). */
  showClocks?: boolean;
  /** Extra classes for BOTH time labels (elapsed + total). Opt-in paint for a
   *  caller whose surface needs a different read-out than the shared one — the
   *  collapsed PlayerBar passes `leading-none dark:text-white` (compact row,
   *  white digits in the dark theme while the light theme keeps the gray on
   *  its white bar). `undefined` leaves the labels exactly as they are for
   *  NowPlaying / video / PiP. */
  clockClassName?: string;
}

export function SeekBar({
  currentTrack,
  audio,
  active = true,
  variant = "default",
  showClocks = true,
  clockClassName,
}: SeekBarProps) {
  // Refs for high-performance DOM updates (owned locally: seek drag / restore
  // session touch the DOM per event, never through React state).
  const progressFillRef = useRef<HTMLDivElement>(null);
  const bufferFillRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const currentTimeTextRef = useRef<HTMLSpanElement>(null);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const bufferPreviewRef = useRef<HTMLDivElement>(null);
  // Skip segments are READ-ONLY here: the rail paints what the enforcer hook
  // resolved, and the two actions below are the only writes this component can
  // cause (through the store, never directly). Per-field selectors keep a tick
  // that changed nothing (the common case, ~5/s) from re-rendering the bar:
  // zustand compares the selected slice by reference, and the store reuses the
  // same array/object when nothing changed.
  const segments = useSkipSegmentsStore((state) => state.segments);
  // Chapters paint on the SAME rail layer as the user's segments (metadata
  // outranks the drawing, see SeekRail) and feed the hover tooltip's title.
  // `null`-kind entries are included on purpose: the tooltip names every
  // chapter, and the rail filters out the unclassified ones itself.
  const chapters = useSkipSegmentsStore((state) => state.chapters);
  const activePrompt = useSkipSegmentsStore((state) => state.activePrompt);
  // The pill is an affordance, not information: it must not be painted before
  // the engine has produced real audio for this load (the reported bug was a
  // clickable skip over a track that had not started).
  const hasRealPlayback = useSkipSegmentsStore(
    (state) => state.hasRealPlayback,
  );
  // Mirror of the playhead the blue fill is CURRENTLY showing. It is written
  // wherever the fill width is written (throttled timeupdate, drag, restore),
  // so the hover preview always starts exactly where the fill ends — the raw
  // media clock (audio.getCurrentTime()) can be ~200ms ahead of the throttled
  // timeupdate while playing, which would open a gap/overlap at the preview head.
  const playheadRef = useRef(0);
  // Current hover-preview target in seconds (null = no preview). Kept in a
  // ref so every setFillWidth/progress write keeps the unified per-segment
  // preview extension instead of flickering back to the real buffer on ticks.
  const hoverPreviewSecondsRef = useRef<number | null>(null);
  // Shared with useSeekDrag: the timeupdate effect below reads it as the
  // closure-safe drag guard; the hook writes it on pointerdown/commit.
  const isDraggingRef = useRef(false);
  // Mirror of `duration` for the drag math: the window pointer listeners
  // created on pointerdown outlive the render closure, so they must read the
  // LATEST duration (a mid-drag durationchange must re-scale the drag) — never
  // the value captured at pointerdown.
  const durationRef = useRef(0);
  // Shared display-duration policy state (anchor + stability window). Kept in
  // a ref so the 4/s timeupdate hot path never allocates React state for
  // pending candidates.
  const durationPolicyRef = useRef<DisplayDurationState>(
    createDisplayDuration(null, 0),
  );

  // Single write-point for the fill width and the thumb position so every
  // path (timeupdate / drag / restore) stays in sync — DOM-direct like
  // playheadRef (no React re-render on the hot path). aria-valuenow is
  // mirrored on the SAME write-point (WAI-ARIA requires it updated with JS;
  // the fill width is the progress value), so the a11y attribute and the
  // visual fill can never drift apart. The width is ALWAYS the true percent:
  // the rail's overflow-hidden rounded-full clipper (SeekRail) rounds the
  // fill to the track contour at any width, so a hair-thin fill renders as
  // a rounded sliver instead of a needle and there is no 0→6px min-width
  // notch (https://iifx.dev/en/articles/460222310,
  // https://stackoverflow.com/questions/77801099). The thumb is positioned
  // by `left` on the rail (same write-point) so it stays outside the
  // clipper — never cut at 0%/100%.
  const setFillWidth = (percent: number): void => {
    if (!progressFillRef.current) return;
    // Clamp at the single write-point: the throttled timeupdate can carry a
    // currentTime past the duration (TimeInterpolator keeps counting through
    // the bridge push-gap; a VBR durationchange can also shrink under it), so
    // width/thumb/aria-valuenow must never leave the 0..100 range.
    const p = clamp(percent, 0, 100);
    // Read the rail width BEFORE any style write: a write followed by a read
    // would force a synchronous reflow (layout thrash). One read per call.
    const railWidth = progressBarRef.current?.clientWidth ?? 0;
    progressFillRef.current.style.width = `${String(p)}%`;
    if (thumbRef.current) {
      const center = clampThumbCenterPx(p, railWidth, THUMB_HALF_PX);
      if (center !== null) {
        thumbRef.current.style.left = `${String(center)}px`;
      } else {
        // Width 0 = no layout yet (jsdom) - keep the plain % so the thumb
        // still tracks the fill until a real width is measurable.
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
    // Per-segment layer 1 (played clipped inside each chapter; buffer clipped
    // per chapter via legacy updateBufferBar policy). No-op on legacy rails.
    syncChapterSegmentPlayed(
      progressBarRef.current,
      playheadRef.current,
      durationRef.current,
    );
    syncChapterSegmentBuffer(
      progressBarRef.current,
      audio.getBuffered(),
      playheadRef.current,
      hoverPreviewSecondsRef.current,
    );
  };

  // Duration is owned here: it feeds the right-side clock AND the drag math,
  // and is written ~4/s by timeupdate — keeping it local stops those updates
  // from re-rendering the whole PlayerBar tree (render-critical isolation).
  const [duration, setDuration] = useState(0);

  const applyEngineDurationToDisplay = useCallback(
    (
      trackId: string | null,
      anchorDuration: number,
      engineDuration: number,
    ): number => {
      const synced = syncDisplayDuration(
        durationPolicyRef.current,
        trackId,
        anchorDuration,
      );
      const next = applyEngineDuration(synced, engineDuration, Date.now());
      durationPolicyRef.current = next;
      if (next.value !== durationRef.current) {
        durationRef.current = next.value;
        setDuration(next.value);
      }
      return next.value;
    },
    [],
  );

  // Reset transient track state when the track changes. Done during render
  // (React "adjusting state during render" pattern) so no setState happens
  // synchronously inside an effect (react-hooks/set-state-in-effect).
  const prevTrackIdRef = useRef<string | undefined>(undefined);
  if (currentTrack?.id !== prevTrackIdRef.current) {
    prevTrackIdRef.current = currentTrack?.id;
    // Always reset: a switch A -> B without restoreDuration must not keep
    // showing A's duration while B loads. durationRef is synced by the
    // track-sync effect below (refs are not written during render).
    setDuration(currentTrack?.restoreDuration ?? 0);
  }

  // Subscribe to the realtime progress event. The hot path (timeupdate ~4/s)
  // writes the DOM directly and only bumps the duration state — no React
  // re-render of the tree on every tick. Gated on `active`: a closed
  // NowPlaying view must not pay for the 4/s handler, but the buffer
  // fallback below lives in this handler, so the `progress` subscription
  // below stays live to keep the buffer bar populated while inactive.
  useEffect(() => {
    if (!active) return;
    const trackId = currentTrack?.id ?? null;
    const anchorDuration = currentTrack?.restoreDuration ?? 0;
    durationPolicyRef.current = syncDisplayDuration(
      durationPolicyRef.current,
      trackId,
      anchorDuration,
    );

    // One-shot resync when this effect (re)subscribes: on mount and when the
    // NowPlaying view opens (active false->true). The inactive instance
    // ignores every timeupdate by design, so opening the view while PAUSED
    // would show 0:00 / 0% forever — no further event arrives to repaint.
    // Only read the engine when it is really on THIS track; duration 0 means
    // no track/metadata yet, so leave the restore path (below) untouched.
    const engineDuration = audio.getDuration();
    const engineOnTrack =
      trackId !== null && audio.getCurrentTrackId() === trackId;
    if (
      engineOnTrack &&
      Number.isFinite(engineDuration) &&
      engineDuration > 0
    ) {
      const displayedDuration = applyEngineDurationToDisplay(
        trackId,
        anchorDuration,
        engineDuration,
      );
      if (displayedDuration > 0 && !isDraggingRef.current) {
        const engineTime = audio.getCurrentTime();
        if (currentTimeTextRef.current)
          currentTimeTextRef.current.textContent = formatTime(engineTime);
        playheadRef.current = engineTime;
        setFillWidth(clamp((engineTime / displayedDuration) * 100, 0, 100));
      }
    }

    const unsubTime = audio.on("timeupdate", (payload) => {
      if (isForeignTrackEvent(payload, trackId)) return;
      const { currentTime } = payload;
      // Unknown duration (0) must not erase the restoreDuration fallback
      // seeded into durationRef on the track change / mount render.
      const nextDuration = applyEngineDurationToDisplay(
        trackId,
        anchorDuration,
        payload.duration,
      );
      if (isDraggingRef.current) return;
      if (currentTimeTextRef.current)
        currentTimeTextRef.current.textContent = formatTime(currentTime);
      if (progressFillRef.current && nextDuration > 0) {
        playheadRef.current = currentTime;
        setFillWidth((currentTime / nextDuration) * 100);
      }
      // Buffer bar fallback: the last native `progress` event can fire with
      // buffered still empty before a small/fast file finishes loading (no
      // further progress event ever fires). timeupdate (~4/s) re-reads the
      // real buffered state so the bar cannot stay empty once it's full.
      // DOM-only — no React re-render. Segments span their full ranges; the
      // fill (drawn above the buffer layer) covers the pre-playhead part, so
      // the raw media clock (~200ms ahead while playing) cannot open a gap
      // between fill end and segment head. The UI playhead is passed for the
      // stale-range drop filters — the raw clock could judge a range just
      // ahead of the fill as "stale cache" and drop it.
      updateBufferBar(
        bufferFillRef.current,
        audio.getBuffered(),
        playheadRef.current,
      );
    });

    return () => {
      unsubTime();
    };
    // setFillWidth is a per-render write-point closure over refs; depending on
    // it would resubscribe the engine listener on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    audio,
    active,
    applyEngineDurationToDisplay,
    currentTrack?.id,
    currentTrack?.restoreDuration,
  ]);

  // Buffer bar: the native `progress` event fires whenever audio.buffered
  // grows (paused or playing) — the industry-standard source (MDN). NOT
  // gated on `active`: the buffer must pre-populate while the NowPlaying view
  // is still closed.
  useEffect(() => {
    const unsubProgress = audio.on("progress", () => {
      const buffered = audio.getBuffered();
      updateBufferBar(bufferFillRef.current, buffered, playheadRef.current);
      syncChapterSegmentBuffer(
        progressBarRef.current,
        buffered,
        playheadRef.current,
        hoverPreviewSecondsRef.current,
      );
    });

    return () => {
      unsubProgress();
    };
  }, [audio]);

  // Duration sync from the audio element: `durationchange` fires when
  // metadata loads (paused or playing) and AudioController re-emits it on
  // every element swap. The getDuration() seed covers the mount case where
  // the active element already has metadata (no event will ever fire). Both
  // stay live while inactive — the duration clock must be right when the
  // NowPlaying view opens.
  useEffect(() => {
    const trackId = currentTrack?.id ?? null;
    const anchorDuration = currentTrack?.restoreDuration ?? 0;
    durationPolicyRef.current = syncDisplayDuration(
      durationPolicyRef.current,
      trackId,
      anchorDuration,
    );

    const unsubDuration = audio.on("durationchange", (payload) => {
      if (isForeignTrackEvent(payload, trackId)) return;
      // duration 0 = unknown; the policy keeps the restoreDuration/previous
      // fallback instead.
      applyEngineDurationToDisplay(trackId, anchorDuration, payload.duration);
    });

    // Seed with the engine truth already loaded, but only when that engine
    // belongs to THIS track (never leak another track's duration).
    const initialDuration = audio.getDuration();
    if (
      trackId !== null &&
      audio.getCurrentTrackId() === trackId &&
      Number.isFinite(initialDuration) &&
      initialDuration > 0
    ) {
      applyEngineDurationToDisplay(trackId, anchorDuration, initialDuration);
    }

    return () => {
      unsubDuration();
    };
  }, [
    audio,
    applyEngineDurationToDisplay,
    currentTrack?.id,
    currentTrack?.restoreDuration,
  ]);

  // Sync initial UI state from restored session data
  useEffect(() => {
    hoverPreviewSecondsRef.current = null;
    if (bufferFillRef.current) clearBufferBar(bufferFillRef.current);
    clearChapterSegmentBuffer(progressBarRef.current);
    if (currentTrack) {
      const time = currentTrack.restoreTime || 0;
      durationPolicyRef.current = syncDisplayDuration(
        durationPolicyRef.current,
        currentTrack.id,
        currentTrack.restoreDuration ?? 0,
      );
      const dur = durationPolicyRef.current.value;
      durationRef.current = dur;

      if (currentTimeTextRef.current)
        currentTimeTextRef.current.textContent = formatTime(time);
      if (progressFillRef.current && dur > 0) {
        playheadRef.current = time;
        setFillWidth((time / dur) * 100);
      } else if (progressFillRef.current) {
        playheadRef.current = 0;
        setFillWidth(0);
      }
    } else {
      durationPolicyRef.current = syncDisplayDuration(
        durationPolicyRef.current,
        null,
        0,
      );
      durationRef.current = 0;
      if (currentTimeTextRef.current)
        currentTimeTextRef.current.textContent = "0:00";
      if (progressFillRef.current) {
        playheadRef.current = 0;
        setFillWidth(0);
      }
    }
    // The effect depends on the TRACK ID, not the track object reference:
    // usePlayer.ts defers metadata (e.g. restoreDuration) via setCurrentTrack,
    // producing a new object with the SAME id. Depending on the raw reference
    // re-ran this effect on every such update, resetting the fill to 0% while
    // playing/paused (no timeupdate arrives to repaint it). ``duration`` is
    // also intentionally not a dependency — the effect reads the latest
    // duration closure value for tracks without a restoreDuration.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTrack?.id]);

  // Chapters arrive asynchronously (and duration may resolve after them).
  // Re-sync per-segment buffer layers once both segments and buffer/duration
  // exist — also covers a paused track with no further events.
  useEffect(() => {
    if (chapters.length < 2 || duration <= 0) return;
    syncChapterSegmentBuffer(
      progressBarRef.current,
      audio.getBuffered(),
      playheadRef.current,
      hoverPreviewSecondsRef.current,
    );
  }, [audio, chapters, duration]);

  const syncHoverPreview = useCallback(
    (hoverSeconds: number | null): void => {
      hoverPreviewSecondsRef.current = hoverSeconds;
      syncChapterSegmentBuffer(
        progressBarRef.current,
        audio.getBuffered(),
        playheadRef.current,
        hoverSeconds,
      );
    },
    [audio],
  );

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
    onHoverBufferChange: syncHoverPreview,
  });
  const { isDragging, handlePointerDown } = useSeekDrag({
    audio,
    progressBarRef,
    progressFillRef,
    currentTimeTextRef,
    bufferFillRef,
    playheadRef,
    durationRef,
    isDraggingRef,
    duration,
    setFillWidth,
  });

  // The total's own text is the longest string the track can produce, so BOTH
  // labels reserve its width (see seekTimeLabel): "9:59" -> "10:00" cannot
  // resize a box, and neither can an hour appearing mid-track.
  const totalText = formatTime(duration);
  const labelMinWidth = seekTimeLabelMinWidth(totalText);

  return (
    <div
      className={`w-full flex gap-3 ${
        // A rail pinned to a bar's top edge must SIT on that edge: centring the
        // 6px pill inside the label row is what left ~5px of bare bar above it.
        // Alignment is the whole fix — no padding/margin/translate nudges.
        // `absolute` is what "pinned to the top edge" means for a bar that lays
        // its own controls out in a row (the video bar), and it also keeps that
        // bar's single row at the bar's full height. The in-flow default
        // centres elapsed/rail/total on one axis.
        variant === "top"
          ? "items-start absolute inset-x-0 top-0"
          : "items-center"
      }`}
    >
      <SeekClock
        timeTextRef={currentTimeTextRef}
        minWidth={labelMinWidth}
        hidden={!showClocks}
        className={clockClassName}
      />
      <SeekRail
        progressBarRef={progressBarRef}
        bufferFillRef={bufferFillRef}
        progressFillRef={progressFillRef}
        thumbRef={thumbRef}
        tooltipRef={tooltipRef}
        bufferPreviewRef={bufferPreviewRef}
        isHovering={isHovering}
        isDragging={isDragging}
        duration={duration}
        playheadRef={playheadRef}
        onPointerDown={handlePointerDown}
        onPointerEnter={handlePointerEnter}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        variant={variant}
        segments={segments}
        chapters={chapters}
        activePrompt={activePrompt}
        onSkipPrompt={skipPromptNow}
        onDismissPrompt={dismissPrompt}
        canPrompt={hasRealPlayback}
      />
      <span
        data-testid="seek-total"
        style={{ minWidth: labelMinWidth }}
        className={`${SEEK_TIME_LABEL_CLASSES} text-xs text-right${
          showClocks ? "" : " hidden"
        }${clockClassName === undefined ? "" : ` ${clockClassName}`}`}
      >
        {totalText}
      </span>
    </div>
  );
}
