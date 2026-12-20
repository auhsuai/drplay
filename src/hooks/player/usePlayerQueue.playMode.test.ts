// @vitest-environment jsdom
import { makeTrack } from "./usePlayerQueueTestUtils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { usePlayerQueue } from "./usePlayerQueue";
import type { PlayMode, Track } from "../../types";
import { __resetPlaybackIntentForTests } from "./playbackIntent";

// Playback intents are process-global state (like playerError) — reset them
// between tests so a leaked in-flight intent cannot guard-block the next test.
beforeEach(() => {
  __resetPlaybackIntentForTests();
});

describe("handleTogglePlayMode", () => {
  const setup = (
    playMode: PlayMode,
    originalQueue: Track[],
    currentTrack: Track | null,
  ) => {
    const setPlaybackQueue = vi.fn();
    const setOriginalQueue = vi.fn();
    const setPlayMode = vi.fn();
    const handlePlayTrack = vi.fn();

    const { result, rerender } = renderHook(
      ({ pm, oq, ct }: { pm: PlayMode; oq: Track[]; ct: Track | null }) =>
        usePlayerQueue(
          ct,
          [],
          oq,
          pm,
          setPlaybackQueue,
          setOriginalQueue,
          setPlayMode,
          handlePlayTrack,
        ),
      { initialProps: { pm: playMode, oq: originalQueue, ct: currentTrack } },
    );

    const toggle = (): PlayMode => {
      act(() => {
        result.current.handleTogglePlayMode();
      });
      const calls = setPlayMode.mock.calls;
      const nextMode = calls[calls.length - 1]?.[0] as PlayMode;
      rerender({ pm: nextMode, oq: originalQueue, ct: currentTrack });
      return nextMode;
    };

    const lastCall = (mock: ReturnType<typeof vi.fn>): unknown => {
      const calls = mock.mock.calls;
      return calls[calls.length - 1]?.[0];
    };

    return { toggle, setPlaybackQueue, setPlayMode, lastCall };
  };

  it("toggle 4 lần → cycle đủ 4 mode đúng thứ tự normal→shuffle→repeat-all→repeat-one→normal", () => {
    const { toggle } = setup("normal", [], null);
    const seen: PlayMode[] = [];
    for (let i = 0; i < 4; i++) seen.push(toggle());
    expect(seen).toEqual(["shuffle", "repeat-all", "repeat-one", "normal"]);
  });

  it("vào shuffle với queue > 0 → queue bị shuffle: đủ phần tử, track hiện tại ở đầu, thứ tự đổi", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const third = queue[2];
    if (third === undefined) throw new Error("expected track at index 2");
    const { toggle, setPlaybackQueue, setPlayMode, lastCall } = setup(
      "normal",
      queue,
      third,
    );

    expect(toggle()).toBe("shuffle");

    const shuffled = lastCall(setPlaybackQueue) as Track[];
    expect(shuffled).toHaveLength(3);
    expect(new Set(shuffled.map((t) => t.id))).toEqual(
      new Set(["t1", "t2", "t3"]),
    );
    expect(shuffled[0]?.id).toBe("t3");
    expect(shuffled.map((t) => t.id)).not.toEqual(["t1", "t2", "t3"]);
    expect(lastCall(setPlayMode)).toBe("shuffle");
  });

  it("rời shuffle → queue restore về thứ tự gốc", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const first = queue[0];
    if (first === undefined) throw new Error("expected track at index 0");
    const { toggle, setPlaybackQueue, setPlayMode, lastCall } = setup(
      "shuffle",
      queue,
      first,
    );

    expect(toggle()).toBe("repeat-all");

    const restored = lastCall(setPlaybackQueue) as Track[];
    expect(restored.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
    expect(lastCall(setPlayMode)).toBe("repeat-all");
  });

  it("UPGRADE 8: current không có trong queue khi vào shuffle → fallbackHead được ensureQueueItemId (queueItemId luôn có)", () => {
    const queue = [makeTrack("t1"), makeTrack("t2")];
    const current = makeTrack("t9");
    const { toggle, setPlaybackQueue, lastCall } = setup(
      "normal",
      queue,
      current,
    );

    expect(toggle()).toBe("shuffle");

    const shuffled = lastCall(setPlaybackQueue) as Track[];
    expect(shuffled[0]?.id).toBe("t9");
    expect(shuffled[0]?.queueItemId).toBeTypeOf("string");
    expect(new Set(shuffled)).toHaveLength(3);
  });
});

