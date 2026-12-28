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
import { setHhpandaGateEnabled } from "../../utils/hhpandaGate";
import {
  __resetHhpandaPlaybackForTests,
  getCurrentHhpandaPlayback,
} from "../../utils/hhpandaPlayback";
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

const STREAM_A = "http://127.0.0.1:45678/stream/cap-1/hh/sid-a/entry.m3u8";
const STREAM_B = "http://127.0.0.1:45678/stream/cap-1/hh/sid-b/entry.m3u8";

function makeHhpandaTrack(
  ep: string,
  sources: Array<{ sv: 1 | 2; postId: string; href: string }> = [
    { sv: 1, postId: "101", href: `https://hhpanda.st/watch/a/${ep}-sv1.html` },
  ],
  overrides: Partial<Track> = {},
): Track {
  return {
    id: `hhpanda:show-a:${ep}`,
    title: ep,
    artist: "Vietsub",
    streamUrl: "",
    source: "hhpanda",
    mimeType: "video/mp4",
    originalName: `${ep}.mp4`,
    hhpanda: { slug: "show-a", ep, sources },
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
  __resetHhpandaPlaybackForTests();
  clearRestoreResume();
  audioMock.handlers.clear();
  audioMock.getCurrentTrackId.mockReturnValue(null);
  vi.mocked(getValidToken).mockResolvedValue("test-token");
  vi.mocked(getWatchResumeStart).mockResolvedValue(undefined);
  invokeMock.mockImplementation((command: string) => {
    if (command === "hhpanda_open_stream") {
      return Promise.resolve({
        url: STREAM_A,
        engine: "pro",
        qtype: "pro",
        sv: 1,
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

describe("usePlayerTrackPlayback — HHPanda tracks", () => {
  it("opens sv1 at 1080, plays the local relay URL without a Google token", async () => {
    setHhpandaGateEnabled(true);
    const { result } = renderPlayback(null);
    const track = makeHhpandaTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(invokeCalls("hhpanda_open_stream")).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "1080" },
    ]);
    const state = usePlayerStore.getState();
    expect(state.currentTrack).toMatchObject({
      id: "hhpanda:show-a:tap-1",
      source: "hhpanda",
      mimeType: "video/mp4",
      streamUrl: STREAM_A,
    });
    // Spinner clears on first-audio (same lifecycle as Drive/Telegram).
    act(() => {
      emitAudio("first-audio", { trackId: "hhpanda:show-a:tap-1" });
    });
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "hhpanda:show-a:tap-1",
        streamUrl: STREAM_A,
      }),
      undefined,
    );
    expect(mockedRecordPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "hhpanda:show-a:tap-1" }),
    );
  });

  it("uses sv2 when only the dubbed source exists", async () => {
    setHhpandaGateEnabled(true);
    invokeMock.mockResolvedValue({
      url: STREAM_B,
      engine: "tiktik",
      qtype: "tiktik",
      sv: 2,
    });
    const { result } = renderPlayback(null);
    const track = makeHhpandaTrack("tap-2", [
      {
        sv: 2,
        postId: "202",
        href: "https://hhpanda.st/watch/a/tap-2-sv2.html",
      },
    ]);

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(invokeCalls("hhpanda_open_stream")).toEqual([
      { postId: "202", ep: "tap-2", sv: 2, quality: "1080" },
    ]);
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_B);
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
  });

  it("falls back to auto quality when 1080 is unavailable", async () => {
    setHhpandaGateEnabled(true);
    invokeMock.mockImplementation((command: string, args) => {
      if (command === "hhpanda_open_stream") {
        const payload = args as { quality: string };
        if (payload.quality === "1080") {
          return Promise.reject(
            new Error("quality_unavailable [resolve]: no playable source"),
          );
        }
        return Promise.resolve({
          url: STREAM_A,
          engine: "tiktik",
          qtype: "tiktik",
          sv: 1,
        });
      }
      return Promise.resolve(undefined);
    });
    const { result } = renderPlayback(null);
    const track = makeHhpandaTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(invokeCalls("hhpanda_open_stream")).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "1080" },
      { postId: "101", ep: "tap-1", sv: 1, quality: "auto" },
    ]);
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_A);
    expect(getCurrentHhpandaPlayback()?.quality).toBe("auto");
  });

  it("shows an i18n error and clears loading when every candidate fails", async () => {
    setHhpandaGateEnabled(true);
    invokeMock.mockRejectedValue(
      new Error("quality_unavailable [resolve]: no playable source"),
    );
    const { result } = renderPlayback(null);
    const track = makeHhpandaTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "hhpanda.playback.quality_unavailable",
    );
    const state = usePlayerStore.getState();
    expect(state.currentTrack).toBeNull();
    expect(state.isDownloading).toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    expect(mockedRecordPlay).not.toHaveBeenCalled();
    expect(mockedCaptureError).toHaveBeenCalled();
  });

  it("does nothing (except a friendly toast) while the gate is off", async () => {
    setHhpandaGateEnabled(false);
    const { result } = renderPlayback("token");
    const track = makeHhpandaTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(invokeCalls("hhpanda_open_stream")).toEqual([]);
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "hhpanda.playback.gate_disabled",
    );
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("reports a light error for a HHPanda track missing metadata without crashing", async () => {
    setHhpandaGateEnabled(true);
    const { result } = renderPlayback(null);
    const track: Track = {
      id: "hhpanda:show-a:tap-1",
      title: "Tập 1",
      artist: "Vietsub",
      streamUrl: "",
      source: "hhpanda",
      originalName: "Tập 1.mp4",
    };

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(invokeCalls("hhpanda_open_stream")).toEqual([]);
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "hhpanda.playback.unavailable",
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
      if (command === "hhpanda_open_stream") {
        if (!proxyStarted) {
          return Promise.reject(new Error("stream proxy is not started"));
        }
        return Promise.resolve({
          url: STREAM_A,
          engine: "pro",
          qtype: "pro",
          sv: 1,
        });
      }
      return Promise.resolve(undefined);
    });
    const { result } = renderPlayback(null);
    const track = makeHhpandaTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(invokeCalls("stream_proxy_start")).toEqual([{}]);
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_A);
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
  });

  it("closes the previous HHPanda session when switching episodes", async () => {
    setHhpandaGateEnabled(true);
    invokeMock.mockImplementation((command: string) => {
      if (command === "hhpanda_open_stream") {
        const isSecond = usePlayerStore.getState().currentTrack !== null;
        return Promise.resolve({
          url: isSecond ? STREAM_B : STREAM_A,
          engine: "pro",
          qtype: "pro",
          sv: 1,
        });
      }
      return Promise.resolve(undefined);
    });
    const { result } = renderPlayback(null);
    const trackA = makeHhpandaTrack("tap-1");
    const trackB = makeHhpandaTrack("tap-2", [
      {
        sv: 1,
        postId: "102",
        href: "https://hhpanda.st/watch/a/tap-2-sv1.html",
      },
    ]);

    await act(async () => {
      await result.current.handlePlayTrack(trackA, [trackA, trackB]);
    });
    await act(async () => {
      await result.current.handlePlayTrack(trackB, [trackA, trackB]);
    });

    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_B);
    expect(invokeCalls("hhpanda_close_stream")).toEqual([{ url: STREAM_A }]);
    expect(audioMock.playTrack).toHaveBeenCalledTimes(2);
    expect(mockedRecordPlay).toHaveBeenCalledTimes(2);
  });

  it("releases the active HHPanda session on player stop", async () => {
    setHhpandaGateEnabled(true);
    const { result } = renderPlayback(null);
    const track = makeHhpandaTrack("tap-1");

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });
    expect(getCurrentHhpandaPlayback()).not.toBeNull();

    act(() => {
      window.dispatchEvent(new Event(PLAYER_STOP_EVENT));
    });

    expect(invokeCalls("hhpanda_close_stream")).toEqual([{ url: STREAM_A }]);
    expect(getCurrentHhpandaPlayback()).toBeNull();
  });
});
