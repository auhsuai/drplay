// @vitest-environment jsdom
import {
  invokeMock,
  fakeController,
  installFakeOn,
  makeTrack,
  renderPolicy,
  FORMAT_ERROR,
  NETWORK_ERROR,
} from "./usePlayerPlaybackPolicyTestUtils";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../store/playerStore";
import {
  guardAllowsAutoAdvance,
  resetAdvanceGuard,
} from "../../utils/playerError";
import { __resetPlaybackIntentForTests, beginIntent } from "./playbackIntent";

beforeEach(() => {
  fakeController.on.mockClear();
  fakeController.playTrack.mockClear();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  installFakeOn();
  fakeController._handlers = {};
  __resetPlaybackIntentForTests();
  usePlayerStore.setState({
    currentTrack: makeTrack(),
    isPlaying: true,
    playMode: "normal",
    brokenTrackIds: [],
    errorInfo: null,
  });
  resetAdvanceGuard();
});

afterEach(() => {
  // The project has no vitest `globals`, so RTL auto-cleanup is not
  // registered: without this, every hook instance of the file stays mounted
  // and keeps subscribing/arming storm timers across tests.
  cleanup();
  usePlayerStore.setState({
    currentTrack: null,
    isPlaying: false,
    playMode: "normal",
    brokenTrackIds: [],
    errorInfo: null,
  });
  resetAdvanceGuard();
  vi.useRealTimers();
});

describe("usePlayerPlaybackPolicy broken-track marking (Task D — repeat-all loop guard)", () => {
  it("Task D regression: error format_error → đánh dấu track hiện tại broken (auto-advance sẽ skip)", () => {
    renderPolicy();
    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("track-1");

    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });

    expect(usePlayerStore.getState().brokenTrackIds).toContain("track-1");
  });

  it("Task D: error network_interrupted (retryable) → KHÔNG đánh dấu broken", () => {
    renderPolicy();

    act(() => {
      fakeController._emit("error", NETWORK_ERROR);
    });

    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("track-1");
  });

  it("Task D: ended tự nhiên (không kèm error) → KHÔNG đánh dấu broken (auto-advance như cũ)", () => {
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("ended");
    });

    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("track-1");
    expect(onNextTrack).toHaveBeenCalledTimes(1);
  });

  it("Task D: không có currentTrack → error format_error không crash, không đánh dấu", () => {
    usePlayerStore.setState({ currentTrack: null });
    renderPolicy();

    expect(() => {
      act(() => {
        fakeController._emit("error", FORMAT_ERROR);
      });
    }).not.toThrow();
    expect(usePlayerStore.getState().brokenTrackIds).toEqual([]);
  });
});

describe("usePlayerPlaybackPolicy auto-advance storm guard (Fix I — queue cháy hết im lặng)", () => {
  function stormBlock(onNext: ReturnType<typeof vi.fn>) {
    // 3 lần error format_error + ended liên tiếp → chạm ngưỡng storm
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    expect(onNext).toHaveBeenCalledTimes(2);
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    expect(usePlayerStore.getState().errorInfo?.code).toBe("advance_stopped");
    act(() => {
      fakeController._emit("ended");
    });
  }

  it("Fix I regression: 3 format_error liên tiếp trong window → ended thứ 3 KHÔNG next, dừng phát + hiện thông báo storm", () => {
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    expect(onNextTrack).toHaveBeenCalledTimes(2);

    // Lỗi thứ 3 chạm ngưỡng STORM_ERRORS → thông báo rõ ràng thay vì toast
    // format_error bị reset theo track (root cause: user không thấy gì).
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    expect(usePlayerStore.getState().errorInfo?.code).toBe("advance_stopped");

    // Ended kèm theo KHÔNG được auto-next — queue dừng đốt, playback dừng.
    act(() => {
      fakeController._emit("ended");
    });
    expect(onNextTrack).toHaveBeenCalledTimes(2);
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("Fix I: 2 lỗi rồi window trôi (15s) → lỗi sau mở cửa sổ mới, ended vẫn next (không chặn nhầm)", () => {
    vi.useFakeTimers();
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    // Window 15s đã trôi hẳn so với lỗi đầu → lỗi tiếp theo bắt đầu cửa sổ mới
    act(() => {
      vi.advanceTimersByTime(16_000);
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });

    expect(onNextTrack).toHaveBeenCalledTimes(1);
    // Not the storm banner — the 3rd error is a fresh window (per-track toast).
    expect(usePlayerStore.getState().errorInfo?.code).not.toBe(
      "advance_stopped",
    );
  });

  it("Fix I: 'play' event (phát thành công) reset counter → 2 lỗi kế tiếp vẫn next, lỗi thứ 3 kể từ reset mới chặn", () => {
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    expect(onNextTrack).toHaveBeenCalledTimes(2);

    // Phát thành công → guard reset (nếu không reset, lỗi kế tiếp đã chặn)
    act(() => {
      fakeController._emit("play");
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    expect(onNextTrack).toHaveBeenCalledTimes(4);

    // Lỗi thứ 3 kể từ play → chặn như storm mới
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    expect(usePlayerStore.getState().errorInfo?.code).toBe("advance_stopped");
    act(() => {
      fakeController._emit("ended");
    });
    expect(onNextTrack).toHaveBeenCalledTimes(4);
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("Fix I: network_interrupted (retryable) KHÔNG đếm vào storm counter", () => {
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("error", NETWORK_ERROR);
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });
    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
    });
    act(() => {
      fakeController._emit("ended");
    });

    // Vẫn chặn sau đúng 3 format_error (network không cộng dồn)
    expect(onNextTrack).toHaveBeenCalledTimes(2);
    expect(usePlayerStore.getState().errorInfo?.code).toBe("advance_stopped");
  });

  it("Fix I: ended phát hết bài tự nhiên (không có format_error trước) → luôn next, không bao giờ chặn", () => {
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("ended");
    });
    act(() => {
      fakeController._emit("ended");
    });
    act(() => {
      fakeController._emit("ended");
    });

    expect(onNextTrack).toHaveBeenCalledTimes(3);
    expect(usePlayerStore.getState().errorInfo).toBeNull();
    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });

  it("F8-3: hết cooldown 30s không có error mới → banner advance_stopped tự clear + guard re-arm", () => {
    vi.useFakeTimers();
    const { onNextTrack } = renderPolicy();

    stormBlock(onNextTrack);
    expect(usePlayerStore.getState().errorInfo?.code).toBe("advance_stopped");
    expect(guardAllowsAutoAdvance(Date.now())).toBe(false);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(usePlayerStore.getState().errorInfo).toBeNull();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
  });

  it("F8-3: error khác overwrite banner storm → hết cooldown KHÔNG clear lỗi khác", () => {
    vi.useFakeTimers();
    const { onNextTrack } = renderPolicy();

    stormBlock(onNextTrack);
    act(() => {
      fakeController._emit("error", NETWORK_ERROR);
    });
    expect(usePlayerStore.getState().errorInfo).toEqual(NETWORK_ERROR);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(usePlayerStore.getState().errorInfo).toEqual(NETWORK_ERROR);
  });

  it("F8-3: unmount → timer storm được cleanup (không tự clear store sau khi hook gỡ)", () => {
    vi.useFakeTimers();
    const { onNextTrack, unmount } = renderPolicy();

    stormBlock(onNextTrack);
    expect(usePlayerStore.getState().errorInfo?.code).toBe("advance_stopped");

    unmount();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(usePlayerStore.getState().errorInfo?.code).toBe("advance_stopped");
  });
});

