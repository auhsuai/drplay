import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { fetchDrive, handleWorkerMessage } from "./proSync.worker";
import { WorkerAbortError } from "./workerError";
import { captureError } from "../utils/errorLog";
import { resetSyncTables, stubSelfWithTokenReply, stubFullSyncRoutes, postedCount, ABORT_OWNER, LOCK_OWNER, abortError, waitFor } from "./proSyncWorker.testUtils";

vi.mock("../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));

describe("abort signal propagation (slice 3B)", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("rejects as WorkerAbortError without retrying when the caller signal aborts", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener(
            "abort",
            () => {
              // Same shape a browser fetch uses: an Error whose name is
              // "AbortError" (classification keys on the name).
              reject(abortError());
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetchDrive(
      "abort-test",
      "tok-abort",
      new URL("https://www.googleapis.com/drive/v3/files"),
      controller.signal,
    );
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(WorkerAbortError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("classifies any rejection as WorkerAbortError once the caller signal is aborted (runtime reason shapes)", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("socket closed by runtime"))),
    );
    controller.abort();

    await expect(
      fetchDrive(
        "abort-test",
        "tok-abort",
        new URL("https://www.googleapis.com/drive/v3/files"),
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(WorkerAbortError);
  });

  it("posts SYNC_ABORTED immediately when abort arrives and no pass is running", async () => {
    const posted = stubSelfWithTokenReply("fresh-token");

    await handleWorkerMessage({
      data: { type: "abort" },
    } as MessageEvent);

    expect(postedCount(posted, "SYNC_ABORTED")).toBe(1);
  });

  it("aborts the in-flight listing, commits no row/checkpoint and posts no terminal signal", async () => {
    const posted = stubSelfWithTokenReply("fresh-token");
    const filesRequests = { count: 0 };
    const fetchMock = vi.fn(
      (input: string, init?: RequestInit): Promise<Response> => {
        const url = new URL(input);
        if (url.pathname.endsWith("/startPageToken")) {
          return Promise.resolve(
            new Response(JSON.stringify({ startPageToken: "start-abort" }), {
              status: 200,
            }),
          );
        }
        filesRequests.count += 1;
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const abort = () => {
            reject(abortError());
          };
          if (signal?.aborted === true) {
            abort();
            return;
          }
          signal?.addEventListener("abort", abort, { once: true });
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const passing = handleWorkerMessage({
      data: { type: "sync", token: "tok-abort", userEmail: ABORT_OWNER },
    } as MessageEvent);
    await waitFor(() => filesRequests.count > 0, "the first files request");

    await handleWorkerMessage({ data: { type: "abort" } } as MessageEvent);
    await passing;

    expect(postedCount(posted, "SYNC_ABORTED")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
    expect(await db.files.count()).toBe(0);
    // The pass was pinned (resumable) but no page of any chain was committed.
    const chainKeys = (await db.syncState.toCollection().primaryKeys()).filter(
      (key) => key.startsWith("fullSyncChain:"),
    );
    expect(chainKeys).toEqual([]);
  });
});

describe("cross-tab pass lock (slice 3B)", () => {
  type LockRequest = (
    name: string,
    options: { mode: string; ifAvailable: boolean },
    callback: (lock: unknown) => Promise<void>,
  ) => Promise<void>;

  function stubLocks(request: LockRequest): ReturnType<typeof vi.fn> {
    const locksRequest = vi.fn(request);
    vi.stubGlobal("navigator", { locks: { request: locksRequest } });
    return locksRequest;
  }

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("posts SYNC_BUSY and spends no request when another tab holds the lock", async () => {
    const { posted, fetchMock } = stubFullSyncRoutes({});
    const locksRequest = stubLocks((_name, _options, callback) =>
      callback(null),
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-lock", userEmail: LOCK_OWNER },
    } as MessageEvent);

    // One lock per ACCOUNT, exclusive, never queued (a second tab must not
    // wait behind a long full sync — it just skips this turn).
    expect(locksRequest).toHaveBeenCalledWith(
      `drplay-prosync:${LOCK_OWNER}`,
      { mode: "exclusive", ifAvailable: true },
      expect.any(Function),
    );
    expect(postedCount(posted, "SYNC_BUSY")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("runs the pass when the lock is granted", async () => {
    const { posted, fetchMock } = stubFullSyncRoutes({});
    stubLocks(async (name, options, callback) => {
      await callback({ name, mode: options.mode });
    });

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-lock", userEmail: LOCK_OWNER },
    } as MessageEvent);

    expect(fetchMock).toHaveBeenCalled();
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(postedCount(posted, "SYNC_BUSY")).toBe(0);
  });

  it("still runs the pass when the lock API throws (fail-safe)", async () => {
    const { posted, fetchMock } = stubFullSyncRoutes({});
    stubLocks(() =>
      Promise.reject(new DOMException("no lock manager", "SecurityError")),
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-lock", userEmail: LOCK_OWNER },
    } as MessageEvent);

    expect(fetchMock).toHaveBeenCalled();
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(postedCount(posted, "SYNC_BUSY")).toBe(0);
    // Never silent: the degraded mode is observable in the error log.
    const warned = vi
      .mocked(captureError)
      .mock.calls.some((call) => call[0].source === "proSync/locks");
    expect(warned).toBe(true);
  });

  it("falls back to the same-tab isBusy guard and warns ONCE when the API is missing", async () => {
    // Fresh module instance: the "warned once" flag is module-level state, so
    // it must not depend on which tests ran before this one.
    vi.resetModules();
    const freshWorker = await import("./proSync.worker");
    const freshErrorLog = await import("../utils/errorLog");
    const freshCapture = vi.mocked(freshErrorLog.captureError);
    freshCapture.mockClear();

    const posted: Array<{ type: string }> = [];
    vi.stubGlobal("self", {
      postMessage: (msg: { type: string }) => {
        posted.push(msg);
      },
    });
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ files: [] }), { status: 200 }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("navigator", {});

    const frame = {
      data: { type: "sync", token: "tok-lock", userEmail: LOCK_OWNER },
    } as MessageEvent;
    await freshWorker.handleWorkerMessage(frame);
    await freshWorker.handleWorkerMessage(frame);

    // Both passes ran (no cross-tab lock must never block a sync) ...
    expect(fetchMock).toHaveBeenCalled();
    expect(posted.filter((msg) => msg.type === "SYNC_BUSY")).toEqual([]);
    // ... and the degraded mode is reported exactly once, not once per pass.
    const lockWarnings = freshCapture.mock.calls.filter(
      (call) => call[0].source === "proSync/locks",
    );
    expect(lockWarnings).toHaveLength(1);
  });
});
