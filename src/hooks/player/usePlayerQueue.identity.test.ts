// @vitest-environment jsdom
import { baseTrack, makeTrack, UUID_RE } from "./usePlayerQueueTestUtils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { ensureQueueItemId, sameTrack, shuffleQueueWithCurrent, usePlayerQueue } from "./usePlayerQueue";
import type { PlayMode, Track } from "../../types";
import { set as idbSet } from "../../db/kv";
import { PLAYER_PERSISTENCE_KEYS } from "../../utils/playerPersistence";
import { __resetPlaybackIntentForTests } from "./playbackIntent";

// Playback intents are process-global state (like playerError) — reset them
// between tests so a leaked in-flight intent cannot guard-block the next test.
beforeEach(() => {
  __resetPlaybackIntentForTests();
});

describe("ensureQueueItemId", () => {
  it("trả về track cũ (không clone, giữ nguyên queueItemId) khi đã có queueItemId", () => {
    const track: Track = { ...baseTrack, queueItemId: "existing-id" };
    const result = ensureQueueItemId(track);
    expect(result).toBe(track);
    expect(result.queueItemId).toBe("existing-id");
  });

  it("clone + gán queueItemId UUID mới khi chưa có queueItemId", () => {
    const result = ensureQueueItemId(baseTrack);
    expect(result).not.toBe(baseTrack);
    expect(result.queueItemId).toBeTypeOf("string");
    expect(result.queueItemId).toMatch(UUID_RE);
    expect(result.id).toBe("t1");
    expect(baseTrack.queueItemId).toBeUndefined();
  });

  it("a re-created queue entry keeps modifiedTime (cache-key version survives the copy)", () => {
    // The queue re-creates tracks in several places (this clone, the "add folder"
    // walk, session restore). A field dropped on any of those copies is a cache
    // key that silently loses its version half, so the spread must carry it.
    const versioned: Track = {
      ...baseTrack,
      modifiedTime: "2026-05-01T00:00:00.000Z",
    };
    const result = ensureQueueItemId(versioned);
    expect(result).not.toBe(versioned);
    expect(result.modifiedTime).toBe("2026-05-01T00:00:00.000Z");
  });
});

describe("sameTrack", () => {
  it("cả 2 có queueItemId → true khi queueItemId khớp dù id khác", () => {
    const a: Track = { ...baseTrack, id: "t1", queueItemId: "q1" };
    const b: Track = { ...baseTrack, id: "t2", queueItemId: "q1" };
    expect(sameTrack(a, b)).toBe(true);
  });

  it("cả 2 có queueItemId → false khi queueItemId khác dù id giống", () => {
    const a: Track = { ...baseTrack, id: "t1", queueItemId: "q1" };
    const b: Track = { ...baseTrack, id: "t1", queueItemId: "q2" };
    expect(sameTrack(a, b)).toBe(false);
  });

  it("1 bên thiếu queueItemId → so theo id", () => {
    const a: Track = { ...baseTrack, id: "t1", queueItemId: "q1" };
    const b: Track = { ...baseTrack, id: "t1" };
    expect(sameTrack(a, b)).toBe(true);
    expect(sameTrack(b, a)).toBe(true);
    const c: Track = { ...baseTrack, id: "t2" };
    expect(sameTrack(a, c)).toBe(false);
  });

  it("cả 2 thiếu queueItemId → so theo id", () => {
    const a: Track = { ...baseTrack, id: "t1" };
    const b: Track = { ...baseTrack, id: "t1" };
    const c: Track = { ...baseTrack, id: "t2" };
    expect(sameTrack(a, b)).toBe(true);
    expect(sameTrack(a, c)).toBe(false);
  });
});

describe("sameTrack source-aware identity", () => {
  it("treats a Drive and Telegram track with the same raw id as distinct when no queueItemId exists", () => {
    const drive: Track = {
      id: "same",
      title: "Drive",
      artist: "",
      streamUrl: "",
      source: "google",
    };
    const tg: Track = {
      id: "same",
      title: "Telegram",
      artist: "",
      streamUrl: "",
      source: "telegram",
    };
    expect(sameTrack(drive, tg)).toBe(false);
    expect(sameTrack({ ...drive }, { ...drive })).toBe(true);
    expect(sameTrack({ ...drive, source: undefined }, drive)).toBe(true);
  });
});

