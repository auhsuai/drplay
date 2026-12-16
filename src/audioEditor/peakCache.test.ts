import { describe, expect, it } from "vitest";
import { PeakCache } from "./peakCache";

describe("PeakCache LRU with refcount pinning", () => {
  it("evicts least-recently-used entries to stay within budget", () => {
    const cache = new PeakCache<number>(100);
    cache.set("a", 1, 40);
    cache.set("b", 2, 40);
    // Touch "a" so "b" becomes the least-recently-used entry.
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3, 40);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
    expect(cache.sizeBytes).toBe(80);
  });

  it("does not evict pinned entries", () => {
    const cache = new PeakCache<number>(100);
    cache.set("a", 1, 40);
    expect(cache.pin("a")).toBe(true);
    cache.set("b", 2, 40);
    cache.pin("b");
    cache.set("c", 3, 40);
    // Both a and b are pinned, so the new entry cannot be stored within budget.
    expect(cache.get("a")).toBe(1);
    expect(cache.get("b")).toBe(2);
    expect(cache.get("c")).toBeUndefined();
    expect(cache.sizeBytes).toBe(80);
  });

  it("allows eviction after unpin drops refcount to zero", () => {
    const cache = new PeakCache<number>(100);
    cache.set("a", 1, 40);
    cache.set("b", 2, 40);
    cache.pin("a");
    cache.pin("a");
    expect(cache.getRefCount("a")).toBe(2);
    cache.unpin("a");
    expect(cache.getRefCount("a")).toBe(1);
    cache.set("c", 3, 40);
    expect(cache.get("a")).toBe(1);

    cache.unpin("a");
    expect(cache.getRefCount("a")).toBe(0);
    // Touch c so a becomes the least-recently-used unpinned entry.
    expect(cache.get("c")).toBe(3);
    cache.set("d", 4, 40);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("c")).toBe(3);
    expect(cache.get("d")).toBe(4);
  });

  it("replaces an existing key and updates usage", () => {
    const cache = new PeakCache<number>(100);
    cache.set("a", 1, 60);
    cache.set("a", 2, 30);
    expect(cache.get("a")).toBe(2);
    expect(cache.sizeBytes).toBe(30);
    expect(cache.entryCount).toBe(1);
  });

  it("ignores entries larger than the whole budget", () => {
    const cache = new PeakCache<number>(50);
    cache.set("big", 1, 51);
    expect(cache.get("big")).toBeUndefined();
    expect(cache.entryCount).toBe(0);
  });
});
