// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { get } from "../../db/kv";
import { getValidToken } from "../../utils/apiClient";
import {
  getPrefetchedStreamUrl,
  buildStreamUrl,
} from "../../utils/streamPrefetcher";
import { captureError } from "../../utils/errorLog";
import { usePlayerSession, savePlayerSessionNow } from "./usePlayerSession";
import { PLAYER_STOP_EVENT } from "./usePlayerLifecycle";
import { clearRestoreResume, consumeRestoreResume } from "./restoreResume";
import { usePlayerStore } from "../../store/playerStore";
import { useAuthStore } from "../../store/authStore";
import { ACTIVE_ACCOUNT_KEY, USER_EMAIL_KEY } from "../../utils/storageKeys";
import type { Track } from "../../types";

vi.mock("../../db/kv", () => ({
  get: vi.fn(),
}));

vi.mock("../../utils/apiClient", () => ({
  getValidToken: vi.fn(),
}));

vi.mock("../../utils/streamPrefetcher", () => ({
  getPrefetchedStreamUrl: vi.fn(),
  DRIVE_STREAM_PREFIX: "/drive-stream/",
  buildStreamUrl: vi.fn(
    (fileId: string, name?: string) =>
      `/drive-stream/${fileId}${name ? "?ext=flac" : ""}`,
  ),
}));

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

// The per-file watch-position write is fire-and-forget from saveSession; the
// real implementation is Dexie-backed and covered by history.test.ts, so this
// file only asserts WHEN it is called and with WHICH pair.
const recordWatchPositionMock = vi.hoisted(() =>
  vi.fn<(trackId: string, position: number, duration: number) => Promise<void>>(
    () => Promise.resolve(),
  ),
);
vi.mock("../../utils/history", () => ({
  recordWatchPosition: recordWatchPositionMock,
}));

const audioMock = vi.hoisted(() => ({
  getCurrentTime: vi.fn(() => 0),
  getDuration: vi.fn(() => 0),
  getCurrentTrackId: vi.fn((): string | null => "t1"),
  playTrack: vi.fn(() => Promise.resolve()),
  on: vi.fn<(event: string, handler: () => void) => () => void>(() => () => {}),
}));

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

const storeSubscribeMock = vi.hoisted(() =>
  vi.fn(
    (
      _listener: (
        next: { currentTrack: Track | null },
        prev: { currentTrack: Track | null },
      ) => void,
    ) => {
      void _listener;
      return vi.fn();
    },
  ),
);

vi.mock("../../store/playerStore", () => ({
  usePlayerStore: {
    getState: vi.fn(() => ({ currentTrack: null })),
    subscribe: storeSubscribeMock,
  },
}));

const mockedGet = vi.mocked(get);
const mockedGetValidToken = vi.mocked(getValidToken);
const mockedGetPrefetchedStreamUrl = vi.mocked(getPrefetchedStreamUrl);
const mockedBuildStreamUrl = vi.mocked(buildStreamUrl);
const mockedCaptureError = vi.mocked(captureError);

const SESSION_STORAGE_KEY = "drplay_last_session";
const QUEUE_STORAGE_KEY = "drplay_queue";
const PLAYMODE_STORAGE_KEY = "drplay_playmode";

function makeTrack(id: string, queueItemId?: string): Track {
  return {
    id,
    title: `Title ${id}`,
    artist: "Artist",
    streamUrl: `https://stream.example/${id}`,
    ...(queueItemId ? { queueItemId } : {}),
  };
}

