import { afterEach, describe, expect, it, vi } from "vitest";
import {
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

describe("DriveRangeTokenizer ? byteReads", () => {
  it("returns the correct bytes on a 206 response", async () => {
    installVirtualFile(1000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 1000);
    const data = await tz.readRange(100, 200);
    expect(data).toHaveLength(100);
    for (let i = 0; i < 100; i += 1) {
      expect(data[i]).toBe((100 + i) % 256);
    }
  });

  it("non-aligned read returns the correct bytes (regression: chunk-relative indexing)", async () => {
    installVirtualFile(200_000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 200_000);
    // start=70000 is inside chunk 1 (chunkStart=65536) — NOT on a 64KB boundary
    const data = await tz.readRange(70_000, 70_100);
    expect(data).toHaveLength(100);
    expect(data[0]).toBe(70_000 % 256);
    expect(data[99]).toBe(70_099 % 256);
  });

  it("non-aligned reads in a later chunk return the correct bytes", async () => {
    installVirtualFile(200_000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 200_000);
    // two non-aligned ranges inside chunk 1, then one in chunk 2
    const a = await tz.readRange(70_000, 70_100);
    expect(a).toHaveLength(100);
    expect(a[0]).toBe(70_000 % 256);

    const b = await tz.readRange(70_500, 70_550);
    expect(b).toHaveLength(50);
    expect(b[0]).toBe(70_500 % 256);
    expect(b[49]).toBe(70_549 % 256);

    const c = await tz.readRange(131_000, 131_100);
    expect(c).toHaveLength(100);
    expect(c[0]).toBe(131_000 % 256);
    expect(c[99]).toBe(131_099 % 256);
  });

  it("readBuffer at a non-aligned position fills the target buffer", async () => {
    installVirtualFile(200_000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 200_000);
    const out = new Uint8Array(100);
    const n = await tz.readBuffer(out, { position: 70_000, length: 100 });
    expect(n).toBe(100);
    expect(out[0]).toBe(70_000 % 256);
    expect(out[99]).toBe(70_099 % 256);
    expect(tz.position).toBe(70_100);
  });
});