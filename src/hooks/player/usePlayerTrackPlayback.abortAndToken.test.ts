// @vitest-environment jsdom
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_STOP_EVENT } from "./usePlayerLifecycle";
import { usePlayerStore } from "../../store/playerStore";
import { getValidToken } from "../../utils/apiClient";
import { recordPlay } from "../../utils/history";
import { showErrorToast } from "../../utils/simpleToast";
import {
  beginPlay,
  cleanupPlayerTrackPlaybackTest,
  deferred,
  makeTrack,
  renderPlayback,
  setupPlayerTrackPlaybackTest,
} from "./usePlayerTrackPlayback.testUtils";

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

beforeEach(() => {
  setupPlayerTrackPlaybackTest();
});

afterEach(() => {
  cleanupPlayerTrackPlaybackTest();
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