describe("handleSetPlayMode", () => {
  const setup = (
    playMode: PlayMode,
    originalQueue: Track[],
    currentTrack: Track | null,
  ) => {
    const setPlaybackQueue = vi.fn();
    const setOriginalQueue = vi.fn();
    const setPlayMode = vi.fn();
    const handlePlayTrack = vi.fn();

    const { result } = renderHook(() =>
      usePlayerQueue(
        currentTrack,
        [],
        originalQueue,
        playMode,
        setPlaybackQueue,
        setOriginalQueue,
        setPlayMode,
        handlePlayTrack,
      ),
    );

    const lastCall = (mock: ReturnType<typeof vi.fn>): unknown => {
      const calls = mock.mock.calls;
      return calls[calls.length - 1]?.[0];
    };

    return { result, setPlaybackQueue, setPlayMode, lastCall };
  };

  it("normal → shuffle (có queue + current): shuffle đủ phần tử, current ở head với queueItemId", () => {
    const queue = [
      makeTrack("t1", { queueItemId: "q-t1" }),
      makeTrack("t2", { queueItemId: "q-t2" }),
      makeTrack("t3", { queueItemId: "q-t3" }),
    ];
    const third = queue[2];
    if (third === undefined) throw new Error("expected track at index 2");
    const { result, setPlaybackQueue, setPlayMode, lastCall } = setup(
      "normal",
      queue,
      third,
    );

    act(() => {
      result.current.handleSetPlayMode("shuffle");
    });

    const shuffled = lastCall(setPlaybackQueue) as Track[];
    expect(shuffled).toHaveLength(3);
    expect(new Set(shuffled.map((t) => t.id))).toEqual(
      new Set(["t1", "t2", "t3"]),
    );
    expect(shuffled[0]?.id).toBe("t3");
    expect(shuffled[0]?.queueItemId).toBe("q-t3");
    expect(lastCall(setPlayMode)).toBe("shuffle");
  });

  it("shuffle → normal: restore đúng thứ tự originalQueue", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const first = queue[0];
    if (first === undefined) throw new Error("expected track at index 0");
    const { result, setPlaybackQueue, setPlayMode, lastCall } = setup(
      "shuffle",
      queue,
      first,
    );

    act(() => {
      result.current.handleSetPlayMode("normal");
    });

    const restored = lastCall(setPlaybackQueue) as Track[];
    expect(restored.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
    expect(lastCall(setPlayMode)).toBe("normal");
  });

  it.each(["repeat-all", "repeat-one"] as const)(
    "normal → %s: chỉ đổi mode, không đụng queue",
    (mode) => {
      const queue = [makeTrack("t1"), makeTrack("t2")];
      const first = queue[0];
      if (first === undefined) throw new Error("expected track at index 0");
      const { result, setPlaybackQueue, setPlayMode } = setup(
        "normal",
        queue,
        first,
      );

      act(() => {
        result.current.handleSetPlayMode(mode);
      });

      expect(setPlaybackQueue).not.toHaveBeenCalled();
      expect(setPlayMode).toHaveBeenCalledTimes(1);
      expect(setPlayMode).toHaveBeenCalledWith(mode);
    },
  );

  it("set trùng mode đang bật → no-op (không set state)", () => {
    const queue = [makeTrack("t1")];
    const first = queue[0];
    if (first === undefined) throw new Error("expected track at index 0");
    const { result, setPlaybackQueue, setPlayMode } = setup(
      "shuffle",
      queue,
      first,
    );

    act(() => {
      result.current.handleSetPlayMode("shuffle");
    });

    expect(setPlayMode).not.toHaveBeenCalled();
    expect(setPlaybackQueue).not.toHaveBeenCalled();
  });

  it("queue rỗng + set shuffle → chỉ đổi mode", () => {
    const { result, setPlaybackQueue, setPlayMode } = setup("normal", [], null);

    act(() => {
      result.current.handleSetPlayMode("shuffle");
    });

    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(setPlayMode).toHaveBeenCalledWith("shuffle");
  });

  it("có queue nhưng chưa có current + set shuffle → chỉ đổi mode", () => {
    const { result, setPlaybackQueue, setPlayMode } = setup(
      "normal",
      [makeTrack("t1")],
      null,
    );

    act(() => {
      result.current.handleSetPlayMode("shuffle");
    });

    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(setPlayMode).toHaveBeenCalledWith("shuffle");
  });

  it("B16-2: rời shuffle khi originalQueue rỗng → giữ nguyên playbackQueue (không xoá sạch)", () => {
    const { result, setPlaybackQueue, setPlayMode } = setup(
      "shuffle",
      [],
      null,
    );

    act(() => {
      result.current.handleSetPlayMode("normal");
    });

    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(setPlayMode).toHaveBeenCalledWith("normal");
  });
});
