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

describe("DriveRangeTokenizer ? rangeNotSupported", () => {
  it("throws RangeNotSupportedError when the response is not 206", async () => {
    const vf = installVirtualFile(1000, (i) => i % 256, [200]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await expect(tz.readRange(0, 10)).rejects.toBeInstanceOf(
      RangeNotSupportedError,
    );
    expect(vf.calls).toHaveLength(1);
  });

  it("treats 416 as RangeNotSupportedError (no retry)", async () => {
    const vf = installVirtualFile(1000, (i) => i % 256, [416]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await expect(tz.readRange(0, 10)).rejects.toBeInstanceOf(
      RangeNotSupportedError,
    );
    expect(vf.calls).toHaveLength(1);
  });
});