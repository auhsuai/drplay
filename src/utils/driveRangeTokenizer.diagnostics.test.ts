import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DriveRangeTokenizer,
  RangeFetchNetworkError,
  resetDriveCircuitBreakerForTests,
} from "./driveRangeTokenizer";
import * as errorLogModule from "./errorLog";
import { installVirtualFile } from "./driveRangeTokenizer.testUtils";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The breaker state is module-level (shared like rangeFetchSemaphore) —
  // tests must never leak an open circuit into the next test.
  resetDriveCircuitBreakerForTests();
});

describe("DriveRangeTokenizer ? diagnostics", () => {
describe("Drive range structured diagnostics (Phase C)", () => {
  it("aggregates counters for a logical op without logging a success", async () => {
    const vf = installVirtualFile(1000, (i) => i % 256);
    const captureSpy = vi
      .spyOn(errorLogModule, "captureError")
      .mockResolvedValue();
    const { driveRangeStats, resetDriveRangeStatsForTests } =
      await import("./driveRangeChunkFetcher");
    resetDriveRangeStatsForTests();
    const tz = new DriveRangeTokenizer("f1", 1000);
    await tz.readRange(0, 8);
    expect(vf.calls).toHaveLength(1);
    expect(driveRangeStats.operations).toBe(1);
    expect(driveRangeStats.requests).toBe(1);
    expect(driveRangeStats.retries).toBe(0);
    expect(driveRangeStats.bytes).toBeGreaterThan(0);
    // No per-success log spam.
    expect(captureSpy).not.toHaveBeenCalled();
  });

  it("a failure log carries structured kind/status/attempts/bytes/timings and no token", async () => {
    const captureSpy = vi
      .spyOn(errorLogModule, "captureError")
      .mockResolvedValue();
    const mock = vi.fn(() => ({
      status: 206,
      ok: true,
      arrayBuffer: () =>
        Promise.reject(new TypeError("connection reset mid-body")),
    }));
    vi.stubGlobal("fetch", mock);
    const { resetDriveRangeStatsForTests } =
      await import("./driveRangeChunkFetcher");
    resetDriveRangeStatsForTests();
    const tz = new DriveRangeTokenizer("secret-file-id", 1000);
    await expect(tz.readRange(0, 8)).rejects.toBeInstanceOf(
      RangeFetchNetworkError,
    );
    const bodyLog = captureSpy.mock.calls.find(([args]) =>
      args.message.includes("range-fetch-body-failed"),
    );
    expect(bodyLog).toBeDefined();
    const message = bodyLog?.[0].message ?? "";
    expect(message).toContain("kind=network");
    expect(message).toContain("status=206");
    expect(message).toContain("attempts=1");
    expect(message).toContain("bytes=0-999");
    expect(message).toContain("queueWaitMs=");
    expect(message).toContain("ttfbMs=");
    expect(message).toContain("transferMs=");
    expect(message).toContain("totalMs=");
    expect(message).toContain("aborted=false");
    // Never the token (the range layer never sees one) and the id is present
    // only in the pre-existing redactable fileId= slot.
    expect(message).not.toContain("Bearer");
  });
});
});