// @vitest-environment jsdom
import { recordWatchPositionMock, audioMock, mockedGet, mockedGetValidToken, mockedGetPrefetchedStreamUrl, mockedCaptureError, SESSION_STORAGE_KEY, makeTrack, makeHook, flushMicrotasks } from "./usePlayerSessionTestUtils";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerSession, savePlayerSessionNow } from "./usePlayerSession";
import { PLAYER_STOP_EVENT } from "./usePlayerLifecycle";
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
