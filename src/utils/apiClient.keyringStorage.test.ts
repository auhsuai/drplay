import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { getValidToken, readRefreshToken, writeRefreshToken, deleteRefreshToken } from "./apiClient";
import { stopProactiveRefresh } from "./apiClient";
import { captureError } from "./errorLog";
import { getCurrentSessionId } from "./sessionGuard";
import { ACCESS_TOKEN_KEY, REFRESH_TOKEN_KEY } from "./storageKeys";
import { makeStorage } from "./apiClient.testUtils";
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

describe("M1b keyring-backed refresh token storage", () => {
  it("(a) reads the refresh token from the keyring (not localStorage) when refreshing", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "old");
    mockInvoke({
      get_refresh_token: "rt-keyring",
      refresh_google_token: { access_token: "new", expires_in: 3600 },
    });

    const result = await getValidToken(true);

    expect(result).toBe("new");
    expect(invokeMock).toHaveBeenCalledWith("refresh_google_token", {
      refreshToken: "rt-keyring",
    });
    expect(storage.getItem(ACCESS_TOKEN_KEY)).toBe("new");
  });

  it("(b) falls back to the legacy localStorage token when the keyring is empty", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt-legacy");
    mockInvoke({
      get_refresh_token: null,
      refresh_google_token: { access_token: "new", expires_in: 3600 },
    });

    const result = await getValidToken(true);

    expect(result).toBe("new");
    expect(invokeMock).toHaveBeenCalledWith("refresh_google_token", {
      refreshToken: "rt-legacy",
    });
  });

  it("(c) falls back to localStorage and logs when the keyring read rejects", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt-legacy");
    mockInvoke({
      get_refresh_token: () =>
        Promise.reject(new Error("credential vault unavailable")),
      refresh_google_token: { access_token: "new", expires_in: 3600 },
    });

    const result = await getValidToken(true);

    expect(result).toBe("new");
    expect(invokeMock).toHaveBeenCalledWith("refresh_google_token", {
      refreshToken: "rt-legacy",
    });
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "apiClient",
        message: expect.stringContaining("keyring") as unknown as string,
      }),
    );
  });

  it("(d) writes the rotated refresh token to the keyring and removes the legacy localStorage copy", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt-legacy");
    mockInvoke({
      get_refresh_token: "rt-keyring",
      refresh_google_token: {
        access_token: "new",
        refresh_token: "rt-new",
        expires_in: 3600,
      },
      set_refresh_token: undefined,
    });

    const result = await getValidToken(true);

    expect(result).toBe("new");
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("set_refresh_token", {
        token: "rt-new",
      });
    });
    await vi.waitFor(() => {
      expect(storage.getItem(REFRESH_TOKEN_KEY)).toBeNull();
    });
  });

  it("(e) keeps the refresh token in localStorage and logs when the keyring write fails", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt-legacy");
    mockInvoke({
      get_refresh_token: null,
      refresh_google_token: {
        access_token: "new",
        refresh_token: "rt-new",
        expires_in: 3600,
      },
      set_refresh_token: () =>
        Promise.reject(new Error("credential vault write denied")),
    });

    const result = await getValidToken(true);

    expect(result).toBe("new");
    await vi.waitFor(() => {
      expect(captureErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("keyring") as unknown as string,
        }),
      );
    });
    expect(storage.getItem(REFRESH_TOKEN_KEY)).toBe("rt-new");
  });

  it("(f) times out a hanging keyring read and falls back to localStorage", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt-legacy");
    vi.useFakeTimers();
    try {
      mockInvoke({
        // KEYRING_TIMEOUT_MS is 5000 in apiClient.ts; advance past it.
        get_refresh_token: () => new Promise(() => {}),
        refresh_google_token: { access_token: "new", expires_in: 3600 },
      });

      const resultPromise = getValidToken(true);
      await vi.advanceTimersByTimeAsync(5_100);
      const result = await resultPromise;

      expect(result).toBe("new");
      expect(invokeMock).toHaveBeenCalledWith("refresh_google_token", {
        refreshToken: "rt-legacy",
      });
      expect(captureErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("keyring") as unknown as string,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a localStorage clear failure (not a keyring-write failure) when removeItem throws after a successful keyring write", async () => {
    mockInvoke({ set_refresh_token: undefined });
    vi.spyOn(storage, "removeItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });

    await writeRefreshToken("rt-clear-secret");

    // The KEYRING write succeeded, so exactly one warning must be logged and
    // it must name the localStorage clear — never misclassify it as a
    // keyring-write failure (which would imply the vault lost the token).
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "apiClient",
        message: expect.stringContaining(
          "refresh-token-localstorage-clear-failed",
        ) as unknown as string,
      }),
    );
    const logged = JSON.stringify(captureErrorMock.mock.calls);
    expect(logged).not.toContain("keyring-write-failed");
    expect(logged).not.toContain("rt-clear-secret");
    // Keyring flow semantics preserved: the vault holds the credential, so
    // no in-memory fallback may be created by a storage-clear hiccup.
    mockInvoke({ get_refresh_token: null });
    await expect(readRefreshToken()).resolves.toBeNull();
  });

  it("(g) prefers the newer in-memory token over a stale keyring token after a failed rotation write", async () => {
    // Cycle 1: keyring still holds the ORIGINAL rt-A; refreshing WITH rt-A
    // succeeds and rotates to rt-B, whose keyring write FAILS → rt-B must
    // survive in memory.
    mockInvoke({
      get_refresh_token: "rt-A",
      refresh_google_token: (args?: Record<string, unknown>) =>
        args?.refreshToken === "rt-A"
          ? { access_token: "acc-2", refresh_token: "rt-B", expires_in: 3600 }
          : Promise.reject(new Error("unexpected refresh token")),
      set_refresh_token: () =>
        Promise.reject(new Error("credential vault write denied")),
    });

    await expect(getValidToken(true)).resolves.toBe("acc-2");
    await vi.waitFor(() => {
      expect(captureErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(
            "keyring-write-failed",
          ) as unknown as string,
        }),
      );
    });

    // Cycle 2: the vault STILL serves stale rt-A while memory holds the
    // newest rt-B (write failed above). The next refresh MUST use rt-B —
    // using rt-A would fail with invalid_grant and sign the user out.
    mockInvoke({
      get_refresh_token: "rt-A",
      refresh_google_token: (args?: Record<string, unknown>) =>
        args?.refreshToken === "rt-B"
          ? { access_token: "acc-3", expires_in: 3600 }
          : Promise.reject(new Error("invalid_grant: revoked")),
    });
    await expect(getValidToken(true)).resolves.toBe("acc-3");
    expect(invokeMock).toHaveBeenCalledWith("refresh_google_token", {
      refreshToken: "rt-B",
    });
  });
});