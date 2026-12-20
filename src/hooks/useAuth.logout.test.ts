// @vitest-environment jsdom
import { authState, sessionGuardState, mockedInvoke, mockedListen, mockedInvalidateCurrentSession, mockedRevokeGoogleToken, mockedStopProactiveRefresh, mockedClearAllMetadataCache, mockedWipePersistedMetadataCacheHoisted, mockedCaptureError, mockedFetchWithAuth, mockedStopProSyncWorker, mockedUpdateWorkerToken, mockedWriteRefreshToken, mockedReadRefreshToken, mockedDeleteRefreshToken, invokedCommands, flushMicrotasks } from "./useAuthTestUtils";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuth } from "./useAuth";
import { ACCESS_TOKEN_KEY, REFRESH_TOKEN_KEY, TOKEN_TIME_KEY, USER_EMAIL_KEY } from "../utils/storageKeys";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockedInvoke.mockImplementation(() => Promise.resolve(undefined));
  mockedListen.mockResolvedValue(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useAuth post-logout continuation guards (B11)", () => {
  beforeEach(() => {
    // RTL auto-cleanup is disabled in this repo: unmount every hook left
    // mounted by earlier suites so stale token-updated listeners cannot
    // pollute the dispatch assertions below.
    cleanup();
  });

  afterEach(() => {
    vi.useRealTimers();
    authState.isLoggedIn = false;
    authState.accessToken = null;
    authState.setUserProfile.mockClear();
    sessionGuardState.id = 0;
  });

  it("B11-2: ignores token-updated while a logout is still in flight (no token resurrection)", async () => {
    // Hold logout inside readRefreshToken so isLoggingOutRef stays true for
    // the whole window (real logout awaits the keyring up to seconds).
    let resolveRead: (v: string | null) => void = () => {};
    mockedReadRefreshToken.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveRead = resolve;
        }),
    );

    const { result } = renderHook(() => useAuth());

    let logoutPromise: Promise<void> = Promise.resolve();
    act(() => {
      logoutPromise = result.current.handleLogout();
    });

    act(() => {
      window.dispatchEvent(
        new CustomEvent("token-updated", { detail: { token: "resurrected" } }),
      );
    });

    // A refresh that lands mid-teardown must NOT write the token back into
    // the store or the worker (it would re-arm the proactive timer and can
    // trigger a second logout once the refresh token is gone).
    expect(authState.setAccessToken).not.toHaveBeenCalled();
    expect(mockedUpdateWorkerToken).not.toHaveBeenCalled();

    // Slice 3B: the teardown now awaits the worker abort handshake before it
    // reaches readRefreshToken, so the deferred read is installed one
    // microtask after handleLogout() starts. Let that continuation run before
    // resolving it (otherwise resolveRead is still the no-op placeholder).
    await Promise.resolve();
    resolveRead(null);
    await act(async () => {
      await logoutPromise;
    });
  });

  it("B11-3: drops the profile continuation when logout invalidates the session mid-fetch", async () => {
    sessionGuardState.id = 0;
    mockedInvalidateCurrentSession.mockImplementation(() => {
      sessionGuardState.id += 1;
    });
    authState.isLoggedIn = true;
    authState.accessToken = "tok-123";
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-123");

    // Profile fetch stays pending across the whole logout.
    let resolveProfile: (r: Response) => void = () => {};
    mockedFetchWithAuth.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveProfile = resolve;
        }),
    );

    const { result } = renderHook(() => useAuth());
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.handleLogout();
    });

    // From here on the settled profile response must not apply anything.
    authState.setUserProfile.mockClear();
    const changedListener = vi.fn();
    window.addEventListener("user-changed", changedListener);
    try {
      await act(async () => {
        resolveProfile({
          ok: true,
          json: () => Promise.resolve({ email: "stale@example.com" }),
        } as unknown as Response);
        await flushMicrotasks();
      });

      // Abort only cancels an unsettled fetch; the already-settled response
      // must be dropped by the session re-check (getCurrentSessionId moved on).
      expect(authState.setUserProfile).not.toHaveBeenCalled();
      expect(localStorage.getItem(USER_EMAIL_KEY)).toBeNull();
      expect(changedListener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("user-changed", changedListener);
    }
  });
});

