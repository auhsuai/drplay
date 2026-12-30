// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../types";
import { usePlayerTrackPlayback } from "./usePlayerTrackPlayback";
import { PLAYER_STOP_EVENT } from "./usePlayerLifecycle";
import { usePlayerStore } from "../../store/playerStore";
import { getValidToken } from "../../utils/apiClient";
import { recordPlay } from "../../utils/history";
import { showErrorToast } from "../../utils/simpleToast";
import { captureError } from "../../utils/errorLog";
import { getTrackMetadata } from "../../utils/metadata";
import {
  getPrefetchedStreamUrl,
  buildStreamUrl,
} from "../../utils/streamPrefetcher";
import { setHhpandaGateEnabled } from "../../utils/hhpandaGate";
import {
  __resetStpPlaybackForTests,
  getCurrentStpPlayback,
} from "../../utils/sieutamphimPlayback";
import { getWatchResumeStart } from "../../utils/watchResume";
import { __resetPlaybackIntentForTests } from "./playbackIntent";
import { clearRestoreResume } from "./restoreResume";
import { __resetPlaybackTimingForTests } from "../../lib/playbackTiming";

type Handler = (payload: unknown) => void;

const audioMock = vi.hoisted(() => {
  const handlers = new Map<string, Set<Handler>>();
  return {
    handlers,
    on: vi.fn((event: string, handler: Handler) => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(handler);
      return () => {
        handlers.get(event)?.delete(handler);
      };
    }),
    release: vi.fn(),
    playTrack: vi.fn(),
    getCurrentTrackId: vi.fn<() => string | null>(() => null),
  };
});

