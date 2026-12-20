// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayer, PLAYER_STOP_EVENT } from "./usePlayer";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { showErrorToast } from "../utils/simpleToast";
import { metadataCache, getTrackMetadata } from "../utils/metadata";
import type { CachedMetadata } from "../utils/metadata";
import { getValidToken } from "../utils/apiClient";
import { invoke } from "@tauri-apps/api/core";
import {
  guardAllowsAutoAdvance,
  noteFormatError,
  resetAdvanceGuard,
} from "../utils/playerError";
import { __resetPlaybackIntentForTests } from "./player/playbackIntent";
import { armRestoreResume, clearRestoreResume } from "./player/restoreResume";
import {
  __resetPlaybackCommitSourceForTests,
  getLastPlaybackCommitSource,
} from "../store/playbackCommit";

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

function makeTrack(id: string): Track {
  return {
    id,
    title: `Title ${id}`,
    artist: `Artist ${id}`,
    streamUrl: `https://stream.example/${id}`,
  };
}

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

describe("usePlayer pre-play streamUnplayable gate (P1)", () => {
  const gateTrack = (id: string): Track => ({ ...makeTrack(id), size: 2048 });

  const makeFlagged = (unplayable: boolean | undefined): CachedMetadata => ({
    title: "t",
    artist: "a",
    duration: 200,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    ...(unplayable !== undefined ? { streamUnplayable: unplayable } : {}),
  });

  beforeEach(() => {
    metadataCache.clear();
  });

  it("click lần 1 trên track cờ → bị chặn: không session, không isPlaying, có toast", async () => {
    metadataCache.set("gate-a", makeFlagged(true));
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handlePlayTrack(gateTrack("gate-a"), [
        gateTrack("gate-a"),
      ]);
    });

    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(vi.mocked(showErrorToast)).toHaveBeenCalledTimes(1);
  });

  it("click lần 2 ĐÚNG track vừa bị chặn → force phát bình thường (toast không lặp)", async () => {
    metadataCache.set("gate-b", makeFlagged(true));
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handlePlayTrack(gateTrack("gate-b"), [
        gateTrack("gate-b"),
      ]);
    });
    await act(async () => {
      await result.current.handlePlayTrack(gateTrack("gate-b"), [
        gateTrack("gate-b"),
      ]);
    });

    expect(usePlayerStore.getState().currentTrack?.id).toBe("gate-b");
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(vi.mocked(showErrorToast)).toHaveBeenCalledTimes(1);
  });

  it("phát track khác giữa chừng → ref reset, quay lại track cờ bị chặn lại từ đầu", async () => {
    metadataCache.set("gate-c", makeFlagged(true));
    metadataCache.set("gate-d", makeFlagged(undefined));
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handlePlayTrack(gateTrack("gate-c"), [
        gateTrack("gate-c"),
      ]);
    });
    await act(async () => {
      await result.current.handlePlayTrack(gateTrack("gate-d"), [
        gateTrack("gate-d"),
      ]);
    });
    await act(async () => {
      await result.current.handlePlayTrack(gateTrack("gate-c"), [
        gateTrack("gate-c"),
      ]);
    });

    expect(usePlayerStore.getState().currentTrack?.id).toBe("gate-d");
    expect(vi.mocked(showErrorToast)).toHaveBeenCalledTimes(2);
  });

  it("track không cờ → phát như cũ, không toast", async () => {
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handlePlayTrack(gateTrack("gate-e"), [
        gateTrack("gate-e"),
      ]);
    });

    expect(usePlayerStore.getState().currentTrack?.id).toBe("gate-e");
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(vi.mocked(showErrorToast)).not.toHaveBeenCalled();
  });

  it("isNavigation=true (auto-advance) bỏ qua gate → track cờ vẫn được phát thử", async () => {
    metadataCache.set("gate-f", makeFlagged(true));
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      await result.current.handlePlayTrack(
        gateTrack("gate-f"),
        undefined,
        true,
      );
    });

    expect(usePlayerStore.getState().currentTrack?.id).toBe("gate-f");
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(vi.mocked(showErrorToast)).not.toHaveBeenCalled();
  });
});

describe("usePlayer resume path — no streamUrl, paused (B14-1/B14-2)", () => {
  const resumeTrack = (id: string): Track => ({
    ...makeTrack(id),
    streamUrl: "",
  });

  it("B14-2: token resolve → commit NGAY (URL + triggerReload + isPlaying), không chờ metadata", async () => {
    vi.mocked(getTrackMetadata).mockReturnValueOnce(
      new Promise<never>(() => {}),
    );
    usePlayerStore.setState({
      currentTrack: resumeTrack("resume-1"),
      isPlaying: false,
    });
    const { result } = renderHook(() => usePlayer("test-token"));

    await act(async () => {
      void result.current.handleTogglePlay();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const state = usePlayerStore.getState();
    expect(state.currentTrack?.streamUrl).toBe("/drive-stream/resume-1");
    expect(state.isPlaying).toBe(true);
    expect(state.loadNonce).toBe(1);
  });

  it("B14-1: abort giữa token (STOP) → KHÔNG commit URL/triggerReload/isPlaying", async () => {
    let resolveToken: ((token: string) => void) | undefined;
    vi.mocked(getValidToken).mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveToken = resolve;
      }),
    );
    usePlayerStore.setState({
      currentTrack: resumeTrack("resume-2"),
      isPlaying: false,
    });
    const { result } = renderHook(() => usePlayer("test-token"));

    act(() => {
      void result.current.handleTogglePlay();
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent(PLAYER_STOP_EVENT));
      resolveToken?.("fresh-token");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const state = usePlayerStore.getState();
    expect(state.currentTrack).toBeNull();
    expect(state.isPlaying).toBe(false);
    expect(state.loadNonce).toBe(0);
  });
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