function makeHook() {
  const setCurrentTrack = vi.fn();
  const setOriginalQueue = vi.fn();
  const setPlaybackQueue = vi.fn();
  const setPlayMode = vi.fn();
  const triggerReload = vi.fn();
  const onHydrated = vi.fn();
  renderHook(() => {
    usePlayerSession(
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
      onHydrated,
    );
  });
  return {
    setCurrentTrack,
    setOriginalQueue,
    setPlaybackQueue,
    setPlayMode,
    triggerReload,
    onHydrated,
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: null });
  clearRestoreResume();
  mockedGet.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("test-token");
  mockedGetPrefetchedStreamUrl.mockReturnValue(undefined);
  // Default store state cho mọi test (tránh leak mockReturnValue giữa các test —
  // guard restore đọc getState() nên cần giá trị khởi tạo thật của store).
  vi.mocked(usePlayerStore.getState).mockReturnValue({
    currentTrack: null,
    isDownloading: false,
  } as unknown as ReturnType<typeof usePlayerStore.getState>);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("usePlayerSession restore (lock-behavior)", () => {
  it("A: không có session (localStorage rỗng + kv null) → không set state, không reload", async () => {
    makeHook();
    await flushMicrotasks();

    expect(mockedGet).toHaveBeenCalledWith(SESSION_STORAGE_KEY);
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("A2: không có session → onHydrated vẫn fire đúng 1 lần (gate mở, không deadlock persist) — F7-1", async () => {
    const { onHydrated } = makeHook();
    await flushMicrotasks();

    expect(onHydrated).toHaveBeenCalledTimes(1);
  });

  it("A3: restore chỉ commit track + triggerReload, KHÔNG auto-play sau reload", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 12, duration: 240 }),
    );
    mockedGet.mockResolvedValue(undefined);

    const { setCurrentTrack, triggerReload } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    expect(triggerReload).toHaveBeenCalledTimes(1);
    // The position is armed as a one-shot hint for the FIRST Play, not as an
    // automatic play after the reload.
    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("B: có session localStorage + kv queue + playmode shuffle → restore track + queue shuffle qua helper (head = restored track, đủ phần tử)", async () => {
    const queue = [
      makeTrack("t1", "q1"),
      makeTrack("t2", "q2"),
      makeTrack("t3", "q3"),
    ];
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: queue[0], time: 12, duration: 240 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) return Promise.resolve(queue);
      if (key === PLAYMODE_STORAGE_KEY) return Promise.resolve("shuffle");
      return Promise.resolve(undefined);
    });

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    // Deterministic Fisher-Yates: Math.random=0 → shuffle = reverse, cho queue còn lại [t2,t3]
    vi.spyOn(Math, "random").mockReturnValue(0);
    await flushMicrotasks();

    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("t1");
    expect(restored.streamUrl).toBe("/drive-stream/t1");
    expect(restored.restoreTime).toBe(12);
    expect(restored.restoreDuration).toBe(240);
    expect(restored.queueItemId).toBe("q1");

    expect(setOriginalQueue).toHaveBeenCalledWith(queue);

    const shuffled = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
    expect(shuffled).toHaveLength(3);
    expect(shuffled[0]).toBe(queue[0]);
    expect(shuffled.map((t) => t.id)).toEqual(["t1", "t3", "t2"]);

    expect(setPlayMode).toHaveBeenCalledWith("shuffle");
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });

  it("C: abort giữa restore (getValidToken reject AbortError) → không set state, không captureError", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 5, duration: 100 }),
    );
    mockedGetValidToken.mockRejectedValue(
      new DOMException("Aborted", "AbortError"),
    );

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).not.toHaveBeenCalled();
    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(setPlayMode).not.toHaveBeenCalled();
    expect(triggerReload).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("D: session corrupt (JSON sai) → fallback kv + vẫn restore đủ, không crash", async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, "not-valid-json{{{");
    const session = { track: makeTrack("t1", "q1"), time: 9, duration: 90 };
    mockedGet.mockImplementation((key: string) => {
      if (key === SESSION_STORAGE_KEY) return Promise.resolve(session);
      return Promise.resolve(undefined);
    });

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();

    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: expect.stringContaining(
          "session-corrupt",
        ) as unknown as string,
      }),
    );

    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("t1");
    expect(restored.restoreTime).toBe(9);
    expect(restored.restoreDuration).toBe(90);

    const playback = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
    expect(playback).toHaveLength(1);
    expect(playback[0]?.id).toBe("t1");

    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlayMode).not.toHaveBeenCalled();
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });
});

describe("usePlayerSession restore resume hint (F7-6/F8-8)", () => {
  it("Q: restore có time → arm ONE-SHOT resume hint, consume đúng 1 lần", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 12, duration: 240 }),
    );
    mockedGet.mockResolvedValue(undefined);

    const { setCurrentTrack } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    expect(consumeRestoreResume("t1")).toBe(12);
    expect(consumeRestoreResume("t1")).toBeUndefined();
  });

  it("R: restore không có time → không arm hint", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        track: makeTrack("t1", "q1"),
        duration: 240,
      }),
    );
    mockedGet.mockResolvedValue(undefined);

    const { setCurrentTrack } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    expect(consumeRestoreResume("t1")).toBeUndefined();
  });
});

describe("usePlayerSession restore URL (buildStreamUrl delegation)", () => {
  it("I: originalName playable (flac) → streamUrl qua buildStreamUrl(id, originalName) mang ?ext=", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        track: { ...makeTrack("t1", "q1"), originalName: "song.flac" },
        time: 12,
        duration: 240,
      }),
    );
    mockedGet.mockResolvedValue(undefined);

    const { setCurrentTrack, triggerReload } = makeHook();
    await flushMicrotasks();

    expect(mockedBuildStreamUrl).toHaveBeenCalledWith("t1", "song.flac");
    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.streamUrl).toBe("/drive-stream/t1?ext=flac");
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });

  it("J: originalName không có → streamUrl qua buildStreamUrl không mang ?ext=", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 12, duration: 240 }),
    );
    mockedGet.mockResolvedValue(undefined);

    const { setCurrentTrack, triggerReload } = makeHook();
    await flushMicrotasks();

    expect(mockedBuildStreamUrl).toHaveBeenCalledWith("t1", undefined);
    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.streamUrl).toBe("/drive-stream/t1");
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });

  it("restores a Track saved WITHOUT modifiedTime (an older persisted session)", async () => {
    // `Track` is stored verbatim in the session payload. `modifiedTime` was
    // added later, so a session written by an older build simply has no such
    // key — that must restore normally (optional field, no migration) and the
    // chapter cache then falls back to its "unknown" component.
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 12, duration: 240 }),
    );
    mockedGet.mockResolvedValue(undefined);

    const { setCurrentTrack } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("t1");
    expect(restored.modifiedTime).toBeUndefined();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("carries modifiedTime through the restore (the chapter cache keeps its version)", async () => {
    // The restore object is rebuilt field by field around a spread; a version
    // field lost here would leave every resumed file on the "unknown" cache key.
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        track: {
          ...makeTrack("t1", "q1"),
          modifiedTime: "2026-05-01T00:00:00.000Z",
        },
        time: 12,
        duration: 240,
      }),
    );
    mockedGet.mockResolvedValue(undefined);

    const { setCurrentTrack } = makeHook();
    await flushMicrotasks();

    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.modifiedTime).toBe("2026-05-01T00:00:00.000Z");
  });
});

