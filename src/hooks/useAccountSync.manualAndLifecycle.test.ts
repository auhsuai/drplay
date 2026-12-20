// @vitest-environment jsdom
import { runSyncCycleMock, deleteAllDocsMock, captureErrorMock, OUTCOME, FAKE_TIMERS_TO_FAKE, mountSync, flush, enableSync, cycleCount, lastCycleOptions, resetUnmountHook } from "./useAccountSyncTestUtils";
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../store/playerStore";
import { useAuthStore } from "../store/authStore";
import { SYNC_ENABLED_KEY, SYNC_MODE_KEY, setSyncEnabled, setSyncMode } from "../utils/sync/syncSettings";
import { readDirtyFlags } from "../utils/sync/syncState";
import { THEME_STORAGE_KEY } from "../utils/themeKeys";
import { SYNC_SETTINGS_POLL_MS, SYNC_SETTINGS_PUSH_DEBOUNCE_MS } from "./useAccountSync";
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

describe("useAccountSync — manual mode", () => {
  it("9. never runs by itself; the three buttons are the only path", async () => {
    enableSync("manual");

    const hook = mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(0);

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("pagehide"));
      void vi.advanceTimersByTime(60_000);
    });
    await flush();
    expect(cycleCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      await hook.result.current.runNow();
    });
    expect(lastCycleOptions()).toMatchObject({ direction: "both" });

    await act(async () => {
      await hook.result.current.uploadNow();
    });
    expect(lastCycleOptions()).toMatchObject({ direction: "push" });

    await act(async () => {
      await hook.result.current.downloadNow();
    });
    expect(lastCycleOptions()).toMatchObject({ direction: "pull" });
    expect(cycleCount()).toBe(3);
  });

  it("10. deleteCloud() deletes the cloud copy and touches nothing locally", async () => {
    enableSync("manual");
    localStorage.setItem(THEME_STORAGE_KEY, "dark");

    const hook = mountSync("tok");
    await flush();

    let deleted = false;
    await act(async () => {
      deleted = await hook.result.current.deleteCloud();
    });

    expect(deleted).toBe(true);
    expect(deleteAllDocsMock).toHaveBeenCalledTimes(1);
    expect(deleteAllDocsMock).toHaveBeenCalledWith("tok");
    // The user's local data is untouched: deleting the cloud copy is not a wipe.
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(cycleCount()).toBe(0);
  });

  it("10b. deleteCloud() reports a failed delete as false and never throws", async () => {
    enableSync("manual");
    deleteAllDocsMock.mockResolvedValue({ ok: false, reason: "offline" });

    const hook = mountSync("tok");
    await flush();

    let deleted = true;
    await act(async () => {
      deleted = await hook.result.current.deleteCloud();
    });

    expect(deleted).toBe(false);
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("reason=offline") as unknown as string,
      }),
    );
  });

  it("10c. deleteCloud() is a definite false while signed out", async () => {
    enableSync("manual");

    const hook = mountSync(null);
    await flush();

    let deleted = true;
    await act(async () => {
      deleted = await hook.result.current.deleteCloud();
    });

    expect(deleted).toBe(false);
    expect(deleteAllDocsMock).not.toHaveBeenCalled();
  });
});