describe("shuffleQueueWithCurrent", () => {
  it("bài hiện tại luôn ở vị trí 0 (giữ nguyên reference)", () => {
    const queue = [
      makeTrack("t1"),
      makeTrack("t2"),
      makeTrack("t3"),
      makeTrack("t4"),
    ];
    const second = queue[1];
    const first = queue[0];
    if (second === undefined || first === undefined)
      throw new Error("expected tracks at indices 0,1");
    const result = shuffleQueueWithCurrent(queue, second, first);
    expect(result[0]).toBe(queue[1]);
  });

  it("đủ phần tử, không mất/dúp khi current có trong queue", () => {
    const queue = [
      makeTrack("t1"),
      makeTrack("t2"),
      makeTrack("t3"),
      makeTrack("t4"),
      makeTrack("t5"),
    ];
    const fourth = queue[3];
    const first = queue[0];
    if (fourth === undefined || first === undefined)
      throw new Error("expected tracks at indices 0,3");
    const result = shuffleQueueWithCurrent(queue, fourth, first);
    expect(result).toHaveLength(5);
    expect(new Set(result)).toHaveLength(5);
    queue.forEach((t) => {
      expect(result).toContain(t);
    });
  });

  it("deterministic khi Math.random mock giá trị cố định", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
      const third = queue[2];
      const first = queue[0];
      if (third === undefined || first === undefined)
        throw new Error("expected tracks at indices 0,2");
      const result = shuffleQueueWithCurrent(queue, third, first);
      expect(result.map((t) => t.id)).toEqual(["t3", "t2", "t1"]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("queue rỗng → trả về []", () => {
    const result = shuffleQueueWithCurrent(
      [],
      makeTrack("t1"),
      makeTrack("t9"),
    );
    expect(result).toEqual([]);
  });

  it("current không có trong queue → head = fallbackHead (không phải shuffled[0]), không dúp, fallbackHead chỉ xuất hiện 1 lần", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
      const current = makeTrack("t9");
      const fallbackHead = { ...current, queueItemId: "q-fallback" };
      const result = shuffleQueueWithCurrent(queue, current, fallbackHead);
      expect(result[0]).toBe(fallbackHead);
      expect(result[0]).not.toBe(queue[0]);
      expect(result.map((t) => t.id)).toEqual(["t9", "t2", "t3", "t1"]);
      expect(new Set(result)).toHaveLength(4);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("updateQueueContext", () => {
  const setup = (playMode: PlayMode) => {
    const setPlaybackQueue = vi.fn();
    const setOriginalQueue = vi.fn();
    const setPlayMode = vi.fn();
    const handlePlayTrack = vi.fn();
    const { result } = renderHook(() =>
      usePlayerQueue(
        null,
        [],
        [],
        playMode,
        setPlaybackQueue,
        setOriginalQueue,
        setPlayMode,
        handlePlayTrack,
      ),
    );
    return { result, setPlaybackQueue, setOriginalQueue };
  };

  it("driveItems (My Drive): lọc folder + item thiếu trackInfo, map qua ensureQueueItemId, lưu kv bằng PLAYER_PERSISTENCE_KEYS.queue (lock UPGRADE 1 + 7)", () => {
    const { result, setOriginalQueue, setPlaybackQueue } = setup("normal");
    const t1 = makeTrack("t1");
    const t2 = makeTrack("t2");
    const driveItems = [
      { isFolder: true, trackInfo: makeTrack("folder") },
      { trackInfo: t1 },
      { trackInfo: t2 },
      { isFolder: false },
    ];

    let target: Track | undefined;
    act(() => {
      target = result.current.updateQueueContext(
        t1,
        undefined,
        driveItems,
        "My Drive",
      );
    });

    const saved = setOriginalQueue.mock.calls[0]?.[0] as Track[];
    expect(saved).toHaveLength(2);
    expect(saved.map((t) => t.id)).toEqual(["t1", "t2"]);
    saved.forEach((t) => {
      expect(t.queueItemId).toBeTypeOf("string");
    });
    expect(vi.mocked(idbSet)).toHaveBeenCalledWith(
      PLAYER_PERSISTENCE_KEYS.queue,
      { v: 2, tracks: saved },
    );
    expect(setPlaybackQueue).toHaveBeenCalledWith(saved);
    expect(target?.id).toBe("t1");
  });

  it("không có contextQueue/driveItems → queue clear: idbSet(PLAYER_PERSISTENCE_KEYS.queue, {v:2,tracks:[]}) (lock UPGRADE 1)", () => {
    const { result, setPlaybackQueue } = setup("normal");

    act(() => {
      result.current.updateQueueContext(
        makeTrack("t5"),
        undefined,
        undefined,
        "Settings",
      );
    });

    expect(vi.mocked(idbSet)).toHaveBeenCalledWith(
      PLAYER_PERSISTENCE_KEYS.queue,
      { v: 2, tracks: [] },
    );
    expect(setPlaybackQueue.mock.calls[0]?.[0] as Track[]).toHaveLength(1);
  });

  it("B16-1: solo play không có context → clear luôn originalQueue (không hồi sinh queue cũ khi toggle shuffle)", () => {
    const { result, setOriginalQueue, setPlaybackQueue } = setup("normal");

    act(() => {
      result.current.updateQueueContext(
        makeTrack("t5"),
        undefined,
        undefined,
        "Settings",
      );
    });

    expect(setOriginalQueue).toHaveBeenCalledWith([]);
    expect(setPlaybackQueue.mock.calls[0]?.[0] as Track[]).toHaveLength(1);
  });
});