describe("usePlayerSession upgrades (new lock/guard tests)", () => {
  it("E: kv playmode rác → setPlayMode không gọi với giá trị rác + captureError session-playmode-corrupt (UPGRADE 3)", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 5, duration: 100 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === PLAYMODE_STORAGE_KEY) return Promise.resolve("rubbish");
      return Promise.resolve(undefined);
    });

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();

    expect(setPlayMode).not.toHaveBeenCalled();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: expect.stringContaining(
          "session-playmode-corrupt",
        ) as unknown as string,
      }),
    );
    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlaybackQueue).toHaveBeenCalledTimes(1);
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });

  it("F: pagehide listener được đăng ký cùng beforeunload + remove đối xứng khi unmount (UPGRADE 4)", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const { unmount } = renderHook(() => {
      usePlayerSession(vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn());
    });

    expect(addSpy.mock.calls.some((c) => c[0] === "beforeunload")).toBe(true);
    expect(addSpy.mock.calls.some((c) => c[0] === "pagehide")).toBe(true);

    unmount();
    expect(removeSpy.mock.calls.some((c) => c[0] === "beforeunload")).toBe(
      true,
    );
    expect(removeSpy.mock.calls.some((c) => c[0] === "pagehide")).toBe(true);
  });

  it("G: localStorage.setItem throw → captureError session-save-fail, không crash (UPGRADE 2)", () => {
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("t1", "q1"),
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(10);
    vi.mocked(audioMock.getDuration).mockReturnValue(240);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    makeHook();
    const pauseHandler = audioMock.on.mock.calls.find(
      (c) => c[0] === "pause",
    )?.[1];
    expect(pauseHandler).toBeTypeOf("function");
    act(() => {
      pauseHandler?.();
    });

    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "usePlayerSession",
        message: expect.stringContaining(
          "session-save-fail",
        ) as unknown as string,
      }),
    );
  });

  it("H: kv get queue throw → không set state nào + captureError session-load-failed (lock UPGRADE 6)", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 5, duration: 100 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY)
        return Promise.reject(new Error("idb fail"));
      return Promise.resolve(undefined);
    });

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).not.toHaveBeenCalled();
    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(setPlayMode).not.toHaveBeenCalled();
    expect(triggerReload).not.toHaveBeenCalled();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "usePlayerSession",
        message: expect.stringContaining(
          "session-load-failed",
        ) as unknown as string,
      }),
    );
  });
});

describe("usePlayerSession queue element validation (B16-4)", () => {
  it("K: queue [null] + shuffle → drop invalid, không crash, restore track hợp lệ vẫn chạy", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 5, duration: 100 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) return Promise.resolve([null]);
      if (key === PLAYMODE_STORAGE_KEY) return Promise.resolve("shuffle");
      return Promise.resolve(undefined);
    });

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();

    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: "session-queue-dropped-invalid: 1",
      }),
    );
    expect(setOriginalQueue).not.toHaveBeenCalled();
    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("t1");
    const playback = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
    expect(playback).toHaveLength(1);
    expect(playback[0]).toBe(restored);
    expect(setPlayMode).toHaveBeenCalledWith("shuffle");
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });

  it.each([42, "rubbish", {}])(
    "L: queue [%j] không phải object có id string → drop + không set originalQueue",
    async (rubbish) => {
      localStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({
          track: makeTrack("t1", "q1"),
          time: 5,
          duration: 100,
        }),
      );
      mockedGet.mockImplementation((key: string) => {
        if (key === QUEUE_STORAGE_KEY) return Promise.resolve([rubbish]);
        return Promise.resolve(undefined);
      });

      const {
        setCurrentTrack,
        setOriginalQueue,
        setPlaybackQueue,
        triggerReload,
      } = makeHook();
      await flushMicrotasks();

      expect(mockedCaptureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          source: "playerPersistence",
          message: "session-queue-dropped-invalid: 1",
        }),
      );
      expect(setOriginalQueue).not.toHaveBeenCalled();
      const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
      expect(restored.id).toBe("t1");
      const playback = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
      expect(playback).toHaveLength(1);
      expect(playback[0]).toBe(restored);
      expect(triggerReload).toHaveBeenCalledTimes(1);
    },
  );

  it("M: queue [rác, track hợp lệ] → filter giữ nguyên reference track hợp lệ", async () => {
    const valid = makeTrack("t2", "q2");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 5, duration: 100 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) return Promise.resolve([null, valid]);
      return Promise.resolve(undefined);
    });

    const { setOriginalQueue, setPlaybackQueue, triggerReload } = makeHook();
    await flushMicrotasks();

    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: "session-queue-dropped-invalid: 1",
      }),
    );
    const original = setOriginalQueue.mock.calls[0]?.[0] as Track[];
    expect(original).toHaveLength(1);
    expect(original[0]).toBe(valid);
    const playback = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
    expect(playback).toHaveLength(1);
    expect(playback[0]).toBe(valid);
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });
});

