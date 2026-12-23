// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { usePlayer } from "./usePlayer";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { prefetchTrackInServiceWorker } from "../utils/swPrefetch";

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

vi.mock("../utils/streamPrefetcher", () => ({
  getPrefetchedStreamUrl: vi.fn(() => undefined),
  DRIVE_STREAM_PREFIX: "/drive-stream/",
  buildStreamUrl: vi.fn((id: string) => `/drive-stream/${id}`),
}));

vi.mock("../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

vi.mock("../utils/swPrefetch", () => ({
  prefetchTrackInServiceWorker: vi.fn(),
}));

const queueMock = vi.hoisted(() => ({
  handleNextTrack: vi.fn(),
  handlePrevTrack: vi.fn(),
  handleTogglePlayMode: vi.fn(),
  updateQueueContext: vi.fn((track: Track) => track),
}));

vi.mock("./player/usePlayerQueue", () => ({
  usePlayerQueue: () => queueMock,
}));

vi.mock("./player/usePlayerSession", () => ({
  usePlayerSession: vi.fn(),
}));

type Handler = (payload?: unknown) => void;

const audioMock = vi.hoisted(() => {
  const handlers = new Map<string, Set<Handler>>();
  return {
    handlers,
    getCurrentTime: vi.fn(() => 0),
    getDuration: vi.fn(() => 0),
    getCurrentTrackId: vi.fn(() => null),
    seek: vi.fn(),
    pause: vi.fn(),
    playTrack: vi.fn(),
    togglePlay: vi.fn(),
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
  };
});

vi.mock("../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

function emitAudio(event: string, payload?: unknown): void {
  for (const h of [...(audioMock.handlers.get(event) ?? [])]) h(payload);
}

function makeTrack(id: string): Track {
  return {
    id,
    title: `Title ${id}`,
    artist: `Artist ${id}`,
    streamUrl: `https://stream.example/${id}`,
  };
}

function resetStoreWithQueue(queue: Track[]): void {
  usePlayerStore.setState({
    currentTrack: null,
    loadNonce: 0,
    isPlaying: false,
    isDownloading: false,
    playMode: "normal",
    originalQueue: [],
    playbackQueue: queue,
    brokenTrackIds: [],
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  audioMock.handlers.clear();
  audioMock.on.mockImplementation((event: string, handler: Handler) => {
    let set = audioMock.handlers.get(event);
    if (!set) {
      set = new Set();
      audioMock.handlers.set(event, set);
    }
    set.add(handler);
    return () => {
      audioMock.handlers.get(event)?.delete(handler);
    };
  });
  resetStoreWithQueue([]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("usePlayer SW prefetch removed for mpv/proxy playback (audit #10)", () => {
  it("first-audio NEVER sends PREFETCH_TRACK for a Drive next track (mpv reads the Rust proxy)", async () => {
    resetStoreWithQueue([makeTrack("t1"), makeTrack("t2")]);
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"), [makeTrack("t1")]);
    });

    const prefetch = vi.mocked(prefetchTrackInServiceWorker);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(prefetch).not.toHaveBeenCalled();

    await act(async () => {
      emitAudio("first-audio", undefined);
      emitAudio("first-audio", undefined);
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(prefetch).not.toHaveBeenCalled();
  });

  it("queue changes, track switch and repeat-all wrap never send PREFETCH_TRACK", async () => {
    resetStoreWithQueue([makeTrack("t-a"), makeTrack("t-b")]);
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t-a"), [
        makeTrack("t-a"),
      ]);
    });
    await act(async () => {
      emitAudio("first-audio", undefined);
      await vi.advanceTimersByTimeAsync(0);
    });

    act(() => {
      usePlayerStore.setState({
        playbackQueue: [makeTrack("t-a"), makeTrack("t-b"), makeTrack("t-c")],
        playMode: "repeat-all",
      });
    });
    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t-b"), [
        makeTrack("t-b"),
      ]);
    });
    await act(async () => {
      emitAudio("first-audio", undefined);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(vi.mocked(prefetchTrackInServiceWorker)).not.toHaveBeenCalled();
  });

  it("stuck track / error / unmount: never prefetches and deferred listeners are cleaned up", async () => {
    resetStoreWithQueue([makeTrack("t-um"), makeTrack("t-next")]);
    const { result, unmount } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t-um"), [
        makeTrack("t-um"),
      ]);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(vi.mocked(prefetchTrackInServiceWorker)).not.toHaveBeenCalled();

    unmount();
    await act(async () => {
      emitAudio("first-audio", undefined);
      emitAudio("error", { message: "x", code: "format_error" });
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(vi.mocked(prefetchTrackInServiceWorker)).not.toHaveBeenCalled();
    expect(audioMock.handlers.get("first-audio")?.size ?? 0).toBe(0);
    expect(audioMock.handlers.get("error")?.size ?? 0).toBe(0);
  });
});
