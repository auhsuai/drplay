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
import { __resetHhpandaPlaybackForTests } from "../utils/hhpandaPlayback";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("../db/kv", () => ({
  set: vi.fn(() => Promise.resolve()),
}));

vi.mock("tauri-plugin-keepawake-api", () => ({
  start: vi.fn(() => Promise.resolve()),
  stop: vi.fn(() => Promise.resolve()),
}));

vi.mock("../utils/history", () => ({
  recordPlay: vi.fn(() => Promise.resolve()),
}));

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
}));

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));

const queueMock = vi.hoisted(() => ({
  handleNextTrack: vi.fn(),
  handlePrevTrack: vi.fn(),
  handleTogglePlayMode: vi.fn(),
  handleSetPlayMode: vi.fn(),
  updateQueueContext: vi.fn((track: Track) => track),
}));

vi.mock("./player/usePlayerQueue", () => ({
  usePlayerQueue: () => queueMock,
}));

vi.mock("./player/usePlayerSession", () => ({
  usePlayerSession: vi.fn(),
}));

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

vi.mock("./useMediaControls", () => ({
  useMediaControls: vi.fn(),
}));

const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/hh/sid-1/entry.m3u8";

function makeHhpandaTrack(): Track {
  return {
    id: "hhpanda:show-a:tap-1",
    title: "Tập 1",
    artist: "Vietsub",
    streamUrl: "",
    source: "hhpanda",
    originalName: "Tập 1.mp4",
    hhpanda: {
      slug: "show-a",
      ep: "tap-1",
      sources: [
        {
          sv: 1,
          postId: "101",
          href: "https://hhpanda.st/watch/a/tap-1-sv1.html",
        },
      ],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetPlaybackIntentForTests();
  __resetHhpandaPlaybackForTests();
  clearRestoreResume();
  setHhpandaGateEnabled(true);
  vi.mocked(invoke).mockImplementation((command: string) => {
    if (command === "hhpanda_open_stream") {
      return Promise.resolve({
        url: STREAM_URL,
        engine: "pro",
        qtype: "pro",
        sv: 1,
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

describe("usePlayer — HHPanda resume without a Google token", () => {
  it("re-opens the stream when toggling play on a restored HHPanda track with empty streamUrl", async () => {
    usePlayerStore.setState({
      currentTrack: makeHhpandaTrack(),
      isPlaying: false,
    });
    const { result } = renderHook(() => usePlayer(null));

    await act(async () => {
      await result.current.handleTogglePlay();
    });

    expect(getValidToken).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("hhpanda_open_stream", {
      postId: "101",
      ep: "tap-1",
      sv: 1,
      quality: "1080",
    });
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_URL);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "hhpanda:show-a:tap-1",
        streamUrl: STREAM_URL,
      }),
      undefined,
    );
  });
});
