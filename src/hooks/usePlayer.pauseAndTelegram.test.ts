// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayer } from "./usePlayer";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { getValidToken } from "../utils/apiClient";
import { invoke } from "@tauri-apps/api/core";
import { __resetPlaybackIntentForTests } from "./player/playbackIntent";
import { clearRestoreResume } from "./player/restoreResume";
import { __resetPlaybackCommitSourceForTests, getLastPlaybackCommitSource } from "../store/playbackCommit";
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

describe("usePlayer pausePlaybackIfPlaying (editor tab entry path)", () => {
  beforeEach(() => {
    __resetPlaybackCommitSourceForTests();
  });

  it("playing track → pauses once via intent commit, keeps track/queues/loadNonce intact", () => {
    const track = makeTrack("pause-1");
    const queueA = [makeTrack("q1"), makeTrack("q2")];
    const original = [makeTrack("o1")];
    usePlayerStore.setState({
      currentTrack: track,
      isPlaying: true,
      loadNonce: 4,
      originalQueue: original,
      playbackQueue: queueA,
    });
    const { result } = renderHook(() => usePlayer("test-token"));

    act(() => {
      result.current.pausePlaybackIfPlaying();
    });

    expect(audioMock.pause).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(getLastPlaybackCommitSource()).toBe("intent");
    const state = usePlayerStore.getState();
    expect(state.isPlaying).toBe(false);
    expect(state.currentTrack).toEqual(track);
    expect(state.loadNonce).toBe(4);
    expect(state.originalQueue).toEqual(original);
    expect(state.playbackQueue).toEqual(queueA);
  });

  it("already paused → real no-op: no audio.pause/playTrack and no store commit", () => {
    const track = makeTrack("pause-2");
    const queueA = [makeTrack("q1")];
    usePlayerStore.setState({
      currentTrack: track,
      isPlaying: false,
      originalQueue: [track],
      playbackQueue: queueA,
    });
    const { result } = renderHook(() => usePlayer("test-token"));

    act(() => {
      result.current.pausePlaybackIfPlaying();
      result.current.pausePlaybackIfPlaying();
    });

    expect(audioMock.pause).not.toHaveBeenCalled();
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(getLastPlaybackCommitSource()).toBeNull();
    const state = usePlayerStore.getState();
    expect(state.isPlaying).toBe(false);
    expect(state.currentTrack).toEqual(track);
    expect(state.originalQueue).toEqual([track]);
    expect(state.playbackQueue).toEqual(queueA);
  });

  it("is idempotent when called repeatedly while playing — one pause, one isPlaying transition", () => {
    usePlayerStore.setState({
      currentTrack: makeTrack("pause-3"),
      isPlaying: true,
    });
    const { result } = renderHook(() => usePlayer("test-token"));
    const transitions: boolean[] = [];
    const unsubscribe = usePlayerStore.subscribe((state, prev) => {
      if (state.isPlaying !== prev.isPlaying) transitions.push(state.isPlaying);
    });

    act(() => {
      result.current.pausePlaybackIfPlaying();
      result.current.pausePlaybackIfPlaying();
    });
    unsubscribe();

    expect(audioMock.pause).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    expect(transitions).toEqual([false]);
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("playing while a resume intent awaits its token → aborts the intent, never commits late playback, pauses engine once", async () => {
    let resolveToken: ((token: string) => void) | undefined;
    vi.mocked(getValidToken).mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveToken = resolve;
      }),
    );
    const resumeTrack: Track = { ...makeTrack("pause-4"), streamUrl: "" };
    usePlayerStore.setState({
      currentTrack: resumeTrack,
      isPlaying: false,
    });
    const { result, unmount } = renderHook(() => usePlayer("test-token"));

    act(() => {
      void result.current.handleTogglePlay();
    });
    expect(usePlayerStore.getState().isDownloading).toBe(true);
    act(() => {
      usePlayerStore.setState({ isPlaying: true });
    });

    act(() => {
      result.current.pausePlaybackIfPlaying();
    });
    expect(audioMock.pause).toHaveBeenCalledTimes(1);
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(getLastPlaybackCommitSource()).toBe("intent");

    await act(async () => {
      resolveToken?.("fresh-token");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const state = usePlayerStore.getState();
    expect(state.isPlaying).toBe(false);
    expect(state.currentTrack?.streamUrl).toBe("");
    expect(state.loadNonce).toBe(0);
    expect(state.isDownloading).toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    unmount();
  });

  it("paused with a pending resume intent → aborts the pending resume without pausing/playing audio", async () => {
    let resolveToken: ((token: string) => void) | undefined;
    vi.mocked(getValidToken).mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveToken = resolve;
      }),
    );
    const resumeTrack: Track = { ...makeTrack("pause-5"), streamUrl: "" };
    usePlayerStore.setState({
      currentTrack: resumeTrack,
      isPlaying: false,
    });
    const { result, unmount } = renderHook(() => usePlayer("test-token"));

    act(() => {
      void result.current.handleTogglePlay();
    });
    act(() => {
      result.current.pausePlaybackIfPlaying();
    });

    await act(async () => {
      resolveToken?.("fresh-token");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const state = usePlayerStore.getState();
    expect(audioMock.pause).not.toHaveBeenCalled();
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    expect(state.isPlaying).toBe(false);
    expect(state.currentTrack?.streamUrl).toBe("");
    expect(state.loadNonce).toBe(0);
    expect(state.isDownloading).toBe(false);
    unmount();
  });
});

