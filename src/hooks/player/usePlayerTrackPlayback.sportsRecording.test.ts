// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../types";
import { usePlayerTrackPlayback } from "./usePlayerTrackPlayback";
import { usePlayerStore } from "../../store/playerStore";
import { getValidToken } from "../../utils/apiClient";
import { recordPlay } from "../../utils/history";
import { getWatchResumeStart } from "../../utils/watchResume";
import { __resetPlaybackIntentForTests } from "./playbackIntent";
import { clearRestoreResume } from "./restoreResume";
import { __resetPlaybackTimingForTests } from "../../lib/playbackTiming";
import { isSportsTrack } from "../../utils/sportsRoot";

const audioMock = vi.hoisted(() => ({
  on: vi.fn(() => () => {}),
  release: vi.fn(),
  playTrack: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

vi.mock("../../db/kv", () => ({
  set: vi.fn(() => Promise.resolve()),
}));

vi.mock("tauri-plugin-keepawake-api", () => ({
  start: vi.fn(() => Promise.resolve()),
  stop: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../utils/history", () => ({
  recordPlay: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(() => Promise.resolve({ duration: 200 })),
  metadataCache: new Map(),
}));

vi.mock("../../utils/apiClient", () => ({
  getValidToken: vi.fn(() => Promise.resolve("test-token")),
}));

vi.mock("../../utils/streamPrefetcher", () => ({
  getPrefetchedStreamUrl: vi.fn(),
  buildStreamUrl: vi.fn((id: string) => `/drive-stream/${id}`),
}));

vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

vi.mock("../../utils/swPrefetch", () => ({
  prefetchTrackInServiceWorker: vi.fn(),
}));

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../utils/watchResume", () => ({
  getWatchResumeStart: vi.fn(),
}));

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

const invokeMock = vi.mocked(invoke);
const RECORDING_PATH =
  "D:\\Videos\\DrPlay Recordings\\2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts";

function makeRecordingTrack(): Track {
  return {
    id: `sports-recording:${RECORDING_PATH}`,
    title: "Man Utd vs Arsenal",
    artist: "Premier League · VN-GaVang",
    streamUrl: RECORDING_PATH,
    originalName: "2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts",
    size: 1024,
    sportsRecording: {
      path: RECORDING_PATH,
      displayName: "2027-01-02 Man Utd vs Arsenal - VN-GaVang",
      matchName: "Man Utd vs Arsenal",
      sourceName: "VN-GaVang",
      incomplete: false,
    },
  };
}

function renderPlayback(accessToken: string | null) {
  const updateQueueContext = vi.fn((track: Track) => track);
  const utils = renderHook(() =>
    usePlayerTrackPlayback(accessToken, { updateQueueContext }),
  );
  return { ...utils, updateQueueContext };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetPlaybackIntentForTests();
  __resetPlaybackTimingForTests();
  clearRestoreResume();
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
    errorInfo: null,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("usePlayerTrackPlayback — saved sports recording", () => {
  it("plays the local file through mpv, needs no Drive token, and records Recent", async () => {
    const { result } = renderPlayback(null);
    const track = makeRecordingTrack();

    await act(async () => {
      await result.current.handlePlayTrack(track);
    });

    expect(invokeMock).not.toHaveBeenCalledWith(
      "sports_open_stream",
      expect.anything(),
    );
    expect(getValidToken).not.toHaveBeenCalled();
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: track.id,
        streamUrl: RECORDING_PATH,
      }),
      undefined,
    );
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(
      RECORDING_PATH,
    );
    expect(isSportsTrack(usePlayerStore.getState().currentTrack ?? {})).toBe(
      false,
    );
    expect(recordPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: track.id, streamUrl: RECORDING_PATH }),
    );
    expect(usePlayerStore.getState().errorInfo).toBeNull();
  });
});
