import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DriveRangeTokenizer,
  SizeUnknownError,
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

describe("DriveRangeTokenizer ? tokenizerMisc", () => {
  it("throws SizeUnknownError when size is 0 or negative", () => {
    expect(() => new DriveRangeTokenizer("f1", 0)).toThrow(SizeUnknownError);
    expect(() => new DriveRangeTokenizer("f1", -5)).toThrow(SizeUnknownError);
  });

  it("supports random access (backward reads)", async () => {
    const vf = installVirtualFile(200_000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 200_000);
    expect(tz.supportsRandomAccess()).toBe(true);
    await tz.readRange(100_000, 100_100);
    const out = new Uint8Array(4);
    const n = await tz.readBuffer(out, { position: 4, length: 4 });
    expect(n).toBe(4);
    expect(Array.from(out)).toEqual([4, 5, 6, 7]);
    expect(vf.calls).toHaveLength(2);
  });

  it("peekBuffer does not advance the position; readBuffer does", async () => {
    installVirtualFile(1000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 1000);
    const peeked = new Uint8Array(4);
    await tz.peekBuffer(peeked, { position: 0, length: 4 });
    expect(tz.position).toBe(0);
    const read = new Uint8Array(4);
    await tz.readBuffer(read, { position: 0, length: 4 });
    expect(tz.position).toBe(4);
    expect(Array.from(read)).toEqual([0, 1, 2, 3]);
  });

  it("inherits readToken from AbstractTokenizer", async () => {
    installVirtualFile(1000, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", 1000);
    const token = {
      len: 4,
      get: (b: Uint8Array, off: number): number =>
        ((b[off] ?? 0) << 24) |
        ((b[off + 1] ?? 0) << 16) |
        ((b[off + 2] ?? 0) << 8) |
        (b[off + 3] ?? 0),
    };
    const value = await tz.readToken(token, 0);
    expect(value).toBe(0x00010203);
  });

  it("keeps app-wide concurrent range fetches at or below 3", async () => {
    const vf = installVirtualFile(1_000_000, (i) => i % 256);
    const tokenizers = [1, 2, 3, 4, 5, 6].map(
      (k) => new DriveRangeTokenizer(`f${String(k)}`, 1_000_000),
    );
    await Promise.all(
      tokenizers.map((tz, idx) =>
        tz.readRange(idx * 130_000, idx * 130_000 + 100),
      ),
    );
    expect(vf.maxActive()).toBeLessThanOrEqual(3);
    expect(vf.calls).toHaveLength(6);
  });

  it("cache evicts the least-recently-used chunk, not the oldest-inserted (LRU vs FIFO)", async () => {
    // 129 aligned chunks (> MAX_CACHED_CHUNKS 128) forces one eviction.
    const chunkCount = 129;
    const size = chunkCount * 65_536 + 100;
    const vf = installVirtualFile(size, (i) => i % 256);
    const tz = new DriveRangeTokenizer("f1", size);
    const readChunk = async (n: number): Promise<void> => {
      const start = n * 65_536;
      await tz.readRange(start, start + 100);
    };
    // Chunk 0 is fetched, then re-read (cache hit) while only 2 entries exist:
    // an LRU refresh moves it to the most-recent end, FIFO keeps insertion order.
    await readChunk(0);
    await readChunk(1);
    await readChunk(0);
    // Fill the cache to its 128-chunk bound with the rest.
    for (let n = 2; n < 128; n += 1) await readChunk(n);
    // The 129th chunk evicts exactly one entry: FIFO evicts chunk 0 (oldest
    // inserted), LRU evicts chunk 1 (least recently read — chunk 0 was
    // refreshed). Re-reading chunk 0 must therefore be a cache hit under LRU
    // and a re-fetch under FIFO.
    await readChunk(128);
    await readChunk(0);
    const chunk0Fetches = vf.calls.filter(
      (c) => c.range === "bytes=0-65535",
    ).length;
    expect(chunk0Fetches).toBe(1);
  });
});