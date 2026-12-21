import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DriveRangeTokenizer,
  RangeNotSupportedError,
  resetDriveCircuitBreakerForTests,
} from "./driveRangeTokenizer";
import { installVirtualFile } from "./driveRangeTokenizer.testUtils";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The breaker state is module-level (shared like rangeFetchSemaphore) —
  // tests must never leak an open circuit into the next test.
  resetDriveCircuitBreakerForTests();
});

describe("DriveRangeTokenizer ? authRecovery401", () => {
  describe("401 auth recovery (Slice A1)", () => {
    it("retries the SAME range ONCE when authRefresh confirms a fresh token (the 401 is not an http error)", async () => {
      const { driveRangeStats, resetDriveRangeStatsForTests } =
        await import("./driveRangeChunkFetcher");
      resetDriveRangeStatsForTests();
      const vf = installVirtualFile(1000, (i) => i % 256, [401, 206]);
      let refreshes = 0;
      const tz = new DriveRangeTokenizer("f1", 1000, {
        authRefresh: () => {
          refreshes += 1;
          return Promise.resolve(true);
        },
      });

      const data = await tz.readRange(0, 10);
      expect(Array.from(data)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      // ONE retry of the same logical op: 401 then 206.
      expect(vf.calls).toHaveLength(2);
      expect(vf.calls[1]?.range).toBe(vf.calls[0]?.range);
      expect(refreshes).toBe(1);
      // The 401 that a fresh token recovered from is NOT a failure: it must not
      // feed the http-error counter (or the breaker) either.
      expect(driveRangeStats.httpErrors).toBe(0);
      expect(driveRangeStats.requests).toBe(2);
      expect(driveRangeStats.operations).toBe(1);
    });

    it("does NOT retry when authRefresh reports no new token (the SW already retried this token)", async () => {
      const { driveRangeStats, resetDriveRangeStatsForTests } =
        await import("./driveRangeChunkFetcher");
      resetDriveRangeStatsForTests();
      const vf = installVirtualFile(1000, (i) => i % 256, [401]);
      let refreshes = 0;
      const tz = new DriveRangeTokenizer("f1", 1000, {
        authRefresh: () => {
          refreshes += 1;
          return Promise.resolve(false);
        },
      });

      await expect(tz.readRange(0, 10)).rejects.toBeInstanceOf(
        RangeNotSupportedError,
      );
      expect(refreshes).toBe(1);
      // Exactly ONE upstream GET: no page-side retry without a new token.
      expect(vf.calls).toHaveLength(1);
      expect(driveRangeStats.requests).toBe(1);
      expect(driveRangeStats.httpErrors).toBe(1);
    });
  });
});