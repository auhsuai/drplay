// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayer } from "./usePlayer";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { getValidToken } from "../utils/apiClient";
import { __resetPlaybackIntentForTests } from "./player/playbackIntent";
import { armRestoreResume, clearRestoreResume } from "./player/restoreResume";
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

describe("usePlayer resume intent ownership (R5b/RC-6) — user pause aborts in-flight resume", () => {
  const resumeTrack = (id: string): Track => ({
    ...makeTrack(id),
    streamUrl: "",
  });

  it("R6-1: user pause trong lúc resume await → attempt bị abort, KHÔNG commit, isPlaying giữ false, spinner clear", async () => {
    let resolveToken: ((token: string) => void) | undefined;
    vi.mocked(getValidToken).mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveToken = resolve;
      }),
    );
    usePlayerStore.setState({
      currentTrack: resumeTrack("r6-1"),
      isPlaying: false,
    });
    const { result, unmount } = renderHook(() => usePlayer("test-token"));

    act(() => {
      void result.current.handleTogglePlay();
    });
    expect(usePlayerStore.getState().isDownloading).toBe(true);

    // Engine/đường khác đẩy isPlaying=true trong lúc token còn pending → lần
    // toggle kế tiếp rơi vào else-branch và là một lệnh PAUSE của user.
    act(() => {
      usePlayerStore.setState({ isPlaying: true });
    });
    act(() => {
      void result.current.handleTogglePlay();
    });
    expect(usePlayerStore.getState().isPlaying).toBe(false);

    await act(async () => {
      resolveToken?.("fresh-token");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const state = usePlayerStore.getState();
    expect(state.isPlaying).toBe(false);
    expect(state.currentTrack?.streamUrl).toBe("");
    expect(state.loadNonce).toBe(0);
    expect(state.isDownloading).toBe(false);
    unmount();
  });

  it("R6-2: resume hoàn tất bình thường → commit URL + isPlaying true, spinner clear", async () => {
    usePlayerStore.setState({
      currentTrack: resumeTrack("r6-2"),
      isPlaying: false,
    });
    const { result, unmount } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handleTogglePlay();
    });

    const state = usePlayerStore.getState();
    expect(state.currentTrack?.streamUrl).toBe("/drive-stream/r6-2");
    expect(state.isPlaying).toBe(true);
    expect(state.loadNonce).toBe(1);
    expect(state.isDownloading).toBe(false);
    unmount();
  });

  it("R6-3: resume bị supersede → attempt cũ resolve muộn KHÔNG clear isDownloading của attempt mới", async () => {
    let resolveA: ((token: string) => void) | undefined;
    let resolveB: ((token: string) => void) | undefined;
    vi.mocked(getValidToken)
      .mockReturnValueOnce(
        new Promise<string>((resolve) => {
          resolveA = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<string>((resolve) => {
          resolveB = resolve;
        }),
      );
    usePlayerStore.setState({
      currentTrack: resumeTrack("r6-3"),
      isPlaying: false,
    });
    const { result, unmount } = renderHook(() => usePlayer("test-token"));

    act(() => {
      void result.current.handleTogglePlay();
    });
    act(() => {
      void result.current.handleTogglePlay();
    });
    expect(usePlayerStore.getState().isDownloading).toBe(true);

    await act(async () => {
      resolveA?.("token-a");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // A đã bị abort bởi attempt B → không commit, không clear spinner của B.
    expect(usePlayerStore.getState().isDownloading).toBe(true);
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe("");
    expect(usePlayerStore.getState().loadNonce).toBe(0);

    await act(async () => {
      resolveB?.("token-b");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(
      "/drive-stream/r6-3",
    );
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    unmount();
  });
});

describe("usePlayer — R3.5 engine commands at the resume/pause intent commit", () => {
  const resumeTrack = (id: string): Track => ({
    ...makeTrack(id),
    streamUrl: "",
  });

  it("resume commit (token path) → playTrack exactly once with the committed track, no startTime", async () => {
    usePlayerStore.setState({
      currentTrack: resumeTrack("r3-5a"),
      isPlaying: false,
    });
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handleTogglePlay();
    });

    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "r3-5a",
        streamUrl: "/drive-stream/r3-5a",
      }),
      undefined,
    );
  });

  it("restore hint: first resume after restore passes the armed position once, never again", async () => {
    armRestoreResume("r3-5b", 30);
    usePlayerStore.setState({
      currentTrack: resumeTrack("r3-5b"),
      isPlaying: false,
    });
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handleTogglePlay();
    });
    expect(audioMock.playTrack).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "r3-5b" }),
      30,
    );

    // pause then resume again → the one-shot hint is gone (start at 0 /
    // engine position, never the stale restore position).
    act(() => {
      void result.current.handleTogglePlay();
    });
    await act(async () => {
      await result.current.handleTogglePlay();
    });
    expect(audioMock.pause).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "r3-5b" }),
      undefined,
    );
  });

  it("pause commit → engine.pause exactly once, never playTrack", () => {
    usePlayerStore.setState({
      currentTrack: makeTrack("r3-5c"),
      isPlaying: true,
    });
    const { result } = renderHook(() => usePlayer("test-token"));

    act(() => {
      void result.current.handleTogglePlay();
    });

    expect(audioMock.pause).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("SMTC play (media controls path) → the same intent commit drives the engine once", () => {
    usePlayerStore.setState({
      currentTrack: makeTrack("r3-5d"),
      isPlaying: false,
    });
    renderHook(() => usePlayer("test-token"));

    act(() => {
      mediaControlsMock.options?.onTogglePlay();
    });

    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "r3-5d" }),
      undefined,
    );
  });
});
