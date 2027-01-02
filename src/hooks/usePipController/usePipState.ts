import { useCallback, useEffect, useRef, useState } from "react";
import { emitTo } from "@tauri-apps/api/event";
import {
  setVideoPresentationStatus,
  type VideoPresentationStatus,
} from "../../lib/videoHost";
import {
  PIP_EVENTS,
  PIP_WINDOW_LABEL,
  type PipStatePayload,
} from "../../lib/pipWindow";
import { AudioController } from "../../lib/AudioController";
import { isForeignTrackEvent } from "../../lib/audioNativeEvents";
import {
  applyEngineDuration,
  createDisplayDuration,
  syncDisplayDuration,
  type DisplayDurationState,
} from "../../lib/displayDuration";
import { usePlayerStore } from "../../store/playerStore";
import {
  logPipError,
  PIP_MAX_CHAPTERS,
  PIP_MAX_SKIP_SEGMENTS,
  readPipBuffered,
  readPipSkipState,
  safePlaybackTime,
  safePlaybackVolume,
  type PipChapterCache,
} from "../pipStateReaders";
import type { Track } from "../../types";
import { isSportsTrack } from "../../utils/sportsRoot";

/** Engine timeupdate throttle is ~200-250ms; publishing any slower than that
 *  leaves the PiP buffer fill lagging visibly behind the playhead. */
const PIP_STATE_POLL_MS = 250;

interface UsePipStateParams {
  currentTrack: Track | null;
  isPlaying: boolean;
  isDownloading: boolean;
  isVideoActive: boolean;
  hasError: boolean;
  loadNonce: number;
}

