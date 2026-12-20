// @vitest-environment jsdom
import { runSyncCycleMock, deleteAllDocsMock, captureErrorMock, OUTCOME, FAKE_TIMERS_TO_FAKE, mountSync, flush, enableSync, cycleCount, lastCycleOptions, resetUnmountHook } from "./useAccountSyncTestUtils";
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../store/playerStore";
import { useAuthStore } from "../store/authStore";
import { markDirty, readDirtyFlags, readSyncStatus } from "../utils/sync/syncState";
import { LANGUAGE_KEY } from "../utils/storageKeys";
import { THEME_STORAGE_KEY } from "../utils/themeKeys";
import { SYNC_HISTORY_PUSH_THROTTLE_MS, SYNC_SETTINGS_POLL_MS, SYNC_SETTINGS_PUSH_DEBOUNCE_MS } from "./useAccountSync";
import { __resetSyncRunnerForTests } from "../utils/sync/syncRunner";

beforeEach(() => {
  localStorage.clear();
  // The runner is a process-wide singleton: one test's lock/queue must never
  // leak into the next one's "one cycle at a time" assertion.
  __resetSyncRunnerForTests();
  useAuthStore.setState({ accessToken: null });
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS_TO_FAKE] });
  vi.setSystemTime(new Date("2026-12-13T09:00:00.000Z"));
  runSyncCycleMock.mockReset();
  runSyncCycleMock.mockResolvedValue(OUTCOME);
  deleteAllDocsMock.mockReset();
  deleteAllDocsMock.mockResolvedValue({ ok: true });
  captureErrorMock.mockClear();
  // The player store is a process-wide singleton: a previous test's play state
  // must not leak into the next one's pause assertion.
  usePlayerStore.setState({
    isPlaying: false,
    currentTrack: null,
    playbackQueue: [],
    originalQueue: [],
  });
});

afterEach(() => {
  resetUnmountHook();
  __resetSyncRunnerForTests();
  vi.useRealTimers();
});