function emitAudio(event: string, payload?: unknown): void {
  for (const handler of [...(audioMock.handlers.get(event) ?? [])]) {
    handler(payload);
  }
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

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
const mockedGetValidToken = vi.mocked(getValidToken);
const mockedRecordPlay = vi.mocked(recordPlay);
const mockedShowErrorToast = vi.mocked(showErrorToast);
const mockedCaptureError = vi.mocked(captureError);
const mockedGetTrackMetadata = vi.mocked(getTrackMetadata);
const mockedGetPrefetched = vi.mocked(getPrefetchedStreamUrl);
const mockedBuildStreamUrl = vi.mocked(buildStreamUrl);

const STREAM_A = "http://127.0.0.1:45678/stream/cap-1/v2/sid-a/video.mp4";
const STREAM_B = "http://127.0.0.1:45678/stream/cap-1/v2/sid-b/video.mp4";

function makeStpTrack(ep: string, overrides: Partial<Track> = {}): Track {
  return {
    id: `stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:${ep}`,
    title: ep,
    artist: "hx",
    streamUrl: "",
    source: "sieutamphim",
    mimeType: "video/mp4",
    originalName: `${ep}.mp4`,
    stp: {
      slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      ep,
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    },
    ...overrides,
  };
}

function renderPlayback(accessToken: string | null) {
  const updateQueueContext = vi.fn((track: Track) => track);
  const utils = renderHook(() =>
    usePlayerTrackPlayback(accessToken, { updateQueueContext }),
  );
  return { ...utils, updateQueueContext };
}

function invokeCalls(command: string): Array<Record<string, unknown>> {
  return (
    invokeMock.mock.calls as unknown as Array<
      [string, Record<string, unknown> | undefined]
    >
  )
    .filter((call) => call[0] === command)
    .map((call) => call[1] ?? {});
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetPlaybackIntentForTests();
  __resetPlaybackTimingForTests();
  __resetStpPlaybackForTests();
  clearRestoreResume();
  audioMock.handlers.clear();
  audioMock.getCurrentTrackId.mockReturnValue(null);
  vi.mocked(getValidToken).mockResolvedValue("test-token");
  vi.mocked(getWatchResumeStart).mockResolvedValue(undefined);
  invokeMock.mockImplementation((command: string) => {
    if (command === "video_source_2_open_stream") {
      return Promise.resolve({
        url: STREAM_A,
        engine: "hx",
        server: "hx",
        quality: "1080p",
        title: "Tập 1",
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
    brokenTrackIds: [],
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("usePlayerTrackPlayback — SieuTamPhim tracks", () => {
  it("opens the relay stream without a Google token or Drive metadata/prefetch", async () => {
    setHhpandaGateEnabled(true);
    const { result } = renderPlayback(null);
    const track = makeStpTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedGetPrefetched).not.toHaveBeenCalled();
    expect(mockedBuildStreamUrl).not.toHaveBeenCalled();
    expect(invokeCalls("video_source_2_open_stream")).toEqual([
      {
        showId: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
        ep: "tap-1",
        server: null,
        quality: null,
      },
    ]);
    const state = usePlayerStore.getState();
    expect(state.currentTrack).toMatchObject({
      id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1",
      source: "sieutamphim",
      mimeType: "video/mp4",
      streamUrl: STREAM_A,
    });
    // Spinner clears on first-audio (same lifecycle as Drive/Telegram/HHPanda).
    act(() => {
      emitAudio("first-audio", { trackId: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1" });
    });
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1",
        streamUrl: STREAM_A,
      }),
      undefined,
    );
    expect(mockedRecordPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1" }),
    );
  });

  it("does nothing (except a friendly toast) while the gate is off", async () => {
    setHhpandaGateEnabled(false);
    const { result } = renderPlayback("token");
    const track = makeStpTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(invokeCalls("video_source_2_open_stream")).toEqual([]);
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "stp.playback.gate_disabled",
    );
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("reports a light error for a SieuTamPhim track missing stp metadata", async () => {
    setHhpandaGateEnabled(true);
    const { result } = renderPlayback(null);
    const track: Track = {
      id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1",
      title: "Tập 1",
      artist: "hx",
      streamUrl: "",
      source: "sieutamphim",
      originalName: "Tập 1.mp4",
    };

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(invokeCalls("video_source_2_open_stream")).toEqual([]);
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "stp.playback.unavailable",
    );
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(usePlayerStore.getState().isDownloading).toBe(false);
  });

  it("starts the stream proxy and retries once when it was not started", async () => {
    setHhpandaGateEnabled(true);
    let proxyStarted = false;
    invokeMock.mockImplementation((command: string) => {
      if (command === "stream_proxy_start") {
        proxyStarted = true;
        return Promise.resolve({ port: 45678, capability: "cap-1" });
      }
      if (command === "video_source_2_open_stream") {
        if (!proxyStarted) {
          return Promise.reject(new Error("stream proxy is not started"));
        }
        return Promise.resolve({
          url: STREAM_A,
          engine: "hx",
          server: "hx",
          quality: "1080p",
        });
      }
      return Promise.resolve(undefined);
    });
    const { result } = renderPlayback(null);
    const track = makeStpTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(invokeCalls("stream_proxy_start")).toEqual([{}]);
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_A);
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
  });

  it("shows the mapped i18n error, logs only the code and clears loading when open fails", async () => {
    setHhpandaGateEnabled(true);
    invokeMock.mockRejectedValue(
      new Error(
        "server_unavailable [resolve]: hx failed at https://secret.example; kp failed",
      ),
    );
    const { result } = renderPlayback(null);
    const track = makeStpTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "stp.playback.server_unavailable",
    );
    const state = usePlayerStore.getState();
    expect(state.currentTrack).toBeNull();
    expect(state.isDownloading).toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    expect(mockedRecordPlay).not.toHaveBeenCalled();
    expect(mockedCaptureError).toHaveBeenCalled();
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("server_unavailable");
    expect(logged).toContain("video-source-2-play-fail");
    expect(logged).not.toContain("stp-");
    expect(logged).not.toContain("secret.example");
  });

  it.each([
    [
      "quality_unavailable [hx]: no playable source",
      "stp.playback.quality_unavailable",
    ],
    [
      "resolve_failed [embed]: hx embed page HTTP 502",
      "stp.playback.resolve_failed",
    ],
    [
      "base_url_unavailable [base]: candidates exhausted",
      "stp.playback.base_url_unavailable",
    ],
    ["network_error [fetch]: timeout", "stp.playback.network_error"],
  ])("maps %s to %s without hanging loading", async (rustMessage, key) => {
    setHhpandaGateEnabled(true);
    invokeMock.mockRejectedValue(new Error(rustMessage));
    const { result } = renderPlayback(null);
    const track = makeStpTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(mockedShowErrorToast).toHaveBeenCalledWith(key);
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("closes the previous session when switching episodes", async () => {
    setHhpandaGateEnabled(true);
    invokeMock.mockImplementation((command: string) => {
      if (command === "video_source_2_open_stream") {
        const isSecond = usePlayerStore.getState().currentTrack !== null;
        return Promise.resolve({
          url: isSecond ? STREAM_B : STREAM_A,
          engine: "hx",
          server: "hx",
          quality: "1080p",
        });
      }
      return Promise.resolve(undefined);
    });
    const { result } = renderPlayback(null);
    const trackA = makeStpTrack("tap-1");
    const trackB = makeStpTrack("tap-2");

    await act(async () => {
      await result.current.handlePlayTrack(trackA, [trackA, trackB]);
    });
    await act(async () => {
      await result.current.handlePlayTrack(trackB, [trackA, trackB]);
    });

    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_B);
    expect(invokeCalls("video_source_2_close_stream")).toEqual([
      { url: STREAM_A },
    ]);
    expect(audioMock.playTrack).toHaveBeenCalledTimes(2);
    expect(mockedRecordPlay).toHaveBeenCalledTimes(2);
  });

  it("releases the active SieuTamPhim session on player stop", async () => {
    setHhpandaGateEnabled(true);
    const { result } = renderPlayback(null);
    const track = makeStpTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });
    expect(getCurrentStpPlayback()).not.toBeNull();

    act(() => {
      window.dispatchEvent(new Event(PLAYER_STOP_EVENT));
    });

    expect(invokeCalls("video_source_2_close_stream")).toEqual([
      { url: STREAM_A },
    ]);
    expect(getCurrentStpPlayback()).toBeNull();
  });
});