export function usePipState({
  currentTrack,
  isPlaying,
  isDownloading,
  isVideoActive,
  hasError,
  loadNonce,
}: UsePipStateParams) {
  const [isBuffering, setIsBuffering] = useState(false);
  const [hasEnded, setHasEnded] = useState(false);
  /**
   * Mirror of the module-level presentation status (lib/videoHost). The owner
   * says who the surface was last CONFIRMED to belong to; this says whether a
   * pipeline to that owner is known to exist. Kept as React state only so the
   * value is observable/assertable and survives a re-render — every write goes
   * through `commitPresentationStatus`, which updates both copies together.
   */
  const [presentationStatus, setPresentationStatus] =
    useState<VideoPresentationStatus>("healthy");
  /**
   * Identity+length of the last segment list reported as truncated, so the ~4/s
   * publisher logs that fact once per oversized list instead of on every tick.
   * Keyed by TRACK so a new load reports its own truncation without any
   * render-time reset (writing a ref during render is not allowed, and an
   * effect-based reset would race the publisher's first tick).
   */
  const lastSkipTruncationReportedRef = useRef<string | null>(null);
  /**
   * Same one-shot report key for the CHAPTER cap, kept separate so a track that
   * trips both caps reports each fact once instead of overwriting the other.
   */
  const lastChapterTruncationReportedRef = useRef<string | null>(null);
  /**
   * Identity cache for the flattened chapter list. A ref, not state, for the
   * same reason as the skip read above: the publisher is deliberately not
   * subscribed to the store, so it reads the snapshot at publish time and only
   * needs somewhere to keep the array it produced last time.
   */
  const pipChapterCacheRef = useRef<PipChapterCache>({
    source: null,
    published: [],
  });
  const durationPolicyRef = useRef<DisplayDurationState>(
    createDisplayDuration(null, 0),
  );
  const [pipStateTrackId, setPipStateTrackId] = useState(currentTrack?.id);
  const [pipStateLoadNonce, setPipStateLoadNonce] = useState(loadNonce);
  /**
   * Engine load identity of the current track (`trackId` + `attempt`), taken
   * from the buffering event raised at the START of every load — the same
   * identity source the main window's `useVideoFirstFrame` key uses. Reset on
   * track/load change so a PiP pull can never answer for the previous load.
   */
  const [loadIdentity, setLoadIdentity] = useState<{
    trackId: string;
    attempt: number;
  } | null>(null);
  if (pipStateTrackId !== currentTrack?.id || pipStateLoadNonce !== loadNonce) {
    setPipStateTrackId(currentTrack?.id);
    setPipStateLoadNonce(loadNonce);
    setIsBuffering(false);
    setHasEnded(false);
    setLoadIdentity(null);
  }

  useEffect(() => {
    const audio = AudioController.getInstance();
    const isForeign = (identity: { trackId?: string } | undefined): boolean =>
      isForeignTrackEvent(identity, usePlayerStore.getState().currentTrack?.id);
    const unsubBuffering = audio.on(
      "buffering",
      ({ isBuffering: buffering, ...identity }) => {
        if (isForeign(identity)) return;
        setIsBuffering(buffering);
        const { trackId, attempt } = identity;
        if (trackId !== undefined && attempt !== undefined) {
          setLoadIdentity((previous) =>
            previous !== null &&
            previous.trackId === trackId &&
            previous.attempt === attempt
              ? previous
              : { trackId, attempt },
          );
        }
      },
    );
    const unsubEnded = audio.on("ended", (identity) => {
      if (isForeign(identity)) return;
      setHasEnded(true);
    });
    // A new engine `play` (auto-advance, replay, resume) starts a fresh
    // timeline: an untagged `ended` from the previous item must not keep the
    // video surface hidden for the next one.
    const unsubPlay = audio.on("play", (identity) => {
      if (isForeign(identity)) return;
      setHasEnded(false);
    });
    return () => {
      unsubBuffering();
      unsubEnded();
      unsubPlay();
    };
  }, []);

  /**
   * Single writer for the presentation status: the React mirror and the
   * module-level copy must never diverge, because the geometry code reads the
   * module value synchronously (no render) while the UI/tests read this state.
   */
  const commitPresentationStatus = useCallback(
    (status: VideoPresentationStatus) => {
      setVideoPresentationStatus(status);
      setPresentationStatus(status);
    },
    [],
  );

  const publishPipState = useCallback(() => {
    const audio = AudioController.getInstance();
    // Skip state is READ here, at publish time, exactly like
    // `audio.getCurrentTime()` — deliberately NOT captured as a render
    // dependency. Subscribing this callback to the store would recreate the
    // publisher on every segment edit, prompt tick and skip, and the 250ms
    // interval effect (`[isPipActive, publishPipState]`) would then tear down
    // and restart its timer at UI frequency. Reading the snapshot keeps ONE
    // stable publisher while still delivering the freshest value.
    const skip = readPipSkipState(pipChapterCacheRef.current);
    if (skip.truncatedTotal !== null) {
      // Keyed by track + load + length: the publisher runs ~4/s, so logging
      // every tick would drown the error log in one message, while a NEW load
      // (or a different oversized list) still gets its own report.
      const reportKey = `${currentTrack?.id ?? ""}|${String(loadNonce)}|${String(skip.truncatedTotal)}`;
      if (lastSkipTruncationReportedRef.current !== reportKey) {
        lastSkipTruncationReportedRef.current = reportKey;
        logPipError(
          "pip-state-skip-truncated",
          new Error(
            `${String(skip.truncatedTotal)} segments, publishing ${String(PIP_MAX_SKIP_SEGMENTS)}`,
          ),
          "warn",
        );
      }
    }
    if (skip.truncatedChapters !== null) {
      // Same one-shot rule for the chapter cap: a truncated list is a fact about
      // THIS file, and a missing band that nobody is told about reads as a
      // rendering bug.
      const chapterReportKey = `${currentTrack?.id ?? ""}|${String(loadNonce)}|${String(skip.truncatedChapters)}`;
      if (lastChapterTruncationReportedRef.current !== chapterReportKey) {
        lastChapterTruncationReportedRef.current = chapterReportKey;
        logPipError(
          "pip-state-chapters-truncated",
          new Error(
            `${String(skip.truncatedChapters)} chapters, publishing ${String(PIP_MAX_CHAPTERS)}`,
          ),
          "warn",
        );
      }
    }
    const trackId = currentTrack?.id ?? null;
    const loadAttempt =
      loadIdentity !== null && loadIdentity.trackId === trackId
        ? loadIdentity.attempt
        : null;
    let durationState = syncDisplayDuration(
      durationPolicyRef.current,
      trackId,
      currentTrack?.restoreDuration ?? 0,
    );
    if (trackId !== null && audio.getCurrentTrackId() === trackId) {
      durationState = applyEngineDuration(
        durationState,
        audio.getDuration(),
        Date.now(),
      );
    }
    durationPolicyRef.current = durationState;
    const sportsMeta =
      currentTrack !== null && isSportsTrack(currentTrack)
        ? currentTrack.sports
        : undefined;
    const liveLatencyMs =
      sportsMeta !== undefined
        ? usePlayerStore.getState().sportsLiveLatencyMs
        : null;
    const payload: PipStatePayload = {
      title: currentTrack?.title ?? "",
      isPlaying,
      currentTime: safePlaybackTime(audio.getCurrentTime()),
      duration: safePlaybackTime(durationState.value),
      volume: safePlaybackVolume(audio.getVolume()),
      isMuted: audio.isMuted(),
      hasTrack: currentTrack !== null,
      isVideo: isVideoActive,
      isBuffering,
      hasError,
      hasEnded,
      buffered: readPipBuffered(audio),
      isDownloading,
      trackId: currentTrack?.id ?? null,
      loadAttempt,
      skipSegments: skip.skipSegments,
      skipPrompt: skip.skipPrompt,
      canSkip: skip.canSkip,
      chapters: skip.chapters,
      isLive: sportsMeta !== undefined,
      liveClock: sportsMeta?.clock ?? null,
      liveStatus: sportsMeta?.status ?? null,
      liveLatencyMs,
    };
    try {
      void emitTo(PIP_WINDOW_LABEL, PIP_EVENTS.state, payload).catch(
        (error: unknown) => {
          logPipError("pip-state-publish-failed", error, "warn");
        },
      );
    } catch (error) {
      logPipError("pip-state-publish-failed", error, "warn");
    }
  }, [
    currentTrack,
    isPlaying,
    isVideoActive,
    isBuffering,
    hasError,
    hasEnded,
    isDownloading,
    // Only used for the truncation report's key. Cheap to depend on: a new
    // load already re-creates this callback through `currentTrack`.
    loadNonce,
    loadIdentity,
  ]);

  const publishPipStateRef = useRef<() => void>(() => {});
  useEffect(() => {
    publishPipStateRef.current = publishPipState;
  }, [publishPipState]);

  return {
    presentationStatus,
    commitPresentationStatus,
    publishPipState,
    publishPipStateRef,
  };
}

export function usePipStatePolling(
  isPipActive: boolean,
  publishPipState: () => void,
): void {
  useEffect(() => {
    if (!isPipActive) return;
    publishPipState();
    const timer = window.setInterval(publishPipState, PIP_STATE_POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [isPipActive, publishPipState]);
}
