// @vitest-environment jsdom
import { authState, mockedInvoke, mockedListen, mockedStartProSyncWorker, mockedStopProSyncWorker, mockedSetTokenRefreshHandler, mockedScheduleProactiveRefresh, mockedUpdateWorkerToken, mockedTriggerProSync, FAKE_TIMERS_TOFAKE } from "./useAuthTestUtils";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuth } from "./useAuth";
import { PRO_SYNC_POLL_MS } from "./useProSyncPoller";
import { ACCESS_TOKEN_KEY, TOKEN_TIME_KEY } from "../utils/storageKeys";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockedInvoke.mockImplementation(() => Promise.resolve(undefined));
  mockedListen.mockResolvedValue(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useAuth init effect token expiry model (B1)", () => {
  it("schedules the proactive refresh from the stale threshold (TOKEN_EXPIRY_MS), not the 3600s server lifetime", () => {
    // Seed a token issued 48 minutes ago: still "valid" under the 50-min stale
    // threshold (TOKEN_EXPIRY_MS), so getValidToken would NOT refresh on use,
    // and the init effect must schedule a proactive refresh that fires BEFORE
    // the stale threshold. Remaining time until stale = 3000 - 2880 = ~120s.
    // Before the fix the hook used 3600 - 2880 = 720s â€” the timer would have
    // fired AFTER getValidToken already treats the token as stale.
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-123");
    localStorage.setItem(TOKEN_TIME_KEY, String(Date.now() - 48 * 60 * 1000));

    renderHook(() => useAuth());

    expect(mockedScheduleProactiveRefresh).toHaveBeenCalledTimes(1);
    const firstCall = mockedScheduleProactiveRefresh.mock.calls[0];
    if (firstCall === undefined)
      throw new Error("expected scheduleProactiveRefresh call");
    const remainingSec = firstCall[0];
    expect(remainingSec).toBeGreaterThanOrEqual(110);
    expect(remainingSec).toBeLessThanOrEqual(130);
  });
});

describe("useAuth token-updated listener (B2)", () => {
  it("updates the store and worker even when NOT logged in (regression: refresh fired before gated effect mounted)", () => {
    renderHook(() => useAuth());

    act(() => {
      window.dispatchEvent(
        new CustomEvent("token-updated", { detail: { token: "fresh-token" } }),
      );
    });

    expect(authState.setAccessToken).toHaveBeenCalledWith("fresh-token");
    expect(mockedUpdateWorkerToken).toHaveBeenCalledWith("fresh-token");
  });

  it("ignores token-updated with a non-string token (guard preserved)", () => {
    renderHook(() => useAuth());

    act(() => {
      window.dispatchEvent(
        new CustomEvent("token-updated", { detail: { token: 42 } }),
      );
    });

    expect(authState.setAccessToken).not.toHaveBeenCalled();
    expect(mockedUpdateWorkerToken).not.toHaveBeenCalled();
  });
});

describe("useAuth token-expired listener removed (B5)", () => {
  it("never registers a Tauri listener for token-expired (emitter deleted with the Rust proxy in a134f77)", () => {
    renderHook(() => useAuth());

    expect(mockedListen.mock.calls.map((call) => call[0])).not.toContain(
      "token-expired",
    );
  });
});

describe("useAuth worker lifecycle (B4)", () => {
  afterEach(() => {
    vi.useRealTimers();
    // The hoisted authState mock persists across tests; restore the default
    // logged-out shape so later suites keep their assumed initial state.
    authState.isLoggedIn = false;
    authState.accessToken = null;
  });

  it("starts the worker exactly once at login and does NOT restart it when the token is refreshed", () => {
    // LOGGED IN: store carries the login token; localStorage seeds the init
    // effect so scheduleProactiveRefresh runs like in a real session.
    authState.isLoggedIn = true;
    authState.accessToken = "tok-A";
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-A");

    const { rerender } = renderHook(() => useAuth());

    // Worker lifecycle is owned by the isLoggedIn-gated effect: exactly one
    // start with the login-time token.
    expect(mockedStartProSyncWorker).toHaveBeenCalledTimes(1);
    expect(mockedStartProSyncWorker).toHaveBeenCalledWith("tok-A");

    // Simulate a successful refresh: the B2 listener propagates the new token
    // to the store (rerender) and to the worker via updateWorkerToken.
    act(() => {
      authState.accessToken = "tok-B";
      window.dispatchEvent(
        new CustomEvent("token-updated", { detail: { token: "tok-B" } }),
      );
      rerender();
    });

    // Regression: pre-fix the accessToken dep re-ran the gated effect, whose
    // cleanup terminated the running worker mid-sync (lost isBusy/retry state).
    expect(mockedStopProSyncWorker).not.toHaveBeenCalled();
    // Worker receives the new token through the in-place update channel (B2).
    expect(mockedUpdateWorkerToken).toHaveBeenCalledWith("tok-B");
    // Still exactly one start, with the login token â€” no stop/start churn.
    expect(mockedStartProSyncWorker).toHaveBeenCalledTimes(1);
    expect(mockedStartProSyncWorker).toHaveBeenCalledWith("tok-A");
    // Refresh handler stays registered for the whole session.
    expect(mockedSetTokenRefreshHandler).toHaveBeenLastCalledWith(
      expect.any(Function),
    );
  });

  it("mounts the poller at login (immediate trigger) and unmounts it at logout", () => {
    try {
      vi.useFakeTimers({ toFake: [...FAKE_TIMERS_TOFAKE] });
      authState.isLoggedIn = true;
      authState.accessToken = "tok-A";
      localStorage.setItem(ACCESS_TOKEN_KEY, "tok-A");

      const { rerender } = renderHook(() => useAuth());

      // Poller mounted with a valid token: one immediate trigger.
      expect(mockedTriggerProSync).toHaveBeenCalledTimes(1);

      mockedTriggerProSync.mockClear();
      authState.isLoggedIn = false;
      authState.accessToken = null;
      act(() => {
        rerender();
      });

      // Poller unmounted: advancing past the poll interval must not trigger
      // a sync after logout. (Focus-listener removal is covered thoroughly in
      // useProSyncPoller.test.tsx â€” dispatching focus here would also hit the
      // listener of a still-mounted hook from a previous test, since RTL
      // auto-cleanup is disabled in this repo.)
      act(() => {
        vi.advanceTimersByTime(PRO_SYNC_POLL_MS * 3);
      });
      expect(mockedTriggerProSync).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
