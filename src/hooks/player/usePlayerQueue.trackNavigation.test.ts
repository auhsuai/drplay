// @vitest-environment jsdom
import { makeTrack } from "./usePlayerQueueTestUtils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { usePlayerQueue } from "./usePlayerQueue";
import type { PlayMode, Track } from "../../types";
import { usePlayerStore } from "../../store/playerStore";
import { __resetPlaybackIntentForTests, beginIntent } from "./playbackIntent";

// Playback intents are process-global state (like playerError) — reset them
// between tests so a leaked in-flight intent cannot guard-block the next test.
beforeEach(() => {
  __resetPlaybackIntentForTests();
});

describe("handleNextTrack broken-track guard (Task D — repeat-all loop)", () => {
  const setup = (
    currentTrack: Track | null,
    playbackQueue: Track[],
    playMode: PlayMode,
  ) => {
    const setPlaybackQueue = vi.fn();
    const setOriginalQueue = vi.fn();
    const setPlayMode = vi.fn();
    const handlePlayTrack = vi.fn();

    const { result } = renderHook(() =>
      usePlayerQueue(
        currentTrack,
        playbackQueue,
        playbackQueue,
        playMode,
        setPlaybackQueue,
        setOriginalQueue,
        setPlayMode,
        handlePlayTrack,
      ),
    );
    return { result, handlePlayTrack };
  };

  beforeEach(() => {
    usePlayerStore.setState({ brokenTrackIds: [], isPlaying: false });
  });

  it("Task D regression: repeat-all + TOÀN BỘ queue hỏng → dừng, KHÔNG gọi handlePlayTrack dù gọi lặp lại nhiều vòng (hết loop vô hạn)", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[2];
    if (current === undefined) throw new Error("expected track at index 2");
    usePlayerStore.setState({ brokenTrackIds: ["t1", "t2", "t3"] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-all");

    // Mô phỏng các vòng ended → handleNextTrack liên tiếp (trước fix: mỗi
    // vòng phát lại t1 → error → ended → vòng mới = loop vô hạn).
    for (let i = 0; i < 5; i++) {
      act(() => {
        result.current.handleNextTrack();
      });
    }

    expect(handlePlayTrack).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("Task D: toàn bộ queue hỏng + current ở giữa queue → dừng, không phát tiếp", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[1];
    if (current === undefined) throw new Error("expected track at index 1");
    usePlayerStore.setState({ brokenTrackIds: ["t1", "t2", "t3"] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-all");

    act(() => {
      result.current.handleNextTrack();
    });

    expect(handlePlayTrack).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("Task D: 1 bài hỏng giữa queue → auto-skip sang bài không hỏng tiếp theo (isNavigation=true)", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[0];
    if (current === undefined) throw new Error("expected track at index 0");
    usePlayerStore.setState({ brokenTrackIds: ["t2"] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-all");

    act(() => {
      result.current.handleNextTrack();
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "t3" });
    expect(handlePlayTrack.mock.calls[0]?.[2]).toBe(true);
  });

  it("Task D: bài tiếp theo không hỏng → phát bình thường (parity, không skip)", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[0];
    if (current === undefined) throw new Error("expected track at index 0");
    usePlayerStore.setState({ brokenTrackIds: [] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-all");

    act(() => {
      result.current.handleNextTrack();
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "t2" });
  });

  it("Task D: repeat-all cuối queue quay đầu, bài đầu không hỏng → phát bài đầu (parity)", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[2];
    if (current === undefined) throw new Error("expected track at index 2");
    usePlayerStore.setState({ brokenTrackIds: [] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-all");

    act(() => {
      result.current.handleNextTrack();
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "t1" });
  });

  it("Task D: repeat-all cuối queue, bài đầu hỏng nhưng bài 2 không → quay đầu skip bài hỏng", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[2];
    if (current === undefined) throw new Error("expected track at index 2");
    usePlayerStore.setState({ brokenTrackIds: ["t1"] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-all");

    act(() => {
      result.current.handleNextTrack();
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "t2" });
  });

  it("Task D: normal mode cuối queue → không wrap, không phát thêm (parity)", () => {
    const queue = [makeTrack("t1"), makeTrack("t2")];
    const current = queue[1];
    if (current === undefined) throw new Error("expected track at index 1");
    usePlayerStore.setState({ brokenTrackIds: [] });
    const { result, handlePlayTrack } = setup(current, queue, "normal");

    act(() => {
      result.current.handleNextTrack();
    });

    expect(handlePlayTrack).not.toHaveBeenCalled();
  });

  it("Task D: repeat-one + bài duy nhất hỏng → không lặp vô hạn trên chính nó (dừng)", () => {
    const queue = [makeTrack("t1")];
    const current = queue[0];
    if (current === undefined) throw new Error("expected track at index 0");
    usePlayerStore.setState({ brokenTrackIds: ["t1"] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-one");

    for (let i = 0; i < 3; i++) {
      act(() => {
        result.current.handleNextTrack();
      });
    }

    expect(handlePlayTrack).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("Task D: ended tự nhiên (không có mark) + repeat-all 1 bài → lặp lại bình thường (parity)", () => {
    const queue = [makeTrack("t1")];
    const current = queue[0];
    if (current === undefined) throw new Error("expected track at index 0");
    usePlayerStore.setState({ brokenTrackIds: [] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-all");

    act(() => {
      result.current.handleNextTrack();
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "t1" });
  });

  it("Task D: user bấm play lại bài từng hỏng (updateQueueContext) → xóa khỏi broken set (cơ hội mới)", () => {
    usePlayerStore.setState({ brokenTrackIds: ["t1", "t2"] });
    const setPlaybackQueue = vi.fn();
    const setOriginalQueue = vi.fn();
    const setPlayMode = vi.fn();
    const handlePlayTrack = vi.fn();
    const { result } = renderHook(() =>
      usePlayerQueue(
        null,
        [],
        [],
        "normal",
        setPlaybackQueue,
        setOriginalQueue,
        setPlayMode,
        handlePlayTrack,
      ),
    );

    act(() => {
      result.current.updateQueueContext(makeTrack("t1"), [
        makeTrack("t1"),
        makeTrack("t2"),
      ]);
    });

    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("t1");
    expect(usePlayerStore.getState().brokenTrackIds).toContain("t2");
  });
});

describe("handlePrevTrack broken-track guard (B16-5)", () => {
  const setup = (
    currentTrack: Track | null,
    playbackQueue: Track[],
    playMode: PlayMode,
  ) => {
    const setPlaybackQueue = vi.fn();
    const setOriginalQueue = vi.fn();
    const setPlayMode = vi.fn();
    const handlePlayTrack = vi.fn();

    const { result } = renderHook(() =>
      usePlayerQueue(
        currentTrack,
        playbackQueue,
        playbackQueue,
        playMode,
        setPlaybackQueue,
        setOriginalQueue,
        setPlayMode,
        handlePlayTrack,
      ),
    );
    return { result, handlePlayTrack };
  };

  beforeEach(() => {
    usePlayerStore.setState({ brokenTrackIds: [], isPlaying: false });
  });

  it("B16-5: bài liền trước hỏng → scan lùi skip sang bài trước đó (isNavigation=true)", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[2];
    if (current === undefined) throw new Error("expected track at index 2");
    usePlayerStore.setState({ brokenTrackIds: ["t2"] });
    const { result, handlePlayTrack } = setup(current, queue, "normal");

    act(() => {
      result.current.handlePrevTrack();
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "t1" });
    expect(handlePlayTrack.mock.calls[0]?.[2]).toBe(true);
  });

  it("B16-5: index 0 + repeat-all + bài cuối hỏng → wrap về bài kế cuối hợp lệ", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[0];
    if (current === undefined) throw new Error("expected track at index 0");
    usePlayerStore.setState({ brokenTrackIds: ["t3"] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-all");

    act(() => {
      result.current.handlePrevTrack();
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "t2" });
  });

  it("B16-5 parity: prev thường (không broken) → play đúng bài liền trước như cũ", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[1];
    if (current === undefined) throw new Error("expected track at index 1");
    usePlayerStore.setState({ brokenTrackIds: [] });
    const { result, handlePlayTrack } = setup(current, queue, "normal");

    act(() => {
      result.current.handlePrevTrack();
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "t1" });
  });

  it("B16-5 parity: index 0 + normal (không wrap) → no-op như cũ", () => {
    const queue = [makeTrack("t1"), makeTrack("t2")];
    const current = queue[0];
    if (current === undefined) throw new Error("expected track at index 0");
    usePlayerStore.setState({ brokenTrackIds: ["t2"] });
    const { result, handlePlayTrack } = setup(current, queue, "normal");

    act(() => {
      result.current.handlePrevTrack();
    });

    expect(handlePlayTrack).not.toHaveBeenCalled();
  });

  it("B16-5: toàn bộ queue hỏng + repeat-all → no-op, không crash, không gọi handlePlayTrack", () => {
    const queue = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const current = queue[2];
    if (current === undefined) throw new Error("expected track at index 2");
    usePlayerStore.setState({ brokenTrackIds: ["t1", "t2", "t3"] });
    const { result, handlePlayTrack } = setup(current, queue, "repeat-all");

    act(() => {
      result.current.handlePrevTrack();
    });

    expect(handlePlayTrack).not.toHaveBeenCalled();
  });
});

describe("handleNextTrack end-of-queue terminal state (A4)", () => {
  const setup = (
    currentTrack: Track | null,
    playbackQueue: Track[],
    playMode: PlayMode,
  ) => {
    const setPlaybackQueue = vi.fn();
    const setOriginalQueue = vi.fn();
    const setPlayMode = vi.fn();
    const handlePlayTrack = vi.fn();

    const { result } = renderHook(() =>
      usePlayerQueue(
        currentTrack,
        playbackQueue,
        playbackQueue,
        playMode,
        setPlaybackQueue,
        setOriginalQueue,
        setPlayMode,
        handlePlayTrack,
      ),
    );
    return { result, handlePlayTrack };
  };

  beforeEach(() => {
    usePlayerStore.setState({ brokenTrackIds: [], isPlaying: true });
  });

  it("A4: normal mode, bài cuối queue, không còn target → isPlaying=false (terminal deterministic)", () => {
    const queue = [makeTrack("t1"), makeTrack("t2")];
    const current = queue[1];
    if (current === undefined) throw new Error("expected track at index 1");
    const { result, handlePlayTrack } = setup(current, queue, "normal");

    act(() => {
      result.current.handleNextTrack();
    });

    expect(handlePlayTrack).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("A4: normal mode còn bài kế → auto-advance, KHÔNG set isPlaying=false oan", () => {
    const queue = [makeTrack("t1"), makeTrack("t2")];
    const current = queue[0];
    if (current === undefined) throw new Error("expected track at index 0");
    const { result, handlePlayTrack } = setup(current, queue, "normal");

    act(() => {
      result.current.handleNextTrack();
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "t2" });
    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });
});

describe("R3.1a user next/prev intent ownership", () => {
  const setup = (currentTrack: Track | null, playbackQueue: Track[]) => {
    const setPlaybackQueue = vi.fn();
    const setOriginalQueue = vi.fn();
    const setPlayMode = vi.fn();
    const handlePlayTrack = vi.fn();

    const { result } = renderHook(() =>
      usePlayerQueue(
        currentTrack,
        playbackQueue,
        playbackQueue,
        "normal",
        setPlaybackQueue,
        setOriginalQueue,
        setPlayMode,
        handlePlayTrack,
      ),
    );
    return { result, handlePlayTrack };
  };

  it("user next supersedes an in-flight user intent — stale play continuation cannot commit", () => {
    const queue = [makeTrack("t1"), makeTrack("t2")];
    const current = queue[0];
    if (current === undefined) throw new Error("expected track at index 0");
    const { result, handlePlayTrack } = setup(current, queue);

    const stale = beginIntent("play");
    act(() => {
      result.current.handleNextTrack();
    });

    expect(stale.isCurrent()).toBe(false);
    expect(stale.abortSignal.aborted).toBe(true);
    expect(handlePlayTrack).toHaveBeenCalledWith(queue[1], undefined, true);
  });

  it("user prev supersedes an in-flight user intent too", () => {
    const queue = [
      makeTrack("t1"),
      makeTrack("t2"),
      makeTrack("t3", { queueItemId: "q-t3" }),
    ];
    const current = queue[2];
    if (current === undefined) throw new Error("expected track at index 2");
    const { result, handlePlayTrack } = setup(current, queue);

    const stale = beginIntent("play");
    act(() => {
      result.current.handlePrevTrack();
    });

    expect(stale.isCurrent()).toBe(false);
    expect(stale.abortSignal.aborted).toBe(true);
    expect(handlePlayTrack).toHaveBeenCalledWith(queue[1], undefined, true);
  });
});
