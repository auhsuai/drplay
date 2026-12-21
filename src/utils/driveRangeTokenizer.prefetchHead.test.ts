import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DriveRangeTokenizer,
  HEAD_BYTES,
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

describe("DriveRangeTokenizer ? prefetchHead", () => {
  describe("prefetchHead (single-request head region)", () => {
    it("a partial seed chunk below EOF is NOT cached: reads past the head re-fetch the full chunk", async () => {
      const vf = installVirtualFile(200_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 200_000);
      // Head smaller than one 64KB chunk on a much longer file: the only
      // covered chunk [0, 30000) is partial and does NOT end at EOF.
      const data = await tz.prefetchHead(30_000);
      expect(data).toHaveLength(30_000);
      expect(vf.calls).toHaveLength(1);
      expect(vf.calls[0]?.range).toBe("bytes=0-29999");
      // A read beyond the prefetched region (same aligned chunk) must hit
      // the network for the FULL chunk — never serve the short seed's edge
      // as a silent truncation (the old code returned 0 bytes here).
      const tail = await tz.readRange(35_000, 35_100);
      expect(tail).toHaveLength(100);
      expect(tail[0]).toBe(35_000 % 256);
      expect(tail[99]).toBe(35_099 % 256);
      expect(vf.calls).toHaveLength(2);
      expect(vf.calls[1]?.range).toBe("bytes=0-65535");
    });

    it("seeds full chunks normally; only the partial below-EOF trailing chunk is skipped", async () => {
      const vf = installVirtualFile(200_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 200_000);
      const data = await tz.prefetchHead(70_000); // 1 full chunk + 4464 bytes
      expect(data).toHaveLength(70_000);
      expect(vf.calls).toHaveLength(1);
      // Inside the fully-covered chunk 0: cache-served, no extra request.
      await tz.readRange(0, 100);
      expect(vf.calls).toHaveLength(1);
      // Inside the partially-covered chunk 1: normal aligned re-fetch, no
      // shadowing by a short entry.
      const tail = await tz.readRange(75_536, 75_636);
      expect(tail).toHaveLength(100);
      expect(tail[0]).toBe(75_536 % 256);
      expect(vf.calls).toHaveLength(2);
      expect(vf.calls[1]?.range).toBe("bytes=65536-131071");
    });

    it("a partial trailing chunk AT EOF is still cached (the invariant's allowed case)", async () => {
      const vf = installVirtualFile(100_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 100_000);
      const data = await tz.prefetchHead(HEAD_BYTES); // clamps to fileSize
      expect(data).toHaveLength(100_000);
      expect(vf.calls).toHaveLength(1);
      expect(vf.calls[0]?.range).toBe("bytes=0-99999");
      // The EOF-ending partial chunk stays cache-served: no extra request.
      const end = await tz.readRange(90_000, 90_100);
      expect(end).toHaveLength(100);
      expect(end[0]).toBe(90_000 % 256);
      expect(vf.calls).toHaveLength(1);
    });
  });
});