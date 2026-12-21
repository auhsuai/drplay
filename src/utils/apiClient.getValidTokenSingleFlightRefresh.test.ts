import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { getValidToken, TokenRefreshError, deleteRefreshToken } from "./apiClient";
import { stopProactiveRefresh } from "./apiClient";
import { captureError } from "./errorLog";
import { getCurrentSessionId } from "./sessionGuard";
import { ACCESS_TOKEN_KEY, REFRESH_TOKEN_KEY, TOKEN_TIME_KEY } from "./storageKeys";
import { withPendingGuard, makeStorage } from "./apiClient.testUtils";
import type { InvokeHandler, CommandHandlers } from "./apiClient.testUtils";


vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("./sessionGuard", () => ({
  getCurrentSessionId: vi.fn(),
  invalidateCurrentSession: vi.fn(),
}));

// captureError is made a no-op mock so keyring-failure paths are assertable
// without depending on the dexie/IndexedDB layer (node test environment).
vi.mock("./errorLog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./errorLog")>();
  return {
    ...actual,
    captureError: vi.fn().mockResolvedValue(undefined),
  };
});

const invokeMock = vi.mocked(invoke);
const getCurrentSessionIdMock = vi.mocked(getCurrentSessionId);
const captureErrorMock = vi.mocked(captureError);


function mockInvoke(handlers: CommandHandlers): void {
  invokeMock.mockImplementation((cmd: string, args?: unknown) => {
    if (!(cmd in handlers)) {
      return Promise.reject(new Error(`unexpected invoke command: ${cmd}`));
    }
    const handler = handlers[cmd];
    return typeof handler === "function"
      ? Promise.resolve(
          (handler as InvokeHandler)(
            args as Record<string, unknown> | undefined,
          ),
        )
      : Promise.resolve(handler);
  });
}

let storage: Storage;

beforeEach(async () => {
  storage = makeStorage();
  (globalThis as unknown as { localStorage: Storage }).localStorage = storage;
  (
    globalThis as unknown as { window: { dispatchEvent: (e: Event) => void } }
  ).window = {
    dispatchEvent: vi.fn(),
  };
  getCurrentSessionIdMock.mockReset();
  getCurrentSessionIdMock.mockReturnValue(0);
  captureErrorMock.mockClear();
  // Reset the module-level in-memory refresh-token fallback between tests so a
  // failed-keyring write in one test cannot leak into the next. deleteRefreshToken
  // clears the in-memory variable (plus keyring + localStorage); the default
  // invoke mock makes the keyring delete a no-op success.
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  await deleteRefreshToken();
});

