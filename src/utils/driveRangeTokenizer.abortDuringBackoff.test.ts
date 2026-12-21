import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DriveRangeTokenizer,
  RangeFetchNetworkError,
  isDriveCircuitOpen,
  resetDriveCircuitBreakerForTests,
} from "./driveRangeTokenizer";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The breaker state is module-level (shared like rangeFetchSemaphore) —
  // tests must never leak an open circuit into the next test.
  resetDriveCircuitBreakerForTests();
});

describe("DriveRangeTokenizer ? abortDuringBackoff", () => {
  it("caller abort during 429 backoff exits immediately instead of sleeping the Retry-After", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const mock = vi.fn(() => {
      // Caller cancels exactly when the failed response arrives — the
      // signal is already aborted at the moment the backoff sleep starts.
      controller.abort();
      return Promise.resolve({
        status: 500,
        ok: false,
        headers: new Headers({ "Retry-After": "32" }),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      });
    });
    vi.stubGlobal("fetch", mock);
    const tz = new DriveRangeTokenizer("f1", 1000, {
      abortSignal: controller.signal,
    });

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
    // 1ms of fake time: enough for the response microtasks to run, nowhere
    // near the 32s Retry-After — the rejection must already have happened.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const err = await guarded;
    // PHASE A1: a caller cancel is its OWN kind, never "timeout".
    expect(err).toBeInstanceOf(RangeFetchNetworkError);
    expect(err).toMatchObject({
      name: "RangeFetchNetworkError",
      kind: "aborted",
      message: "Range fetch aborted by caller",
    });
    expect(mock).toHaveBeenCalledTimes(1); // no doomed second attempt
    // Cancellation is not a failure: no breaker evidence either way.
    expect(isDriveCircuitOpen()).toBe(false);
  });

  // The pre-sleep guard only handles an abort that already happened; an abort
  // WHILE parked in the Retry-After backoff must exit just as fast — the
  // sleep is signal-cancellable, so the caller is never held up to 32s.
  it("caller abort mid-429-backoff-sleep rejects immediately with the same exit shape", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const mock = vi.fn(() =>
      Promise.resolve({
        status: 429,
        ok: false,
        headers: new Headers({ "Retry-After": "32" }),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      }),
    );
    vi.stubGlobal("fetch", mock);
    const tz = new DriveRangeTokenizer("f1", 1000, {
      abortSignal: controller.signal,
    });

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
    // Let the 429 land and the 32s backoff sleep start, then cancel mid-sleep.
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false); // parked in the backoff, not settled yet
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    // Captured BEFORE any big advance: the abort must have settled the read
    // already (old behavior parks the full 32s and only settles after it).
    const settledOnAbort = settled;
    // Flush the (now-cleared) old sleep timer too so a parked promise settles
    // instead of hanging the test; the new code has nothing left to flush.
    await vi.advanceTimersByTimeAsync(32_000);
    const err = await guarded;
    expect(settledOnAbort).toBe(true);
    // PHASE A1: cancellation has its own kind.
    expect(err).toBeInstanceOf(RangeFetchNetworkError);
    expect(err).toMatchObject({
      name: "RangeFetchNetworkError",
      kind: "aborted",
      message: "Range fetch aborted by caller",
    });
    expect(mock).toHaveBeenCalledTimes(1); // abort mid-backoff: no second attempt
    // Cancellation is not a failure: the 429 never reached the breaker.
    expect(isDriveCircuitOpen()).toBe(false);
  });
});