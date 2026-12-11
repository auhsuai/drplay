import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleWorkerMessage,
  setTokenRefreshHandler,
  startProSyncWorker,
  stopProSyncWorker,
  triggerProSync,
  updateWorkerToken,
  SYNC_EVENT_NAMES as EVENT,
} from "./proSyncManager";
import type { ProSyncHandlerDeps, WorkerMsgType } from "./proSyncManager";
import { captureError } from "./errorLog";
import { DEFAULT_USER_EMAIL, getCurrentUserEmail } from "./storageKeys";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

// Hybrid mock: keep the real storageKeys module intact, but pin the account
// email to a real (non-sentinel) address so the wire-email guard in
// proSyncManager lets sync/token messages through, exactly like a logged-in
// user (see resolveWireUserEmail / DEFAULT_USER_EMAIL sentinel guard). The
// mock is a vi.fn so individual tests can override the returned email
// (sentinel-guard coverage) without re-declaring the module mock.
vi.mock("./storageKeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./storageKeys")>();
  return {
    ...actual,
    getCurrentUserEmail: vi.fn((): string => "sync-owner@example.com"),
  };
});

const mockedGetCurrentUserEmail = vi.mocked(getCurrentUserEmail);

function makeDeps(overrides: Partial<ProSyncHandlerDeps> = {}): {
  deps: ProSyncHandlerDeps;
  updateToken: ReturnType<typeof vi.fn>;
  dispatch: ReturnType<typeof vi.fn>;
  logError: ReturnType<typeof vi.fn>;
  notifyRefreshFailed: ReturnType<typeof vi.fn>;
} {
  const updateToken = vi.fn();
  const dispatch = vi.fn();
  const logError = vi.fn();
  const notifyRefreshFailed = vi.fn();
  const deps: ProSyncHandlerDeps = {
    onTokenRefreshRequest: null,
    updateToken,
    dispatch,
    logError,
    notifyRefreshFailed,
    ...overrides,
  };
  return { deps, updateToken, dispatch, logError, notifyRefreshFailed };
}

