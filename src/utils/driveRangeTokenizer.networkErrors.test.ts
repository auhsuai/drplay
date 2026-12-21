import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DriveRangeTokenizer,
  RangeFetchNetworkError,
  isDriveCircuitOpen,
  resetDriveCircuitBreakerForTests,
} from "./driveRangeTokenizer";
import * as errorLogModule from "./errorLog";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The breaker state is module-level (shared like rangeFetchSemaphore) —
  // tests must never leak an open circuit into the next test.
  resetDriveCircuitBreakerForTests();
});

describe("DriveRangeTokenizer ? networkErrors", () => {
  it("throws RangeFetchNetworkError when fetch rejects", async () => {
    const mock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", mock);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await expect(tz.readRange(0, 10)).rejects.toBeInstanceOf(
      RangeFetchNetworkError,
    );
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("classifies a body-stream read failure after 206 as RangeFetchNetworkError (no retry, transient — never opens the global circuit)", async () => {
    const mock = vi.fn(() => ({
      status: 206,
      ok: true,
      arrayBuffer: () =>
        Promise.reject(new TypeError("connection reset mid-body")),
    }));
    vi.stubGlobal("fetch", mock);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await expect(tz.readRange(0, 10)).rejects.toMatchObject({
      name: "RangeFetchNetworkError",
      kind: "network",
    });
    expect(mock).toHaveBeenCalledTimes(1); // no retry on body-stream failure
    // PHASE A2 CONTRACT: body-stream failures are TRANSIENT (network), not a
    // Drive throttle signal. Three of them must NOT open the app-wide circuit.
    await expect(tz.readRange(0, 10)).rejects.toBeInstanceOf(
      RangeFetchNetworkError,
    );
    await expect(tz.readRange(0, 10)).rejects.toBeInstanceOf(
      RangeFetchNetworkError,
    );
    expect(isDriveCircuitOpen()).toBe(false);
    await expect(tz.readRange(0, 10)).rejects.toBeInstanceOf(
      RangeFetchNetworkError,
    );
    expect(mock).toHaveBeenCalledTimes(4); // still fetching, no fail-fast
  });

  // Caller-abort during the body read (arrayBuffer rejects) after a 206:
  // deliberate cancellation (unmount mid-download), never a Drive failure —
  // it must not feed the app-wide circuit breaker, exactly like the
  // fetch-reject catch.
  it("caller abort during body read (arrayBuffer rejects) does not feed the circuit breaker either", async () => {
    const controller = new AbortController();
    const captureSpy = vi
      .spyOn(errorLogModule, "captureError")
      .mockResolvedValue();
    const mock = vi.fn(() => ({
      status: 206,
      ok: true,
      arrayBuffer: () => {
        // The caller cancels while the body is being read (unmount mid-download).
        controller.abort();
        return Promise.reject(
          new DOMException("The user aborted a request", "AbortError"),
        );
      },
    }));
    vi.stubGlobal("fetch", mock);
    const tz = new DriveRangeTokenizer("f1", 1000, {
      abortSignal: controller.signal,
    });

    // PHASE A1 CONTRACT: a cancellation is its OWN kind — never "timeout".
    await expect(tz.readRange(0, 8)).rejects.toMatchObject({
      name: "RangeFetchNetworkError",
      kind: "aborted",
    });
    // 3 cancels inside the failure window must NOT open the app-wide circuit
    // (unmount/navigation is deliberate, not Drive throttling)...
    const controller2 = new AbortController();
    const tz2 = new DriveRangeTokenizer("f2", 1000, {
      abortSignal: controller2.signal,
    });
    const abortingMock = vi.fn(() => ({
      status: 206,
      ok: true,
      arrayBuffer: () => {
        controller2.abort();
        return Promise.reject(
          new DOMException("The user aborted a request", "AbortError"),
        );
      },
    }));
    vi.stubGlobal("fetch", abortingMock);
    await expect(tz2.readRange(0, 8)).rejects.toMatchObject({
      kind: "aborted",
    });
    await expect(tz2.readRange(0, 8)).rejects.toMatchObject({
      kind: "aborted",
    });
    expect(isDriveCircuitOpen()).toBe(false);
    // Silent per the file's cancellation convention: no body-failed warn.
    expect(captureSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "range-fetch-body-failed",
        ) as unknown as string,
      }),
    );
  });

  it("classifies timeout rejections as RangeFetchNetworkError with kind timeout", async () => {
    const mock = vi
      .fn()
      .mockRejectedValue(
        new DOMException("The operation timed out", "TimeoutError"),
      );
    vi.stubGlobal("fetch", mock);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await expect(tz.readRange(0, 10)).rejects.toMatchObject({
      name: "RangeFetchNetworkError",
      kind: "timeout",
    });
  });

  it("retries a timeout rejection once before succeeding (transient stall)", async () => {
    const mock = vi
      .fn()
      .mockRejectedValueOnce(
        new DOMException("The operation timed out", "TimeoutError"),
      )
      .mockImplementation(() => ({
        status: 206,
        ok: true,
        arrayBuffer: () => Promise.resolve(new Uint8Array(8).buffer),
      }));
    vi.stubGlobal("fetch", mock);
    const tz = new DriveRangeTokenizer("f1", 1000);
    const data = await tz.readRange(0, 8);
    expect(data).toHaveLength(8);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("recovers from a timeout on a later chunk via retry", async () => {
    let callCount = 0;
    const mock = vi.fn(() => {
      callCount += 1;
      if (callCount === 3) {
        throw new DOMException("The operation timed out", "TimeoutError");
      }
      return {
        status: 206,
        ok: true,
        arrayBuffer: () => Promise.resolve(new Uint8Array(65_536).buffer),
      };
    });
    vi.stubGlobal("fetch", mock);
    const tz = new DriveRangeTokenizer("f1", 200_000);
    // 3 chunks (0, 65536, 131072); the 3rd request times out once, then retries.
    const data = await tz.readRange(0, 150_000);
    expect(data).toHaveLength(150_000);
    expect(mock).toHaveBeenCalledTimes(4);
  });
});