describe("usePlayerSession restore race (user intent guard)", () => {
  it("N: user click bài trong lúc restore đang await → bỏ toàn bộ commit (queue + track)", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 5, duration: 100 }),
    );
    mockedGet.mockResolvedValue(undefined);
    let resolveToken: (token: string) => void = () => {};
    mockedGetValidToken.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveToken = resolve;
        }),
    );

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();
    expect(mockedGetValidToken).toHaveBeenCalledTimes(1);

    // user click bài khác trong lúc restore còn chờ token
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("user-click"),
      isDownloading: false,
    } as unknown as ReturnType<typeof usePlayerStore.getState>);

    resolveToken("test-token");
    await flushMicrotasks();

    expect(setCurrentTrack).not.toHaveBeenCalled();
    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(setPlayMode).not.toHaveBeenCalled();
    expect(triggerReload).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
    // An aborted restore must not leave a resume hint armed for a track it
    // never committed (F7-6/F8-8).
    expect(consumeRestoreResume("t1")).toBeUndefined();
  });

  it("O: user đang load (isDownloading=true) khi restore resolve → bỏ toàn bộ commit", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 5, duration: 100 }),
    );
    mockedGet.mockResolvedValue(undefined);
    let resolveToken: (token: string) => void = () => {};
    mockedGetValidToken.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveToken = resolve;
        }),
    );

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();
    expect(mockedGetValidToken).toHaveBeenCalledTimes(1);

    // user vừa bắt đầu một lượt load (isDownloading) trong lúc restore await
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: null,
      isDownloading: true,
    } as unknown as ReturnType<typeof usePlayerStore.getState>);

    resolveToken("test-token");
    await flushMicrotasks();

    expect(setCurrentTrack).not.toHaveBeenCalled();
    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(setPlayMode).not.toHaveBeenCalled();
    expect(triggerReload).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("P: user không tương tác (currentTrack=null, isDownloading=false) → restore commit đủ như cũ", async () => {
    const queue = [makeTrack("t1", "q1"), makeTrack("t2", "q2")];
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: queue[0], time: 7, duration: 120 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) return Promise.resolve(queue);
      if (key === PLAYMODE_STORAGE_KEY) return Promise.resolve("normal");
      return Promise.resolve(undefined);
    });
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: null,
      isDownloading: false,
    } as unknown as ReturnType<typeof usePlayerStore.getState>);

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();

    expect(setOriginalQueue).toHaveBeenCalledWith(queue);
    expect(setPlaybackQueue).toHaveBeenCalledTimes(1);
    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("t1");
    expect(restored.restoreTime).toBe(7);
    expect(setPlayMode).toHaveBeenCalledWith("normal");
    expect(triggerReload).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });
});

describe("usePlayerSession restore lifecycle (SC1 — no commit after teardown)", () => {
  it("S: PLAYER_STOP_EVENT (logout) trong lúc restore await → bỏ toàn bộ commit + không arm resume hint", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 5, duration: 100 }),
    );
    mockedGet.mockResolvedValue(undefined);
    let resolveToken: (token: string) => void = () => {};
    mockedGetValidToken.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveToken = resolve;
        }),
    );

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();
    expect(mockedGetValidToken).toHaveBeenCalledTimes(1);

    // Teardown (logout) fires while the restore is still awaiting its token:
    // the controller must be invalidated, not merely out-guarded by the store
    // (teardown clears the store, so the emptiness guard is moot).
    act(() => {
      window.dispatchEvent(new Event(PLAYER_STOP_EVENT));
    });

    resolveToken("test-token");
    await flushMicrotasks();

    expect(setCurrentTrack).not.toHaveBeenCalled();
    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(setPlayMode).not.toHaveBeenCalled();
    expect(triggerReload).not.toHaveBeenCalled();
    expect(consumeRestoreResume("t1")).toBeUndefined();
  });

  it("T: stop chỉ vô hiệu restore đang bay — mount kế tiếp (login lại) vẫn restore bình thường", async () => {
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: makeTrack("t1", "q1"), time: 5, duration: 100 }),
    );
    mockedGet.mockResolvedValue(undefined);
    let resolveToken: (token: string) => void = () => {};
    mockedGetValidToken.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveToken = resolve;
        }),
    );

    makeHook();
    await flushMicrotasks();
    act(() => {
      window.dispatchEvent(new Event(PLAYER_STOP_EVENT));
    });
    resolveToken("test-token");
    await flushMicrotasks();

    // Session mới (login lại) mount controller mới: abort của session cũ
    // không được rò sang.
    const { setCurrentTrack, triggerReload } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });
});

