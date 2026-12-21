import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { scheduleProactiveRefresh, deleteRefreshToken } from "./apiClient";
import { stopProactiveRefresh } from "./apiClient";
import { captureError } from "./errorLog";
import { getCurrentSessionId } from "./sessionGuard";
import { makeStorage } from "./apiClient.testUtils";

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

describe("scheduleProactiveRefresh expiry model (B1)", () => {
  it("schedules the timer at/before the stale threshold minus the refresh margin (never after it)", () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      scheduleProactiveRefresh(3600);
      const calls = setTimeoutSpy.mock.calls;
      const lastCall = calls[calls.length - 1];
      if (lastCall === undefined) throw new Error("expected setTimeout call");
      const delayMs = lastCall[1] as number;
      // TOKEN_EXPIRY_MS = 50 * 60 * 1000 (3000s); PROACTIVE_REFRESH_MARGIN_SEC = 300.
      // 3600s server expires_in must be clamped down to the 3000s stale threshold
      // minus the 300s margin => 2_700_000ms. Before the fix the timer fired at
      // 3_300_000ms, i.e. AFTER getValidToken already treats the token as stale.
      expect(delayMs).toBeLessThanOrEqual(50 * 60 * 1000 - 300 * 1000);
      expect(delayMs).toBeGreaterThan(0);
    } finally {
      stopProactiveRefresh();
      setTimeoutSpy.mockRestore();
    }
  });
});