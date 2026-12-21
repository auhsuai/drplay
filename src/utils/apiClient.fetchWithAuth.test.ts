import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { fetchWithAuth, getValidToken, TokenRefreshError, deleteRefreshToken } from "./apiClient";
import { stopProactiveRefresh } from "./apiClient";
import { captureError } from "./errorLog";
import { getCurrentSessionId } from "./sessionGuard";
import { ACCESS_TOKEN_KEY, REFRESH_TOKEN_KEY } from "./storageKeys";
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

describe("fetchWithAuth", () => {
  it("attaches the Bearer token to the outgoing request", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "tok-123");
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await fetchWithAuth("/api/songs");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const firstCall = fetchSpy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected fetch call");
    const opts = firstCall[1] as RequestInit;
    const h = new Headers(opts.headers);
    expect(h.get("Authorization")).toBe("Bearer tok-123");
  });

  it("refreshes the token and retries once on 401", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "old");
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    invokeMock.mockResolvedValue({ access_token: "new", expires_in: 3600 });

    const queue = [
      new Response("", { status: 401 }),
      new Response("data", { status: 200 }),
    ];
    let shiftIndex = 0;
    const fetchSpy = vi.fn().mockImplementation(() => {
      const response = queue[shiftIndex];
      shiftIndex += 1;
      return Promise.resolve(response);
    });
    vi.stubGlobal("fetch", fetchSpy);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");

    const res = await fetchWithAuth("/api/songs");

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(timeoutSpy).toHaveBeenCalled(); // per-attempt timeout on main + retry
    const retryCall = fetchSpy.mock.calls[1];
    if (retryCall === undefined) throw new Error("expected fetch retry call");
    const retryOpts = retryCall[1] as RequestInit;
    const retryHeaders = new Headers(retryOpts.headers);
    expect(retryHeaders.get("Authorization")).toBe("Bearer new");
    expect(storage.getItem(ACCESS_TOKEN_KEY)).toBe("new");
  });

  it("returns the 401 response (no hang) when refresh fails", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "old");
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    invokeMock.mockRejectedValue(new Error("invalid_grant: revoked"));

    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response("", { status: 401 }));
    vi.stubGlobal("fetch", fetchSpy);

    const res = await fetchWithAuth("/api/songs");

    expect(res.status).toBe(401);
    expect(fetchSpy).toHaveBeenCalledTimes(1); // no retry attempted
  });

  it("a follower whose shared refresh fails receives the original 401 response, not TokenRefreshError", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "old");
    let rejectRefresh!: (err: unknown) => void;
    mockInvoke({
      get_refresh_token: "rt",
      refresh_google_token: () =>
        new Promise((_resolve, reject) => {
          rejectRefresh = reject;
        }),
    });
    const refreshCallCount = () =>
      invokeMock.mock.calls.filter((call) => call[0] === "refresh_google_token")
        .length;

    // Another caller puts a refresh in flight and keeps it pending, so
    // fetchWithAuth's force-refresh below joins it as a FOLLOWER instead of
    // starting its own flight.
    void getValidToken(true);
    await vi.waitFor(() => {
      expect(refreshCallCount()).toBe(1);
    });

    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response("", { status: 401 }));
    vi.stubGlobal("fetch", fetchSpy);

    const fwPromise = fetchWithAuth("/api/songs");
    // One macrotask flush guarantees the follower has attached to the shared
    // promise before the failure fires (attachment only needs microtasks).
    await new Promise((resolve) => setTimeout(resolve, 0));

    rejectRefresh(new Error("invalid_grant: revoked"));

    // JSDoc contract: when the refresh cannot produce a token the ORIGINAL
    // 401 response is returned — for followers too. Before the fix the
    // follower's shared-promise rejection escaped as TokenRefreshError.
    const res = await fwPromise;

    expect(res.status).toBe(401);
    expect(fetchSpy).toHaveBeenCalledTimes(1); // no retry without a new token
    expect(refreshCallCount()).toBe(1); // no second refresh started
    // Side-effects fire exactly once (by the lead inside getValidToken),
    // never duplicated per follower.
    const dispatchMock = (
      globalThis as unknown as {
        window: { dispatchEvent: ReturnType<typeof vi.fn> };
      }
    ).window.dispatchEvent;
    const authLogoutCalls = dispatchMock.mock.calls.filter(
      ([e]) => (e as Event).type === "auth-logout",
    );
    expect(authLogoutCalls).toHaveLength(1);
  });

  it("fetchWithAuth exits immediately with AbortError when aborted while waiting for the shared refresh", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "old");
    let releaseRefresh!: (value: unknown) => void;
    mockInvoke({
      get_refresh_token: "rt",
      refresh_google_token: () =>
        new Promise((resolve) => {
          releaseRefresh = resolve;
        }),
    });

    // A lead caller puts a refresh in flight so fetchWithAuth's 401 handler
    // JOINS it as a follower instead of starting its own.
    const lead = getValidToken(true);
    await vi.waitFor(() => {
      expect(
        invokeMock.mock.calls.filter((c) => c[0] === "refresh_google_token")
          .length,
      ).toBe(1);
    });

    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response("", { status: 401 }));
    vi.stubGlobal("fetch", fetchSpy);

    const controller = new AbortController();
    const fwPromise = fetchWithAuth("/api/songs", {
      signal: controller.signal,
    });
    // One macrotask flush guarantees the 401 came back and fetchWithAuth has
    // entered (and joined) the shared refresh before we abort.
    await new Promise((resolve) => setTimeout(resolve, 0));

    controller.abort();

    // Must not hang until the shared flight settles — abort escapes NOW.
    // finally: settle the flight either way so no pending refreshPromise
    // leaks into the next test (module state persists between tests).
    try {
      await expect(withPendingGuard(fwPromise)).rejects.toMatchObject({
        name: "AbortError",
      });
    } finally {
      // The shared flight keeps running for everyone else; the lead completes.
      releaseRefresh({ access_token: "after-abort-token", expires_in: 3600 });
      await expect(lead).resolves.toBe("after-abort-token");
    }
  });

  it("applies AbortSignal.timeout to the request", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "tok");
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await fetchWithAuth("/api/songs");

    expect(timeoutSpy).toHaveBeenCalled();
    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    const firstCall = fetchSpy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected fetch call");
    const opts = firstCall[1] as RequestInit;
    expect(opts.signal).toBeDefined();
  });

  it("uses the caller-supplied timeoutMs override for AbortSignal.timeout", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "tok");
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await fetchWithAuth("/api/songs", { timeoutMs: 30_000 });

    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
  });

  it.each([
    ["0", 0],
    ["negative", -5],
    ["NaN", NaN],
  ])(
    "falls back to the default 15s timeout when timeoutMs is %s",
    async (_label: string, bad: number) => {
      storage.setItem(ACCESS_TOKEN_KEY, "tok");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const fetchSpy = vi
        .fn()
        .mockResolvedValue(new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      await fetchWithAuth("/api/songs", { timeoutMs: bad });

      expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    },
  );

  it("keeps the timeout override on the 401 retry (fresh per-attempt signal)", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "old");
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    invokeMock.mockResolvedValue({ access_token: "new", expires_in: 3600 });

    const queue = [
      new Response("", { status: 401 }),
      new Response("data", { status: 200 }),
    ];
    let shiftIndex = 0;
    const fetchSpy = vi.fn().mockImplementation(() => {
      const response = queue[shiftIndex];
      shiftIndex += 1;
      return Promise.resolve(response);
    });
    vi.stubGlobal("fetch", fetchSpy);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const controller = new AbortController();

    const res = await fetchWithAuth("/api/songs", {
      timeoutMs: 60_000,
      signal: controller.signal,
    });

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    // Per-attempt deadline: EVERY attempt (main + retry) arms its own full
    // caller override, never inheriting the budget the previous attempt
    // already spent on the wire plus the refresh round-trip.
    expect(timeoutSpy.mock.calls.map((c) => c[0])).toEqual([60_000, 60_000]);
    const firstCall = fetchSpy.mock.calls[0];
    const secondCall = fetchSpy.mock.calls[1];
    if (firstCall === undefined || secondCall === undefined)
      throw new Error("expected fetch calls");
    const firstSignal = (firstCall[1] as RequestInit).signal;
    const retrySignal = (secondCall[1] as RequestInit).signal;
    // The retry signal is NOT the spent merged signal from attempt 1...
    expect(firstSignal).toBeDefined();
    expect(retrySignal).not.toBe(firstSignal);
    // ...but caller cancellation still propagates into it instantly.
    expect(controller.signal.aborted).toBe(false);
    controller.abort();
    expect(
      retrySignal instanceof AbortSignal ? retrySignal.aborted : false,
    ).toBe(true);
  });

  it("merges the caller signal with the timeout override via AbortSignal.any", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "tok");
    const controller = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const anySpy = vi.spyOn(AbortSignal, "any");
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await fetchWithAuth("/api/songs", {
      timeoutMs: 45_000,
      signal: controller.signal,
    });

    expect(timeoutSpy).toHaveBeenCalledWith(45_000);
    const timeoutResult = timeoutSpy.mock.results[0];
    if (timeoutResult === undefined) throw new Error("expected timeout result");
    expect(anySpy).toHaveBeenCalledWith([
      controller.signal,
      timeoutResult.value,
    ]);
    const anyResult = anySpy.mock.results[0];
    if (anyResult === undefined) throw new Error("expected any result");
    const firstCall = fetchSpy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected fetch call");
    const opts = firstCall[1] as RequestInit;
    expect(opts.signal).toBe(anyResult.value);
  });

  it("throws a typed TokenRefreshError (not a raw error) when the 401 retry fails", async () => {
    storage.setItem(ACCESS_TOKEN_KEY, "old");
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    invokeMock.mockResolvedValue({ access_token: "new", expires_in: 3600 });

    const queue = [new Response("", { status: 401 }), null];
    const fetchSpy = vi.fn().mockImplementation(() => {
      const next = queue.shift();
      if (next === null) throw new Error("network down");
      return next;
    });
    vi.stubGlobal("fetch", fetchSpy);

    await expect(fetchWithAuth("/api/songs")).rejects.toBeInstanceOf(
      TokenRefreshError,
    );
  });

  it("getValidToken stays falsy-safe (returns string on success, null on failure)", async () => {
    storage.setItem(REFRESH_TOKEN_KEY, "rt");
    invokeMock.mockResolvedValue({ access_token: "abc", expires_in: 3600 });
    const ok = await getValidToken(true);
    expect(typeof ok).toBe("string");
    expect(await getValidToken()).toBe("abc");

    invokeMock.mockRejectedValue(new Error("invalid_grant"));
    const fail = await getValidToken(true);
    expect(fail).toBeNull();
  });
});