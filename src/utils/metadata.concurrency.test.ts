// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { CachedMetadata } from "./metadata";
import {
  metadataCache,
  cacheTrackMetadata,
  clearAllMetadataCache,
  getFullPictureData,
  getTrackMetadata,
  metadataRowKey,
  metadataRowKeyFor,
  wipePersistedMetadataCache,
  wipePersistedMetadataCacheForUser,
  METADATA_LRU_KEY,
  V_PLACEHOLDER,
} from "./metadata";
import { db } from "../db/db";
import type { MetadataCacheRow } from "../db/db";
// Same module instance as ./metadata (the barrel re-exports it) — imported
// directly because setFullPictureCache is not part of the public barrel.
import { getCacheEntry, setFullPictureCache } from "./metadata/cache";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

// Retarget persistence to an in-memory fake of db.metadataCache.
// The real db import is replaced so no IndexedDB/fake-indexeddb is needed.
const memoryStore = new Map<string, MetadataCacheRow>();
vi.mock("../db/db", () => ({
  db: {
    metadataCache: {
      get: (key: string) => Promise.resolve(memoryStore.get(key)),
      put: (row: MetadataCacheRow) => {
        memoryStore.set(row.key, row);
        return Promise.resolve();
      },
      delete: (key: string) => {
        memoryStore.delete(key);
        return Promise.resolve();
      },
      // Mirrors Dexie Table.clear() for the account-boundary wipe
      // (wipePersistedMetadataCache): drops every row in the store.
      clear: () => {
        memoryStore.clear();
        return Promise.resolve();
      },
      // Mirrors Dexie Table.where("key").startsWith(prefix).delete() for the
      // per-account disconnect wipe.
      where: (field: string) => {
        void field;
        return {
          startsWith: (prefix: string) => ({
            delete: () => {
              for (const key of [...memoryStore.keys()]) {
                if (key.startsWith(prefix)) memoryStore.delete(key);
              }
              return Promise.resolve();
            },
          }),
        };
      },
    },
  },
}));

const { invoke } = await import("@tauri-apps/api/core");

class ConcurrencyQueue {
  private queue: (() => void)[] = [];
  private activeCount = 0;
  private readonly concurrency: number;
  constructor(concurrency: number) {
    this.concurrency = concurrency;
  }
  async enqueue<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return new Promise((resolve, reject) => {
      const run = async () => {
        if (signal?.aborted) {
          this.activeCount--;
          this.dequeue();
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        try {
          resolve(await task());
        } catch (e: unknown) {
          reject(e instanceof Error ? e : new Error(String(e)));
        } finally {
          this.activeCount--;
          this.dequeue();
        }
      };
      if (this.activeCount < this.concurrency) {
        this.activeCount++;
        void run();
      } else {
        this.queue.push(() => {
          void run();
        });
      }
    });
  }
  private dequeue() {
    if (this.queue.length > 0 && this.activeCount < this.concurrency) {
      const next = this.queue.shift();
      if (next) {
        this.activeCount++;
        next();
      }
    }
  }
}

describe("ConcurrencyQueue deadlock", () => {
  it("blocks all subsequent tasks when all slots are occupied by hanging tasks", async () => {
    const queue = new ConcurrencyQueue(2);

    const hangingTask = () => new Promise<string>(() => {});

    const fastTask = () => Promise.resolve("done");

    void queue.enqueue(hangingTask);

    let secondResolved = false;
    void queue.enqueue(hangingTask).then(() => {
      secondResolved = true;
    });

    let thirdResolved = false;
    void queue.enqueue(fastTask).then(() => {
      thirdResolved = true;
    });

    await new Promise((r) => setTimeout(r, 100));
    expect(secondResolved).toBe(false);
    expect(thirdResolved).toBe(false);
  });

  it("direct calls (no queue) process independently even when some tasks hang", async () => {
    const hangingTask = () => new Promise<string>(() => {});

    const fastTask = () => Promise.resolve("done");

    void hangingTask();
    void hangingTask();

    const fastResult = await fastTask();
    expect(fastResult).toBe("done");
  });
});

