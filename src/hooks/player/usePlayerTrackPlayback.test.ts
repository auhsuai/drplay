// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import { usePlayerTrackPlayback } from "./usePlayerTrackPlayback";
import { PLAYER_STOP_EVENT } from "./usePlayerLifecycle";
import { usePlayerStore } from "../../store/playerStore";
import { getValidToken } from "../../utils/apiClient";
import { recordPlay } from "../../utils/history";
import { showErrorToast } from "../../utils/simpleToast";
import { stopPlaybackIfTrack } from "../../utils/stopPlayback";
import {
  __resetPlaybackIntentForTests,
  beginIntent,
  hasActiveUserIntent,
} from "./playbackIntent";
import { armRestoreResume, clearRestoreResume } from "./restoreResume";
import { getWatchResumeStart } from "../../utils/watchResume";
import {
  __resetPlaybackTimingForTests,
  snapshotPlaybackTimeline,
} from "../../lib/playbackTiming";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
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
  captureError: vi.fn(),
}));

vi.mock("../../utils/watchResume", () => ({
  getWatchResumeStart: vi.fn(),
}));

const audioMock = vi.hoisted(() => ({
  on: vi.fn(() => () => {}),
  release: vi.fn(),
  playTrack: vi.fn(),
}));

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeTrack(id: string): Track {
  return {
    id,
    title: `Title ${id}`,
    artist: `Artist ${id}`,
    streamUrl: `https://stream.example/${id}`,
  };
}

function renderPlayback() {
  const updateQueueContext = vi.fn((track: Track) => track);
  const utils = renderHook(() =>
    usePlayerTrackPlayback("test-token", { updateQueueContext }),
  );
  return { ...utils, updateQueueContext };
}

