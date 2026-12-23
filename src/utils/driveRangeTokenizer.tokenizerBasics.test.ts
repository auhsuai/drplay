import { afterEach, describe, expect, it, vi } from "vitest";
import { EndOfStreamError } from "strtok3";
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

describe("DriveRangeTokenizer ? tokenizerBasics", () => {
  it("read within a loaded range performs no additional fetch", async () => {
    const vf = installVirtualFile(200_000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 200_000);
    await tz.readRange(0, 100);
    expect(vf.calls).toHaveLength(1);
    expect(vf.calls[0]?.range).toBe("bytes=0-65535");

    await tz.readRange(10, 90);
    expect(vf.calls).toHaveLength(1);
  });

  it("read beyond the loaded range fetches a chunk-aligned range", async () => {
    const vf = installVirtualFile(200_000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 200_000);
    await tz.readRange(70_000, 70_100);
    expect(vf.calls).toHaveLength(1);
    expect(vf.calls[0]?.range).toBe("bytes=65536-131071");
    expect(vf.calls[0]?.url).toContain("/drive-stream/f1");
  });

  it("ignore(n) advances the position without fetching data", async () => {
    const vf = installVirtualFile(200_000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 200_000);
    const ignored = await tz.ignore(10_000_000);
    expect(ignored).toBe(200_000);
    expect(tz.position).toBe(200_000);
    expect(vf.calls).toHaveLength(0);
  });

  it("clamped overrun padding zero-fills a read crossing the window and still throws EOS past it", async () => {
    const window = 1000;
    const vf = installVirtualFile(5000, (i) => (i % 250) + 1);
    const tz = new DriveRangeTokenizer("f1", window);
    tz.enableClampedOverrunPadding();
    const buf = new Uint8Array(200);
    buf.fill(9);
    const read = await tz.readBuffer(buf, { position: 900, length: 200 });
    expect(read).toBe(200);
    expect(Array.from(buf.subarray(0, 100))).toEqual(
      Array.from({ length: 100 }, (_, i) => ((900 + i) % 250) + 1),
    );
    expect(Array.from(buf.subarray(100))).toEqual(new Array(100).fill(0));
    expect(tz.position).toBe(1100);
    // Only the clamped window was fetched — the padding never hits the network.
    expect(vf.calls).toHaveLength(1);
    expect(vf.calls[0]?.range).toBe("bytes=0-999");
    await expect(tz.readBuffer(new Uint8Array(1))).rejects.toBeInstanceOf(
      EndOfStreamError,
    );
  });

  it("throws BudgetExceededError once the per-file fetch budget is exhausted", async () => {
    installVirtualFile(300_000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 300_000, { budgetBytes: 131_072 });
    await tz.readRange(0, 100);
    await tz.readRange(65_536, 66_000);
    await expect(tz.readRange(131_072, 132_000)).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
  });
});