describe("usePlayerPlaybackPolicy repeat-one ended replay (B16-3)", () => {
  it("B16-3: ended + repeat-one → replay cùng track, KHÔNG ép startTime 0, KHÔNG next", () => {
    const cur = makeTrack();
    usePlayerStore.setState({ currentTrack: cur, playMode: "repeat-one" });
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("ended");
    });

    expect(fakeController.playTrack).toHaveBeenCalledTimes(1);
    expect(fakeController.playTrack.mock.calls[0]).toEqual([cur]);
    expect(onNextTrack).not.toHaveBeenCalled();
  });

  it("repeat-one 10 vòng ended → replay đúng track mỗi vòng, không seek-0/startTime (audit #10)", () => {
    const cur = makeTrack();
    usePlayerStore.setState({ currentTrack: cur, playMode: "repeat-one" });
    const { onNextTrack } = renderPolicy();

    for (let loop = 0; loop < 10; loop++) {
      act(() => {
        fakeController._emit("ended");
      });
    }

    expect(fakeController.playTrack).toHaveBeenCalledTimes(10);
    for (const call of fakeController.playTrack.mock.calls) {
      expect(call).toEqual([cur]);
    }
    expect(onNextTrack).not.toHaveBeenCalled();
  });

  it.each(["next", "play", "pause"] as const)(
    "repeat-one ended while a user '%s' intent is in flight → replay bị từ chối, user intent wins",
    (kind) => {
      const cur = makeTrack();
      usePlayerStore.setState({ currentTrack: cur, playMode: "repeat-one" });
      const { onNextTrack } = renderPolicy();
      const user = beginIntent(kind);

      act(() => {
        fakeController._emit("ended");
      });

      expect(fakeController.playTrack).not.toHaveBeenCalled();
      expect(onNextTrack).not.toHaveBeenCalled();
      expect(user.isCurrent()).toBe(true);
      expect(user.abortSignal.aborted).toBe(false);

      user.end();
    },
  );

  it("B16-3 regression: ended + mode thường → next, không replay", () => {
    const cur = makeTrack();
    usePlayerStore.setState({ currentTrack: cur, playMode: "normal" });
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("ended");
    });

    expect(onNextTrack).toHaveBeenCalledTimes(1);
    expect(fakeController.playTrack).not.toHaveBeenCalled();
  });
});

describe("usePlayerPlaybackPolicy auto-advance system guard (R3.1a — contract (a))", () => {
  it("ended while a user intent is in flight → auto-advance is blocked (user wins, no next)", () => {
    const { onNextTrack } = renderPolicy();
    const user = beginIntent("play");

    act(() => {
      fakeController._emit("ended");
    });

    expect(onNextTrack).not.toHaveBeenCalled();
    expect(user.isCurrent()).toBe(true);
    expect(user.abortSignal.aborted).toBe(false);

    user.end();
  });
});
