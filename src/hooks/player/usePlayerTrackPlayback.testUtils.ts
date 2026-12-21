// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { vi } from "vitest";
import type { Track } from "../../types";
import { usePlayerTrackPlayback } from "./usePlayerTrackPlayback";
import { usePlayerStore } from "../../store/playerStore";
import { getValidToken } from "../../utils/apiClient";
import { __resetPlaybackIntentForTests } from "./playbackIntent";
import { clearRestoreResume } from "./restoreResume";
import { getWatchResumeStart } from "../../utils/watchResume";
import { __resetPlaybackTimingForTests } from "../../lib/playbackTiming";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export function makeTrack(id: string): Track {
  return {
    id,
    title: `Title ${id}`,
    artist: `Artist ${id}`,
    streamUrl: `https://stream.example/${id}`,
  };
}

export function renderPlayback() {
  const updateQueueContext = vi.fn((track: Track) => track);
  const utils = renderHook(() =>
    usePlayerTrackPlayback("test-token", { updateQueueContext }),
  );
  return { ...utils, updateQueueContext };
}

// Starts handlePlayTrack and lets it reach the `await getValidToken` point.
// NOT async: returning the pending promise from an async helper would await it.
export function beginPlay(
  result: { current: ReturnType<typeof usePlayerTrackPlayback> },
  track: Track,
): Promise<void> | undefined {
  let playPromise: Promise<void> | undefined;
  act(() => {
    playPromise = result.current.handlePlayTrack(track);
  });
  return playPromise;
}

export function setupPlayerTrackPlaybackTest(): void {
  vi.clearAllMocks();
  localStorage.clear();
  __resetPlaybackIntentForTests();
  __resetPlaybackTimingForTests();
  clearRestoreResume();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
  vi.mocked(getWatchResumeStart).mockResolvedValue(undefined);
  usePlayerStore.setState({
    currentTrack: null,
    loadNonce: 0,
    isPlaying: false,
    isDownloading: false,
    playMode: "normal",
    originalQueue: [],
    playbackQueue: [],
    brokenTrackIds: [],
  });
}

export function cleanupPlayerTrackPlaybackTest(): void {
  vi.restoreAllMocks();
  localStorage.clear();
}