describe("useAuth handleLogout backend cleanup", () => {
  it("does NOT invoke the removed clear_stream_token command (regression: command deleted in the SW migration)", async () => {
    const onLogoutExt = vi.fn();
    const { result } = renderHook(() => useAuth(onLogoutExt));

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(invokedCommands()).not.toContain("clear_stream_token");
    expect(invokedCommands()).toContain("clear_local_cache");
    // F12: the proxy keeps its own cached access token, so logout must drop it
    // or stream URLs keep working with the pre-logout token.
    expect(invokedCommands()).toContain("stream_proxy_clear_token");
    expect(mockedClearAllMetadataCache).toHaveBeenCalled();
    expect(mockedWipePersistedMetadataCacheHoisted).toHaveBeenCalled();
    expect(mockedInvalidateCurrentSession).toHaveBeenCalled();
    expect(mockedStopProSyncWorker).toHaveBeenCalled();
    expect(mockedStopProactiveRefresh).toHaveBeenCalled();
    expect(onLogoutExt).toHaveBeenCalled();
    expect(
      mockedCaptureError.mock.calls.some(([c]) =>
        c.message.includes("clear_stream_token"),
      ),
    ).toBe(false);
  });

  it("skips clear_stream_token also when a token is present and revoke runs (variant: token branch)", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-123");
    const onLogoutExt = vi.fn();
    const { result } = renderHook(() => useAuth(onLogoutExt));

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(invokedCommands()).not.toContain("clear_stream_token");
    expect(mockedRevokeGoogleToken).toHaveBeenCalledWith("tok-123");
    expect(onLogoutExt).toHaveBeenCalled();
  });

  it("logs a warn and continues logout when clear_local_cache fails (contract preserved)", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "clear_local_cache") {
        return Promise.reject(new Error("backend down"));
      }
      return Promise.resolve(undefined);
    });
    const onLogoutExt = vi.fn();
    const { result } = renderHook(() => useAuth(onLogoutExt));

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(onLogoutExt).toHaveBeenCalled();
    expect(
      mockedCaptureError.mock.calls.some(([c]) =>
        c.message.includes("Failed to clear backend cache"),
      ),
    ).toBe(true);
  });

  it("logs a warn and continues logout when stream_proxy_clear_token fails (independent block)", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "stream_proxy_clear_token") {
        return Promise.reject(new Error("proxy not running"));
      }
      return Promise.resolve(undefined);
    });
    const onLogoutExt = vi.fn();
    const { result } = renderHook(() => useAuth(onLogoutExt));

    await act(async () => {
      await result.current.handleLogout();
    });

    // A failed token clear must not abort logout nor skip the later steps.
    expect(onLogoutExt).toHaveBeenCalled();
    expect(invokedCommands()).toContain("clear_local_cache");
    expect(mockedDeleteRefreshToken).toHaveBeenCalledTimes(1);
    expect(
      mockedCaptureError.mock.calls.some(([c]) =>
        c.message.includes("Failed to clear the stream-proxy token"),
      ),
    ).toBe(true);
  });
});

describe("useAuth keyring-backed login/logout (M1c)", () => {
  it("writes the refresh token to the keyring and never to localStorage on login", () => {
    const { result } = renderHook(() => useAuth());

    act(() => {
      result.current.handleLoginSuccess({
        access_token: "a",
        refresh_token: "r",
        expires_in: 3600,
      });
    });

    expect(mockedWriteRefreshToken).toHaveBeenCalledWith("r");
    expect(localStorage.getItem(REFRESH_TOKEN_KEY)).toBeNull();
    // Access token + token_time still go to localStorage (contract preserved).
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBe("a");
    expect(localStorage.getItem(TOKEN_TIME_KEY)).not.toBeNull();
  });

  it("skips the keyring write when the login response has no refresh_token", () => {
    const { result } = renderHook(() => useAuth());

    act(() => {
      result.current.handleLoginSuccess({
        access_token: "a",
        expires_in: 3600,
      });
    });

    expect(mockedWriteRefreshToken).not.toHaveBeenCalled();
  });

  it("deletes the refresh token from the keyring on logout (no keyring residue)", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-123");
    const { result } = renderHook(() => useAuth());

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedDeleteRefreshToken).toHaveBeenCalledTimes(1);
    // Existing revoke behavior preserved.
    expect(mockedRevokeGoogleToken).toHaveBeenCalledWith("tok-123");
    expect(invokedCommands()).toContain("clear_local_cache");
  });
});

describe("useAuth handleLogout revokes the refresh token too (M2)", () => {
  it("revokes the access token THEN the keyring refresh token on logout (order matters)", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-123");
    mockedReadRefreshToken.mockResolvedValue("rt-1");
    const onLogoutExt = vi.fn();
    const { result } = renderHook(() => useAuth(onLogoutExt));

    await act(async () => {
      await result.current.handleLogout();
    });

    // The read must happen BEFORE the localStorage clear: readRefreshToken
    // falls back to the legacy LS copy when the keyring read fails.
    expect(mockedReadRefreshToken).toHaveBeenCalledTimes(1);
    // Revoke order: access token first, then the long-lived refresh token.
    expect(mockedRevokeGoogleToken.mock.calls.map((call) => call[0])).toEqual([
      "tok-123",
      "rt-1",
    ]);
    expect(mockedDeleteRefreshToken).toHaveBeenCalledTimes(1);
    expect(onLogoutExt).toHaveBeenCalled();
  });

  it("revokes only the access token when no refresh token is readable (contract preserved)", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-123");
    mockedReadRefreshToken.mockResolvedValue(null);
    const onLogoutExt = vi.fn();
    const { result } = renderHook(() => useAuth(onLogoutExt));

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedRevokeGoogleToken).toHaveBeenCalledTimes(1);
    expect(mockedRevokeGoogleToken).toHaveBeenCalledWith("tok-123");
    expect(mockedDeleteRefreshToken).toHaveBeenCalledTimes(1);
    expect(onLogoutExt).toHaveBeenCalled();
  });
});
