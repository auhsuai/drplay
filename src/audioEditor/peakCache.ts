// Memory-budgeted LRU cache with refcount pinning for decoded peak data.
// Pinned entries (currently drawn clips) are never evicted; unpinned entries
// are dropped least-recently-used-first until the next entry fits.

interface CacheEntry<T> {
  value: T;
  bytes: number;
}

export class PeakCache<T = unknown> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly refCounts = new Map<string, number>();
  private readonly maxBytes: number;
  private usedBytes = 0;

  constructor(maxBytes: number) {
    if (maxBytes < 1) throw new Error("PeakCache maxBytes must be >= 1");
    this.maxBytes = maxBytes;
  }

  get sizeBytes(): number {
    return this.usedBytes;
  }

  get entryCount(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Refresh recency by re-inserting at the end of Map iteration order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, bytes: number): void {
    if (bytes < 0) throw new Error("PeakCache entry bytes must be >= 0");
    const existing = this.entries.get(key);
    if (existing) {
      this.usedBytes -= existing.bytes;
      this.entries.delete(key);
    }
    if (bytes > this.maxBytes) {
      this.refCounts.delete(key);
      return;
    }
    while (this.usedBytes + bytes > this.maxBytes) {
      const victim = this.findEvictableKey(key);
      if (!victim) {
        // Pinned entries occupy the remaining budget; leave this entry out
        // instead of breaking the pinning contract.
        this.refCounts.delete(key);
        return;
      }
      const entry = this.entries.get(victim);
      if (entry) this.usedBytes -= entry.bytes;
      this.entries.delete(victim);
      this.refCounts.delete(victim);
    }
    this.entries.set(key, { value, bytes });
    this.usedBytes += bytes;
  }

  pin(key: string): boolean {
    if (!this.entries.has(key)) return false;
    this.refCounts.set(key, (this.refCounts.get(key) ?? 0) + 1);
    return true;
  }

  unpin(key: string): void {
    const count = this.refCounts.get(key) ?? 0;
    if (count <= 1) this.refCounts.delete(key);
    else this.refCounts.set(key, count - 1);
  }

  getRefCount(key: string): number {
    return this.refCounts.get(key) ?? 0;
  }

  private findEvictableKey(skipKey: string): string | undefined {
    for (const key of this.entries.keys()) {
      if (key === skipKey) continue;
      if ((this.refCounts.get(key) ?? 0) === 0) return key;
    }
    return undefined;
  }
}
