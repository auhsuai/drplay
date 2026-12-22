import { useCallback, useEffect, useRef } from "react";
import {
  listenMediaControls,
  updateMediaControls,
  type MediaControlPayload,
  type MediaControlsSnapshot,
} from "../lib/mediaControls";
import { AudioController } from "../lib/AudioController";
import { isForeignTrackEvent } from "../lib/audioNativeEvents";
import {
  applyEngineDuration,
  createDisplayDuration,
  syncDisplayDuration,
  type DisplayDurationState,
} from "../lib/displayDuration";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { seekRelative, SEEK_STEP_SECONDS } from "./player/utils";

export interface UseMediaControlsOptions {
  /** Resume/pause via the existing player toggle (covers the resume path). */
  onTogglePlay: () => void;
  /** Advance to the next track in the queue (usePlayerQueue.handleNextTrack). */
  onNext: () => void;
  /** Go back to the previous track (usePlayerQueue.handlePrevTrack). */
  onPrev: () => void;
}

/**
 * One snapshot per second is enough for the flyout timeline; the player's own
 * timeupdate throttle (200ms) would multiply IPC traffic for no visual gain.
 */
const POSITION_UPDATE_INTERVAL_MS = 1000;

/**
 * Revisions must stay monotonic across WebView reloads: Rust keeps
 * `applied_revision` for the app process lifetime and drops snapshots with
 * `revision <= applied`. Wall-clock milliseconds rise across a reload;
 * scaling by 1000 leaves room for up to 1000 pushes in one millisecond and
 * stays a safe JS integer until year 2255.
 */
const REVISIONS_PER_MILLISECOND = 1000;

function initialRevisionBase(): number {
  return Date.now() * REVISIONS_PER_MILLISECOND;
}

type SnapshotPatch = Partial<Omit<MediaControlsSnapshot, "revision">>;

function clampPosition(position: number, duration: number): number {
  const safe = Number.isFinite(position) && position > 0 ? position : 0;
  return duration > 0 ? Math.min(safe, duration) : safe;
}

function knownDuration(value: number | undefined | null): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/**
 * Timeline contract: engine readings belong to the track the engine reports
 * (`getCurrentTrackId()`). While a switch is loading or paused before the
 * engine begins the new track, the engine still holds the OLD track's clock —
 * reading it would leak the previous track's duration/position into SMTC.
 * In that window fall back to the new track's restore data (or zero), never
 * the engine. Duration goes through the shared display policy so a small
 * estimate change cannot flicker the flyout, and engine 0/unknown keeps the
 * restoreDuration/previous total.
 */
function resolveTimeline(
  state: DisplayDurationState,
  audio: AudioController,
  track: Track,
  engineDurationOverride: number | undefined,
  nowMs: number,
): {
  state: DisplayDurationState;
  duration: number | null;
  position: number;
} {
  let next = syncDisplayDuration(state, track.id, track.restoreDuration ?? 0);
  const engineMatches = audio.getCurrentTrackId() === track.id;
  if (engineMatches) {
    const engineDuration =
      knownDuration(engineDurationOverride) ??
      knownDuration(audio.getDuration());
    if (engineDuration !== null) {
      next = applyEngineDuration(next, engineDuration, nowMs);
    }
  }
  const duration = next.value > 0 ? next.value : null;
  return {
    state: next,
    duration,
    position: clampPosition(
      engineMatches ? audio.getCurrentTime() : (track.restoreTime ?? 0),
      duration ?? 0,
    ),
  };
}

/**
 * Bridges the app-owned Windows SMTC session (media flyout / media keys) to
 * the existing player stack:
 * - OS actions (`media-control` event from Rust) call only existing public
 *   APIs — queue next/prev come from usePlayerQueue, play/pause/seek from the
 *   same handlers the on-screen controls use;
 * - player state is pushed back as revision-stamped snapshots so the flyout
 *   shows title/artist/playback/position without owning any state.
 */