// Starts handlePlayTrack and lets it reach the `await getValidToken` point.
// NOT async: returning the pending promise from an async helper would await it.
function beginPlay(
  result: { current: ReturnType<typeof usePlayerTrackPlayback> },
  track: Track,
): Promise<void> | undefined {
  let playPromise: Promise<void> | undefined;
  act(() => {
    playPromise = result.current.handlePlayTrack(track);
  });
  return playPromise;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetPlaybackIntentForTests();
  __resetPlaybackTimingForTests();
  clearRestoreResume();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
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
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("usePlayerTrackPlayback — aborted attempts must not commit", () => {
  it("UTP-1: abort during getValidToken -> no setCurrentTrack/recordPlay on the stale attempt", async () => {
    const token = deferred<string | null>();
    vi.mocked(getValidToken).mockReturnValue(token.promise);
    const { result } = renderPlayback();

    const playPromise = beginPlay(result, makeTrack("t1"));
    expect(usePlayerStore.getState().isDownloading).toBe(true);

    // A newer click supersedes this attempt (same controller swap the hook does).
    act(() => {
      result.current.createAbortSignal();
    });

    await act(async () => {
      token.resolve("fresh-token");
      await playPromise;
    });

    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(recordPlay).not.toHaveBeenCalled();
  });

  it("UTP-2a: unmount during getValidToken clears the stuck isDownloading spinner", async () => {
    const token = deferred<string | null>();
    vi.mocked(getValidToken).mockReturnValue(token.promise);
    const { result, unmount } = renderPlayback();

    const playPromise = beginPlay(result, makeTrack("t1"));
    expect(usePlayerStore.getState().isDownloading).toBe(true);

    unmount();

    expect(usePlayerStore.getState().isDownloading).toBe(false);

    await act(async () => {
      token.resolve("fresh-token");
      await playPromise;
    });
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(recordPlay).not.toHaveBeenCalled();
  });

  it("UTP-2b: PLAYER_STOP_EVENT aborts the in-flight attempt (no commit/history after stop)", async () => {
    const token = deferred<string | null>();
    vi.mocked(getValidToken).mockReturnValue(token.promise);
    const { result } = renderPlayback();

    const playPromise = beginPlay(result, makeTrack("t1"));

    act(() => {
      window.dispatchEvent(new Event(PLAYER_STOP_EVENT));
    });

    await act(async () => {
      token.resolve("fresh-token");
      await playPromise;
    });

    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(recordPlay).not.toHaveBeenCalled();
  });
});

describe("usePlayerTrackPlayback — token refresh failure feedback", () => {
  it("UTP-3: getValidToken returns null -> shows player.playback_failed toast + clears spinner", async () => {
    vi.mocked(getValidToken).mockResolvedValue(null);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(showErrorToast).toHaveBeenCalledWith("player.playback_failed");
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(usePlayerStore.getState().currentTrack).toBeNull();
  });
});

describe("usePlayerTrackPlayback — isDownloading owner check (attempt supersede)", () => {
  it("UTP-4: superseded attempt must NOT clear the new attempt's spinner on its late abort", async () => {
    const tokenA = deferred<string | null>();
    const tokenB = deferred<string | null>();
    vi.mocked(getValidToken)
      .mockReturnValueOnce(tokenA.promise)
      .mockReturnValueOnce(tokenB.promise);
    const { result, unmount } = renderPlayback();

    const playA = beginPlay(result, makeTrack("t1"));
    // B supersedes A: same controller swap a second click performs.
    const playB = beginPlay(result, makeTrack("t2"));
    expect(usePlayerStore.getState().isDownloading).toBe(true);

    // A's token resolves late; A resumes with its signal already aborted.
    await act(async () => {
      tokenA.resolve("token-a");
      await playA;
    });

    // A must not touch the spinner now owned by B, and must not commit.
    expect(usePlayerStore.getState().isDownloading).toBe(true);
    expect(usePlayerStore.getState().currentTrack).toBeNull();

    // B still completes its own intent normally.
    await act(async () => {
      tokenB.resolve("token-b");
      await playB;
    });
    expect(usePlayerStore.getState().currentTrack?.id).toBe("t2");
    expect(usePlayerStore.getState().isDownloading).toBe(true);
    expect(recordPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t2" }),
    );

    // No RTL auto-cleanup in this suite (globals off): unmount so this hook's
    // pending defer cannot react to the next test's PLAYER_STOP_EVENT.
    unmount();
  });

  it("UTP-5: the current attempt aborted early (player-stop) clears its own spinner", async () => {
    const token = deferred<string | null>();
    vi.mocked(getValidToken).mockReturnValue(token.promise);
    const { result, unmount } = renderPlayback();

    const playPromise = beginPlay(result, makeTrack("t1"));
    expect(usePlayerStore.getState().isDownloading).toBe(true);

    act(() => {
      window.dispatchEvent(new Event(PLAYER_STOP_EVENT));
    });

    await act(async () => {
      token.resolve("fresh-token");
      await playPromise;
    });

    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(recordPlay).not.toHaveBeenCalled();
    unmount();
  });

  it("UTP-6: normal completion — defer fallback fire clears the spinner as before", async () => {
    vi.useFakeTimers();
    try {
      const { result, unmount } = renderPlayback();

      await act(async () => {
        await result.current.handlePlayTrack(makeTrack("t1"));
      });
      expect(usePlayerStore.getState().isDownloading).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(9_000);
        await Promise.resolve();
      });

      expect(usePlayerStore.getState().isDownloading).toBe(false);
      expect(usePlayerStore.getState().currentTrack?.id).toBe("t1");
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("usePlayerTrackPlayback — R3.1a intent controller (contracts a/b)", () => {
  it("(a) system intent during the token await does not invalidate the user play intent — commit still lands", async () => {
    const token = deferred<string | null>();
    vi.mocked(getValidToken).mockReturnValue(token.promise);
    const { result } = renderPlayback();

    const playPromise = beginPlay(result, makeTrack("t1"));
    expect(hasActiveUserIntent()).toBe(true);

    // Auto-advance tries to start while the user's click is awaiting its token.
    let system: ReturnType<typeof beginIntent> | undefined;
    act(() => {
      system = beginIntent("auto-advance");
    });
    expect(system?.isCurrent()).toBe(false);
    expect(system?.abortSignal.aborted).toBe(false);

    await act(async () => {
      token.resolve("fresh-token");
      await playPromise;
    });

    expect(usePlayerStore.getState().currentTrack?.id).toBe("t1");
    expect(recordPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
    );
    expect(hasActiveUserIntent()).toBe(false);
  });

  it("(b) delete/stop of the loaded track during an in-flight attempt → no resurrect (SC3)", async () => {
    const token = deferred<string | null>();
    vi.mocked(getValidToken).mockReturnValue(token.promise);
    const { result } = renderPlayback();

    // The file to delete is the loaded track and the user navigates onto it
    // again (next/prev wrap / queue click), so stopPlaybackIfTrack's guard
    // passes while the attempt is still awaiting the token.
    usePlayerStore.setState({ currentTrack: makeTrack("t1"), isPlaying: true });
    let playPromise: Promise<void> | undefined;
    act(() => {
      playPromise = result.current.handlePlayTrack(
        makeTrack("t1"),
        undefined,
        true,
      );
    });
    expect(usePlayerStore.getState().isDownloading).toBe(true);

    act(() => {
      stopPlaybackIfTrack("t1");
    });

    await act(async () => {
      token.resolve("fresh-token");
      await playPromise;
    });

    const state = usePlayerStore.getState();
    expect(state.currentTrack).toBeNull();
    expect(state.isPlaying).toBe(false);
    expect(state.isDownloading).toBe(false);
    expect(recordPlay).not.toHaveBeenCalled();
    expect(hasActiveUserIntent()).toBe(false);
  });
});

describe("usePlayerTrackPlayback — R3.5 engine command at the play intent commit", () => {
  it("commits the engine exactly once with the committed track and no start time", async () => {
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1", streamUrl: "/drive-stream/t1" }),
      undefined,
    );
  });

  it("stamps the click, token and commit stages of the timing timeline", async () => {
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("timing-1"));
    });

    const snap = snapshotPlaybackTimeline();
    expect(snap.trackId).toBe("timing-1");
    expect(snap.marks.intent).toBeDefined();
    expect(snap.marks.token).toBeDefined();
    expect(snap.marks.commit).toBeDefined();
    // The loadfile stage belongs to the engine (mpvAudio), not the hook.
    expect(snap.marks.loadfile).toBeUndefined();
    // A successful commit leaves the attempt open: the single log entry is
    // emitted later, by the first frame or the watchdog — never here.
    expect(snap.finished).toBe(false);
  });

  it("closes the timeline when a second click supersedes an in-flight attempt", async () => {
    const token = deferred<string | null>();
    vi.mocked(getValidToken).mockReturnValue(token.promise);
    const { result } = renderPlayback();

    const playPromise = beginPlay(result, makeTrack("timing-2"));
    expect(snapshotPlaybackTimeline().trackId).toBe("timing-2");

    // A newer click starts its own attempt before the first one resolves.
    const secondPromise = beginPlay(result, makeTrack("timing-3"));

    await act(async () => {
      token.resolve("fresh-token");
      await Promise.all([playPromise, secondPromise]);
    });

    const snap = snapshotPlaybackTimeline();
    expect(snap.trackId).toBe("timing-3");
    // No mark of the superseded attempt may leak into the live timeline.
    expect(snap.marks.commit).toBeDefined();
    expect(snap.attempt).toBeGreaterThan(1);
  });

  it("consumes the armed restore hint on the first play, then never again", async () => {
    armRestoreResume("t1", 12);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });
    expect(audioMock.playTrack).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "t1" }),
      12,
    );

    // Same-track click while paused = the engine's resume lane; the one-shot
    // hint was already consumed by the first play above.
    act(() => {
      usePlayerStore.setState({ isPlaying: false });
    });
    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(audioMock.playTrack).toHaveBeenCalledTimes(2);
    expect(audioMock.playTrack).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "t1" }),
      undefined,
    );
  });

  it("a superseded attempt never reaches the engine", async () => {
    const token = deferred<string | null>();
    vi.mocked(getValidToken).mockReturnValue(token.promise);
    const { result } = renderPlayback();

    const playPromise = beginPlay(result, makeTrack("t1"));
    act(() => {
      result.current.createAbortSignal();
    });

    await act(async () => {
      token.resolve("fresh-token");
      await playPromise;
    });

    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("a failed token refresh never reaches the engine", async () => {
    vi.mocked(getValidToken).mockResolvedValue(null);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });
});