describe("useAccountSync — lifecycle", () => {
  it("11. unmount clears every timer and listener", async () => {
    enableSync();
    mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(1);

    resetUnmountHook();

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      window.dispatchEvent(new Event("pagehide"));
      void vi.advanceTimersByTime(60_000);
    });
    await flush();

    expect(cycleCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("11b. a cycle that finishes after unmount does not touch state", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    enableSync();

    let release: ((value: unknown) => void) | undefined;
    runSyncCycleMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(1);

    resetUnmountHook();

    await act(async () => {
      release?.(OUTCOME);
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });

    expect(consoleError).not.toHaveBeenCalled();
    expect(cycleCount()).toBe(1);
    consoleError.mockRestore();
  });

  it("12. a second request while a cycle runs becomes ONE queued rerun", async () => {
    enableSync();
    let release: ((value: unknown) => void) | undefined;
    runSyncCycleMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
          // Only the FIRST cycle is held open; the queued rerun resolves at once.
          if (runSyncCycleMock.mock.calls.length > 1) resolve(OUTCOME);
        }),
    );

    const hook = mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(1);
    expect(hook.result.current.isSyncing).toBe(true);

    await act(async () => {
      void hook.result.current.runNow();
      void hook.result.current.runNow();
      void hook.result.current.runNow();
      // One microtask turn: the three calls reach the (blocked) runner now.
      await Promise.resolve();
    });
    // Still one in flight: no parallel cycles.
    expect(cycleCount()).toBe(1);

    await act(async () => {
      release?.(OUTCOME);
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    await flush();

    // Exactly one rerun for the whole crowd of requests.
    expect(cycleCount()).toBe(2);
    expect(hook.result.current.isSyncing).toBe(false);
  });

  it("13. switching the master switch off mid-session stops the schedule", async () => {
    enableSync();
    mountSync("tok");
    await flush();
    runSyncCycleMock.mockClear();

    // The Settings screen can flip this while the app runs; no remount follows.
    localStorage.setItem(SYNC_ENABLED_KEY, "false");

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      window.dispatchEvent(new Event("pagehide"));
      localStorage.setItem(THEME_STORAGE_KEY, "dark");
      void vi.advanceTimersByTime(SYNC_SETTINGS_POLL_MS * 2);
    });
    await flush();

    expect(cycleCount()).toBe(0);
    // A disabled feature must not even leave bookkeeping behind.
    expect(readDirtyFlags()).toEqual({
      settings: false,
      history: false,
      collections: false,
    });
  });

  it("13b. turning the master switch OFF through the setter clears the schedule at once", async () => {
    enableSync();
    mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(1);
    runSyncCycleMock.mockClear();

    // The Settings row goes through `setSyncEnabled`, which announces the change
    // in THIS window (the DOM `storage` event never fires for a local write).
    act(() => {
      setSyncEnabled(false);
    });
    await flush();

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      window.dispatchEvent(new Event("pagehide"));
      localStorage.setItem(THEME_STORAGE_KEY, "dark");
      void vi.advanceTimersByTime(SYNC_SETTINGS_POLL_MS * 2);
    });
    await flush();
    expect(cycleCount()).toBe(0);
    // The poll is gone with the effect: nothing is even marked dirty.
    expect(readDirtyFlags().settings).toBe(false);
  });

  it("14. turning the master switch ON mid-session starts exactly one full cycle", async () => {
    // Off at mount: nothing is bound at all (rule 2).
    mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(0);

    act(() => {
      setSyncEnabled(true);
    });
    await flush();

    // The same "mount" cycle a reload would have run: pull first, then push.
    expect(cycleCount()).toBe(1);
    expect(lastCycleOptions()).toMatchObject({
      token: "tok",
      direction: "both",
    });
    expect(runSyncCycleMock).toHaveBeenCalledTimes(1);

    // The background schedule is bound NOW, not on the next relaunch: the unload
    // push (which manual mode never binds) reacts immediately.
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await flush();
    expect(cycleCount()).toBe(2);
    expect(lastCycleOptions()).toMatchObject({ keepalive: true });
  });

  it("14b. turning it on does NOT run a cycle in manual mode", async () => {
    localStorage.setItem(SYNC_MODE_KEY, "manual");
    mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(0);

    act(() => {
      setSyncEnabled(true);
    });
    await flush();

    expect(cycleCount()).toBe(0);
    // Manual mode binds nothing by itself: a play must not push behind the
    // user's back either.
    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      void vi.advanceTimersByTime(60_000);
    });
    await flush();
    expect(cycleCount()).toBe(0);
  });

  it("15. picking Manual mid-session unbinds every automatic timer and listener", async () => {
    enableSync("auto");
    // `setInterval` is the settings poll: counting the calls (and the clears) is
    // the exact "is the schedule still bound" question.
    const intervalSpy = vi.spyOn(window, "setInterval");
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(1);
    // One automatic schedule: the settings poll.
    expect(intervalSpy).toHaveBeenCalledTimes(1);
    runSyncCycleMock.mockClear();

    // The Settings dropdown writes through the setter, which announces the change
    // in THIS window (a DOM `storage` event never fires for a local write). No
    // remount follows.
    act(() => {
      setSyncMode("manual");
    });
    await flush();

    // The poll is actually CLEARED, and no second one was bound...
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(intervalSpy).toHaveBeenCalledTimes(1);
    // ...and so is every listener: nothing may run behind the user's back in
    // manual mode.
    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("pagehide"));
      localStorage.setItem(THEME_STORAGE_KEY, "dark");
      void vi.advanceTimersByTime(60_000);
    });
    await flush();
    expect(cycleCount()).toBe(0);
    // A disabled schedule must not even leave bookkeeping behind.
    expect(readDirtyFlags().settings).toBe(false);
    expect(readDirtyFlags().history).toBe(false);
  });

  it("15b. picking Automatic again rebuilds the schedule and runs one full cycle", async () => {
    enableSync("manual");
    const intervalSpy = vi.spyOn(window, "setInterval");
    mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(0);
    expect(intervalSpy).not.toHaveBeenCalled();

    act(() => {
      setSyncMode("auto");
    });
    await flush();

    // Same first cycle a relaunch would have run: pull first, then push.
    expect(cycleCount()).toBe(1);
    expect(lastCycleOptions()).toMatchObject({
      token: "tok",
      direction: "both",
    });
    // The poll is bound again, so the next edit reaches the other device without
    // a relaunch either.
    expect(intervalSpy).toHaveBeenCalledTimes(1);

    runSyncCycleMock.mockClear();
    act(() => {
      localStorage.setItem(THEME_STORAGE_KEY, "dark");
      void vi.advanceTimersByTime(
        SYNC_SETTINGS_POLL_MS + SYNC_SETTINGS_PUSH_DEBOUNCE_MS,
      );
    });
    await flush();
    expect(cycleCount()).toBe(1);
  });

  it("15c. another window's mode write rebinds the schedule too", async () => {
    enableSync("auto");
    mountSync("tok");
    await flush();
    expect(cycleCount()).toBe(1);
    runSyncCycleMock.mockClear();

    act(() => {
      localStorage.setItem(SYNC_MODE_KEY, "manual");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: SYNC_MODE_KEY,
          newValue: "manual",
        }),
      );
    });
    await flush();

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      void vi.advanceTimersByTime(60_000);
    });
    await flush();
    expect(cycleCount()).toBe(0);
  });
});
