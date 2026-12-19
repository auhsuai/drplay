/**
 * The settings panel's READER — and the "two schedulers" regression.
 *
 * The review finding this file locks down: the panel used to mount the
 * ORCHESTRATION hook, so opening Settings gave the app a second settings poll,
 * a second `recent-updated`/`pagehide` listener and a second single-flight lock.
 * Mounting a cycle on open and letting two cycles overlap are the two things the
 * lock exists to prevent, so the assertions here are about COUNTS:
 *
 * - one scheduler + one reader ⇒ exactly one cycle and one timer per trigger;
 * - one reader alone ⇒ zero timers and zero cycles (it only observes);
 * - a burst of `runNow()` while both are mounted ⇒ one cycle plus one queued
 *   rerun, never two in flight.
 *
 * The engine is mocked exactly as in `useAccountSync.test.ts` (`runSyncCycle` is
 * the observable unit of work); bookkeeping and the settings/status modules stay
 * real, so "nothing was marked dirty" is a real storage read.
 */

// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runSyncCycleMock, deleteAllDocsMock, captureErrorMock } = vi.hoisted(
  () => ({
    runSyncCycleMock: vi.fn(),
    deleteAllDocsMock: vi.fn(),
    captureErrorMock: vi.fn(async () => {}),
  }),
);

vi.mock("../utils/sync/engine", () => ({ runSyncCycle: runSyncCycleMock }));
vi.mock("../utils/sync/syncClient", () => ({
  isSyncWorkerConfigured: () => true,
  deleteAllDocs: deleteAllDocsMock,
}));
vi.mock("../utils/errorLog", () => ({ captureError: captureErrorMock }));

import { useAuthStore } from "../store/authStore";
import { SYNC_ENABLED_KEY, SYNC_MODE_KEY } from "../utils/sync/syncSettings";
import { __resetSyncRunnerForTests } from "../utils/sync/syncRunner";
import { SYNC_HISTORY_PUSH_THROTTLE_MS } from "./useAccountSync";
import { useAccountSync } from "./useAccountSync";
import { useAccountSyncState } from "./useAccountSyncState";

const OUTCOME = {
  status: "ok",
  parts: {
    settings: "unchanged",
    history: "unchanged",
    collections: "unchanged",
  },
} as const;

const TOKEN = "tok";

let unmountHook: (() => void) | undefined;

const FAKE_TIMERS_TO_FAKE = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Date",
] as const;

/** Pump the microtask queue so a resolved cycle (and its state write) lands. */
async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

/**
 * The pair the real app has when Settings is open: `App.tsx` schedules, the
 * panel reads. The reader takes its token from `useAuthStore` (its SSOT), so the
 * store is seeded the same way a launch would seed it.
 */
function mountAppAndSettings(accessToken: string | null = TOKEN) {
  useAuthStore.setState({ accessToken });
  const hook = renderHook(() => {
    useAccountSync(accessToken);
    return useAccountSyncState();
  });
  unmountHook = hook.unmount;
  return hook;
}

function mountSettingsOnly(accessToken: string | null = TOKEN) {
  useAuthStore.setState({ accessToken });
  const hook = renderHook(() => useAccountSyncState());
  unmountHook = hook.unmount;
  return hook;
}

function enableSync(mode: "auto" | "manual" = "auto"): void {
  localStorage.setItem(SYNC_ENABLED_KEY, "true");
  localStorage.setItem(SYNC_MODE_KEY, mode);
}

function cycleCount(): number {
  return runSyncCycleMock.mock.calls.length;
}

/**
 * The timer count a bare React render already carries.
 *
 * `vi.getTimerCount()` is an absolute counter, and React 19's act environment
 * keeps a couple of its own timers alive, so a `toBe(0)` / `toBe(1)` assertion
 * would compare our schedule against React's bookkeeping. Measuring an empty
 * render first turns it into "how many timers did OUR hook add", which is the
 * question these tests actually ask.
 */
function idleTimerCount(): number {
  const probe = renderHook(() => null);
  const count = vi.getTimerCount();
  probe.unmount();
  return count;
}

beforeEach(() => {
  localStorage.clear();
  __resetSyncRunnerForTests();
  useAuthStore.setState({ accessToken: null, activeAccountId: null });
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS_TO_FAKE] });
  vi.setSystemTime(new Date("2026-12-13T09:00:00.000Z"));
  runSyncCycleMock.mockReset();
  runSyncCycleMock.mockResolvedValue(OUTCOME);
  deleteAllDocsMock.mockReset();
  deleteAllDocsMock.mockResolvedValue({ ok: true });
  captureErrorMock.mockClear();
});

afterEach(() => {
  unmountHook?.();
  unmountHook = undefined;
  useAuthStore.setState({ activeAccountId: null });
  __resetSyncRunnerForTests();
  vi.useRealTimers();
});