describe("handleWorkerMessage", () => {
  it("TOKEN_EXPIRED with successful refresh calls updateToken and nothing else", async () => {
    const onTokenRefreshRequest = vi.fn().mockResolvedValue("new-token");
    const { deps, updateToken, dispatch, logError, notifyRefreshFailed } =
      makeDeps({
        onTokenRefreshRequest,
      });

    await handleWorkerMessage({ type: "TOKEN_EXPIRED" }, deps);

    expect(onTokenRefreshRequest).toHaveBeenCalledTimes(1);
    expect(updateToken).toHaveBeenCalledWith("new-token");
    expect(dispatch).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
    expect(notifyRefreshFailed).not.toHaveBeenCalled();
  });

  it("TOKEN_EXPIRED with null refresh result does not call updateToken and replies refresh_failed", async () => {
    const onTokenRefreshRequest = vi.fn().mockResolvedValue(null);
    const { deps, updateToken, dispatch, logError, notifyRefreshFailed } =
      makeDeps({
        onTokenRefreshRequest,
      });

    await handleWorkerMessage({ type: "TOKEN_EXPIRED" }, deps);

    expect(onTokenRefreshRequest).toHaveBeenCalledTimes(1);
    expect(updateToken).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
    expect(notifyRefreshFailed).toHaveBeenCalledTimes(1);
  });

  it("TOKEN_EXPIRED with no refresh handler replies refresh_failed (worker must not stall)", async () => {
    const { deps, updateToken, dispatch, logError, notifyRefreshFailed } =
      makeDeps();

    await handleWorkerMessage({ type: "TOKEN_EXPIRED" }, deps);

    expect(updateToken).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
    expect(notifyRefreshFailed).toHaveBeenCalledTimes(1);
  });

  it("TOKEN_EXPIRED with throwing refresh handler logs the error instead of propagating", async () => {
    const onTokenRefreshRequest = vi
      .fn()
      .mockRejectedValue(new Error("refresh blew up"));
    const { deps, updateToken, dispatch, logError, notifyRefreshFailed } =
      makeDeps({
        onTokenRefreshRequest,
      });

    await handleWorkerMessage({ type: "TOKEN_EXPIRED" }, deps);

    expect(updateToken).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("refresh"));
    expect(dispatch).not.toHaveBeenCalled();
    expect(notifyRefreshFailed).toHaveBeenCalledTimes(1);
  });

  it("SYNC_PROGRESS dispatches progress event without logging", async () => {
    const { deps, dispatch, logError } = makeDeps();

    await handleWorkerMessage({ type: "SYNC_PROGRESS" }, deps);

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(EVENT.progress);
    expect(logError).not.toHaveBeenCalled();
  });

  it("SYNC_COMPLETE dispatches complete event without logging", async () => {
    const { deps, dispatch, logError } = makeDeps();

    await handleWorkerMessage({ type: "SYNC_COMPLETE" }, deps);

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(EVENT.complete);
    expect(logError).not.toHaveBeenCalled();
  });

  it("SYNC_BUSY dispatches busy event without logging (not an error)", async () => {
    const { deps, dispatch, logError } = makeDeps();

    await handleWorkerMessage({ type: "SYNC_BUSY" }, deps);

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(EVENT.busy);
    expect(logError).not.toHaveBeenCalled();
  });

  it("SYNC_NO_TOKEN logs the failure and dispatches no-token event", async () => {
    const { deps, dispatch, logError } = makeDeps();

    await handleWorkerMessage({ type: "SYNC_NO_TOKEN" }, deps);

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(
      "pro-sync: no token provided to worker",
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(EVENT.noToken);
  });

  it("SYNC_ERROR logs the failure and dispatches error event", async () => {
    const { deps, dispatch, logError } = makeDeps();

    await handleWorkerMessage({ type: "SYNC_ERROR" }, deps);

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith("pro-sync: worker sync failed");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(EVENT.error);
  });

  it("unknown message type is ignored safely", async () => {
    const { deps, updateToken, dispatch, logError } = makeDeps();

    await handleWorkerMessage(
      { type: "SOME_FUTURE_TYPE" as string as WorkerMsgType },
      deps,
    );
    await handleWorkerMessage({}, deps);

    expect(updateToken).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });
});

class FakeWorker {
  static instances: FakeWorker[] = [];
  /**
   * When true, an "abort" request is acknowledged with SYNC_ABORTED on the next
   * microtask — the production worker's behaviour, which lets
   * stopProSyncWorker() terminate immediately instead of waiting the full
   * ack timeout. A test that pins the timeout turns this off.
   */
  static ackAbort = true;

  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  onmessageerror: ((e: MessageEvent) => void) | null = null;
  postMessage = vi.fn((msg: { type?: string }) => {
    if (FakeWorker.ackAbort && msg.type === "abort") {
      queueMicrotask(() => {
        this.onmessage?.({ data: { type: "SYNC_ABORTED" } });
      });
    }
  });
  terminate = vi.fn();

  constructor(_url: string | URL, _options?: WorkerOptions) {
    void _url;
    void _options;
    FakeWorker.instances.push(this);
  }
}

