// @vitest-environment jsdom
import {
  audioMock,
  mockedGet,
  mockedGetValidToken,
  mockedGetPrefetchedStreamUrl,
  mockedBuildStreamUrl,
  mockedCaptureError,
  SESSION_STORAGE_KEY,
  QUEUE_STORAGE_KEY,
  PLAYMODE_STORAGE_KEY,
  makeTrack,
  makeHook,
  flushMicrotasks,
} from "./usePlayerSessionTestUtils";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("usePlayerSession queue restore membership + shuffle identity (audit #5)", () => {
  it("normal restore: saved queue thiếu current → prepend current (giữ queueItemId) vào originalQueue + playbackQueue đúng 1 lần", async () => {
    const t1 = makeTrack("t1", "q1");
    const t2 = makeTrack("t2", "q2");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: t1, time: 12, duration: 240 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) return Promise.resolve([t2]);
      if (key === PLAYMODE_STORAGE_KEY) return Promise.resolve("normal");
      return Promise.resolve(undefined);
    });

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      triggerReload,
    } = makeHook();
    await flushMicrotasks();

    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("t1");
    expect(restored.queueItemId).toBe("q1");

    const original = setOriginalQueue.mock.calls[0]?.[0] as Track[];
    const playback = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
    for (const queue of [original, playback]) {
      expect(queue.map((t) => t.id)).toEqual(["t1", "t2"]);
      expect(queue.map((t) => t.queueItemId)).toEqual(["q1", "q2"]);
      expect(queue.filter((t) => t.id === "t1")).toHaveLength(1);
      expect(queue[1]).toBe(t2);
    }
    expect(playback[0]).toBe(restored);
    expect(triggerReload).toHaveBeenCalledTimes(1);
  });

  it("shuffle restore: current thiếu trong saved queue → head giữ queueItemId gốc, không randomUUID, không nhân bản", async () => {
    const t1 = makeTrack("t1", "q1");
    const t2 = makeTrack("t2", "q2");
    const t3 = makeTrack("t3", "q3");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: t1, time: 12, duration: 240 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) return Promise.resolve([t2, t3]);
      if (key === PLAYMODE_STORAGE_KEY) return Promise.resolve("shuffle");
      return Promise.resolve(undefined);
    });
    const uuidSpy = vi.spyOn(crypto, "randomUUID");
    vi.spyOn(Math, "random").mockReturnValue(0);

    const { setCurrentTrack, setOriginalQueue, setPlaybackQueue } = makeHook();
    await flushMicrotasks();

    expect(uuidSpy).not.toHaveBeenCalled();
    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.queueItemId).toBe("q1");
    const original = setOriginalQueue.mock.calls[0]?.[0] as Track[];
    expect(original.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
    expect(original.map((t) => t.queueItemId)).toEqual(["q1", "q2", "q3"]);
    expect(original[1]).toBe(t2);
    expect(original[2]).toBe(t3);
    const shuffled = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
    expect(shuffled.map((t) => t.id)).toEqual(["t1", "t3", "t2"]);
    expect(shuffled.map((t) => t.queueItemId)).toEqual(["q1", "q3", "q2"]);
    expect(shuffled[0]).toBe(restored);
    expect(shuffled.filter((t) => t.id === "t1")).toHaveLength(1);
  });

  it("shuffle restore: current đã có trong saved queue → giữ reference + queueItemId gốc, không nhân bản, không randomUUID", async () => {
    const t2 = makeTrack("t2", "q2");
    const t1 = makeTrack("t1", "q1");
    const t3 = makeTrack("t3", "q3");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: t1, time: 12, duration: 240 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) return Promise.resolve([t2, t1, t3]);
      if (key === PLAYMODE_STORAGE_KEY) return Promise.resolve("shuffle");
      return Promise.resolve(undefined);
    });
    const uuidSpy = vi.spyOn(crypto, "randomUUID");
    vi.spyOn(Math, "random").mockReturnValue(0);

    const { setOriginalQueue, setPlaybackQueue } = makeHook();
    await flushMicrotasks();

    expect(uuidSpy).not.toHaveBeenCalled();
    const original = setOriginalQueue.mock.calls[0]?.[0] as Track[];
    expect(original.map((t) => t.id)).toEqual(["t2", "t1", "t3"]);
    const shuffled = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
    expect(shuffled.map((t) => t.id)).toEqual(["t1", "t3", "t2"]);
    expect(shuffled.map((t) => t.queueItemId)).toEqual(["q1", "q3", "q2"]);
    expect(shuffled[0]).toBe(t1);
    expect(shuffled.filter((t) => t.id === "t1")).toHaveLength(1);
  });

  it("normal restore: current legacy không có queueItemId và thiếu trong queue → gán queueItemId ổn định, current dùng chính entry đó", async () => {
    const t1 = makeTrack("t1");
    const t2 = makeTrack("t2", "q2");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: t1, time: 12, duration: 240 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY) return Promise.resolve([t2]);
      if (key === PLAYMODE_STORAGE_KEY) return Promise.resolve("normal");
      return Promise.resolve(undefined);
    });

    const { setCurrentTrack, setOriginalQueue, setPlaybackQueue } = makeHook();
    await flushMicrotasks();

    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.queueItemId).toBeTypeOf("string");
    const original = setOriginalQueue.mock.calls[0]?.[0] as Track[];
    const playback = setPlaybackQueue.mock.calls[0]?.[0] as Track[];
    expect(original[0]).toBe(restored);
    expect(playback[0]).toBe(restored);
    expect(playback.map((t) => t.id)).toEqual(["t1", "t2"]);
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