describe("usePlayerTrackPlayback — resume from the last watched position", () => {
  it("a direct card click resumes from the stored playhead when the setting is on", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(getWatchResumeStart).toHaveBeenCalledWith("t1");
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      42,
    );
  });

  it("a direct card click starts at zero when the resume setting is off", async () => {
    localStorage.setItem("drplay_resume_from_last_position", "false");
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(getWatchResumeStart).not.toHaveBeenCalled();
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      undefined,
    );
  });

  it("a file with no stored playhead starts at zero", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(undefined);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(getWatchResumeStart).toHaveBeenCalledWith("t1");
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      undefined,
    );
  });

  it("auto next/prev never reads or applies the stored playhead", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"), undefined, true);
    });

    expect(getWatchResumeStart).not.toHaveBeenCalled();
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      undefined,
    );
  });

  it("a queue-panel selection is navigation but still resumes", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(
        makeTrack("t1"),
        undefined,
        true,
        [],
        undefined,
        true,
      );
    });

    expect(getWatchResumeStart).toHaveBeenCalledWith("t1");
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      42,
    );
  });

  it("the session restore hint wins over the stored playhead", async () => {
    armRestoreResume("t1", 12);
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      12,
    );
  });

  it("clicking the already-loaded paused track never seeks", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const loaded = makeTrack("t1");
    usePlayerStore.setState({ currentTrack: loaded, isPlaying: false });
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(getWatchResumeStart).not.toHaveBeenCalled();
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(loaded, undefined);
  });
});
