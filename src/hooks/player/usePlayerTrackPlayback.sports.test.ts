// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../types";
import { usePlayerTrackPlayback } from "./usePlayerTrackPlayback";
import { usePlayerStore } from "../../store/playerStore";
import { getValidToken } from "../../utils/apiClient";
import { recordPlay } from "../../utils/history";
import { showErrorToast } from "../../utils/simpleToast";
import { captureError } from "../../utils/errorLog";
import { setHhpandaGateEnabled } from "../../utils/hhpandaGate";
import { getWatchResumeStart } from "../../utils/watchResume";
import { __resetPlaybackIntentForTests } from "./playbackIntent";
import { clearRestoreResume } from "./restoreResume";
import { __resetPlaybackTimingForTests } from "../../lib/playbackTiming";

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
  getPrefetchedStreamUrl: vi.fn(() => undefined),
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
const STREAM_URL =
  "http://127.0.0.1:45678/stream/cap-1/sports/sid-1/entry.m3u8";

function makeSportsTrack(): Track {
  return {
    id: "sports-src:m1:ss_abc",
    title: "Real Madrid vs Arsenal",
    artist: "Premier League · Alpha",
    streamUrl: "",
    source: "sports",
    originalName: "Real Madrid vs Arsenal.mp4",
    sports: {
      matchId: "m1",
      sourceId: "ss_abc",
      sourceName: "Alpha",
      leagueName: "Premier League",
      homeTeam: "Real Madrid",
      awayTeam: "Arsenal",
      status: "live",
      clock: "34'",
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
  setHhpandaGateEnabled(true);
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
  setHhpandaGateEnabled(false);
});

describe("usePlayerTrackPlayback — live sports", () => {
  it("opens the stream through sports_open_stream and plays the local proxy URL without Recent", async () => {
    invokeMock.mockResolvedValue({
      url: STREAM_URL,
      matchId: "m1",
      sourceId: "ss_abc",
    });
    const { result } = renderPlayback(null);
    const track = makeSportsTrack();

    await act(async () => {
      await result.current.handlePlayTrack(track);
    });

    expect(invokeMock).toHaveBeenCalledWith("sports_open_stream", {
      matchId: "m1",
      sourceId: "ss_abc",
    });
    expect(getValidToken).not.toHaveBeenCalled();
    expect(getWatchResumeStart).not.toHaveBeenCalled();
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: track.id, streamUrl: STREAM_URL }),
      undefined,
    );
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_URL);
    expect(recordPlay).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().errorInfo).toBeNull();
  });

  it("surfaces a red/unavailable source as a clear error with match id and no playback", async () => {
    invokeMock.mockRejectedValue(
      "source_unavailable [source_id] source is red (unresolved_provider)",
    );
    const { result } = renderPlayback(null);

    await act(async () => {
      await result.current.handlePlayTrack(makeSportsTrack());
    });

    expect(showErrorToast).toHaveBeenCalledWith(
      "sports.playback.source_unavailable",
    );
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    expect(recordPlay).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(usePlayerStore.getState().errorInfo).toMatchObject({
      code: "sports_stream_error",
      message: "sports.playback.source_unavailable",
      sportsMatchId: "m1",
    });
    expect(vi.mocked(captureError)).toHaveBeenCalled();
  });
});
