// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayer, PLAYER_STOP_EVENT } from "./usePlayer";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { guardAllowsAutoAdvance, noteFormatError, resetAdvanceGuard } from "../utils/playerError";
import { __resetPlaybackIntentForTests } from "./player/playbackIntent";
import { clearRestoreResume } from "./player/restoreResume";
import { makeTrack } from "./usePlayer.testUtils";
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
  captureError: vi.fn(),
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

const mediaControlsMock = vi.hoisted(() => ({
  options: null as {
    onTogglePlay: () => void;
    onNext: () => void;
    onPrev: () => void;
  } | null,
}));

vi.mock("./useMediaControls", () => ({
  useMediaControls: (options: {
    onTogglePlay: () => void;
    onNext: () => void;
    onPrev: () => void;
  }) => {
    mediaControlsMock.options = options;
  },
}));

function tripAdvanceGuard(): void {
  resetAdvanceGuard();
  const now = Date.now();
  noteFormatError(now);
  noteFormatError(now);
  noteFormatError(now);
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetPlaybackIntentForTests();
  clearRestoreResume();
  usePlayerStore.setState({
    currentTrack: null,
    loadNonce: 0,
    isPlaying: false,
    isDownloading: false,
    playMode: "normal",
    originalQueue: [],
    playbackQueue: [],
  });
  audioMock.getCurrentTime.mockReturnValue(0);
  audioMock.getDuration.mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("usePlayer media controls integration", () => {
  it("mount → useMediaControls nhận handler nối đúng queue (next/prev)", () => {
    renderHook(() => usePlayer("test-token"));

    expect(mediaControlsMock.options).not.toBeNull();

    act(() => {
      mediaControlsMock.options?.onNext();
    });
    expect(queueMock.handleNextTrack).toHaveBeenCalledTimes(1);

    act(() => {
      mediaControlsMock.options?.onPrev();
    });
    expect(queueMock.handlePrevTrack).toHaveBeenCalledTimes(1);
  });

  it("onTogglePlay khi paused (track có streamUrl) → resume qua handleTogglePlay → store isPlaying true", () => {
    usePlayerStore.setState({
      currentTrack: makeTrack("t1"),
      isPlaying: false,
    });
    renderHook(() => usePlayer("test-token"));

    act(() => {
      mediaControlsMock.options?.onTogglePlay();
    });
    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });

  it("F7-7: media key next reset advance guard (parity PlayerBar)", () => {
    renderHook(() => usePlayer("test-token"));
    tripAdvanceGuard();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(false);

    act(() => {
      mediaControlsMock.options?.onNext();
    });

    expect(queueMock.handleNextTrack).toHaveBeenCalledTimes(1);
    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
  });

  it("F7-7: media key prev reset advance guard (parity PlayerBar)", () => {
    renderHook(() => usePlayer("test-token"));
    tripAdvanceGuard();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(false);

    act(() => {
      mediaControlsMock.options?.onPrev();
    });

    expect(queueMock.handlePrevTrack).toHaveBeenCalledTimes(1);
    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
  });

  it("F7-7: media key play/pause reset advance guard (parity PlayerBar)", () => {
    renderHook(() => usePlayer("test-token"));
    tripAdvanceGuard();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(false);

    act(() => {
      mediaControlsMock.options?.onTogglePlay();
    });

    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
  });

  it("unmount usePlayer không throw (hook native vắng mặt trong jsdom)", () => {
    const { unmount } = renderHook(() => usePlayer("test-token"));
    unmount();
  });

  it("return shape: expose đủ API player cho UI (smoke)", () => {
    const { result } = renderHook(() => usePlayer("test-token"));

    expect(typeof result.current.handlePlayTrack).toBe("function");
    expect(typeof result.current.handleNextTrack).toBe("function");
    expect(typeof result.current.handlePrevTrack).toBe("function");
    expect(typeof result.current.handleTogglePlay).toBe("function");
    expect(typeof result.current.handleTogglePlayMode).toBe("function");
    expect(typeof result.current.handleSetPlayMode).toBe("function");
    expect(typeof result.current.setIsPlaying).toBe("function");
    expect(result.current.isPlaying).toBe(false);
    expect(result.current.currentTrack).toBeNull();
  });
});

describe("usePlayer broken-track reset on logout (Task D residual)", () => {
  it("PLAYER_STOP_EVENT → brokenTrackIds reset về [] (không sót sang session sau)", () => {
    renderHook(() => usePlayer("test-token"));

    act(() => {
      usePlayerStore.getState().markTrackBroken("broken-1");
      usePlayerStore.getState().markTrackBroken("broken-2");
    });
    expect(usePlayerStore.getState().brokenTrackIds).toEqual([
      "broken-1",
      "broken-2",
    ]);

    act(() => {
      window.dispatchEvent(new CustomEvent(PLAYER_STOP_EVENT));
    });
    expect(usePlayerStore.getState().brokenTrackIds).toEqual([]);
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(usePlayerStore.getState().originalQueue).toEqual([]);
    expect(usePlayerStore.getState().playbackQueue).toEqual([]);
  });
});

describe("usePlayer next-track prefetch", () => {
  it("play một track trong queue → KHÔNG phát request mạng nào cho track kế (sw.js no-store làm warm-cache prefetch vô nghĩa — đã bỏ)", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"), [
        makeTrack("t1"),
        makeTrack("t2"),
      ]);
    });

    const urls = fetchSpy.mock.calls
      .map((c) => (typeof c[0] === "string" ? c[0] : ""))
      .filter((u) => u.includes("/drive-stream/t2"));
    expect(urls).toHaveLength(0);
  });
});