describe("usePlayerSession save identity (R2.1 — no {track B, time A} pairs)", () => {
  function savedSession(): { track?: Track; time?: number } | null {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as { track?: Track; time?: number }) : null;
  }

  function saveHandlers() {
    return {
      time: audioMock.on.mock.calls.find((c) => c[0] === "timeupdate")?.[1] as
        ((payload?: unknown) => void) | undefined,
      pause: audioMock.on.mock.calls.find((c) => c[0] === "pause")?.[1] as
        ((payload?: unknown) => void) | undefined,
      ended: audioMock.on.mock.calls.find((c) => c[0] === "ended")?.[1] as
        ((payload?: unknown) => void) | undefined,
    };
  }

  beforeEach(() => {
    // Deterministic throttle clock: the event-driven save is time-gated at 5s
    // and performance.now() is wall-clock in jsdom (may still be < 5s here).
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("t1", "q1"),
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(10);
    vi.mocked(audioMock.getDuration).mockReturnValue(240);
  });

  it("timeupdate of another track (engine still on A) skips the save — no {t1, timeA}", () => {
    makeHook();
    const { time } = saveHandlers();

    act(() => {
      time?.({ trackId: "t2", attempt: 9 });
    });
    expect(savedSession()).toBeNull();

    act(() => {
      time?.({ trackId: "t1", attempt: 1 });
    });
    expect(savedSession()).toMatchObject({ time: 10 });
    expect(savedSession()?.track?.id).toBe("t1");
  });

  it("pause of another track skips the forced save; its own pause saves", () => {
    makeHook();
    const { pause } = saveHandlers();

    act(() => {
      pause?.({ trackId: "t2", attempt: 9 });
    });
    expect(savedSession()).toBeNull();

    act(() => {
      pause?.({ trackId: "t1", attempt: 1 });
    });
    expect(savedSession()).toMatchObject({ time: 10 });
  });

  it("ended of another track skips the forced save; its own ended saves the final position", () => {
    makeHook();
    const { ended } = saveHandlers();

    act(() => {
      ended?.({ trackId: "t2", attempt: 9 });
    });
    expect(savedSession()).toBeNull();

    act(() => {
      ended?.({ trackId: "t1", attempt: 1 });
    });
    expect(savedSession()).toMatchObject({ time: 10 });
  });

  it("untagged events (older sender) keep legacy behavior", () => {
    makeHook();
    const { time } = saveHandlers();

    act(() => {
      time?.();
    });
    expect(savedSession()).toMatchObject({ time: 10 });
  });
});

describe("usePlayerSession save identity (SC6 — store/engine pair)", () => {
  function savedSession(): { track?: Track; time?: number } | null {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as { track?: Track; time?: number }) : null;
  }

  function pauseHandler() {
    return audioMock.on.mock.calls.find((c) => c[0] === "pause")?.[1] as
      ((payload?: unknown) => void) | undefined;
  }

  beforeEach(() => {
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("t1", "q1"),
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(30);
    vi.mocked(audioMock.getDuration).mockReturnValue(240);
  });

  it("U: engine còn ở track cũ (untagged event) → skip save, không ghi {t1, time_A}; khi engine sang t1 thì save lại bình thường", () => {
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("t0");

    makeHook();
    act(() => {
      // Untagged: passes the R2.1 event filter, so this pins the SAVE-layer
      // guard independently of the subscription filter.
      pauseHandler()?.();
    });
    expect(savedSession()).toBeNull();

    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("t1");
    act(() => {
      pauseHandler()?.();
    });
    expect(savedSession()).toMatchObject({ time: 30 });
    expect(savedSession()?.track?.id).toBe("t1");
  });

  it("V: engine khớp store → save ghi đúng cặp {t1, time}", () => {
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("t1");

    makeHook();
    act(() => {
      pauseHandler()?.();
    });

    expect(savedSession()).toMatchObject({ time: 30 });
    expect(savedSession()?.track?.id).toBe("t1");
  });
});

