import {
  useCallback,
  useEffect,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { Edl } from "../../../../audioEditor/edl";
import { linearPeakToDb } from "../../../../audioEditor/meterScale";
import {
  decodeChunk,
  engineConfigure,
  enginePause,
  enginePlay,
  engineSeek,
  engineState,
  engineUpdateTracks,
  type OpenSourceInfo,
} from "../../../../audioEditor/native";
import {
  buildEngineConfig,
  projectDurationFrames,
} from "../../../../audioEditor/project";
import type { Frame } from "../../../../audioEditor/timeline";
import { captureError } from "../../../../utils/errorLog";
import { showErrorToast } from "../../../../utils/simpleToast";
import type { WaveformSelection } from "../../WaveformLanes";
import {
  clampSeekFrame,
  errorMessage,
  resolvePlaybackRange,
} from "../editorModel";
import type { EnginePollState } from "./types";

const ENGINE_POLL_INTERVAL_MS = 200;
const ENGINE_FIRST_POLL_DELAY_MS = 120;
export const EMPTY_TRACK_LEVELS: Record<string, number> = {};

export interface UseEngineInput {
  edl: Edl;
  projectReady: boolean;
  isPlaying: boolean;
  edlRef: { current: Edl };
  selectionRef: { current: WaveformSelection | null };
  playheadRef: { current: Frame };
  isPlayingRef: { current: boolean };
  projectReadyRef: { current: boolean };
  reimportBlockingRef: { current: boolean };
  enginePollRef: { current: EnginePollState | null };
  sourcesRef: { current: Record<string, OpenSourceInfo> };
  setPlayheadFrame: Dispatch<SetStateAction<Frame>>;
  setTrackLevelsDb: Dispatch<SetStateAction<Record<string, number>>>;
  setIsPlaying: Dispatch<SetStateAction<boolean>>;
  prioritizeDownloadsAt: (timelineFrame: number) => void;
}

export function useEngine({
  edl,
  projectReady,
  isPlaying,
  edlRef,
  selectionRef,
  playheadRef,
  isPlayingRef,
  projectReadyRef,
  reimportBlockingRef,
  enginePollRef,
  sourcesRef,
  setPlayheadFrame,
  setTrackLevelsDb,
  setIsPlaying,
  prioritizeDownloadsAt,
}: UseEngineInput) {
  const getPlayheadFrame = useCallback((): Frame => {
    const poll = enginePollRef.current;
    if (poll && poll.playing && projectReadyRef.current) {
      const elapsedMs = performance.now() - poll.at;
      const frame = poll.basePosition + (elapsedMs / 1000) * poll.sampleRate;
      return BigInt(Math.max(0, Math.min(poll.endFrame, Math.round(frame))));
    }
    return playheadRef.current;
  }, [enginePollRef, playheadRef, projectReadyRef]);

  const pauseRealPlayback = useCallback(async () => {
    const current = getPlayheadFrame();
    playheadRef.current = current;
    setPlayheadFrame(current);
    enginePollRef.current = null;
    setTrackLevelsDb(EMPTY_TRACK_LEVELS);
    setIsPlaying(false);
    try {
      await enginePause();
    } catch (err) {
      void captureError({
        level: "warn",
        source: "audioEditorPlayback",
        message: `pause-failed: ${errorMessage(err)}`,
      });
    }
  }, [
    getPlayheadFrame,
    enginePollRef,
    playheadRef,
    setIsPlaying,
    setPlayheadFrame,
    setTrackLevelsDb,
  ]);

  const startRealPlayback = useCallback(async () => {
    const currentEdl = edlRef.current;
    const range = resolvePlaybackRange(
      currentEdl,
      selectionRef.current,
      playheadRef.current,
    );
    if (!range) return;
    const { start, end } = range;
    try {
      await engineConfigure(buildEngineConfig(currentEdl));
      await enginePlay(start, end);
      enginePollRef.current = {
        basePosition: start,
        at: performance.now(),
        playing: true,
        endFrame: end,
        sampleRate: currentEdl.sampleRate,
      };
      setTrackLevelsDb(EMPTY_TRACK_LEVELS);
      setIsPlaying(true);
      prioritizeDownloadsAt(start);
    } catch (err) {
      enginePollRef.current = null;
      setIsPlaying(false);
      void captureError({
        level: "warn",
        source: "audioEditorPlayback",
        message: `play-failed: ${errorMessage(err)}`,
      });
      showErrorToast("Cannot start audio playback");
    }
  }, [
    prioritizeDownloadsAt,
    edlRef,
    enginePollRef,
    playheadRef,
    selectionRef,
    setIsPlaying,
    setTrackLevelsDb,
  ]);

  const togglePlayback = useCallback(() => {
    if (reimportBlockingRef.current) return;
    if (!projectReadyRef.current) {
      setIsPlaying((playing) => !playing);
      return;
    }
    if (isPlayingRef.current) {
      void pauseRealPlayback();
    } else {
      void startRealPlayback();
    }
  }, [
    pauseRealPlayback,
    startRealPlayback,
    isPlayingRef,
    projectReadyRef,
    reimportBlockingRef,
    setIsPlaying,
  ]);

  const handleSeek = useCallback(
    (frame: Frame) => {
      if (reimportBlockingRef.current) return;
      const currentEdl = edlRef.current;
      const clamped = clampSeekFrame(
        frame,
        currentEdl,
        projectReadyRef.current,
      );
      playheadRef.current = clamped;
      setPlayheadFrame(clamped);
      if (!projectReadyRef.current) return;
      const end = Number(projectDurationFrames(currentEdl));
      if (isPlayingRef.current) {
        enginePollRef.current = {
          basePosition: Number(clamped),
          at: performance.now(),
          playing: true,
          endFrame: end,
          sampleRate: currentEdl.sampleRate,
        };
      }
      void engineSeek(Number(clamped)).catch((err: unknown) => {
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `seek-failed: ${errorMessage(err)}`,
        });
      });
      prioritizeDownloadsAt(Number(clamped));
      const chunkIndex = Math.floor(Number(clamped) / currentEdl.sampleRate);
      for (const sourceId of Object.keys(sourcesRef.current)) {
        void decodeChunk(sourceId, chunkIndex).catch(() => undefined);
      }
    },
    [
      prioritizeDownloadsAt,
      edlRef,
      enginePollRef,
      isPlayingRef,
      playheadRef,
      projectReadyRef,
      reimportBlockingRef,
      setPlayheadFrame,
      sourcesRef,
    ],
  );

  // Engine state polling (5 Hz) while playing; RAF interpolates between samples.
  useEffect(() => {
    if (!projectReady || !isPlaying) return;
    let cancelled = false;
    const isCancelled = (): boolean => cancelled;
    let intervalId: ReturnType<typeof setInterval> | undefined;
    const poll = async () => {
      if (isCancelled()) return;
      try {
        const state = await engineState();
        if (isCancelled() || !state) return;
        const current = enginePollRef.current;
        const endFrame =
          current?.endFrame ?? Number(projectDurationFrames(edlRef.current));
        enginePollRef.current = {
          basePosition: state.positionFrame,
          at: performance.now(),
          playing: state.playing,
          endFrame,
          sampleRate: edlRef.current.sampleRate,
        };
        playheadRef.current = BigInt(state.positionFrame);
        setPlayheadFrame(BigInt(state.positionFrame));
        if (state.playing && state.trackPeaks) {
          const nextLevels: Record<string, number> = {};
          for (const peak of state.trackPeaks) {
            nextLevels[peak.id] = linearPeakToDb(peak.peak);
          }
          setTrackLevelsDb(nextLevels);
        } else {
          setTrackLevelsDb(EMPTY_TRACK_LEVELS);
        }
        if (!state.playing && current?.playing) {
          setIsPlaying(false);
        }
      } catch (err) {
        setTrackLevelsDb(EMPTY_TRACK_LEVELS);
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `state-poll-failed: ${errorMessage(err)}`,
        });
      }
    };
    const timeoutId = setTimeout(() => {
      void poll();
      intervalId = setInterval(() => {
        void poll();
      }, ENGINE_POLL_INTERVAL_MS);
    }, ENGINE_FIRST_POLL_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
      if (intervalId !== undefined) clearInterval(intervalId);
    };
  }, [
    projectReady,
    isPlaying,
    edlRef,
    enginePollRef,
    playheadRef,
    setIsPlaying,
    setPlayheadFrame,
    setTrackLevelsDb,
  ]);

  // Push volume/mute/solo/channel changes to the engine at block boundaries.
  const tracksSignature = JSON.stringify(
    edl.tracks.map((t) => [
      t.id,
      t.volumeDb,
      t.muted,
      t.solo,
      t.format?.channels ?? 0,
    ]),
  );
  useEffect(() => {
    if (!projectReady) return;
    void engineUpdateTracks(buildEngineConfig(edlRef.current).tracks).catch(
      (err: unknown) => {
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `update-tracks-failed: ${errorMessage(err)}`,
        });
      },
    );
  }, [tracksSignature, projectReady, edlRef]);

  // Reconfigure the engine when clip edits change the EDL geometry/pitch.
  const clipsSignature = JSON.stringify({
    tracks: edl.tracks.map((track) => track.id),
    clips: edl.clips.map((clip) => [
      clip.id,
      clip.trackId,
      clip.sourceId ?? "",
      String(clip.startFrame),
      String(clip.durationFrames),
      String(clip.offsetFrames),
      clip.stretch ?? 1,
      clip.pitchSemitones ?? 0,
      clip.formantCompensation ?? false,
    ]),
  });
  useEffect(() => {
    if (!projectReady) return;
    void engineConfigure(buildEngineConfig(edlRef.current)).catch(
      (err: unknown) => {
        void captureError({
          level: "warn",
          source: "audioEditorPlayback",
          message: `reconfigure-failed: ${errorMessage(err)}`,
        });
      },
    );
  }, [clipsSignature, projectReady, edlRef]);

  return {
    getPlayheadFrame,
    pauseRealPlayback,
    startRealPlayback,
    togglePlayback,
    handleSeek,
  };
}
