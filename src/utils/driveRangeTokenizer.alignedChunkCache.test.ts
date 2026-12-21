import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetDriveCircuitBreakerForTests,
} from "./driveRangeTokenizer";
import { AlignedChunkCache, MAX_CACHED_CHUNKS } from "./driveRangeChunkCache";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The breaker state is module-level (shared like rangeFetchSemaphore) —
  // tests must never leak an open circuit into the next test.
  resetDriveCircuitBreakerForTests();
});

describe("DriveRangeTokenizer ? alignedChunkCache", () => {
describe("AlignedChunkCache (set ownership + recency)", () => {
  it("set() on an existing key refreshes its recency so it is not evicted first", () => {
    const cache = new AlignedChunkCache();
    const fullChunk = new Uint8Array(65_536); // owns its buffer -> stored as-is
    for (let k = 0; k < MAX_CACHED_CHUNKS; k += 1) cache.set(k, fullChunk);
    // Re-seed existing key 0 (the prefetchRange/prefetchHead re-set path): it
    // must move to the most-recent end, not stay at the eviction head.
    cache.set(0, fullChunk);
    cache.set(MAX_CACHED_CHUNKS, fullChunk); // one over the bound -> evict one
    cache.evict();
    expect(cache.peek(0)).toBeDefined(); // refreshed key survived
    expect(cache.peek(1)).toBeUndefined(); // the true LRU (key 1) was evicted
  });

  it("set() copies a subarray view so the cache never pins the parent buffer", () => {
    const cache = new AlignedChunkCache();
    const parent = new Uint8Array(1024);
    const view = parent.subarray(32, 96);
    view[0] = 7;
    cache.set(0, view);
    const stored = cache.peek(0);
    // Owned copy: same bytes, zero offset, own buffer — the parent (and the
    // rest of its multi-byte region) is not retained.
    expect(stored).not.toBe(view);
    expect(Array.from(stored ?? [])).toEqual(Array.from(view));
    expect(stored?.byteOffset).toBe(0);
    expect(stored?.buffer).not.toBe(parent.buffer);
    expect(stored?.buffer.byteLength).toBe(view.byteLength);
    // A later parent mutation must not leak into the cached copy.
    parent[32] = 99;
    expect(stored?.[0]).toBe(7);
  });
});
});