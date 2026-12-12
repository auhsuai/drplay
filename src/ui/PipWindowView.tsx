import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type {
  PipChapter,
  PipSkipPrompt,
  PipSkipSegment,
} from "../lib/pipWindow";
import {
  SKIP_CATEGORIES,
  type ActiveSkipSegment,
  type SkipCategory,
} from "../utils/skipSegments/types";
import { CHAPTER_KINDS } from "../utils/chapters/types";
import type { ChapterKind, ClassifiedChapter } from "../utils/chapters/types";
import { VideoSurface } from "./NowPlaying/components/VideoSurface";
import { PipControls } from "./PipWindow/PipControls";
import { safeTime, safeVolume } from "./PipWindow/pipWindowSizing";
import { usePipDragCursor } from "./PipWindow/usePipDragCursor";
import {
  setPipSkipPromptPresent,
  usePipAspectLock,
  usePipChromeAutoHide,
  usePipWindowBridge,
} from "./PipWindow/usePipViewLifecycle";

/**
 * Narrow a wire string back to the `SkipCategory` union WITHOUT a cast: the
 * PiP window only ever receives a category that main already validated, but a
 * stale/newer publisher could still send something unknown, and an unknown
 * category would index `SKIP_CATEGORY_STYLE` with `undefined` (a crash during
 * render). Landing on "other" keeps the band paintable with the neutral colour.
 */
function toSkipCategory(value: string): SkipCategory {
  return SKIP_CATEGORIES.find((category) => category === value) ?? "other";
}

/**
 * Rebuild the `ActiveSkipSegment` shape `SeekRail` paints, from the flattened
 * wire payload.
 *
 * WHY placeholder fields are acceptable: the rail reads ONLY `id`, `start`,
 * `end`, `category` and `label` — it converts them to percentages and picks a
 * colour class. `scope`/`enabled`/timestamps are persistence bookkeeping that
 * never reaches a rendered pixel, and the PiP window has no persistence to
 * consult anyway. `source: "file"` is the same kind of placeholder: it exists so
 * the type is satisfied, and nothing in this window branches on it. Sending
 * those fields over IPC would be wire weight with no consumer.
 */
function toRailSegment(segment: PipSkipSegment): ActiveSkipSegment {
  return {
    id: segment.id,
    scope: { kind: "file", trackId: "" },
    start: segment.start,
    end: segment.end,
    category: toSkipCategory(segment.category),
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    source: "file",
  };
}

function toRailSegments(
  segments: readonly PipSkipSegment[] | undefined,
): ActiveSkipSegment[] | undefined {
  if (segments === undefined) return undefined;
  return segments.map(toRailSegment);
}

/**
 * Narrow a wire `kind` back to the `ChapterKind` union WITHOUT a cast, or
 * `null` when the chapter is main content (or the string is one this build does
 * not know).
 *
 * An UNKNOWN kind has to become `null`, not a guess: the rail paints from
 * `SKIP_CATEGORY_STYLE[kind].bar`, so an unrecognised value would index a
 * missing entry and crash the render — whereas `null` is the safe, meaningful
 * answer ("name it, never paint it"), which is exactly what an unrecognised
 * classification deserves.
 *
 * `"other"` is excluded by the `ChapterKind` union (a chapter classifier may not
 * emit the hand-drawn catch-all), so it narrows to `null` here too.
 */
function toChapterKind(value: string | null): ChapterKind | null {
  if (value === null) return null;
  return CHAPTER_KINDS.find((kind) => kind === value) ?? null;
}

/**
 * Rebuild the `ClassifiedChapter` shape the shared rail + hover machine paint
 * from the flattened wire payload.
 *
 * WHY the placeholders are acceptable (same reasoning as `toRailSegment`): the
 * rail reads ONLY `start`, `end`, `kind` and `title` — it converts times to
 * percentages, picks a colour class and writes the title into the tooltip.
 * `duration`/`score`/`reason` are classification inputs and evidence that exist
 * only in the main window: the PiP document has no classifier to re-run, and
 * nothing rendered here branches on them. Sending them would be wire weight with
 * no consumer.
 */
function toRailChapter(chapter: PipChapter): ClassifiedChapter {
  return {
    title: chapter.title,
    start: chapter.start,
    end: chapter.end,
    duration: 0,
    kind: toChapterKind(chapter.kind),
    score: 0,
    reason: "pip-state",
  };
}

function toRailChapters(
  chapters: readonly PipChapter[] | undefined,
): ClassifiedChapter[] | undefined {
  if (chapters === undefined) return undefined;
  return chapters.map(toRailChapter);
}

function toRailPrompt(
  prompt: PipSkipPrompt | null | undefined,
): ActiveSkipSegment | null {
  if (prompt === null || prompt === undefined) return null;
  return {
    ...toRailSegment({
      id: prompt.id,
      start: prompt.start,
      end: prompt.end,
      category: prompt.category,
    }),
    label: prompt.label,
  };
}