describe("usePlayer Telegram resume", () => {
  const invokeMock = vi.mocked(invoke);

  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation((command: string) => {
      if (command === "telegram_transfer_prepare") {
        return Promise.resolve({
          peerId: "-1001",
          messageId: 5,
          size: 12345,
          fileName: "song.flac",
          durationSecs: 180,
          bitrateBps: 320000,
          mimeType: "audio/flac",
        });
      }
      return Promise.resolve(undefined);
    });
  });

  function telegramCommands(name: string): Array<Record<string, unknown>> {
    return (
      invokeMock.mock.calls as unknown as Array<
        [string, Record<string, unknown> | undefined]
      >
    )
      .filter((call) => call[0] === name)
      .map((call) => call[1] ?? {});
  }

  it("resumes a Telegram track with no streamUrl without a Google token", async () => {
    const telegramTrack: Track = {
      id: "-1001:5",
      source: "telegram",
      title: "TG Song",
      artist: "TG Artist",
      streamUrl: "",
      originalName: "song.flac",
    };
    vi.mocked(getValidToken).mockResolvedValue(null);
    usePlayerStore.setState({
      currentTrack: telegramTrack,
      isPlaying: false,
    });
    const { result, unmount } = renderHook(() => usePlayer(null));

    await act(async () => {
      await result.current.handleTogglePlay();
    });

    expect(getValidToken).not.toHaveBeenCalled();
    expect(telegramCommands("telegram_transfer_prepare")).toEqual([
      { peerId: "-1001", messageId: 5 },
    ]);
    expect(telegramCommands("telegram_set_playback")).toEqual([
      { peerId: "-1001", messageId: 5 },
    ]);
    const state = usePlayerStore.getState();
    expect(state.currentTrack?.streamUrl).toBe("tg-stream://-1001/5");
    expect(state.isPlaying).toBe(true);
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("resumes a restored Telegram track (marker streamUrl) without a Google token and sets playback", async () => {
    const telegramTrack: Track = {
      id: "-1001:5",
      source: "telegram",
      title: "TG Song",
      artist: "TG Artist",
      streamUrl: "tg-stream://-1001/5",
      originalName: "song.flac",
    };
    vi.mocked(getValidToken).mockResolvedValue(null);
    usePlayerStore.setState({
      currentTrack: telegramTrack,
      isPlaying: false,
    });
    const { result, unmount } = renderHook(() => usePlayer(null));

    await act(async () => {
      await result.current.handleTogglePlay();
      await Promise.resolve();
    });

    expect(getValidToken).not.toHaveBeenCalled();
    expect(telegramCommands("telegram_set_playback")).toEqual([
      { peerId: "-1001", messageId: 5 },
    ]);
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "-1001:5" }),
      undefined,
    );
    unmount();
  });
});