export function useMediaControls(options: UseMediaControlsOptions) {
  // Action handler is registered once; the ref keeps it calling the freshest
  // callbacks (handleNextTrack & co. are recreated on every player render).
  const callbacksRef = useRef<UseMediaControlsOptions>(options);
  useEffect(() => {
    callbacksRef.current = options;
  }, [options]);

  // ---- OS -> app ----
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const handlePayload = (payload: MediaControlPayload) => {
      const audio = AudioController.getInstance();
      switch (payload.action) {
        case "play":
          if (!usePlayerStore.getState().isPlaying) {
            callbacksRef.current.onTogglePlay();
          }
          break;
        case "pause":
          if (usePlayerStore.getState().isPlaying) audio.pause();
          break;
        case "toggle":
          callbacksRef.current.onTogglePlay();
          break;
        case "next":
          callbacksRef.current.onNext();
          break;
        case "previous":
          callbacksRef.current.onPrev();
          break;
        case "stop":
          // The player has no separate stop pipeline; pause mirrors what the
          // on-screen transport does for a stop request.
          audio.pause();
          break;
        case "seek":
          if (
            typeof payload.position === "number" &&
            Number.isFinite(payload.position)
          ) {
            audio.seek(payload.position);
          }
          break;
        case "seek-forward":
          seekRelative(audio, SEEK_STEP_SECONDS);
          break;
        case "seek-backward":
          seekRelative(audio, -SEEK_STEP_SECONDS);
          break;
      }
    };

    void listenMediaControls(handlePayload).then((stopListening) => {
      if (disposed) stopListening();
      else unlisten = stopListening;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // ---- app -> OS ----
  const revisionRef = useRef(initialRevisionBase());
  const displayDurationRef = useRef<DisplayDurationState>(
    createDisplayDuration(null, 0),
  );
  const snapshotRef = useRef<Omit<MediaControlsSnapshot, "revision">>({
    title: null,
    artist: null,
    duration: null,
    playback: "stopped",
    position: null,
  });
  const lastPositionPushRef = useRef(0);

  const push = useCallback((patch: SnapshotPatch) => {
    revisionRef.current += 1;
    const snapshot: MediaControlsSnapshot = {
      ...snapshotRef.current,
      ...patch,
      revision: revisionRef.current,
    };
    snapshotRef.current = snapshot;
    void updateMediaControls(snapshot);
  }, []);

  const currentTrack = usePlayerStore((state) => state.currentTrack);
  const isPlaying = usePlayerStore((state) => state.isPlaying);

  // Metadata/playback snapshot follows the store. A store update with the
  // same track id (parsed tags folded in by TrackInfo) refreshes title/artist.
  // Track changes push immediately even while paused (no timeupdate needed).
  useEffect(() => {
    const audio = AudioController.getInstance();
    if (!currentTrack) {
      displayDurationRef.current = syncDisplayDuration(
        displayDurationRef.current,
        null,
        0,
      );
      push({
        title: null,
        artist: null,
        duration: null,
        playback: "stopped",
        position: null,
      });
      return;
    }
    const resolved = resolveTimeline(
      displayDurationRef.current,
      audio,
      currentTrack,
      undefined,
      Date.now(),
    );
    displayDurationRef.current = resolved.state;
    push({
      title: currentTrack.title,
      artist: currentTrack.artist,
      duration: resolved.duration,
      playback: isPlaying ? "playing" : "paused",
      position: resolved.position,
    });
  }, [currentTrack, isPlaying, push]);

  // Position snapshot: reuse AudioController's 200ms timeupdate throttle plus
  // its post-seek progress re-emit, but push at most once per second.
  // durationchange/first-audio are per-track milestones, so they push
  // immediately (still filtered by track identity + engine match).
  useEffect(() => {
    if (!currentTrack) return;
    const audio = AudioController.getInstance();
    const tick = (
      payload?: { trackId?: string },
      immediate = false,
      durationOverride?: number,
    ) => {
      // R2.1: a tick tagged with another track would report the old engine
      // clock under the current track's metadata — drop it. Untagged ticks
      // keep legacy behavior; readTimeline still guards against a mismatched
      // engine track before reading its duration/time.
      if (isForeignTrackEvent(payload, currentTrack.id)) return;
      const now = Date.now();
      if (
        !immediate &&
        now - lastPositionPushRef.current < POSITION_UPDATE_INTERVAL_MS
      ) {
        return;
      }
      lastPositionPushRef.current = now;
      const resolved = resolveTimeline(
        displayDurationRef.current,
        audio,
        currentTrack,
        durationOverride,
        now,
      );
      displayDurationRef.current = resolved.state;
      // Unknown (0) duration from the engine keeps the restore/previous
      // duration already in the snapshot instead of erasing it.
      push({ position: resolved.position, duration: resolved.duration });
    };
    const unsubTime = audio.on("timeupdate", (payload) => {
      tick(payload);
    });
    const unsubProgress = audio.on("progress", (payload) => {
      tick(payload);
    });
    const unsubDuration = audio.on("durationchange", (payload) => {
      tick(payload, true, payload.duration);
    });
    const unsubFirstAudio = audio.on("first-audio", (payload) => {
      tick(payload, true);
    });
    return () => {
      unsubTime();
      unsubProgress();
      unsubDuration();
      unsubFirstAudio();
    };
  }, [currentTrack, push]);
}
