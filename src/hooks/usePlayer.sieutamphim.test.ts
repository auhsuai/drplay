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
import { __resetStpPlaybackForTests } from "../utils/sieutamphimPlayback";
import { showErrorToast } from "../utils/simpleToast";
import { captureError } from "../utils/errorLog";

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
  showSuccessToast: vi.fn(),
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

const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/v2/sid-1/video.mp4";

function makeStpTrack(): Track {
  return {
    id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1",
    title: "Tập 1",
    artist: "hx",
    streamUrl: "",
    source: "sieutamphim",
    originalName: "Tập 1.mp4",
    stp: {
      slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      ep: "tap-1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetPlaybackIntentForTests();
  __resetStpPlaybackForTests();
  clearRestoreResume();
  setHhpandaGateEnabled(true);
  vi.mocked(invoke).mockImplementation((command: string) => {
    if (command === "video_source_2_open_stream") {
      return Promise.resolve({
        url: STREAM_URL,
        engine: "hx",
        server: "hx",
        quality: "1080p",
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

describe("usePlayer — SieuTamPhim resume without a Google token", () => {
  it("re-opens the stream when toggling play on a restored STP track with empty streamUrl", async () => {
    usePlayerStore.setState({
      currentTrack: makeStpTrack(),
      isPlaying: false,
    });
    const { result } = renderHook(() => usePlayer(null));

    await act(async () => {
      await result.current.handleTogglePlay();
    });

    expect(getValidToken).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("video_source_2_open_stream", {
      showId: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      ep: "tap-1",
      server: null,
      quality: null,
    });
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_URL);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1",
        streamUrl: STREAM_URL,
      }),
      undefined,
    );
  });

  it("does not invoke open_stream when the gate is off and clears loading", async () => {
    setHhpandaGateEnabled(false);
    usePlayerStore.setState({
      currentTrack: makeStpTrack(),
      isPlaying: false,
    });
    const { result } = renderHook(() => usePlayer(null));

    await act(async () => {
      await result.current.handleTogglePlay();
    });

    expect(invoke).not.toHaveBeenCalled();
    expect(getValidToken).not.toHaveBeenCalled();
    expect(showErrorToast).toHaveBeenCalledWith("stp.playback.gate_disabled");
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe("");
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("blocks legacy fallback tracks with a friendly toast and neutral resume-fail log", async () => {
    const fallback = makeStpTrack();
    fallback.stp = {
      slug: "vs2_0123456789abcdef",
      ep: "tap-1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    };
    usePlayerStore.setState({
      currentTrack: fallback,
      isPlaying: false,
    });
    const { result } = renderHook(() => usePlayer(null));

    await act(async () => {
      await result.current.handleTogglePlay();
    });

    expect(invoke).not.toHaveBeenCalled();
    expect(showErrorToast).toHaveBeenCalledWith("stp.playback.unavailable");
    const logged = JSON.stringify(vi.mocked(captureError).mock.calls);
    expect(logged).toContain("video-source-2-resume-fail: source_unavailable");
    expect(logged).not.toContain("stp-");
    expect(logged).not.toContain("invalid_input");
  });
});