describe("useAccountSyncState — the panel does not schedule", () => {
  it("gates the scheduler and manual buttons while Telegram is the active library", async () => {
    enableSync("manual");
    useAuthStore.setState({ activeAccountId: "telegram:42" });

    const view = mountAppAndSettings();
    await flush();
    expect(cycleCount()).toBe(0);

    await act(async () => {
      await view.result.current.runNow();
      await view.result.current.uploadNow();
      await view.result.current.downloadNow();
      await view.result.current.deleteCloud();
    });
    await flush();

    expect(cycleCount()).toBe(0);
    expect(deleteAllDocsMock).not.toHaveBeenCalled();
  });

  it("1. app shell + Settings: ONE mount cycle and ONE poll, not two of each", async () => {
    enableSync();
    // `setInterval` is the settings poll: counting the CALLS is the exact "how
    // many schedules exist" question (a second scheduler binds a second one).
    const intervalSpy = vi.spyOn(window, "setInterval");

    mountAppAndSettings();
    await flush();

    // The regression: the second instance used to run its own mount cycle and
    // bind its own poll, so opening Settings pushed an extra cycle.
    expect(cycleCount()).toBe(1);
    expect(intervalSpy).toHaveBeenCalledTimes(1);

    runSyncCycleMock.mockClear();
    // ONE `recent-updated` listener ⇒ ONE trailing push at the end of the
    // window. Two listeners would schedule two cycles 30 s later.
    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
    });
    await flush();
    expect(cycleCount()).toBe(0);

    act(() => {
      void vi.advanceTimersByTime(SYNC_HISTORY_PUSH_THROTTLE_MS);
    });
    await flush();
    expect(cycleCount()).toBe(1);
    // ...and no extra poll was bound along the way.
    expect(intervalSpy).toHaveBeenCalledTimes(1);
  });

  it("2. the panel alone binds no timer, runs no cycle, and its buttons still work", async () => {
    enableSync();
    const idle = idleTimerCount();
    const intervalSpy = vi.spyOn(window, "setInterval");

    const hook = mountSettingsOnly();
    await flush();

    // Nothing to poll, nothing to debounce: a reader that schedules is the bug.
    expect(vi.getTimerCount()).toBe(idle);
    expect(intervalSpy).not.toHaveBeenCalled();
    expect(cycleCount()).toBe(0);

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
      window.dispatchEvent(new Event("pagehide"));
      void vi.advanceTimersByTime(60_000);
    });
    await flush();
    expect(cycleCount()).toBe(0);

    // The buttons go through the shared runner, so they work without a schedule.
    await act(async () => {
      await hook.result.current.runNow();
    });
    expect(cycleCount()).toBe(1);
    expect(runSyncCycleMock.mock.calls[0]?.[0]).toMatchObject({
      token: TOKEN,
      direction: "both",
    });
  });

  it("3. both hooks share ONE lock: a burst of runNow() is one cycle + one rerun", async () => {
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

    const hook = mountAppAndSettings();
    await flush();
    expect(cycleCount()).toBe(1);
    // The reader sees the app shell's in-flight cycle: one flag, one runner.
    expect(hook.result.current.isSyncing).toBe(true);

    await act(async () => {
      void hook.result.current.runNow();
      void hook.result.current.runNow();
      void hook.result.current.runNow();
      // One microtask turn: the three calls reach the (blocked) runner now.
      await Promise.resolve();
    });
    // Still one in flight: no parallel cycles, with no second lock to hide in.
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

  it("3b. two readers share the same runner, so one cycle is visible to both", async () => {
    enableSync();

    let release: ((value: unknown) => void) | undefined;
    runSyncCycleMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    useAuthStore.setState({ accessToken: TOKEN });
    const hook = renderHook(() => {
      useAccountSync(TOKEN);
      return {
        first: useAccountSyncState(),
        second: useAccountSyncState(),
      };
    });
    unmountHook = hook.unmount;
    await flush();

    expect(hook.result.current.first.isSyncing).toBe(true);
    expect(hook.result.current.second.isSyncing).toBe(true);

    await act(async () => {
      release?.(OUTCOME);
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    await flush();

    expect(hook.result.current.first.isSyncing).toBe(false);
    expect(hook.result.current.second.isSyncing).toBe(false);
    expect(cycleCount()).toBe(1);
  });

  it("4. the delete goes through the same runner, and reports a definite false when signed out", async () => {
    enableSync();

    const signedIn = mountSettingsOnly();
    await flush();
    let deleted = false;
    await act(async () => {
      deleted = await signedIn.result.current.deleteCloud();
    });
    expect(deleted).toBe(true);
    expect(deleteAllDocsMock).toHaveBeenCalledWith(TOKEN);

    unmountHook?.();
    unmountHook = undefined;

    const signedOut = mountSettingsOnly(null);
    await flush();
    let signedOutDeleted = true;
    await act(async () => {
      signedOutDeleted = await signedOut.result.current.deleteCloud();
    });
    expect(signedOutDeleted).toBe(false);
    expect(deleteAllDocsMock).toHaveBeenCalledTimes(1);
  });
});