export function PipWindowView() {
  const { t } = useTranslation();
  // Order matters: the chrome hook installs the CAPTURE-phase key block, and
  // the bridge installs the bubble-phase Ctrl+P listener. React runs effects in
  // declaration order, so keeping this call first preserves "block first, then
  // the one exception".
  const {
    rootRef,
    controlsVisible,
    compact,
    revealControls,
    scheduleHide,
    cancelHide,
  } = usePipChromeAutoHide();
  // Declared AFTER the chrome hook on purpose: that one owns the ordering
  // comment above. This hook only tracks "a native move is in progress", which
  // the cursor needs in both nodes (bar = when the press is on it, root = for
  // the whole gesture).
  const { isDragging: dragActive, handlePointerDown: handleDragPointerDown } =
    usePipDragCursor();
  const {
    state,
    playhead,
    ownerActive,
    surfaceGeneration,
    sendAction,
    patchCurrentTime,
    patchVolume,
    toggleMute,
  } = usePipWindowBridge();

  const hasTrack = state.hasTrack === true;
  const isVideo = state.isVideo === true;
  const hasError = state.hasError === true;
  const hasEnded = state.hasEnded === true;
  const isPlaying = state.isPlaying === true;
  const isBuffering = state.isBuffering === true;
  const isMuted = state.isMuted === true;
  const isDownloading = state.isDownloading === true;
  const volume = safeVolume(state.volume);
  // NO `currentTime` here: the playhead is not React state (see `PipPlayhead`).
  // It reaches the two leaves that display it through the channel, so a publish
  // that only moves the position does not re-render this view.
  const duration = safeTime(state.duration);

  // Trigger key for the aspect apply. `state.trackId` is the STABLE identity of
  // the loaded media (`Track.id`), so two item-switches that happen to share a
  // title and a duration are still distinguishable — title+duration alone
  // silently skipped the re-apply for those and left the previous ratio locked
  // on a differently-shaped video. Time/buffering/volume/play-state updates do
  // not touch `trackId`, so the key stays identical while the same item plays
  // and no re-apply is triggered by ordinary playback traffic. The two gates
  // stay in the key because the apply is meaningful only for a loaded video.
  const aspectKey = [
    String(hasTrack),
    String(isVideo),
    state.trackId ?? "",
    (state.title ?? "").trim(),
    String(duration),
  ].join("|");

  usePipAspectLock({ hasTrack, isVideo, aspectKey });

  // Buffered segments travel as plain data (see BufferedRangePayload); a
  // missing field on an older publish degrades to "no buffer drawn" instead of
  // crashing the render.
  const buffered = state.buffered ?? [];
  // Chapters reach the rail through a memo keyed on the WIRE array. That
  // identity is meaningful within one document render pass, but it is NOT a
  // cross-process signal: `pip-state` is structured-cloned, so every publish
  // arrives as a fresh array even when the chapters are identical. The
  // publisher's own reuse therefore bounds what leaves main; here the memo only
  // avoids rebuilding on unrelated local re-renders (hover, drag, volume, the
  // bridge's own time patch), which is the traffic that actually re-renders
  // this view between publishes.
  const wireChapters = state.chapters;
  const railChapters = useMemo(
    () => toRailChapters(wireChapters),
    [wireChapters],
  );
  const videoActive = hasTrack && isVideo && !hasError && !hasEnded;
  const hostActive = ownerActive && videoActive;
  const displayTitle =
    (state.title ?? "").trim() || t("player.picture_in_picture");

  // Optimistic local echo: the main window answers a seek with a fresh
  // pip-state, but that round-trip (and the engine's own timeupdate) can land
  // 250ms+ later, so waiting for it would leave the bar frozen where the user
  // released. Patch the local copy so the next render already shows the target
  // and the real payload only has to confirm it.
  const handleSeek = (time: number): void => {
    if (!Number.isFinite(time) || hasEnded || hasError) return;
    patchCurrentTime(time);
    sendAction("seek", time);
  };

  const handleVolumeChange = (value: number): void => {
    if (!Number.isFinite(value)) return;
    const nextVolume = Math.min(1, Math.max(0, value));
    patchVolume(nextVolume);
    sendAction("setVolume", nextVolume);
  };

  const handleToggleMute = (): void => {
    toggleMute();
    sendAction("toggleMute");
  };

  // The capture-phase blocker in `usePipChromeAutoHide` swallows every key, so
  // Enter has to be exempted for the prompt to be usable by keyboard — and that
  // exemption is keyed on this module flag. Written from an effect (not during
  // render) so a publish that never commits cannot leave a stale "present".
  const skipPromptPresent =
    state.skipPrompt !== null && state.skipPrompt !== undefined;
  useEffect(() => {
    setPipSkipPromptPresent(skipPromptPresent);
    // Nothing may outlive the window: an unmount must clear the flag, or a
    // re-opened PiP window would start with Enter already let through.
    return () => {
      setPipSkipPromptPresent(false);
    };
  }, [skipPromptPresent]);

  // Enter is the key the pill advertises (`skip_segments.prompt.key`), and the
  // main window publishes it as the same command. Bubble phase, like the Ctrl+P
  // handler, because the capture blocker above must see the event first (it
  // lets this one through only while a prompt exists). `event.repeat` is
  // ignored: holding Enter would otherwise skip, get a fresh prompt and skip
  // again in a loop.
  useEffect(() => {
    const handleSkipKey = (event: KeyboardEvent): void => {
      if (event.key !== "Enter" || event.repeat) return;
      if (!skipPromptPresent) return;
      event.preventDefault();
      sendAction("skipSegment");
    };
    window.addEventListener("keydown", handleSkipKey);
    return () => {
      window.removeEventListener("keydown", handleSkipKey);
    };
  }, [skipPromptPresent, sendAction]);

  const skipRail = {
    segments: toRailSegments(state.skipSegments),
    chapters: railChapters,
    activePrompt: toRailPrompt(state.skipPrompt),
    onSkipPrompt: () => {
      sendAction("skipSegment");
    },
    onDismissPrompt: () => {
      sendAction("dismissSkip");
    },
    // Read as "not explicitly false" so an older/partial publish — which
    // carries no `canSkip` — keeps painting instead of silently losing the pill.
    canPrompt: state.canSkip !== false,
  };

  return (
    <div
      ref={rootRef}
      role="presentation"
      onPointerMove={revealControls}
      onPointerDown={revealControls}
      onPointerEnter={revealControls}
      onFocusCapture={revealControls}
      onKeyDown={revealControls}
      className={`drplay-host-clear relative h-screen w-screen select-none overflow-hidden bg-black text-white ${
        // `grabbing` on the ROOT is what survives the pointer leaving the bar:
        // the native move loop takes it out to the window frame, where only this
        // class is read. Idle + hidden chrome keeps its exact `cursor-none`.
        dragActive ? "cursor-grabbing" : controlsVisible ? "" : "cursor-none"
      }`}
    >
      <div className="absolute inset-0">
        <VideoSurface
          key={surfaceGeneration}
          owner="pip"
          active={hostActive}
          fill
          hasFirstFrame
          isPlaying={isPlaying}
          isBuffering={isBuffering}
          hasError={hasError}
          isEnded={hasEnded}
        />
      </div>

      {/* Opaque black cover for the (deliberately transparent) PiP page. The
          DComp video composites BELOW the webview, and the owner/first-frame
          state for THIS media load only reaches the main window — there is no
          PiP-side signal without a new event protocol, so `hasFirstFrame` stays
          true. This layer is therefore removed exactly when the host is really
          ours and playing (`hostActive`); it must never stay over a live video.
          A surface rebuild keeps `hostActive` true, so it cannot cover that
          gap; the cheaper protection there is that the render side keeps the
          previous surface bound until the replacement has a frame. */}
      {!hostActive && (
        <div className="absolute inset-0 z-[1] bg-black" aria-hidden="true" />
      )}

      <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-4 text-center">
        {hasError && (
          <p className="max-w-xs rounded-lg bg-black/70 px-3 py-2 text-sm text-white/90">
            {t("player.pip.playback_error")}
          </p>
        )}
        {!hasError && hasEnded && (
          <p className="max-w-xs rounded-lg bg-black/70 px-3 py-2 text-sm text-white/90">
            {t("player.pip.video_ended")}
          </p>
        )}
        {!hasError && !hasEnded && !hasTrack && (
          <p className="max-w-xs rounded-lg bg-black/70 px-3 py-2 text-sm text-white/90">
            {t("player.no_track")}
          </p>
        )}
        {!hasError && !hasEnded && hasTrack && !isVideo && (
          <p className="max-w-xs rounded-lg bg-black/70 px-3 py-2 text-sm text-white/90">
            {t("player.pip.no_video")}
          </p>
        )}
      </div>

      {/* Always-present drag strip: the top bar below hides with the
          controls, so without this the window could not be moved once the
          auto-hide timer fires. It is 12px tall, transparent, and sits under
          the controls overlay (z-10 < z-20) so it never covers the bar or its
          buttons. Resizing is fully native (shadow:false in pipWindow.ts), so
          no JS resize zones are needed here. */}
      <div
        className="absolute inset-x-0 top-0 z-10 h-3"
        data-tauri-drag-region
        aria-hidden="true"
      />

      <PipControls
        compact={compact}
        controlsVisible={controlsVisible}
        media={{
          title: displayTitle,
          hasTrack,
          hasError,
          hasEnded,
          isPlaying,
          isBuffering,
          isDownloading,
        }}
        timeline={{ playhead, duration, buffered }}
        volume={{ value: volume, isMuted }}
        drag={{
          isDragging: dragActive,
          onHandlePointerDown: handleDragPointerDown,
        }}
        skip={skipRail}
        onAction={sendAction}
        onSeek={handleSeek}
        onVolumeChange={handleVolumeChange}
        onToggleMute={handleToggleMute}
        onChromeEnter={cancelHide}
        onChromeLeave={scheduleHide}
      />
    </div>
  );
}
