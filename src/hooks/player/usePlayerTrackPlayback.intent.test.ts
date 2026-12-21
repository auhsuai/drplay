// @vitest-environment jsdom
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../store/playerStore";
import { getValidToken } from "../../utils/apiClient";
import { recordPlay } from "../../utils/history";
import { stopPlaybackIfTrack } from "../../utils/stopPlayback";
import {
  beginIntent,
  hasActiveUserIntent,
} from "./playbackIntent";
import { armRestoreResume } from "./restoreResume";
import { snapshotPlaybackTimeline } from "../../lib/playbackTiming";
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