describe("startProSyncWorker", () => {
  let dispatchEvent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    FakeWorker.instances = [];
    FakeWorker.ackAbort = true;
    dispatchEvent = vi.fn();
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("window", { dispatchEvent });
    vi.stubGlobal(
      "CustomEvent",
      class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    );
    vi.mocked(captureError).mockReset();
  });

  afterEach(async () => {
    await stopProSyncWorker();
    vi.unstubAllGlobals();
  });

  function lastWorker() {
    const worker = FakeWorker.instances[FakeWorker.instances.length - 1];
    if (worker === undefined) throw new Error("expected a FakeWorker instance");
    return worker;
  }

  it("attaches onmessage, onerror and onmessageerror handlers", () => {
    startProSyncWorker("token");

    const worker = lastWorker();
    expect(worker).toBeDefined();
    expect(typeof worker.onmessage).toBe("function");
    expect(typeof worker.onerror).toBe("function");
    expect(typeof worker.onmessageerror).toBe("function");
  });

  it("logs worker runtime errors via captureError and dispatches the error event", () => {
    startProSyncWorker("token");
    const worker = lastWorker();

    worker.onerror?.({ message: "Script load failed" } as ErrorEvent);

    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "proSyncManager",
        message: "worker-error: Script load failed",
      }),
    );
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect(dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "pro-sync-error" }),
    );
  });

  it("logs messageerror without dispatching a UI event", () => {
    startProSyncWorker("token");
    const worker = lastWorker();

    worker.onmessageerror?.({} as MessageEvent);

    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "proSyncManager",
        message: "worker-messageerror: malformed message from worker",
      }),
    );
    expect(dispatchEvent).not.toHaveBeenCalled();
  });

  it("TOKEN_EXPIRED with registered handler posts the refreshed token to the worker", async () => {
    setTokenRefreshHandler(() => Promise.resolve("new-token"));
    startProSyncWorker("token");
    const worker = lastWorker();

    worker.onmessage?.({ data: { type: "TOKEN_EXPIRED" } });
    await Promise.resolve();
    await Promise.resolve();

    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: "token",
      token: "new-token",
      userEmail: "sync-owner@example.com",
    });
  });

  it("setTokenRefreshHandler(null) replies refresh_failed to a restarted worker instead of stalling it", async () => {
    setTokenRefreshHandler(() => Promise.resolve("stale-token"));
    startProSyncWorker("token");
    setTokenRefreshHandler(null);
    await stopProSyncWorker();
    startProSyncWorker("token");
    const worker = lastWorker();

    worker.onmessage?.({ data: { type: "TOKEN_EXPIRED" } });
    await Promise.resolve();
    await Promise.resolve();

    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    expect(worker.postMessage).toHaveBeenNthCalledWith(1, {
      type: "sync",
      token: "token",
      userEmail: "sync-owner@example.com",
    });
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: "refresh_failed",
    });
  });

  it("TOKEN_EXPIRED whose handler resolves null posts refresh_failed to the worker", async () => {
    setTokenRefreshHandler(() => Promise.resolve(null));
    startProSyncWorker("token");
    const worker = lastWorker();

    worker.onmessage?.({ data: { type: "TOKEN_EXPIRED" } });
    await Promise.resolve();
    await Promise.resolve();

    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: "refresh_failed",
    });
    setTokenRefreshHandler(null);
  });
});

describe("triggerProSync", () => {
  let dispatchEvent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    FakeWorker.instances = [];
    FakeWorker.ackAbort = true;
    dispatchEvent = vi.fn();
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("window", { dispatchEvent });
    vi.stubGlobal(
      "CustomEvent",
      class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    );
    vi.mocked(captureError).mockReset();
  });

  afterEach(async () => {
    await stopProSyncWorker();
    // Restore the default real-account email so the sentinel override in
    // individual tests never leaks into the next test.
    mockedGetCurrentUserEmail.mockImplementation(
      () => "sync-owner@example.com",
    );
    vi.unstubAllGlobals();
  });

  function lastWorker() {
    const worker = FakeWorker.instances[FakeWorker.instances.length - 1];
    if (worker === undefined) throw new Error("expected a FakeWorker instance");
    return worker;
  }

  it("is a no-op (no throw, no message, no worker created) when the worker was never started", async () => {
    await stopProSyncWorker();

    expect(() => {
      triggerProSync();
    }).not.toThrow();
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it("logs a distinct warn when the worker was never started (observable no-op)", async () => {
    await stopProSyncWorker();

    triggerProSync();

    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "proSyncManager",
        message: "pro-sync skipped: worker not started",
      }),
    );
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it("logs a distinct warn when the owner email is not resolved yet (sentinel guard), without posting a sync", () => {
    mockedGetCurrentUserEmail.mockReturnValue(DEFAULT_USER_EMAIL);

    // startProSyncWorker sets the token and creates the worker; its own
    // initial sync is skipped by the same sentinel guard.
    startProSyncWorker("tok-1");
    const worker = lastWorker();
    worker.postMessage.mockClear();

    triggerProSync();

    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "proSyncManager",
        message: "pro-sync skipped: owner email not resolved yet",
      }),
    );
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it("is a no-op (no throw) when no token was ever provided (fresh module state)", async () => {
    // Module-level state (lastToken/globalWorker) is shared across tests, so
    // a fresh import guarantees both are unset — the `!lastToken` guard.
    vi.resetModules();
    const fresh = await import("./proSyncManager");

    expect(() => {
      fresh.triggerProSync();
    }).not.toThrow();
  });

  it("posts a sync message with the last known token after startProSyncWorker", () => {
    startProSyncWorker("tok-1");
    const worker = lastWorker();
    worker.postMessage.mockClear();

    triggerProSync();

    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledWith({
      type: "sync",
      token: "tok-1",
      userEmail: "sync-owner@example.com",
    });
  });

  it("uses the most recent token after updateWorkerToken", () => {
    startProSyncWorker("tok-1");
    updateWorkerToken("tok-2");
    const worker = lastWorker();
    worker.postMessage.mockClear();

    triggerProSync();

    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledWith({
      type: "sync",
      token: "tok-2",
      userEmail: "sync-owner@example.com",
    });
  });
});

