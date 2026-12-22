import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { CachedMetadata } from "./metadata";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache, V_PLACEHOLDER } from "./metadata";
import {
  CACHE_VERSION,
  METADATA_CACHE_TTL_MS,
  REAL_METADATA_VERSION,
} from "./metadata/constants";
import { metadataRowKey, metadataRowKeyFor } from "./metadata/cacheKeys";
import { USER_EMAIL_KEY } from "./storageKeys";
import { captureError } from "./errorLog";
import {
  memoryStore,
  makeRealEntry,
  putCacheRow,
  buildMp3Fixture,
  makeFetchMock,
} from "./metadata.testUtils";
const { filesUpdate, postCoverToCacheMock } = vi.hoisted(() => ({
  filesUpdate: vi.fn(() => 1),
  postCoverToCacheMock: vi.fn(() => Promise.resolve()),
}));
const tokenizerConstructions = vi.hoisted(
  () =>
    [] as Array<{
      budgetBytes: number | undefined;
      budgetUsedBytes: number | undefined;
    }>,
);
vi.mock("./coverStore", () => ({
  postCoverToCache: postCoverToCacheMock,
}));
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
    },
    files: {
      update: filesUpdate,
    },
  },
}));
vi.mock("./errorLog", () => ({
  captureError: vi.fn(() => undefined),
}));
vi.mock("./coverCompress", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./coverCompress")>();
  return { ...actual, compressCoverVariants: vi.fn() };
});
vi.mock("./driveRangeTokenizer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./driveRangeTokenizer")>();
  return {
    ...actual,
    DriveRangeTokenizer: class extends actual.DriveRangeTokenizer {
      constructor(
        fileId: string,
        size: number,
        options?: {
          budgetBytes?: number;
          budgetUsedBytes?: number;
          abortSignal?: AbortSignal;
        },
      ) {
        super(fileId, size, options);
        tokenizerConstructions.push({
          budgetBytes: options?.budgetBytes,
          budgetUsedBytes: options?.budgetUsedBytes,
        });
      }
    },
  };
});
const { refreshAccessTokenOnceMock, waitForSwTokenPushMock } = vi.hoisted(
  () => ({
    refreshAccessTokenOnceMock: vi.fn<() => Promise<string | null>>(() =>
      Promise.resolve(null),
    ),
    waitForSwTokenPushMock: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  }),
);
vi.mock("./metadata/authRecovery", () => ({
  AUTH_TOKEN_PUSH_SETTLE_MS: 250,
  refreshAccessTokenOnce: refreshAccessTokenOnceMock,
  waitForSwTokenPush: waitForSwTokenPushMock,
}));
vi.mock("music-metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("music-metadata")>();
  return { ...actual, parseFromTokenizer: vi.fn(actual.parseFromTokenizer) };
});
beforeEach(async () => {
  memoryStore.clear();
  filesUpdate.mockClear();
  tokenizerConstructions.length = 0;
  vi.mocked(captureError).mockClear();
  // Slice A1: default auth recovery = "no new token", so every test that does
  // not opt in keeps the historical 401 behavior (single attempt, no retry).
  refreshAccessTokenOnceMock.mockReset();
  refreshAccessTokenOnceMock.mockImplementation(() => Promise.resolve(null));
  waitForSwTokenPushMock.mockReset();
  waitForSwTokenPushMock.mockImplementation(() => Promise.resolve());
  clearAllMetadataCache();
  // Fix H: the Drive throttle breaker is module-level, and these tests share
  // ONE tokenizer module instance across describe blocks (fresh() is a cached
  // dynamic import) — failures from unrelated scenarios would otherwise
  // accumulate and trip the circuit mid-file (every later test would fail
  // fast into a v:9 placeholder). Importing here (not statically) resolves
  // the same registry instance the tests' fresh() imports use, even after
  // vi.resetModules() in the dedup describe.
  const { resetDriveCircuitBreakerForTests } =
    await import("./driveRangeTokenizer");
  resetDriveCircuitBreakerForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
});
describe("C11: metadata cache rows are keyed per account", () => {
  const fresh = () => import("./metadata");
  function stubLocalStorage(initial: Record<string, string> = {}) {
    const store = new Map<string, string>(Object.entries(initial));
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    });
    return store;
  }
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });
  it("a second account never reads the first account's row (and A gets its own row back)", async () => {
    const store = stubLocalStorage({ [USER_EMAIL_KEY]: "a@x.com" });
    const mod = await fresh();
    // A parses the file: the row is written under A's key.
    const { mock: mockA, calls: callsA } = makeFetchMock(
      buildMp3Fixture("A Title", "A Artist", "A Album"),
    );
    const asA1 = await mod.getTrackMetadata("iso-id", "tok", 2048, "x.mp3");
    expect(asA1.title).toBe("A Title");
    expect(memoryStore.has(metadataRowKeyFor("a@x.com", "iso-id"))).toBe(true);
    // A re-mount is a plain cache hit (no network).
    const callsAfterParse = callsA.length;
    const asA2 = await mod.getTrackMetadata("iso-id", "tok", 2048, "x.mp3");
    expect(asA2.title).toBe("A Title");
    expect(callsA.length).toBe(callsAfterParse);
    expect(mockA).toHaveBeenCalled();
    // B logs in on the same device: A's persisted row must NOT be served.
    // (Account switch wipes the mem layers — only IDB rows survive it.)
    mod.clearAllMetadataCache();
    store.set(USER_EMAIL_KEY, "b@x.com");
    const { mock: mockB } = makeFetchMock(
      buildMp3Fixture("B Title", "B Artist", "B Album"),
    );
    const asB = await mod.getTrackMetadata("iso-id", "tok", 2048, "x.mp3");
    expect(asB.title).toBe("B Title");
    expect(mockB).toHaveBeenCalled();
    // B's parse persisted beside A's untouched row, never over it.
    expect(
      memoryStore.get(metadataRowKeyFor("a@x.com", "iso-id")),
    ).toBeDefined();
    expect(memoryStore.has(metadataRowKeyFor("b@x.com", "iso-id"))).toBe(true);
    // Back to A: A's OWN row is still there and is a hit again.
    mod.clearAllMetadataCache();
    store.set(USER_EMAIL_KEY, "a@x.com");
    const { mock: mockA2 } = makeFetchMock(
      buildMp3Fixture("Should Not Fetch", "N", "N"),
    );
    const asA3 = await mod.getTrackMetadata("iso-id", "tok", 2048, "x.mp3");
    expect(asA3.title).toBe("A Title");
    expect(mockA2).not.toHaveBeenCalled();
  });
});
describe("C16 + B8: cache TTL, size guard and stale-while-revalidate", () => {
  const fresh = () => import("./metadata");
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });
  it("a row inside the TTL is a plain hit: no network, no revalidation", async () => {
    putCacheRow(
      metadataRowKey("ttl-fresh"),
      makeRealEntry({ title: "Fresh Title", size: 2048 }),
      CACHE_VERSION,
      Date.now(),
    );
    const { getTrackMetadata } = await fresh();
    const { mock } = makeFetchMock(buildMp3Fixture("Net Title", "N", "N"));
    const r = await getTrackMetadata("ttl-fresh", "tok", 2048, "f.mp3");
    expect(r.title).toBe("Fresh Title");
    await flush();
    expect(mock).not.toHaveBeenCalled();
  });
  it("a STALE row is returned immediately and revalidated ONCE in the background", async () => {
    const staleTs = Date.now() - METADATA_CACHE_TTL_MS - 1;
    putCacheRow(
      metadataRowKey("ttl-stale"),
      makeRealEntry({ title: "Old Title", size: 2048 }),
      CACHE_VERSION,
      staleTs,
    );
    const mod = await fresh();
    const { mock } = makeFetchMock(
      buildMp3Fixture("New Title", "New Artist", "New Album"),
    );
    const pending = mod.getTrackMetadata("ttl-stale", "tok", 2048, "s.mp3");
    // Same tick: the cache read is async, nothing has gone to the network.
    expect(mock).not.toHaveBeenCalled();
    const first = await pending;
    // The caller is served the STALE entry (stale-while-revalidate): it does
    // not wait for — or receive — the re-fetched title.
    expect(first.title).toBe("Old Title");
    await vi.waitFor(() => {
      expect(mock).toHaveBeenCalledTimes(1);
    });
    await flush();
    // Exactly ONE background fetch, even though two layers changed under it.
    expect(mock).toHaveBeenCalledTimes(1);
    // Both cache layers now carry the revalidated entry.
    expect(mod.metadataCache.get("ttl-stale")?.title).toBe("New Title");
    const row = memoryStore.get(metadataRowKey("ttl-stale"));
    const stored = row?.entry as { ts: number; data: CachedMetadata };
    expect(stored.data.title).toBe("New Title");
    // The refresh also resets the TTL clock (it is not stale any more).
    expect(Date.now() - stored.ts).toBeLessThan(METADATA_CACHE_TTL_MS);
    // A later mount is a plain fresh hit: no second revalidate.
    const second = await mod.getTrackMetadata(
      "ttl-stale",
      "tok",
      2048,
      "s.mp3",
    );
    expect(second.title).toBe("New Title");
    await flush();
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it("a size mismatch is a MISS — another version's title is never served", async () => {
    putCacheRow(
      metadataRowKey("size-mm"),
      makeRealEntry({ title: "Old Version", size: 1000 }),
    );
    const mod = await fresh();
    const { mock } = makeFetchMock(
      buildMp3Fixture("New Version", "V Artist", "V Album"),
    );
    const r = await mod.getTrackMetadata("size-mm", "tok", 2048, "v.mp3");
    expect(r.title).toBe("New Version");
    expect(mock).toHaveBeenCalled();
  });
  it("a cached row WITHOUT a size is a mismatch too (it cannot prove the version)", async () => {
    putCacheRow(
      metadataRowKey("size-legacy"),
      makeRealEntry({ title: "No Size Title" }),
    );
    const mod = await fresh();
    const { mock } = makeFetchMock(
      buildMp3Fixture("Reparsed Title", "R Artist", "R Album"),
    );
    const r = await mod.getTrackMetadata("size-legacy", "tok", 2048, "l.mp3");
    expect(r.title).toBe("Reparsed Title");
    expect(mock).toHaveBeenCalled();
  });
});
describe("A2: unknown size is not pinned + size-aware memory cache", () => {
  const fresh = () => import("./metadata");
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });
  it("size 0 / undefined returns the placeholder WITHOUT pinning it; a later real-size call fetches", async () => {
    const mod = await fresh();
    const { mock } = makeFetchMock(
      buildMp3Fixture("Later Title", "Later Artist", "Later Album"),
    );
    const noSize = await mod.getTrackMetadata(
      "a2-nosize",
      "tok",
      0,
      "nosize.mp3",
    );
    expect(noSize.v).toBe(V_PLACEHOLDER);
    expect(noSize.outcome).toBe("unsupported");
    expect(noSize.title).toBe("nosize");
    expect(mock).not.toHaveBeenCalled();
    // The whole point of A2: no pin, so the file is still fetchable.
    expect(mod.metadataCache.get("a2-nosize")).toBeUndefined();
    const undefinedSize = await mod.getTrackMetadata(
      "a2-nosize",
      "tok",
      undefined,
      "nosize.mp3",
    );
    expect(undefinedSize.v).toBe(V_PLACEHOLDER);
    expect(mock).not.toHaveBeenCalled();
    expect(mod.metadataCache.get("a2-nosize")).toBeUndefined();
    // A caller that DOES know the size must not be blocked by the earlier
    // placeholder: real network fetch, real v:8 entry.
    const real = await mod.getTrackMetadata(
      "a2-nosize",
      "tok",
      2048,
      "nosize.mp3",
    );
    expect(mock).toHaveBeenCalled();
    expect(real.v).toBe(REAL_METADATA_VERSION);
    expect(real.title).toBe("Later Title");
    expect(real.artist).toBe("Later Artist");
    expect(mod.metadataCache.get("a2-nosize")?.title).toBe("Later Title");
  });
  it("a mem entry stored for size 1000 is a MISS for a size-2000 caller (re-upload)", async () => {
    const mod = await fresh();
    mod.cacheTrackMetadata(
      "a2-mem-mm",
      makeRealEntry({ title: "Old Size Title", size: 1000 }),
    );
    // Sanity: the entry IS in the mem map under the bare fileId (readers
    // outside the pipeline keep working).
    expect(mod.metadataCache.get("a2-mem-mm")?.title).toBe("Old Size Title");
    const { mock } = makeFetchMock(
      buildMp3Fixture("New Size Title", "N Artist", "N Album"),
    );
    const r = await mod.getTrackMetadata("a2-mem-mm", "tok", 2000, "v.mp3");
    expect(mock).toHaveBeenCalled();
    expect(r.title).toBe("New Size Title");
    expect(r.v).toBe(REAL_METADATA_VERSION);
    // The refreshed entry now describes the version the caller asked for.
    expect(mod.metadataCache.get("a2-mem-mm")?.size).toBe(2000);
  });
  it("a size-less caller is still served by the mem entry (unchanged behavior)", async () => {
    const mod = await fresh();
    mod.cacheTrackMetadata(
      "a2-mem-unknown-caller",
      makeRealEntry({ title: "Mem Title", size: 1000 }),
    );
    const { mock } = makeFetchMock(buildMp3Fixture("Net Title", "X", "X"));
    const r = await mod.getTrackMetadata(
      "a2-mem-unknown-caller",
      "tok",
      undefined,
      "u.mp3",
    );
    expect(r.title).toBe("Mem Title");
    expect(mock).not.toHaveBeenCalled();
  });
  it("a mem entry WITHOUT a size (legacy placeholder) is still served (tolerance kept)", async () => {
    const mod = await fresh();
    mod.metadataCache.set(
      "a2-mem-legacy",
      makeRealEntry({ title: "Legacy Title" }),
    );
    const { mock } = makeFetchMock(buildMp3Fixture("Net Title", "X", "X"));
    const r = await mod.getTrackMetadata("a2-mem-legacy", "tok", 2048, "g.mp3");
    expect(r.title).toBe("Legacy Title");
    expect(mock).not.toHaveBeenCalled();
  });
});