describe("getTrackMetadata caching", () => {
  beforeEach(() => {
    clearAllMetadataCache();
    vi.mocked(invoke).mockReset();
  });

  it("returns a placeholder entry on first call (no network fetch)", async () => {
    const r1 = await getTrackMetadata("file-1", "tok", 1000, "song.mp3");
    expect(r1.title).toBe("song");
    expect(r1.artist).toBe("Unknown Artist");
    expect(r1.duration).toBe(0);
    expect(r1.durationEstimated).toBe(true);
    expect(r1.v).toBe(V_PLACEHOLDER);
  });

  it("returns the same entry from memory cache on second call (no IPC)", async () => {
    // Seed a REAL cached entry (not a placeholder): the same-reference
    // guarantee holds for real entries. A placeholder produced by a transient
    // NETWORK failure is intentionally NOT cached anymore (range-fetch fix:
    // it would pin 00:00:00 until app reload) — that case is asserted in
    // metadata.test.ts "does not lock the placeholder after a transient
    // network failure".
    cacheTrackMetadata("file-1", makeEntry());
    const r1 = await getTrackMetadata("file-1", "tok", 1000, "song.mp3");

    vi.mocked(invoke).mockClear();
    const r2 = await getTrackMetadata("file-1", "tok", 1000, "song.mp3");

    expect(r2).toBe(r1);
    expect(vi.mocked(invoke)).not.toHaveBeenCalled();
  });
});

function makeEntry(): CachedMetadata {
  return {
    title: "t",
    artist: "a",
    duration: 1,
    durationEstimated: false,
    pictureData: new Uint8Array([1, 2, 3]),
    pictureDataFull: new Uint8Array([9, 9, 9, 9]),
    v: 9,
  };
}