// ---------------------------------------------------------------------------
// Slice 3B: stopProSyncWorker becomes an abort HANDSHAKE instead of an
// immediate terminate(). Terminating a worker mid-request used to leave the
// in-flight Drive fetch and the local Dexie writes racing the logout wipe; the
// handshake gives the running pass a bounded chance to stop at a safe point
// (abort the network call, commit nothing new) before the worker is killed.
// ---------------------------------------------------------------------------
describe("stopProSyncWorker abort handshake (slice 3B)", () => {
  beforeEach(() => {
    FakeWorker.instances = [];
    FakeWorker.ackAbort = true;
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("window", { dispatchEvent: vi.fn() });
    vi.stubGlobal(
      "CustomEvent",
      class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    );
    vi.mocked(captureError).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    FakeWorker.ackAbort = true;
    void stopProSyncWorker();
    vi.unstubAllGlobals();
  });

  function lastWorker(): FakeWorker {
    const worker = FakeWorker.instances[FakeWorker.instances.length - 1];
    if (worker === undefined) throw new Error("expected a FakeWorker instance");
    return worker;
  }

  it("resolves without creating or posting anything when no worker is running", async () => {
    await expect(stopProSyncWorker()).resolves.toBeUndefined();
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it("posts abort and does NOT terminate until the worker acknowledges", async () => {
    startProSyncWorker("tok-1");
    const worker = lastWorker();
    worker.postMessage.mockClear();
    FakeWorker.ackAbort = false;

    const stopping = stopProSyncWorker();

    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledWith({ type: "abort" });
    // Still alive: the running pass has not confirmed it stopped.
    expect(worker.terminate).not.toHaveBeenCalled();

    worker.onmessage?.({ data: { type: "SYNC_ABORTED" } });
    await stopping;

    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("terminates after the ack timeout when the worker never answers (never rejects)", async () => {
    vi.useFakeTimers();
    startProSyncWorker("tok-1");
    const worker = lastWorker();
    FakeWorker.ackAbort = false;

    const stopping = stopProSyncWorker();
    expect(worker.terminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    await expect(stopping).resolves.toBeUndefined();

    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("still terminates when delivering the abort throws (worker already gone)", async () => {
    startProSyncWorker("tok-1");
    const worker = lastWorker();
    FakeWorker.ackAbort = false;
    worker.postMessage.mockImplementationOnce(() => {
      throw new Error("worker is already terminated");
    });

    const stopping = stopProSyncWorker();
    worker.onmessage?.({ data: { type: "SYNC_ABORTED" } });

    await expect(stopping).resolves.toBeUndefined();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("routes SYNC_ABORTED as a silent ack (no UI event, no error log)", async () => {
    const { deps, dispatch, logError } = makeDeps();

    await handleWorkerMessage({ type: "SYNC_ABORTED" }, deps);

    expect(dispatch).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });
});