describe("useAccountSync — nothing happens unless the feature is usable", () => {
  it("1. sync OFF: no cycle, no timer, no listener, and the buttons are no-ops", async () => {
    // No `drplay_sync_enabled` at all: sync is opt-in, so this is "off".
    const hook = mountSync("tok");
    await flush();

    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("pagehide"));
      void vi.advanceTimersByTime(60_000);
    });
    await flush();

    await act(async () => {
      await hook.result.current.runNow();
      await hook.result.current.uploadNow();
      await hook.result.current.downloadNow();
    });
    await flush();

    expect(cycleCount()).toBe(0);
    expect(deleteAllDocsMock).not.toHaveBeenCalled();
    // Nothing was announced either: no cycle ran, so no status may be written.
    expect(readSyncStatus()).toEqual({ at: null, result: null });
  });

  it("2. no access token: no cycle even with the feature switched on", async () => {
    enableSync();

    mountSync(null);
    await flush();

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      void vi.advanceTimersByTime(60_000);
    });
    await flush();

    expect(cycleCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useAccountSync — auto mode", () => {
  it("3. runs ONE full cycle on mount, then reports the outcome", async () => {
    enableSync();

    const hook = mountSync("tok");
    await flush();

    expect(cycleCount()).toBe(1);
    expect(lastCycleOptions()).toMatchObject({
      token: "tok",
      direction: "both",
    });
    expect(hook.result.current.isSyncing).toBe(false);
    expect(hook.result.current.status.result).toBe("ok");
    expect(readSyncStatus().result).toBe("ok");
  });

  it("4. a settings edit becomes ONE debounced cycle, even for a burst", async () => {
    enableSync();
    mountSync("tok");
    await flush();
    runSyncCycleMock.mockClear();

    // One edit: the poll notices it, then the debounce window has to elapse.
    act(() => {
      localStorage.setItem(THEME_STORAGE_KEY, "dark");
      vi.advanceTimersByTime(SYNC_SETTINGS_POLL_MS);
    });
    expect(cycleCount()).toBe(0);
    // The edit is remembered even before the push happens.
    expect(readDirtyFlags().settings).toBe(true);

    act(() => {
      void vi.advanceTimersByTime(SYNC_SETTINGS_PUSH_DEBOUNCE_MS);
    });
    await flush();
    expect(cycleCount()).toBe(1);

    // Three changes inside ONE poll window collapse into a single cycle.
    runSyncCycleMock.mockClear();
    act(() => {
      localStorage.setItem(THEME_STORAGE_KEY, "light");
      localStorage.setItem(LANGUAGE_KEY, "vi");
      localStorage.setItem(THEME_STORAGE_KEY, "system");
      vi.advanceTimersByTime(SYNC_SETTINGS_POLL_MS);
      void vi.advanceTimersByTime(SYNC_SETTINGS_PUSH_DEBOUNCE_MS);
    });
    await flush();
    expect(cycleCount()).toBe(1);
  });

  it("5. history pushes are throttled to one per window, and the LAST edit still pushes", async () => {
    enableSync();
    mountSync("tok");
    await flush();
    runSyncCycleMock.mockClear();

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
    });
    await flush();
    expect(cycleCount()).toBe(0);
    expect(readDirtyFlags().history).toBe(true);

    // Two events inside the same window must not schedule two cycles.
    act(() => {
      void vi.advanceTimersByTime(1_000);
      window.dispatchEvent(new Event("recent-updated"));
      void vi.advanceTimersByTime(SYNC_HISTORY_PUSH_THROTTLE_MS - 1_001);
    });
    await flush();
    expect(cycleCount()).toBe(0);

    act(() => {
      void vi.advanceTimersByTime(1);
    });
    await flush();
    expect(cycleCount()).toBe(1);
    expect(lastCycleOptions()).toMatchObject({ direction: "both" });
  });

  it("6. pausing playback pushes pending history immediately (no 30s wait)", async () => {
    enableSync();
    mountSync("tok");
    await flush();
    runSyncCycleMock.mockClear();

    act(() => {
      markDirty("history");
      usePlayerStore.getState().setIsPlaying(true);
    });
    await flush();
    // Starting playback is not a reason to push.
    expect(cycleCount()).toBe(0);

    act(() => {
      usePlayerStore.getState().setIsPlaying(false);
    });
    await flush();
    expect(cycleCount()).toBe(1);
  });

  it("6b. a track change flushes history only while the part is dirty", async () => {
    enableSync();
    mountSync("tok");
    await flush();
    runSyncCycleMock.mockClear();

    act(() => {
      usePlayerStore
        .getState()
        .setCurrentTrack({ id: "track-1", name: "one" } as never);
    });
    await flush();
    expect(cycleCount()).toBe(0);

    act(() => {
      markDirty("history");
      usePlayerStore
        .getState()
        .setCurrentTrack({ id: "track-2", name: "two" } as never);
    });
    await flush();
    expect(cycleCount()).toBe(1);
  });

  it("7. coming back online retries after an offline result", async () => {
    enableSync();
    runSyncCycleMock.mockResolvedValueOnce({ ...OUTCOME, status: "offline" });
    mountSync("tok");
    await flush();
    expect(readSyncStatus().result).toBe("offline");
    runSyncCycleMock.mockClear();

    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await flush();

    expect(cycleCount()).toBe(1);
  });

  it("8. leaving the app runs one keepalive cycle", async () => {
    enableSync();
    mountSync("tok");
    await flush();
    runSyncCycleMock.mockClear();

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await flush();
    expect(cycleCount()).toBe(1);
    expect(lastCycleOptions()).toMatchObject({ keepalive: true });

    // `beforeunload` is the other half of "the window is going away".
    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    await flush();
    expect(cycleCount()).toBe(2);
    expect(lastCycleOptions()).toMatchObject({ keepalive: true });
  });
});