const flushPromises = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("lruKeys + cache invalidation hardening", () => {
  afterEach(() => {
    localStorage.removeItem(METADATA_LRU_KEY);
  });

  it("clearAllMetadataCache resets lruKeys so cleared keys are never re-persisted", async () => {
    localStorage.removeItem(METADATA_LRU_KEY);
    clearAllMetadataCache();

    cacheTrackMetadata("stale-a", makeEntry());
    await flushPromises();
    expect(
      JSON.parse(localStorage.getItem(METADATA_LRU_KEY) || "[]"),
    ).toContain(metadataRowKey("stale-a"));

    clearAllMetadataCache();

    cacheTrackMetadata("fresh-b", makeEntry());
    await flushPromises();

    const after = JSON.parse(
      localStorage.getItem(METADATA_LRU_KEY) || "[]",
    ) as string[];
    expect(after).not.toContain(metadataRowKey("stale-a"));
    expect(after).toContain(metadataRowKey("fresh-b"));
  });

  it("generation guard: an in-flight setCache after clear is a no-op", async () => {
    localStorage.removeItem(METADATA_LRU_KEY);
    clearAllMetadataCache();

    const metadataCacheTable = db.metadataCache as unknown as {
      get: (key: string) => Promise<unknown>;
      put: (row: unknown) => Promise<unknown>;
    };
    const originalGet = metadataCacheTable.get;
    const originalPut = metadataCacheTable.put;
    let resolveGet!: (v: unknown) => void;
    const pendingGet = new Promise<unknown>((resolve) => {
      resolveGet = resolve;
    });
    const putMock = vi.fn(() => Promise.resolve());
    metadataCacheTable.get = () => pendingGet;
    metadataCacheTable.put = putMock;

    try {
      cacheTrackMetadata("gen-guard", makeEntry());
      await flushPromises();
      expect(memoryStore.has(metadataRowKey("gen-guard"))).toBe(false);

      clearAllMetadataCache();
      metadataCacheTable.get = originalGet;
      resolveGet(undefined);
      await flushPromises();

      expect(memoryStore.has(metadataRowKey("gen-guard"))).toBe(false);
      expect(putMock).not.toHaveBeenCalled();
      expect(localStorage.getItem(METADATA_LRU_KEY)).toBeNull();
    } finally {
      metadataCacheTable.get = originalGet;
      metadataCacheTable.put = originalPut;
    }
  });

  it("generation guard: a clear during the IDB put does not resurrect the LRU key", async () => {
    // Companion to the guard above: there the clear landed during the GET
    // (caught by the pre-put check). Here the get resolves cleanly and setCache
    // suspends inside the awaited PUT when clearAllMetadataCache() bumps the
    // generation. Releasing the put afterwards must NOT run updateLRU — on
    // unguarded code it re-added the key to localStorage AFTER the user's
    // clear, resurrecting stale bookkeeping.
    localStorage.removeItem(METADATA_LRU_KEY);
    clearAllMetadataCache();

    const metadataCacheTable = db.metadataCache as unknown as {
      put: (row: unknown) => Promise<unknown>;
    };
    const originalPut = metadataCacheTable.put;
    let releasePut!: () => void;
    const pendingPut = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const putMock = vi.fn(() => pendingPut);
    metadataCacheTable.put = putMock;

    try {
      cacheTrackMetadata("gen-put-guard", makeEntry());
      await flushPromises();
      // The get resolved and passed the first generation check; setCache is
      // now suspended on the pending put.
      expect(putMock).toHaveBeenCalledTimes(1);

      clearAllMetadataCache();
      releasePut();
      await flushPromises();

      const stored = JSON.parse(
        localStorage.getItem(METADATA_LRU_KEY) || "[]",
      ) as string[];
      expect(stored).not.toContain(metadataRowKey("gen-put-guard"));
      expect(localStorage.getItem(METADATA_LRU_KEY)).toBeNull();
    } finally {
      metadataCacheTable.put = originalPut;
    }
  });

  it("getCacheEntry treats entries with a stale CACHE_VERSION as a miss", async () => {
    localStorage.removeItem(METADATA_LRU_KEY);
    clearAllMetadataCache();
    vi.mocked(invoke).mockReset();

    memoryStore.set(metadataRowKey("stale-ver"), {
      key: metadataRowKey("stale-ver"),
      entry: { version: 1, data: makeEntry(), ts: Date.now() },
    });

    const r = await getTrackMetadata("stale-ver", "tok", 1000, "stale.mp3");
    expect(r.title).toBe("stale");
  });

  it("getCacheEntry treats a corrupt entry (valid version, garbage data) as a miss", async () => {
    localStorage.removeItem(METADATA_LRU_KEY);
    clearAllMetadataCache();
    vi.mocked(invoke).mockReset();

    memoryStore.set(metadataRowKey("corrupt-data"), {
      key: metadataRowKey("corrupt-data"),
      entry: { version: 3, data: {}, ts: Date.now() },
    });
    memoryStore.set(metadataRowKey("corrupt-str"), {
      key: metadataRowKey("corrupt-str"),
      entry: { version: 3, data: "garbage", ts: Date.now() },
    });

    expect(await getCacheEntry(metadataRowKey("corrupt-data"))).toBeUndefined();
    expect(await getCacheEntry(metadataRowKey("corrupt-str"))).toBeUndefined();
  });

  it("getCacheEntry treats a malformed pictureDataFull (non-bytes or empty) as a miss", async () => {
    localStorage.removeItem(METADATA_LRU_KEY);
    clearAllMetadataCache();
    vi.mocked(invoke).mockReset();

    memoryStore.set(metadataRowKey("bad-full-type"), {
      key: metadataRowKey("bad-full-type"),
      entry: {
        version: 3,
        data: makeRealEntry({
          pictureDataFull: { byteLength: "nope" } as unknown as Uint8Array,
        }),
        ts: Date.now(),
      },
    });
    memoryStore.set(metadataRowKey("bad-full-empty"), {
      key: metadataRowKey("bad-full-empty"),
      entry: {
        version: 3,
        data: makeRealEntry({ pictureDataFull: new Uint8Array(0) }),
        ts: Date.now(),
      },
    });
    // Control row: real bytes must still be a hit (no over-rejection).
    memoryStore.set(metadataRowKey("good-full"), {
      key: metadataRowKey("good-full"),
      entry: {
        version: 3,
        data: makeRealEntry({ pictureDataFull: new Uint8Array([1, 2, 3]) }),
        ts: Date.now(),
      },
    });

    expect(
      await getCacheEntry(metadataRowKey("bad-full-type")),
    ).toBeUndefined();
    expect(
      await getCacheEntry(metadataRowKey("bad-full-empty")),
    ).toBeUndefined();
    expect((await getCacheEntry(metadataRowKey("good-full")))?.data.title).toBe(
      "Real Title",
    );
  });

  it("loads corrupt lruKeys JSON (non-array) from localStorage without crashing", async () => {
    localStorage.setItem(METADATA_LRU_KEY, JSON.stringify({}));
    vi.resetModules();
    const mod = await import("./metadata");

    mod.cacheTrackMetadata("corrupt-1", makeEntry());
    await new Promise<void>((resolve) => setTimeout(resolve, 10));

    const stored = localStorage.getItem(METADATA_LRU_KEY);
    expect(stored).not.toBeNull();
    const parsed = JSON.parse(stored || "") as unknown[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toContain(metadataRowKey("corrupt-1"));
  });
});

function makeRealEntry(
  overrides: Partial<CachedMetadata> = {},
): CachedMetadata {
  return {
    title: "Real Title",
    artist: "Real Artist",
    album: "Real Album",
    duration: 60,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    ...overrides,
  };
}

function storedData(key: string): CachedMetadata | undefined {
  const row = memoryStore.get(key);
  if (!row) return undefined;
  if (typeof row.entry !== "object" || row.entry === null) return undefined;
  return (row.entry as { data: CachedMetadata }).data;
}

describe("setCache score polarity guard (real vs placeholder)", () => {
  beforeEach(() => {
    localStorage.removeItem(METADATA_LRU_KEY);
    clearAllMetadataCache();
    memoryStore.clear();
    vi.mocked(invoke).mockReset();
  });

  it("(a) a real parse overwrites an existing v9 placeholder row", async () => {
    // Legacy/future caller left a v9 placeholder in IDB: a subsequent real
    // parse (v8) must win — raw-v comparison (9 > 8) would skip forever.
    memoryStore.set(metadataRowKey("polarity-a"), {
      key: metadataRowKey("polarity-a"),
      entry: { version: 3, data: makeEntry(), ts: Date.now() },
    });

    cacheTrackMetadata(
      "polarity-a",
      makeRealEntry({ title: "Real A", duration: 42 }),
    );
    await flushPromises();

    const data = storedData(metadataRowKey("polarity-a"));
    expect(data?.title).toBe("Real A");
    expect(data?.duration).toBe(42);
    expect(data?.v).toBe(8);
  });

  it("(b) a placeholder never overwrites an existing real row", async () => {
    // Real parsed entry (v8) already persisted: an incoming placeholder (v9)
    // must be skipped — raw-v comparison lets it clobber the real row.
    memoryStore.set(metadataRowKey("polarity-b"), {
      key: metadataRowKey("polarity-b"),
      entry: {
        version: 3,
        data: makeRealEntry({ title: "Real B" }),
        ts: Date.now(),
      },
    });

    cacheTrackMetadata("polarity-b", makeEntry());
    await flushPromises();

    const data = storedData(metadataRowKey("polarity-b"));
    expect(data?.title).toBe("Real B");
    expect(data?.v).toBe(8);
  });

  it("(c) fresh-window gap-fill keeps the first of two same-rank writes", async () => {
    // Guard for the existing contract: two writes of equal rank inside
    // FRESH_WRITE_WINDOW_MS keep the first one (gap-fill protection).
    cacheTrackMetadata("polarity-c", { ...makeEntry(), title: "First" });
    await flushPromises();
    cacheTrackMetadata("polarity-c", { ...makeEntry(), title: "Second" });
    await flushPromises();

    expect(storedData(metadataRowKey("polarity-c"))?.title).toBe("First");
  });
});

describe("account-boundary persisted wipe (wipePersistedMetadataCache)", () => {
  afterEach(() => {
    localStorage.removeItem(METADATA_LRU_KEY);
  });

  it("wipes IDB rows, the persisted LRU list and every mem cache at once", async () => {
    localStorage.removeItem(METADATA_LRU_KEY);
    clearAllMetadataCache();
    memoryStore.clear();
    vi.mocked(invoke).mockReset();

    // Seed all three layers user A leaves behind:
    // 1) IDB rows of metadataCache (no userEmail column — shared across users),
    memoryStore.set(metadataRowKey("user-a-song"), {
      key: metadataRowKey("user-a-song"),
      entry: { version: 3, data: makeEntry(), ts: Date.now() },
    });
    memoryStore.set(metadataRowKey("user-a-other"), {
      key: metadataRowKey("user-a-other"),
      entry: { version: 3, data: makeRealEntry(), ts: Date.now() },
    });
    // 2) the persisted localStorage LRU list,
    localStorage.setItem(
      METADATA_LRU_KEY,
      JSON.stringify([
        metadataRowKey("user-a-song"),
        metadataRowKey("user-a-other"),
      ]),
    );
    // 3) the mem caches (entry Map + full-picture LRU).
    cacheTrackMetadata("mem-user-a", makeEntry());
    setFullPictureCache("mem-user-a", new Uint8Array([1, 2, 3, 4]));
    expect(memoryStore.size).toBe(2);
    expect([...metadataCache.keys()]).toContain("mem-user-a");
    expect(getFullPictureData("mem-user-a")).not.toBeNull();

    await wipePersistedMetadataCache();
    await flushPromises();

    expect(memoryStore.size).toBe(0);
    expect(localStorage.getItem(METADATA_LRU_KEY)).toBeNull();
    expect(metadataCache.size).toBe(0);
    expect(getFullPictureData("mem-user-a")).toBeNull();
  });

  it("wipePersistedMetadataCacheForUser removes only the disconnected account's prefix rows and LRU keys", async () => {
    localStorage.removeItem(METADATA_LRU_KEY);
    clearAllMetadataCache();
    memoryStore.clear();

    const aKey = metadataRowKeyFor("a@example.com", "song-1");
    const bKey = metadataRowKeyFor("b@example.com", "song-1");
    memoryStore.set(aKey, {
      key: aKey,
      entry: { version: 3, data: makeEntry(), ts: Date.now() },
    });
    memoryStore.set(bKey, {
      key: bKey,
      entry: { version: 3, data: makeEntry(), ts: Date.now() },
    });
    localStorage.setItem(METADATA_LRU_KEY, JSON.stringify([aKey, bKey]));

    await wipePersistedMetadataCacheForUser("a@example.com");
    await flushPromises();

    expect(memoryStore.has(aKey)).toBe(false);
    expect(memoryStore.has(bKey)).toBe(true);
    expect(localStorage.getItem(METADATA_LRU_KEY)).toBe(JSON.stringify([bKey]));
  });

  it("clearAllMetadataCache still leaves IDB rows untouched (old semantics)", async () => {
    // Guard for the mem-only contract: utils/cache.ts callers rely on
    // clearAllMetadataCache NOT touching persistence.
    localStorage.removeItem(METADATA_LRU_KEY);
    memoryStore.clear();

    memoryStore.set(metadataRowKey("survivor"), {
      key: metadataRowKey("survivor"),
      entry: { version: 3, data: makeEntry(), ts: Date.now() },
    });

    clearAllMetadataCache();
    await flushPromises();

    expect(memoryStore.has(metadataRowKey("survivor"))).toBe(true);
  });
});
