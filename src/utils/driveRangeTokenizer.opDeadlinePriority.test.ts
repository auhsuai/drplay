import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DriveRangeTokenizer,
  OP_DEADLINE_MS,
  RANGE_PRIORITY_BACKGROUND,
  RANGE_PRIORITY_PLAYBACK,
  RANGE_PRIORITY_VIEWPORT,
  RangeFetchNetworkError,
  isDriveCircuitOpen,
  resetDriveCircuitBreakerForTests,
} from "./driveRangeTokenizer";
import * as errorLogModule from "./errorLog";
import { urlName } from "./driveRangeTokenizer.testUtils";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The breaker state is module-level (shared like rangeFetchSemaphore) —
  // tests must never leak an open circuit into the next test.
  resetDriveCircuitBreakerForTests();
});

describe("DriveRangeTokenizer ? opDeadlinePriority", () => {
describe("op deadline (A4) and queue priority (B5)", () => {
  // Lets every pending microtask + one macrotask round settle, so a released
  // semaphore slot has actually dispatched the next op before we assert.
  async function flushAsyncWork(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  function okResponse(): {
    status: number;
    ok: boolean;
    arrayBuffer: () => Promise<ArrayBuffer>;
  } {
    return {
      status: 206,
      ok: true,
      arrayBuffer: () => Promise.resolve(new Uint8Array(8).buffer),
    };
  }

  it("cuts a QUEUED op at OP_DEADLINE_MS with kind timeout (never aborted) and no request", async () => {
    vi.useFakeTimers();
    const { driveRangeStats, resetDriveRangeStatsForTests } =
      await import("./driveRangeChunkFetcher");
    resetDriveRangeStatsForTests();
    const captureSpy = vi
      .spyOn(errorLogModule, "captureError")
      .mockResolvedValue();
    // Three ops hold all three slots and answer only when the test releases
    // them, so the fourth op parks in the queue for the whole deadline window.
    const releases: Array<() => void> = [];
    const mock = vi.fn(
      () =>
        new Promise((resolve) => {
          releases.push(() => {
            resolve(okResponse());
          });
        }),
    );
    vi.stubGlobal("fetch", mock);

    const holders = [1, 2, 3].map((k) =>
      new DriveRangeTokenizer(`hold-${String(k)}`, 1000).readRange(0, 8),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(mock).toHaveBeenCalledTimes(3);

    const queued = new DriveRangeTokenizer("queued", 1000);
    let queuedSettled = false;
    const guarded = queued.readRange(0, 8).then(
      (v) => {
        queuedSettled = true;
        return v;
      },
      (e: unknown) => {
        queuedSettled = true;
        return e;
      },
    );
    // One millisecond before the deadline the op is still parked: the old
    // contract had no bound here (the 45s timeout only started once a slot was
    // granted, so a mount-wide 25-40 fetch queue could park it for minutes).
    await vi.advanceTimersByTimeAsync(OP_DEADLINE_MS - 1);
    expect(queuedSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const err = await guarded;
    expect(err).toBeInstanceOf(RangeFetchNetworkError);
    expect(err).toMatchObject({
      name: "RangeFetchNetworkError",
      kind: "timeout",
    });
    // The caller never cancelled: a deadline must NEVER be reported as aborted
    // (fetchPipeline would return a "cancelled" placeholder and skip the
    // cooldown) and never as a raw error it would pin as "unsupported".
    expect((err as RangeFetchNetworkError).kind).not.toBe("aborted");
    // Exact queue-wait message: fetchPipeline must never see a bare
    // "aborted"/raw error here.
    expect((err as Error).message).toBe(
      "metadata range op deadline exceeded while waiting for a slot",
    );
    // The queued op never reached the network: still exactly three requests.
    expect(mock).toHaveBeenCalledTimes(3);
    // A timeout is transient: it must not open the app-wide circuit.
    expect(isDriveCircuitOpen()).toBe(false);
    expect(driveRangeStats.timeouts).toBe(1);
    expect(captureSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "driveRangeTokenizer",
        message: expect.stringContaining(
          "range-fetch-op-deadline",
        ) as unknown as string,
      }),
    );

    // Release the holders so the module-level semaphore keeps no slot for the
    // next test in this file.
    while (releases.length > 0) releases.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.allSettled(holders);
  });

  it("cuts an in-flight request at OP_DEADLINE_MS with kind timeout, ONE request, no retry", async () => {
    vi.useFakeTimers();
    const { driveRangeStats, resetDriveRangeStatsForTests } =
      await import("./driveRangeChunkFetcher");
    resetDriveRangeStatsForTests();
    // Answers only when the request signal aborts: models a stalled Drive
    // response that never gets its first byte.
    const mock = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(
                new DOMException("The operation was aborted", "AbortError"),
              );
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", mock);
    const tz = new DriveRangeTokenizer("stalled", 1000);
    let settled = false;
    const guarded = tz.readRange(0, 8).then(
      (v) => {
        settled = true;
        return v;
      },
      (e: unknown) => {
        settled = true;
        return e;
      },
    );

    await vi.advanceTimersByTimeAsync(OP_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const err = await guarded;
    expect(err).toMatchObject({
      name: "RangeFetchNetworkError",
      kind: "timeout",
    });
    expect((err as Error).message).toBe("metadata range op deadline exceeded");
    // No second attempt gets a fresh 45s window (and no backoff sleep parks
    // the op past its deadline): exactly ONE upstream request.
    expect(mock).toHaveBeenCalledTimes(1);
    expect(isDriveCircuitOpen()).toBe(false);
    expect(driveRangeStats.timeouts).toBe(1);
  });

  it("dispatches PLAYBACK before an earlier VIEWPORT/DEFAULT op, then BACKGROUND", async () => {
    // The exported scale is what the tokenizer defaults and the metadata layer
    // map onto: a higher number wins the queue.
    expect(RANGE_PRIORITY_BACKGROUND).toBeLessThan(RANGE_PRIORITY_VIEWPORT);
    expect(RANGE_PRIORITY_VIEWPORT).toBeLessThan(RANGE_PRIORITY_PLAYBACK);
    const dispatches: string[] = [];
    const releases: Array<() => void> = [];
    const mock = vi.fn((url: RequestInfo | URL) => {
      dispatches.push(urlName(url));
      if (dispatches.length <= 3) {
        // The three ops holding every slot answer only when the test frees them.
        return new Promise((resolve) => {
          releases.push(() => {
            resolve(okResponse());
          });
        });
      }
      return Promise.resolve(okResponse());
    });
    vi.stubGlobal("fetch", mock);

    const holders = [1, 2, 3].map((k) =>
      new DriveRangeTokenizer(`hold-${String(k)}`, 1000).readRange(0, 8),
    );
    await flushAsyncWork();
    expect(dispatches).toHaveLength(3);

    // Every queued op asks for the SAME Range, so the dispatch order is read
    // off the URL (each tokenizer has its own fileId). Enqueued
    // background → default(viewport) → playback, i.e. the exact reverse of the
    // priority order a plain FIFO would produce.
    const backgroundRead = new DriveRangeTokenizer("background-file", 1000, {
      priority: RANGE_PRIORITY_BACKGROUND,
    }).readRange(0, 8);
    const defaultRead = new DriveRangeTokenizer("default-file", 1000).readRange(
      0,
      8,
    );
    const playbackRead = new DriveRangeTokenizer("playback-file", 1000, {
      priority: RANGE_PRIORITY_PLAYBACK,
    }).readRange(0, 8);
    await flushAsyncWork();
    expect(dispatches).toHaveLength(3); // all three parked behind the full queue

    // Free exactly ONE slot: the FIRST op to get it must be playback.
    releases[0]?.();
    await holders[0];
    await flushAsyncWork();
    expect(dispatches[3]).toContain("/drive-stream/playback-file");

    releases.forEach((release) => {
      release();
    });
    await Promise.all([...holders, backgroundRead, defaultRead, playbackRead]);
    // Priority only reorders dispatch; the full order proves the default is
    // viewport (ahead of background) and playback is ahead of both.
    expect(dispatches.slice(3)).toEqual([
      expect.stringContaining("/drive-stream/playback-file"),
      expect.stringContaining("/drive-stream/default-file"),
      expect.stringContaining("/drive-stream/background-file"),
    ]);
  });
});
});