describe("usePlayerSession force save (reload bridge)", () => {
  function savedSession(): { track?: Track; time?: number } | null {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as { track?: Track; time?: number }) : null;
  }

  function pauseHandler() {
    return audioMock.on.mock.calls.find((c) => c[0] === "pause")?.[1] as
      ((payload?: unknown) => void) | undefined;
  }

  it("savePlayerSessionNow bypasses the 5s throttle and writes the freshest engine clock", () => {
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("t1", "q1"),
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("t1");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(10);
    vi.mocked(audioMock.getDuration).mockReturnValue(240);

    makeHook();
    act(() => {
      pauseHandler()?.();
    });
    expect(savedSession()).toMatchObject({ time: 10 });

    vi.mocked(audioMock.getCurrentTime).mockReturnValue(42);
    // Still inside the throttle window: only the forced path may write now.
    act(() => {
      savePlayerSessionNow();
    });

    expect(savedSession()).toMatchObject({ time: 42 });
  });

  it("keeps the existing guards: no empty write, no foreign-track write", () => {
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("t1", "q1"),
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    vi.mocked(audioMock.getDuration).mockReturnValue(0);
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(0);

    makeHook();
    act(() => {
      savePlayerSessionNow();
    });
    expect(savedSession()).toBeNull();

    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("t0");
    vi.mocked(audioMock.getDuration).mockReturnValue(240);
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(30);
    act(() => {
      savePlayerSessionNow();
    });
    expect(savedSession()).toBeNull();
  });

  it("a late save after unmount is a no-op (bridge cleared with identity)", () => {
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("t1", "q1"),
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("t1");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(10);
    vi.mocked(audioMock.getDuration).mockReturnValue(240);

    const { unmount } = renderHook(() => {
      usePlayerSession(vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn());
    });
    unmount();

    act(() => {
      savePlayerSessionNow();
    });
    expect(savedSession()).toBeNull();
  });
});

describe("usePlayerSession watch-position fan-out (Recent Files bar)", () => {
  function pauseHandler() {
    return audioMock.on.mock.calls.find((c) => c[0] === "pause")?.[1] as
      ((payload?: unknown) => void) | undefined;
  }

  beforeEach(() => {
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("t1", "q1"),
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("t1");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(95);
    vi.mocked(audioMock.getDuration).mockReturnValue(300);
  });

  it("writes the SAME (time, duration) pair the session save used", () => {
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    makeHook();

    act(() => {
      pauseHandler()?.({ trackId: "t1", attempt: 1 });
    });

    expect(recordWatchPositionMock).toHaveBeenCalledTimes(1);
    expect(recordWatchPositionMock).toHaveBeenCalledWith("t1", 95, 300);
  });

  it("overwrites on each save — a later, shorter position is what gets written", () => {
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    makeHook();

    act(() => {
      pauseHandler()?.({ trackId: "t1", attempt: 1 });
    });
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(420);
    act(() => {
      savePlayerSessionNow();
    });

    expect(recordWatchPositionMock).toHaveBeenLastCalledWith("t1", 420, 300);
    // Never an accumulated 95+420 = 515, never max(95, 420) as a running sum.
    expect(recordWatchPositionMock).toHaveBeenCalledTimes(2);
  });

  it("does NOT write when the session save is skipped (0/0 — duration unknown)", () => {
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(0);
    vi.mocked(audioMock.getDuration).mockReturnValue(0);
    makeHook();

    act(() => {
      savePlayerSessionNow();
    });

    expect(recordWatchPositionMock).not.toHaveBeenCalled();
  });

  it("does NOT write when the engine is still on another track (SC6 guard)", () => {
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("t0");
    makeHook();

    act(() => {
      pauseHandler()?.();
    });

    expect(recordWatchPositionMock).not.toHaveBeenCalled();
  });

  it("does NOT write for an event tagged with a foreign track (R2.1 guard)", () => {
    makeHook();

    act(() => {
      pauseHandler()?.({ trackId: "t2", attempt: 9 });
    });

    expect(recordWatchPositionMock).not.toHaveBeenCalled();
  });

  it("never awaits the write: a rejected promise does not surface as a save error", () => {
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    recordWatchPositionMock.mockImplementationOnce(() =>
      Promise.reject(new Error("idb down")),
    );
    makeHook();

    act(() => {
      pauseHandler()?.({ trackId: "t1", attempt: 1 });
    });

    // The session write still happened (it does not depend on the fan-out),
    // and the rejection is the history module's to log — not a session error.
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).not.toBeNull();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });
});

