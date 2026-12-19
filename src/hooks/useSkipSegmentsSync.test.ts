// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SKIP_SEGMENTS_CHANGED_EVENT } from "../utils/skipSegments/repository";
import { pullSegments, pushSegments } from "../utils/skipSegments/sync";
import { useAuthStore } from "../store/authStore";
import {
  SEGMENT_PUSH_DEBOUNCE_MS,
  useSkipSegmentsSync,
} from "./useSkipSegmentsSync";

// The hook owns ORDER, DEBOUNCING and LISTENER LIFECYCLE only — the Drive work
// itself lives in the sync layer (tested in sync.test.ts), so mocking that pair
// is what makes this contract observable without a full App harness.
vi.mock("../utils/skipSegments/sync", () => ({
  pullSegments: vi.fn(),
  pushSegments: vi.fn(),
}));

const mockedPullSegments = vi.mocked(pullSegments);
const mockedPushSegments = vi.mocked(pushSegments);

// Fake timers only: React's scheduler must keep flushing on the real event
// loop (same pattern as useProSyncPoller.test.tsx).
const FAKE_TIMERS_TO_FAKE = ["setTimeout", "clearTimeout"] as const;

// @testing-library/react has no auto-cleanup here (vitest globals are off), so
// every mounted hook is unmounted explicitly — otherwise a listener from one
// test would answer the next test's events.
let unmountHook: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS_TO_FAKE] });
  useAuthStore.setState({ activeAccountId: null });
  mockedPullSegments.mockReset();
  mockedPullSegments.mockResolvedValue(true);
  mockedPushSegments.mockReset();
  mockedPushSegments.mockResolvedValue(true);
});

afterEach(() => {
  unmountHook?.();
  unmountHook = undefined;
  vi.useRealTimers();
});

function mountSync(accessToken: string | null) {
  const hook = renderHook(() => {
    useSkipSegmentsSync(accessToken);
  });
  unmountHook = hook.unmount;
  return hook;
}

