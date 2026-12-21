import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { fetchWithAuth, getValidToken, deleteRefreshToken } from "./apiClient";
import { stopProactiveRefresh } from "./apiClient";
import { captureError } from "./errorLog";
import { getCurrentSessionId } from "./sessionGuard";
import { REFRESH_TOKEN_KEY } from "./storageKeys";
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

describe("getValidToken tolerates localStorage failures", () => {
  const dispatchEventMock = () =>
    (
      globalThis as unknown as {
        window: { dispatchEvent: ReturnType<typeof vi.fn> };
      }
    ).window.dispatchEvent;

  const eventCount = (type: string) =>
    dispatchEventMock().mock.calls.filter(([e]) => (e as Event).type === type)
      .length;

  it("a localStorage quota failure during token persistence does NOT sign the user out", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    mockInvoke({
      get_refresh_token: "rt",
      refresh_google_token: {
        access_token: "tok-storage-fail-secret",
        expires_in: 3600,
      },
    });
    vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("exceeded quota", "QuotaExceededError");
    });

    const result = await getValidToken(true);

    expect(result).toBe("tok-storage-fail-secret");
    expect(eventCount("auth-logout")).toBe(0);
    expect(eventCount("token-updated")).toBe(1);
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "apiClient",
        message: expect.stringContaining(
          "access-token-persist-failed:QuotaExceededError",
        ) as unknown as string,
      }),
    );
    for (const call of captureErrorMock.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("tok-storage-fail-secret");
    }
  });

  it("a failing localStorage read degrades to the refresh path instead of crashing", async () => {
    mockInvoke({
      get_refresh_token: "rt-keyring",
      refresh_google_token: {
        access_token: "tok-read-fail-secret",
        expires_in: 3600,
      },
    });
    vi.spyOn(storage, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });

    const result = await getValidToken(true);

    expect(result).toBe("tok-read-fail-secret");
    expect(eventCount("auth-logout")).toBe(0);
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "apiClient",
        message: expect.stringContaining(
          "-failed:SecurityError",
        ) as unknown as string,
      }),
    );
  });

  it("fetchWithAuth sends the request without an Authorization header when localStorage reads fail", async () => {
    vi.spyOn(storage, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    const res = await fetchWithAuth("/api/songs");

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const firstCall = fetchSpy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected fetch call");
    const h = new Headers((firstCall[1] as RequestInit).headers);
    expect(h.get("Authorization")).toBeNull();
  });
});