describe("player resume persistence bugfix (stale track / account scope)", () => {
  function savedSessionKey(key = SESSION_STORAGE_KEY): {
    track?: Track;
    time?: number;
    duration?: number;
  } | null {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { track?: Track; time?: number }) : null;
  }

  function eventHandler(name: string) {
    const calls = audioMock.on.mock.calls.filter((c) => c[0] === name);
    return calls[calls.length - 1]?.[1] as
      ((payload?: unknown) => void) | undefined;
  }

  it("playing A then B saves B+position immediately (throttle bypass) and a restart restores B", async () => {
    let state: { currentTrack: Track | null; isDownloading: boolean } = {
      currentTrack: makeTrack("A", "qA"),
      isDownloading: false,
    };
    vi.mocked(usePlayerStore.getState).mockImplementation(
      () => state as unknown as ReturnType<typeof usePlayerStore.getState>,
    );
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("A");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(10);
    vi.mocked(audioMock.getDuration).mockReturnValue(240);

    const first = makeHook();
    act(() => {
      eventHandler("pause")?.({ trackId: "A", attempt: 1 });
    });
    expect(savedSessionKey()?.track?.id).toBe("A");

    // Track switch inside the 5s save throttle window: engine is now on B with
    // B's own clock. The previous track's throttle must not drop B's save.
    state = {
      currentTrack: makeTrack("B", "qB"),
      isDownloading: false,
    };
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("B");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(42);
    act(() => {
      eventHandler("timeupdate")?.({ trackId: "B", attempt: 2 });
    });
    expect(savedSessionKey()?.track?.id).toBe("B");
    expect(savedSessionKey()?.time).toBe(42);

    // Simulate app restart: remount the session hook with the store fresh.
    first.setOriginalQueue.mockClear();
    const current = savedSessionKey();
    expect(current?.track?.id).toBe("B");
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: null,
      isDownloading: false,
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    mockedGet.mockResolvedValue(undefined);
    const restarted = makeHook();
    await flushMicrotasks();

    const restored = restarted.setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("B");
    expect(restored.restoreTime).toBe(42);
  });

  it("a store current-track change saves B immediately when the engine is already on B", () => {
    let state: { currentTrack: Track | null; isDownloading: boolean } = {
      currentTrack: makeTrack("A", "qA"),
      isDownloading: false,
    };
    vi.mocked(usePlayerStore.getState).mockImplementation(
      () => state as unknown as ReturnType<typeof usePlayerStore.getState>,
    );
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("A");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(10);
    vi.mocked(audioMock.getDuration).mockReturnValue(240);

    makeHook();
    act(() => {
      eventHandler("pause")?.({ trackId: "A", attempt: 1 });
    });
    expect(savedSessionKey()?.track?.id).toBe("A");

    const subscribeCall = storeSubscribeMock.mock.calls.find(
      (call) => typeof call[0] === "function",
    );
    const listener = subscribeCall?.[0] as
      | ((next: { currentTrack: Track }, prev: { currentTrack: Track }) => void)
      | undefined;
    expect(listener).toBeTypeOf("function");

    const trackA = makeTrack("A", "qA");
    const trackB = makeTrack("B", "qB");
    state = { currentTrack: trackB, isDownloading: false };
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("B");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(33);
    act(() => {
      listener?.({ currentTrack: trackB }, { currentTrack: trackA });
    });
    expect(savedSessionKey()?.track?.id).toBe("B");
    expect(savedSessionKey()?.time).toBe(33);
  });

  it("hiding the page (visibilitychange hidden) force-saves the latest position", () => {
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("A", "qA"),
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("A");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(77);
    vi.mocked(audioMock.getDuration).mockReturnValue(200);

    makeHook();
    const descriptor = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    try {
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(savedSessionKey()).toMatchObject({ time: 77 });
    } finally {
      if (descriptor) {
        Object.defineProperty(document, "visibilityState", descriptor);
      }
    }
  });

  it("before auth hydration, Telegram active restores Telegram state instead of stale Google state", async () => {
    const ALICE = "alice@example.com";
    const tgTrack: Track = {
      id: "-1001:7",
      source: "telegram",
      title: "TG Latest",
      artist: "TG Artist",
      streamUrl: "",
      originalName: "Song.flac",
    };
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::${ALICE}`,
      JSON.stringify({
        v: 2,
        track: makeTrack("google-stale", "q-old"),
        time: 1,
        duration: 10,
      }),
    );
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::telegram:42`,
      JSON.stringify({ v: 2, track: tgTrack, time: 33, duration: 180 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === `${QUEUE_STORAGE_KEY}::telegram:42`) {
        return Promise.resolve([tgTrack]);
      }
      if (key === `${PLAYMODE_STORAGE_KEY}::telegram:42`) {
        return Promise.resolve("normal");
      }
      return Promise.resolve(undefined);
    });

    const { setCurrentTrack, setOriginalQueue, triggerReload } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("-1001:7");
    expect(restored.restoreTime).toBe(33);
    expect(setOriginalQueue).toHaveBeenCalledWith([tgTrack]);
    expect(triggerReload).toHaveBeenCalledTimes(1);
    expect(mockedGetValidToken).not.toHaveBeenCalled();
  });

  it("Telegram active with no saved Telegram state restores nothing, never stale Google state", async () => {
    const ALICE = "alice@example.com";
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::${ALICE}`,
      JSON.stringify({
        v: 2,
        track: makeTrack("google-stale", "q-old"),
        time: 1,
        duration: 10,
      }),
    );
    mockedGet.mockResolvedValue(undefined);

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      triggerReload,
      onHydrated,
    } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).not.toHaveBeenCalled();
    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(triggerReload).not.toHaveBeenCalled();
    expect(onHydrated).toHaveBeenCalledTimes(1);
  });

  it("switching Google -> Telegram stops the old player; the Google track is never saved under Telegram", () => {
    const GOOGLE = "google@example.com";
    const TG = "telegram:42";
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, GOOGLE);
    useAuthStore.setState({ activeAccountId: GOOGLE });

    let state: { currentTrack: Track | null; isDownloading: boolean } = {
      currentTrack: null,
      isDownloading: false,
    };
    vi.mocked(usePlayerStore.getState).mockImplementation(
      () => state as unknown as ReturnType<typeof usePlayerStore.getState>,
    );
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue(null);

    let stopCount = 0;
    const onStop = () => {
      stopCount += 1;
      state = { currentTrack: null, isDownloading: false };
      vi.mocked(audioMock.getCurrentTrackId).mockReturnValue(null);
    };
    window.addEventListener(PLAYER_STOP_EVENT, onStop);
    try {
      const { setCurrentTrack } = makeHook();

      // Google track starts playing (store + engine agree).
      state = {
        currentTrack: makeTrack("google-track", "q-g"),
        isDownloading: false,
      };
      vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("google-track");
      vi.mocked(audioMock.getCurrentTime).mockReturnValue(50);
      vi.mocked(audioMock.getDuration).mockReturnValue(200);
      act(() => {
        eventHandler("pause")?.({ trackId: "google-track", attempt: 1 });
      });
      expect(
        savedSessionKey(`${SESSION_STORAGE_KEY}::${GOOGLE}`)?.track?.id,
      ).toBe("google-track");

      // Mid-session library switch to Telegram (no Telegram saved state).
      localStorage.setItem(ACTIVE_ACCOUNT_KEY, TG);
      act(() => {
        useAuthStore.setState({ activeAccountId: TG });
      });

      expect(stopCount).toBe(1);
      expect(localStorage.getItem(`${SESSION_STORAGE_KEY}::${TG}`)).toBeNull();
      expect(setCurrentTrack).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(PLAYER_STOP_EVENT, onStop);
    }
  });

  it("switching back to Google restores Google's saved session (per-account state), not the other account's", async () => {
    const GOOGLE = "google@example.com";
    const TG = "telegram:42";
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, GOOGLE);
    useAuthStore.setState({ activeAccountId: GOOGLE });
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::${GOOGLE}`,
      JSON.stringify({
        v: 2,
        track: makeTrack("google-track", "q-g"),
        time: 50,
        duration: 200,
      }),
    );
    const tgTrack: Track = {
      id: "-1001:7",
      source: "telegram",
      title: "TG Track",
      artist: "TG",
      streamUrl: "",
      originalName: "tg.flac",
    };
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::${TG}`,
      JSON.stringify({ v: 2, track: tgTrack, time: 12, duration: 180 }),
    );
    mockedGet.mockResolvedValue(undefined);

    let state: { currentTrack: Track | null; isDownloading: boolean } = {
      currentTrack: null,
      isDownloading: false,
    };
    vi.mocked(usePlayerStore.getState).mockImplementation(
      () => state as unknown as ReturnType<typeof usePlayerStore.getState>,
    );
    const onStop = () => {
      state = { currentTrack: null, isDownloading: false };
    };
    window.addEventListener(PLAYER_STOP_EVENT, onStop);
    try {
      vi.mocked(audioMock.getCurrentTrackId).mockReturnValue(null);
      const { setCurrentTrack } = makeHook();
      await flushMicrotasks();
      expect((setCurrentTrack.mock.calls[0]?.[0] as Track).id).toBe(
        "google-track",
      );

      localStorage.setItem(ACTIVE_ACCOUNT_KEY, TG);
      act(() => {
        useAuthStore.setState({ activeAccountId: TG });
      });
      await flushMicrotasks();
      expect(setCurrentTrack).toHaveBeenCalledTimes(2);
      expect((setCurrentTrack.mock.calls[1]?.[0] as Track).id).toBe("-1001:7");
      expect((setCurrentTrack.mock.calls[1]?.[0] as Track).restoreTime).toBe(
        12,
      );

      localStorage.setItem(ACTIVE_ACCOUNT_KEY, GOOGLE);
      act(() => {
        useAuthStore.setState({ activeAccountId: GOOGLE });
      });
      await flushMicrotasks();
      expect(setCurrentTrack).toHaveBeenCalledTimes(3);
      expect((setCurrentTrack.mock.calls[2]?.[0] as Track).id).toBe(
        "google-track",
      );
      expect((setCurrentTrack.mock.calls[2]?.[0] as Track).restoreTime).toBe(
        50,
      );
    } finally {
      window.removeEventListener(PLAYER_STOP_EVENT, onStop);
    }
  });
});

describe("usePlayerSession Telegram restore", () => {
  it("restores a Telegram track without a Google token or Drive stream URL", async () => {
    const telegramTrack: Track = {
      id: "-1001:7",
      source: "telegram",
      title: "TG Song",
      artist: "TG Artist",
      streamUrl: "",
      originalName: "Song.flac",
    };
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: telegramTrack, time: 12, duration: 240 }),
    );
    mockedGetValidToken.mockResolvedValue(null);

    const { setCurrentTrack, triggerReload } = makeHook();
    await flushMicrotasks();

    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedBuildStreamUrl).not.toHaveBeenCalled();
    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    expect(setCurrentTrack.mock.calls[0]?.[0]).toMatchObject({
      id: "-1001:7",
      source: "telegram",
      streamUrl: "tg-stream://-1001/7",
      restoreTime: 12,
      restoreDuration: 240,
    });
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });
});