/** Flush the mount-time async chain (pull, then push). */
async function flushMount(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("useSkipSegmentsSync", () => {
  it("does nothing while the active library account is Telegram", async () => {
    useAuthStore.setState({ activeAccountId: "telegram:42" });
    mountSync("tok");
    await flushMount();

    act(() => {
      window.dispatchEvent(new Event(SKIP_SEGMENTS_CHANGED_EVENT));
      window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS * 2);
    });

    expect(mockedPullSegments).not.toHaveBeenCalled();
    expect(mockedPushSegments).not.toHaveBeenCalled();
  });

  it("does nothing at all without a token", async () => {
    mountSync(null);
    await flushMount();

    act(() => {
      window.dispatchEvent(new Event(SKIP_SEGMENTS_CHANGED_EVENT));
      window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS * 2);
    });

    expect(mockedPullSegments).not.toHaveBeenCalled();
    expect(mockedPushSegments).not.toHaveBeenCalled();
  });

  it("pulls once, THEN pushes once on mount (remote deletes win first)", async () => {
    const order: string[] = [];
    mockedPullSegments.mockImplementation(() => {
      order.push("pull");
      return Promise.resolve(true);
    });
    mockedPushSegments.mockImplementation(() => {
      order.push("push");
      return Promise.resolve(true);
    });

    mountSync("tok");
    await flushMount();

    expect(order).toEqual(["pull", "push"]);
    expect(mockedPullSegments).toHaveBeenCalledTimes(1);
    expect(mockedPushSegments).toHaveBeenCalledTimes(1);
    // The hook uses the prop it was given; no token re-fetch of its own.
    expect(mockedPullSegments).toHaveBeenCalledWith("tok");
    expect(mockedPushSegments).toHaveBeenCalledWith("tok");
  });

  it("does not push until the pull has finished", async () => {
    let releasePull!: (value: boolean) => void;
    mockedPullSegments.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          releasePull = resolve;
        }),
    );

    mountSync("tok");
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockedPullSegments).toHaveBeenCalledTimes(1);
    expect(mockedPushSegments).not.toHaveBeenCalled();

    await act(async () => {
      releasePull(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockedPushSegments).toHaveBeenCalledTimes(1);
  });

  it("debounces a burst of change events into ONE push", async () => {
    mountSync("tok");
    await flushMount();
    mockedPushSegments.mockClear();

    act(() => {
      for (let i = 0; i < 5; i++) {
        window.dispatchEvent(new Event(SKIP_SEGMENTS_CHANGED_EVENT));
      }
    });
    // Nothing yet: the debounce window is still open.
    expect(mockedPushSegments).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS);
    });

    expect(mockedPushSegments).toHaveBeenCalledTimes(1);
  });

  it("restarts the debounce on each new event (a later edit still pushes)", async () => {
    mountSync("tok");
    await flushMount();
    mockedPushSegments.mockClear();

    act(() => {
      window.dispatchEvent(new Event(SKIP_SEGMENTS_CHANGED_EVENT));
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS - 500);
    });
    act(() => {
      window.dispatchEvent(new Event(SKIP_SEGMENTS_CHANGED_EVENT));
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS - 500);
    });
    expect(mockedPushSegments).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS);
    });
    expect(mockedPushSegments).toHaveBeenCalledTimes(1);
  });

  it("pushes immediately (no debounce) when the browser comes back online", async () => {
    mountSync("tok");
    await flushMount();
    mockedPushSegments.mockClear();

    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    expect(mockedPushSegments).toHaveBeenCalledTimes(1);
  });

  it("removes every listener and clears a pending debounce on unmount", async () => {
    mountSync("tok");
    await flushMount();
    mockedPushSegments.mockClear();

    // Leave a debounce in flight, then unmount before it fires.
    act(() => {
      window.dispatchEvent(new Event(SKIP_SEGMENTS_CHANGED_EVENT));
    });
    unmountHook?.();
    unmountHook = undefined;

    act(() => {
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS * 2);
      window.dispatchEvent(new Event(SKIP_SEGMENTS_CHANGED_EVENT));
      window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS * 2);
    });

    expect(mockedPushSegments).not.toHaveBeenCalled();
    expect(mockedPullSegments).toHaveBeenCalledTimes(1);
  });

  it("re-runs the mount sequence when the token changes, and stops on logout", async () => {
    const initialProps: { token: string | null } = { token: "tok-1" };
    const hook = renderHook(
      ({ token }: { token: string | null }) => {
        useSkipSegmentsSync(token);
      },
      { initialProps },
    );
    unmountHook = hook.unmount;
    await flushMount();
    expect(mockedPullSegments).toHaveBeenCalledTimes(1);

    await act(async () => {
      hook.rerender({ token: "tok-2" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockedPullSegments).toHaveBeenCalledTimes(2);
    expect(mockedPullSegments).toHaveBeenLastCalledWith("tok-2");

    mockedPullSegments.mockClear();
    mockedPushSegments.mockClear();
    await act(async () => {
      hook.rerender({ token: null });
      await Promise.resolve();
    });

    act(() => {
      window.dispatchEvent(new Event(SKIP_SEGMENTS_CHANGED_EVENT));
      window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS * 2);
    });
    expect(mockedPullSegments).not.toHaveBeenCalled();
    expect(mockedPushSegments).not.toHaveBeenCalled();
  });

  it("cancels a push scheduled before logout instead of firing it with the old token", async () => {
    const initialProps: { token: string | null } = { token: "tok-1" };
    const hook = renderHook(
      ({ token }: { token: string | null }) => {
        useSkipSegmentsSync(token);
      },
      { initialProps },
    );
    unmountHook = hook.unmount;
    await flushMount();
    mockedPushSegments.mockClear();

    act(() => {
      window.dispatchEvent(new Event(SKIP_SEGMENTS_CHANGED_EVENT));
    });
    await act(async () => {
      hook.rerender({ token: null });
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(SEGMENT_PUSH_DEBOUNCE_MS);
    });

    expect(mockedPushSegments).not.toHaveBeenCalled();
  });
});
