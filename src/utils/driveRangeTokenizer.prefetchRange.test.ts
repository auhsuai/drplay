import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BudgetExceededError,
  DriveRangeTokenizer,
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

describe("DriveRangeTokenizer ? prefetchRange", () => {
  describe("prefetchRange (single-request arbitrary region)", () => {
    it("fetches [start, end) in exactly one request and returns the region bytes", async () => {
      const vf = installVirtualFile(200_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 200_000);
      const data = await tz.prefetchRange(100, 71_780);
      expect(vf.calls).toHaveLength(1);
      // The fetch is extended DOWN to the covering 64KB boundary so every
      // seeded chunk keeps an aligned start.
      expect(vf.calls[0]?.range).toBe("bytes=0-71779");
      expect(data).toHaveLength(71_680);
      expect(data[0]).toBe(100 % 256);
      expect(data[71_679]).toBe(71_779 % 256);
    });

    it("seeds the aligned chunk cache: reads inside the region add no requests", async () => {
      const vf = installVirtualFile(71_780, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 71_780);
      await tz.prefetchRange(100, 71_780);
      expect(vf.calls).toHaveLength(1);
      // chunk 0 is fully covered; the trailing partial chunk is cached at EOF
      const a = await tz.readRange(0, 100);
      expect(a).toHaveLength(100);
      const b = await tz.readRange(70_000, 71_780);
      expect(b).toHaveLength(1_780);
      expect(b[0]).toBe(70_000 % 256);
      expect(vf.calls).toHaveLength(1);
    });

    it("serves a fully cached region without a second request (MPF-2)", async () => {
      const vf = installVirtualFile(200_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 200_000);
      // Ends on a chunk boundary: chunk 0 is fully covered and cached (a
      // region ending mid-chunk below EOF is intentionally never cacheable).
      const first = await tz.prefetchRange(100, 65_536);
      expect(vf.calls).toHaveLength(1);
      const second = await tz.prefetchRange(100, 65_536);
      // The region is already cached: an m4a tail prefetch that runs after the
      // parser read the same bytes must not pull them over the network again.
      expect(vf.calls).toHaveLength(1);
      expect(Array.from(second)).toEqual(Array.from(first));
    });

    it("a tail already read by the parser is not re-fetched by prefetchRange (m4a tail scenario)", async () => {
      const vf = installVirtualFile(200_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 200_000);
      // Parser read: chunk 131072 (full) + chunk 196608 (EOF-partial).
      await tz.readRange(131_072, 200_000);
      expect(vf.calls).toHaveLength(2);
      const data = await tz.prefetchRange(131_072, 200_000);
      expect(vf.calls).toHaveLength(2);
      expect(data).toHaveLength(200_000 - 131_072);
      expect(data[0]).toBe(131_072 % 256);
      expect(data[68_927]).toBe(199_999 % 256);
    });

    it("throws BudgetExceededError when the fetch would exceed the per-file budget", async () => {
      installVirtualFile(300_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 300_000, {
        budgetBytes: 131_072,
      });
      await tz.prefetchRange(0, 100);
      await expect(tz.prefetchRange(100, 200_000)).rejects.toBeInstanceOf(
        BudgetExceededError,
      );
    });

    it("clamps the region to the file size and no-ops beyond EOF", async () => {
      const vf = installVirtualFile(10_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 10_000);
      const data = await tz.prefetchRange(5_000, 999_999);
      expect(vf.calls).toHaveLength(1);
      expect(vf.calls[0]?.range).toBe("bytes=0-9999");
      expect(data).toHaveLength(5_000);
      // a fully out-of-range region fetches nothing
      const empty = await tz.prefetchRange(20_000, 30_000);
      expect(empty).toHaveLength(0);
      expect(vf.calls).toHaveLength(1);
    });

    it("a partial trailing chunk (not at EOF) is NOT cached: reads past the region re-fetch", async () => {
      const vf = installVirtualFile(200_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 200_000);
      await tz.prefetchRange(70_000, 140_000);
      expect(vf.calls).toHaveLength(1);
      expect(vf.calls[0]?.range).toBe("bytes=65536-139999");
      // inside the prefetched region: cache-served
      await tz.readRange(70_000, 100_000);
      expect(vf.calls).toHaveLength(1);
      // beyond it: a normal aligned fetch (no shadowing by a short entry)
      await tz.readRange(131_000, 132_000);
      expect(vf.calls).toHaveLength(2);
      expect(vf.calls[1]?.range).toBe("bytes=131072-196607");
    });
  });
});