// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { usePlayer } from "./usePlayer";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { getValidToken } from "../utils/apiClient";
import { __resetPlaybackIntentForTests } from "./player/playbackIntent";
import { clearRestoreResume } from "./player/restoreResume";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { __resetSource3PlaybackForTests } from "../utils/source3Playback";
import { showErrorToast } from "../utils/simpleToast";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));
vi.mock("../db/kv", () => ({ set: vi.fn(() => Promise.resolve()) }));
vi.mock("tauri-plugin-keepawake-api", () => ({
  start: vi.fn(() => Promise.resolve()),
  stop: vi.fn(() => Promise.resolve()),
}));
vi.mock("../utils/history", () => ({ recordPlay: vi.fn(() => Promise.resolve()) }));
vi.mock("../utils/metadata", () => ({
  getTrackMetadata: vi.fn(() => Promise.resolve({ duration: 200 })),
  metadataCache: new Map(),
}));
vi.mock("../utils/apiClient", () => ({
  getValidToken: vi.fn(() => Promise.resolve("test-token")),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock("../utils/streamPrefetcher", () => ({
  getPrefetchedStreamUrl: vi.fn(() => undefined),
  DRIVE_STREAM_PREFIX: "/drive-stream/",
  buildStreamUrl: vi.fn((id: string) => `/drive-stream/${id}`),
}));
vi.mock("../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));

const queueMock = vi.hoisted(() => ({
  handleNextTrack: vi.fn(),
  handlePrevTrack: vi.fn(),
  handleTogglePlayMode: vi.fn(),
  handleSetPlayMode: vi.fn(),
  updateQueueContext: vi.fn((track: Track) => track),
}));
vi.mock("./player/usePlayerQueue", () => ({ usePlayerQueue: () => queueMock }));
vi.mock("./player/usePlayerSession", () => ({ usePlayerSession: vi.fn() }));

const audioMock = vi.hoisted(() => ({
  getCurrentTime: vi.fn(() => 0),
  getDuration: vi.fn(() => 0),
  seek: vi.fn(),
  pause: vi.fn(),
  playTrack: vi.fn(),
  togglePlay: vi.fn(),
  on: vi.fn(() => vi.fn()),
  release: vi.fn(),
}));
vi.mock("../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));
vi.mock("./useMediaControls", () => ({ useMediaControls: vi.fn() }));

const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_ID = "ve3_abcdef1234567890abcdef12";
const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/v3/sid-1/entry.m3u8";
const SUBTITLE_URL = "http://127.0.0.1:45678/stream/cap-1/v3/sid-1/subtitle.vtt";

function makeTrack(): Track {
  return {
    id: `source3:${SHOW_ID}:${EPISODE_ID}`,
    title: "Tập 11",
    artist: "KK - Vietsub",
    streamUrl: "",
    source: "source3",
    mimeType: "video/mp4",
    originalName: "Tập 11.mp4",
    source3: {
      showId: SHOW_ID,
      episodeId: EPISODE_ID,
      epKey: "11",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetPlaybackIntentForTests();
  __resetSource3PlaybackForTests();
  clearRestoreResume();
  setHhpandaGateEnabled(true);
  vi.mocked(invoke).mockImplementation((command: string) => {
    if (command === "video_source_3_open_stream") {
      return Promise.resolve({
        url: STREAM_URL,
        engine: "hls",
        serverLabel: "KK - Vietsub",
        title: "Tập 11",
        subtitleUrl: SUBTITLE_URL,
      });
    }
    return Promise.resolve(undefined);
  });
  usePlayerStore.setState({
    currentTrack: null,
    loadNonce: 0,
    isPlaying: false,
    isDownloading: false,
    playMode: "normal",
    originalQueue: [],
    playbackQueue: [],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("usePlayer — Video source 3 resume without a Google token", () => {
  it("re-opens the stream and stores the local subtitle URL", async () => {
    usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: false });
    const { result } = renderHook(() => usePlayer(null));
    await act(async () => {
      await result.current.handleTogglePlay();
    });
    expect(getValidToken).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("video_source_3_open_stream", {
      episodeId: EPISODE_ID,
    });
    const current = usePlayerStore.getState().currentTrack;
    expect(current?.streamUrl).toBe(STREAM_URL);
    expect(current?.source3?.subtitle).toBe(SUBTITLE_URL);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: `source3:${SHOW_ID}:${EPISODE_ID}`, streamUrl: STREAM_URL }),
      undefined,
    );
  });

  it("does not invoke open_stream when the gate is off", async () => {
    setHhpandaGateEnabled(false);
    usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: false });
    const { result } = renderHook(() => usePlayer(null));
    await act(async () => {
      await result.current.handleTogglePlay();
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(showErrorToast).toHaveBeenCalledWith("source3.playback.gate_disabled");
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe("");
    expect(usePlayerStore.getState().isDownloading).toBe(false);
  });
});