afterEach(() => {
  stopProactiveRefresh();
  invokeMock.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("getValidToken single-flight refresh", () => {
  const dispatchEventMock = () =>
    (
      globalThis as unknown as {
        window: { dispatchEvent: ReturnType<typeof vi.fn> };
      }
    ).window.dispatchEvent;

  const refreshCallCount = () =>
    invokeMock.mock.calls.filter((call) => call[0] === "refresh_google_token")
      .length;

  it("second concurrent caller shares the same in-flight refresh (single-flight)", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    let releaseRefresh!: (value: unknown) => void;
    mockInvoke({
      get_refresh_token: "rt",
      refresh_google_token: () =>
        new Promise((resolve) => {
          releaseRefresh = resolve;
        }),
    });

    const lead = getValidToken(true);
    const follower = getValidToken(true);

    await vi.waitFor(() => {
      expect(refreshCallCount()).toBe(1);
    });

    releaseRefresh({ access_token: "shared-token", expires_in: 3600 });

    await expect(lead).resolves.toBe("shared-token");
    await expect(follower).resolves.toBe("shared-token");
    expect(refreshCallCount()).toBe(1);
  });

  it("a follower joins the in-flight refresh BEFORE its own keyring read (vault failure cannot dispatch a bogus auth-logout)", async () => {
    let keyringShouldFail = false;
    let releaseRefresh!: (value: unknown) => void;
    mockInvoke({
      get_refresh_token: () =>
        keyringShouldFail
          ? Promise.reject(new Error("credential vault unavailable"))
          : Promise.resolve("rt"),
      refresh_google_token: () =>
        new Promise((resolve) => {
          releaseRefresh = resolve;
        }),
    });

    const lead = getValidToken(true);
    await vi.waitFor(() => {
      expect(refreshCallCount()).toBe(1);
    });

    // The vault goes down while the refresh is in flight. Before the fix the
    // follower read the keyring FIRST: the failed read degraded to an empty
    // fallback and dispatched 'auth-logout' even though the lead was about to
    // deliver a valid token.
    keyringShouldFail = true;
    const follower = getValidToken(true);

    releaseRefresh({ access_token: "shared-token", expires_in: 3600 });

    await expect(lead).resolves.toBe("shared-token");
    await expect(follower).resolves.toBe("shared-token");
    expect(refreshCallCount()).toBe(1);
    const authLogoutCalls = dispatchEventMock().mock.calls.filter(
      ([e]) => (e as Event).type === "auth-logout",
    );
    expect(authLogoutCalls).toHaveLength(0);
  });

  it("a follower whose caller signal aborts mid-flight rejects AbortError immediately while the shared flight continues", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    let releaseRefresh!: (value: unknown) => void;
    mockInvoke({
      get_refresh_token: "rt",
      refresh_google_token: () =>
        new Promise((resolve) => {
          releaseRefresh = resolve;
        }),
    });

    const lead = getValidToken(true);
    const controller = new AbortController();
    const follower = getValidToken(true, controller.signal);

    await vi.waitFor(() => {
      expect(refreshCallCount()).toBe(1);
    });

    controller.abort();

    // JSDoc contract: aborting rejects THIS caller with an AbortError right
    // away instead of keeping it pending until the shared flight settles.
    // finally: settle the shared flight either way so a pending refreshPromise
    // can never leak across tests (module state persists between tests).
    try {
      await expect(withPendingGuard(follower)).rejects.toMatchObject({
        name: "AbortError",
      });
    } finally {
      // Single-flight preserved: the shared refresh was NOT cancelled — the
      // lead still receives the token once it lands.
      releaseRefresh({ access_token: "late-token", expires_in: 3600 });
      await expect(lead).resolves.toBe("late-token");
      expect(refreshCallCount()).toBe(1);
    }
  });

  it("concurrent callers all reject when the refresh fails", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    let rejectRefresh!: (err: unknown) => void;
    mockInvoke({
      get_refresh_token: "rt",
      refresh_google_token: () =>
        new Promise((_resolve, reject) => {
          rejectRefresh = reject;
        }),
    });

    const lead = getValidToken(true);
    const follower = getValidToken(true);

    await vi.waitFor(() => {
      expect(refreshCallCount()).toBe(1);
    });

    rejectRefresh(new Error("invalid_grant: revoked"));

    // Lead converts the failure into a null return; the follower's shared
    // promise rejects so the error propagates as a throw.
    await expect(lead).resolves.toBeNull();
    await expect(follower).rejects.toBeInstanceOf(TokenRefreshError);
    expect(refreshCallCount()).toBe(1);
    // invalid_grant side-effect (auth-logout) fires exactly once, never
    // once per caller.
    const authLogoutCalls = dispatchEventMock().mock.calls.filter(
      ([e]) => (e as Event).type === "auth-logout",
    );
    expect(authLogoutCalls).toHaveLength(1);
  });

  it("lead caller returns null (not throw) when refresh fails", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    let rejectRefresh!: (err: unknown) => void;
    mockInvoke({
      get_refresh_token: "rt",
      refresh_google_token: () =>
        new Promise((_resolve, reject) => {
          rejectRefresh = reject;
        }),
    });

    const lead = getValidToken(true);

    await vi.waitFor(() => {
      expect(refreshCallCount()).toBe(1);
    });

    rejectRefresh(new Error("network unreachable"));

    await expect(lead).resolves.toBeNull();
  });

  it("all callers get empty string when the session changes mid-refresh", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    let releaseRefresh!: (value: unknown) => void;
    mockInvoke({
      get_refresh_token: "rt",
      refresh_google_token: () =>
        new Promise((resolve) => {
          releaseRefresh = resolve;
        }),
    });
    getCurrentSessionIdMock.mockReturnValueOnce(0).mockReturnValueOnce(1);

    const lead = getValidToken(true);
    const follower = getValidToken(true);

    await vi.waitFor(() => {
      expect(refreshCallCount()).toBe(1);
    });

    releaseRefresh({ access_token: "new", expires_in: 3600 });

    await expect(lead).resolves.toBe("");
    await expect(follower).resolves.toBe("");
    expect(storage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(storage.getItem(TOKEN_TIME_KEY)).toBeNull();
  });

  it("refresh starts again after a completed refresh (promise reset)", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    mockInvoke({
      get_refresh_token: "rt",
      refresh_google_token: { access_token: "first", expires_in: 3600 },
    });

    await expect(getValidToken(true)).resolves.toBe("first");
    await expect(getValidToken(true)).resolves.toBe("first");
    expect(refreshCallCount()).toBe(2);
  });
});