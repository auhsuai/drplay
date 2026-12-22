// @vitest-environment jsdom
import {
  audioMock,
  mockedGet,
  mockedGetValidToken,
  mockedGetPrefetchedStreamUrl,
  mockedCaptureError,
  SESSION_STORAGE_KEY,
  QUEUE_STORAGE_KEY,
  PLAYMODE_STORAGE_KEY,
  makeTrack,
  makeHook,
  flushMicrotasks,
} from "./usePlayerSessionTestUtils";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerSession } from "./usePlayerSession";
import { clearRestoreResume, consumeRestoreResume } from "./restoreResume";
import { usePlayerStore } from "../../store/playerStore";
import { useAuthStore } from "../../store/authStore";
import type { Track } from "../../types";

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
    expect(original).toHaveLength(2);
    expect(original[1]).toBe(valid);
    expect(original[0]?.id).toBe("t1");
    expect(original[0]?.queueItemId).toBe("q1");
    const playback = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
    expect(playback).toHaveLength(2);
    expect(playback[1]).toBe(valid);
    expect(playback[0]).toBe(original[0]);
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
