import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { readRefreshToken, writeRefreshToken, deleteRefreshToken } from "./apiClient";
import { stopProactiveRefresh } from "./apiClient";
import { captureError } from "./errorLog";
import { getCurrentSessionId } from "./sessionGuard";
import { REFRESH_TOKEN_KEY, REFRESH_TOKEN_NEWER_KEY } from "./storageKeys";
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

describe("refresh token durable fallback newer than the keyring (B01-2)", () => {
  it("serves the localStorage fallback over a stale keyring token after a restart (marker set)", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt-new");
    storage.setItem(REFRESH_TOKEN_NEWER_KEY, "1");
    mockInvoke({ get_refresh_token: "rt-old" });

    await expect(readRefreshToken()).resolves.toBe("rt-new");
  });

  it("clears the marker and falls back to the keyring when the localStorage copy is gone", async () => {
    storage.setItem(REFRESH_TOKEN_NEWER_KEY, "1");
    mockInvoke({ get_refresh_token: "rt-keyring" });

    await expect(readRefreshToken()).resolves.toBe("rt-keyring");
    expect(storage.getItem(REFRESH_TOKEN_NEWER_KEY)).toBeNull();
  });

  it("clears the marker after a successful keyring write (the vault is the source of truth again)", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt-fallback");
    storage.setItem(REFRESH_TOKEN_NEWER_KEY, "1");
    mockInvoke({ set_refresh_token: undefined });

    await writeRefreshToken("rt-fresh");

    expect(storage.getItem(REFRESH_TOKEN_KEY)).toBeNull();
    expect(storage.getItem(REFRESH_TOKEN_NEWER_KEY)).toBeNull();
  });
});