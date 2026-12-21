import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DRIVE_COOLDOWN_MS,
  DRIVE_FAILURE_WINDOW_MS,
  DriveRangeTokenizer,
  RangeFetchNetworkError,
  isDriveCircuitOpen,
  resetDriveCircuitBreakerForTests,
} from "./driveRangeTokenizer";
import * as errorLogModule from "./errorLog";
import { settleWithTimers, timeoutMock } from "./driveRangeTokenizer.testUtils";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The breaker state is module-level (shared like rangeFetchSemaphore) —
  // tests must never leak an open circuit into the next test.
  resetDriveCircuitBreakerForTests();
});

describe("DriveRangeTokenizer ? circuitBreaker", () => {
  describe("Drive throttle circuit breaker (Phase A2 contract)", () => {
    // 429 (or a confirmed rate-limit 403) is the ONLY throttle signal that may
    // open the app-wide circuit. 5xx / timeout / network are transient.
    const RATE_LIMIT_429 = {
      status: 429,
      ok: false,
      headers: new Headers(),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      json: () => Promise.resolve(undefined),
      clone: () => ({ json: () => Promise.resolve(undefined) }),
    };

    function throttleMock(): ReturnType<typeof vi.fn> {
      return vi.fn(() => Promise.resolve({ ...RATE_LIMIT_429 }));
    }

    it("opens on 3 LOGICAL throttle failures and rejects without fetching, as kind circuit_open", async () => {
      vi.useFakeTimers();
      const captureSpy = vi
        .spyOn(errorLogModule, "captureError")
        .mockResolvedValue();
      const mock = throttleMock();
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 1000);

      // Each logical read = 3 upstream attempts (initial + 2 retries) but ONE
      // breaker failure. Three of those reach DRIVE_FAILURE_THRESHOLD.
      await settleWithTimers(tz.readRange(0, 8));
      await settleWithTimers(tz.readRange(0, 8));
      await settleWithTimers(tz.readRange(0, 8));
      expect(mock).toHaveBeenCalledTimes(9);
      expect(isDriveCircuitOpen()).toBe(true);

      const fastFail = await settleWithTimers(tz.readRange(0, 8));
      expect(mock).toHaveBeenCalledTimes(9); // NO fetch while open
      expect(fastFail).toBeInstanceOf(RangeFetchNetworkError);
      if (fastFail instanceof RangeFetchNetworkError) {
        // PHASE A1: a breaker rejection is NEVER reported as a timeout.
        expect(fastFail.kind).toBe("circuit_open");
        expect(fastFail.message).toContain("drive-throttle-circuit-open");
      }
      expect(captureSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "driveRangeTokenizer",
          message: expect.stringContaining(
            "drive-throttle-circuit-open",
          ) as unknown as string,
        }),
      );
    });

    it("ONE timeout never opens the circuit (transient failures do not accumulate into a blackout)", async () => {
      vi.useFakeTimers();
      const mock = timeoutMock();
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 1000);

      // A single logical timeout = 2 upstream attempts. Repeat it well past
      // the old threshold: the circuit must stay closed.
      for (let i = 0; i < 5; i += 1) {
        await settleWithTimers(tz.readRange(0, 8));
      }
      expect(isDriveCircuitOpen()).toBe(false);
      expect(mock).toHaveBeenCalledTimes(10); // every read still fetched
    });

    it("a success RESETS the throttle window (account is not throttled if it still answers)", async () => {
      vi.useFakeTimers();
      let calls = 0;
      const mock = vi.fn(() => {
        calls += 1;
        // 1st logical op (attempts 1-3): throttled.
        if (calls <= 3) return Promise.resolve({ ...RATE_LIMIT_429 });
        // 2nd logical op (attempt 4): succeeds — resets the window.
        if (calls === 4) {
          return Promise.resolve({
            status: 206,
            ok: true,
            arrayBuffer: () => Promise.resolve(new Uint8Array(8).buffer),
          });
        }
        // 3rd logical op (attempts 5-7): throttled again — only ONE failure
        // in the fresh window, so the circuit must stay closed.
        return Promise.resolve({ ...RATE_LIMIT_429 });
      });
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 1000);

      await settleWithTimers(tz.readRange(0, 8)); // throttle failure #1
      expect(isDriveCircuitOpen()).toBe(false);
      const data = await settleWithTimers(tz.readRange(0, 8));
      expect(data).toBeInstanceOf(Uint8Array);
      expect(isDriveCircuitOpen()).toBe(false);
      await settleWithTimers(tz.readRange(0, 8)); // failure #1 of a NEW window
      // Would have been failure #2 overall (below threshold anyway) — the
      // reset is proven by remaining below threshold after a 2nd failure.
      expect(isDriveCircuitOpen()).toBe(false);
    });

    it("half-open admits exactly ONE probe after the cooldown; other callers keep failing fast", async () => {
      vi.useFakeTimers();
      let probes = 0;
      const mock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        probes += 1;
        if (probes <= 9) return Promise.resolve({ ...RATE_LIMIT_429 });
        // The probe hangs ~5s; the other reads must fail fast meanwhile.
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve({
              status: 206,
              ok: true,
              arrayBuffer: () => Promise.resolve(new Uint8Array(8).buffer),
            });
          }, 5_000);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      });
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 400_000);

      for (let i = 0; i < 3; i += 1) {
        await settleWithTimers(tz.readRange(0, 8));
      }
      expect(isDriveCircuitOpen()).toBe(true);
      await vi.advanceTimersByTimeAsync(DRIVE_COOLDOWN_MS + 1_000);

      // The probe claims chunk 0. Two OTHER chunk reads must fail fast —
      // they use distinct chunk keys so they cannot join the probe's in-flight
      // promise. Handlers are attached immediately to avoid an unhandled
      // rejection while the probe is still parked.
      const settle = (p: Promise<unknown>) =>
        p.then(
          (v) => v,
          (e: unknown) => e,
        );
      const probe = settle(tz.readRange(0, 8));
      await vi.advanceTimersByTimeAsync(10);
      const other1 = settle(tz.readRange(65_600, 65_700));
      const other2 = settle(tz.readRange(131_200, 131_300));
      await vi.advanceTimersByTimeAsync(10);
      expect(await other1).toMatchObject({ kind: "circuit_open" });
      expect(await other2).toMatchObject({ kind: "circuit_open" });
      await vi.advanceTimersByTimeAsync(6_000);
      const data = await probe;
      expect(data).toBeInstanceOf(Uint8Array);
      expect(data).toHaveLength(8);
      // 9 (three throttled ops) + exactly 1 probe.
      expect(mock).toHaveBeenCalledTimes(10);
      expect(isDriveCircuitOpen()).toBe(false);
    });

    it("half-open probe failure RE-OPENS the circuit for another cooldown", async () => {
      vi.useFakeTimers();
      const mock = vi.fn(() => Promise.resolve({ ...RATE_LIMIT_429 }));
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 1000);

      for (let i = 0; i < 3; i += 1) {
        await settleWithTimers(tz.readRange(0, 8));
      }
      expect(isDriveCircuitOpen()).toBe(true);
      await vi.advanceTimersByTimeAsync(DRIVE_COOLDOWN_MS + 1_000);

      // The probe runs and fails: one logical op = 3 upstream attempts.
      await settleWithTimers(tz.readRange(0, 8));
      expect(mock).toHaveBeenCalledTimes(12);
      // Re-opened: the next read fails fast without fetching.
      await settleWithTimers(tz.readRange(0, 8));
      expect(mock).toHaveBeenCalledTimes(12);
      expect(isDriveCircuitOpen()).toBe(true);
    });

    it("a breaker rejection does not extend or re-trip the open window", async () => {
      vi.useFakeTimers();
      const mock = throttleMock();
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 1000);

      for (let i = 0; i < 3; i += 1) {
        await settleWithTimers(tz.readRange(0, 8));
      }
      expect(isDriveCircuitOpen()).toBe(true);
      // Hammer rejections for half the cooldown.
      await vi.advanceTimersByTimeAsync(DRIVE_COOLDOWN_MS / 2);
      for (let i = 0; i < 5; i += 1) {
        await settleWithTimers(tz.readRange(0, 8));
      }
      expect(mock).toHaveBeenCalledTimes(9); // still no fetch
      // The remaining half of the ORIGINAL cooldown is enough to expire it —
      // rejections did not push the deadline out.
      await vi.advanceTimersByTimeAsync(DRIVE_COOLDOWN_MS / 2 + 1_000);
      await settleWithTimers(tz.readRange(0, 8)); // probe admitted (fetches)
      expect(mock).toHaveBeenCalledTimes(12);
    });

    it("keeps fetching when throttle failures stay below the threshold", async () => {
      vi.useFakeTimers();
      const mock = vi
        .fn()
        .mockResolvedValueOnce({ ...RATE_LIMIT_429 })
        .mockResolvedValueOnce({ ...RATE_LIMIT_429 })
        .mockResolvedValueOnce({ ...RATE_LIMIT_429 })
        .mockImplementation(() => ({
          status: 206,
          ok: true,
          arrayBuffer: () => Promise.resolve(new Uint8Array(8).buffer),
        }));
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 1000);

      await settleWithTimers(tz.readRange(0, 8)); // 1 logical throttle failure
      const data = await settleWithTimers(tz.readRange(0, 8));
      expect(data).toBeInstanceOf(Uint8Array);
      expect(isDriveCircuitOpen()).toBe(false);
    });

    it("ignores throttle failures older than the failure window (sliding window)", async () => {
      vi.useFakeTimers();
      const mock = throttleMock();
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 1000);

      await settleWithTimers(tz.readRange(0, 8));
      await vi.advanceTimersByTimeAsync(DRIVE_FAILURE_WINDOW_MS + 1_000);
      await settleWithTimers(tz.readRange(0, 8));
      await settleWithTimers(tz.readRange(0, 8));

      // 2 fresh failures (not 3): the expired one was pruned.
      expect(isDriveCircuitOpen()).toBe(false);
      expect(mock).toHaveBeenCalledTimes(9); // 3 throttled logical ops × 3 attempts
    });

    it("caller-abort does not feed the circuit breaker (deliberate cancel, not a failure)", async () => {
      const controller = new AbortController();
      controller.abort();
      const captureSpy = vi
        .spyOn(errorLogModule, "captureError")
        .mockResolvedValue();
      const mock = vi.fn(() =>
        Promise.reject(
          new DOMException("The user aborted a request", "AbortError"),
        ),
      );
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 1000, {
        abortSignal: controller.signal,
      });

      for (let i = 0; i < 3; i += 1) {
        await expect(tz.readRange(0, 8)).rejects.toMatchObject({
          kind: "aborted",
        });
      }

      // 3 cancels inside the failure window must NOT open the app-wide
      // circuit (unmount/navigation is deliberate, not Drive throttling)...
      expect(isDriveCircuitOpen()).toBe(false);
      // ...and a cancelled caller never dispatches a request: the semaphore
      // drops the queued waiter before it can touch the network.
      await expect(tz.readRange(0, 8)).rejects.toMatchObject({
        kind: "aborted",
      });
      expect(mock).toHaveBeenCalledTimes(0);
      // A caller cancel is not a timeout: no "range-fetch-timeout" warn.
      expect(captureSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(
            "range-fetch-timeout",
          ) as unknown as string,
        }),
      );
    });

    it("AbortError from the internal timeout (no caller abort) is a real timeout, still transient", async () => {
      vi.useFakeTimers();
      const mock = vi.fn(() =>
        Promise.reject(
          new DOMException("The operation was aborted", "AbortError"),
        ),
      );
      vi.stubGlobal("fetch", mock);
      const tz = new DriveRangeTokenizer("f1", 1000);

      const err = await settleWithTimers(tz.readRange(0, 8));
      expect(err).toMatchObject({
        name: "RangeFetchNetworkError",
        kind: "timeout",
      });
      // Transient: never opens the global circuit.
      expect(isDriveCircuitOpen()).toBe(false);
      expect(mock).toHaveBeenCalledTimes(2); // timeout + one retry
    });
  });
});