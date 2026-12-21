import { expect, test, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { metadataCache, cacheTrackMetadata, clearAllMetadataCache } from "./metadata";
import { REAL_METADATA_VERSION, INFLIGHT_TIMEOUT } from "./metadata/constants";
import { metadataRowKey } from "./metadata/cacheKeys";
import { captureError } from "./errorLog";
import { compressCoverVariants, FULL_MAX_SIZE } from "./coverCompress";
import { memoryStore, makeEntry, buildMp3Fixture, makeJpeg, buildMp3WithPicture, makeFetchMock } from "./metadata.testUtils";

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

test("cacheTrackMetadata does not persist pictureDataFull in RAM", () => {
  cacheTrackMetadata("fid1", makeEntry());
  expect(metadataCache.get("fid1")?.pictureDataFull).toBeNull();
  expect(metadataCache.get("fid1")?.pictureData).toBeDefined();
});

test("cacheTrackMetadata still returns full entry for immediate callers (cover repair)", () => {
  const ret = cacheTrackMetadata("fid2", makeEntry());
  expect(ret.pictureDataFull).not.toBeNull();
});

test("clearAllMetadataCache empties the in-memory cache", () => {
  cacheTrackMetadata("fid3", makeEntry());
  clearAllMetadataCache();
  expect(metadataCache.size).toBe(0);
});

describe("getTrackMetadata dedup + real fetch", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("deduplicates concurrent requests for the same fileId and fetches once", async () => {
    const fixture = buildMp3Fixture(
      "Dedup Title",
      "Dedup Artist",
      "Dedup Album",
    );
    const { mock, calls } = makeFetchMock(fixture);

    const { getTrackMetadata } = await import("./metadata");

    const p1 = getTrackMetadata(
      "dedup-test-id",
      "test-token",
      2048,
      "test.mp3",
    );
    const p2 = getTrackMetadata(
      "dedup-test-id",
      "test-token",
      2048,
      "test.mp3",
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(calls[0]?.url).toContain("/drive-stream/dedup-test-id");
    expect(r1.v).toBe(8);
    expect(r1.title).toBe("Dedup Title");
    expect(r1.artist).toBe("Dedup Artist");
    expect(r1.album).toBe("Dedup Album");
  });
});

describe("getTrackMetadata inflight window (slow pipeline keeps the dedup entry)", () => {
  const fresh = () => import("./metadata");

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // A fetch that stays PENDING until release() — mirrors Drive's slow
  // first-byte window (getTrackMetadataImpl worst case: 45s timeout x2 tries
  // + backoff + semaphore, well past INFLIGHT_TIMEOUT=30s). The internal
  // AbortSignal.timeout(45s) uses Node timers that fake timers cannot fire,
  // so the pipeline stays pending exactly until release() is called.
  function makeGatedFetch(fixture: Uint8Array) {
    let releaseGate!: () => void;
    const gate = new Promise<{
      status: number;
      ok: boolean;
      arrayBuffer: () => Promise<ArrayBuffer>;
    }>((resolveGate) => {
      releaseGate = () => {
        resolveGate({
          status: 206,
          ok: true,
          arrayBuffer: () => Promise.resolve(fixture.slice().buffer),
        });
      };
    });
    const fetchMock = vi.fn(() => gate);
    vi.stubGlobal("fetch", fetchMock);
    return {
      fetchMock,
      release: () => {
        releaseGate();
      },
    };
  }

  it("a caller arriving after INFLIGHT_TIMEOUT joins the still-pending pipeline instead of spawning a second one", async () => {
    vi.useFakeTimers();
    const fixture = buildMp3Fixture("Slow Title", "Slow Artist", "Slow Album");
    const { fetchMock, release } = makeGatedFetch(fixture);
    const { getTrackMetadata } = await fresh();

    const p1 = getTrackMetadata(
      "inflight-slow",
      "tok",
      fixture.length,
      "slow.mp3",
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past INFLIGHT_TIMEOUT the first pipeline is STILL pending (fetch gated).
    await vi.advanceTimersByTimeAsync(INFLIGHT_TIMEOUT + 1_000);

    // Second caller must JOIN p1. On the old code the cleanup timer deleted
    // the inflight entry here and this call spawned a second parallel
    // pipeline (a second range request for the same fileId).
    const p2 = getTrackMetadata(
      "inflight-slow",
      "tok",
      fixture.length,
      "slow.mp3",
    );

    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1.title).toBe("Slow Title");
    expect(r2.title).toBe("Slow Title");
  });

  it("settling before INFLIGHT_TIMEOUT cleans the entry as before and never warns", async () => {
    vi.useFakeTimers();
    const fixture = buildMp3Fixture(
      "Quick Title",
      "Quick Artist",
      "Quick Album",
    );
    const { fetchMock, release } = makeGatedFetch(fixture);
    const { getTrackMetadata } = await fresh();

    const p1 = getTrackMetadata(
      "inflight-quick",
      "tok",
      fixture.length,
      "quick.mp3",
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release();
    const r1 = await p1;
    expect(r1.v).toBe(8);

    // Settle already removed the entry: a caller after INFLIGHT_TIMEOUT is
    // served from the memory cache, not by re-joining or re-fetching.
    await vi.advanceTimersByTimeAsync(INFLIGHT_TIMEOUT + 1_000);
    const r2 = await getTrackMetadata(
      "inflight-quick",
      "tok",
      fixture.length,
      "quick.mp3",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r2.v).toBe(8);
    expect(r2.title).toBe("Quick Title");

    const inflightWarns = vi
      .mocked(captureError)
      .mock.calls.filter(([args]) =>
        args.message.includes("inflight-still-pending"),
      );
    expect(inflightWarns).toHaveLength(0);
  });

  it("pending past INFLIGHT_TIMEOUT logs exactly ONE watchdog warn and the entry stays joinable", async () => {
    vi.useFakeTimers();
    const fixture = buildMp3Fixture("Warn Title", "Warn Artist", "Warn Album");
    const { fetchMock, release } = makeGatedFetch(fixture);
    const { getTrackMetadata } = await fresh();

    const p1 = getTrackMetadata(
      "inflight-warn",
      "tok",
      fixture.length,
      "warn.mp3",
    );
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(INFLIGHT_TIMEOUT + 1_000);

    const warnCalls = vi
      .mocked(captureError)
      .mock.calls.filter(
        ([args]) =>
          args.level === "warn" &&
          args.message.includes("inflight-still-pending"),
      );
    expect(warnCalls).toHaveLength(1);

    // Entry kept alive: a late caller still joins the same pipeline.
    const late = getTrackMetadata(
      "inflight-warn",
      "tok",
      fixture.length,
      "warn.mp3",
    );
    release();
    await Promise.all([p1, late]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("getTrackMetadata inflight abort isolation (B09-1)", () => {
  const fresh = () => import("./metadata");

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  // Range fetch that serves the whole fixture once released and rejects with
  // an AbortError the moment the signal it was handed aborts — the exact
  // contract of a real fetch. The single head request covers the whole small
  // MP3 fixture, so one gated request is enough for the parse.
  function makeAbortAwareFetch(fixture: Uint8Array) {
    let releaseGate!: () => void;
    const gate = new Promise<{
      status: number;
      ok: boolean;
      arrayBuffer: () => Promise<ArrayBuffer>;
    }>((resolveGate) => {
      releaseGate = () => {
        resolveGate({
          status: 206,
          ok: true,
          arrayBuffer: () => Promise.resolve(fixture.slice().buffer),
        });
      };
    });
    let aborted = 0;
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      return new Promise((resolve, reject) => {
        const abort = () => {
          aborted += 1;
          reject(new DOMException("This operation was aborted", "AbortError"));
        };
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener("abort", abort, { once: true });
        gate.then(resolve, reject);
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return {
      fetchMock,
      release: () => {
        releaseGate();
      },
      abortedCount: () => aborted,
    };
  }

  it("creator abort leaves the shared pipeline running: the joiner still receives the REAL entry", async () => {
    const fixture = buildMp3Fixture("Join Title", "Join Artist", "Join Album");
    const { fetchMock, release } = makeAbortAwareFetch(fixture);
    const { getTrackMetadata } = await fresh();

    const controller = new AbortController();
    const creator = getTrackMetadata(
      "dedup-abort-join",
      "tok",
      fixture.length,
      "join.mp3",
      controller.signal,
    );
    // Swallow-side handler attached NOW so the abort rejection is never
    // unhandled while the awaits below run; `creator` itself still rejects.
    void creator.catch(() => undefined);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A second consumer (TrackInfo/NowPlaying/SongCard) mounts while the first
    // pipeline is still in flight, then the first consumer unmounts (abort).
    const joiner = getTrackMetadata(
      "dedup-abort-join",
      "tok",
      fixture.length,
      "join.mp3",
    );
    controller.abort();
    // The creator's refcount drop lands in a microtask — let it land before
    // releasing the gate so the joiner's ref is the only one left.
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();

    const joined = await joiner;
    expect(joined.v).toBe(REAL_METADATA_VERSION);
    expect(joined.title).toBe("Join Title");
    expect(joined.artist).toBe("Join Artist");
    await expect(creator).rejects.toMatchObject({ name: "AbortError" });
  });

  it("last-caller abort aborts the shared work and caches no placeholder", async () => {
    const fixture = buildMp3Fixture("Last Title", "Last Artist", "Last Album");
    const { fetchMock, abortedCount } = makeAbortAwareFetch(fixture);
    const { getTrackMetadata, metadataCache: memCache } = await fresh();

    const controller = new AbortController();
    const p = getTrackMetadata(
      "dedup-last-abort",
      "tok",
      fixture.length,
      "last.mp3",
      controller.signal,
    );
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    controller.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // No caller is left: the shared work must have been aborted...
    expect(abortedCount()).toBeGreaterThan(0);
    // ...and the abort placeholder must not have been cached anywhere.
    expect(memCache.has("dedup-last-abort")).toBe(false);
    expect(memoryStore.has(metadataRowKey("dedup-last-abort"))).toBe(false);
  });

  it("does not write the cache when the consumer aborts before the pipeline finishes (B09-5)", async () => {
    const fixture = buildMp3WithPicture(
      "Late Song",
      "Late Artist",
      "Late Album",
      makeJpeg(),
    );
    makeFetchMock(fixture);
    // Gate the cover stage: all network work is done and the pipeline is
    // suspended BEFORE cacheTrackMetadata — the exact window where a logout
    // wipe bumps the generation and a late write would resurrect a row.
    let releaseCovers!: () => void;
    const coversGate = new Promise<void>((resolve) => {
      releaseCovers = resolve;
    });
    vi.mocked(compressCoverVariants).mockImplementation(
      async (_data, _fmt, variants) => {
        await coversGate;
        return variants.map((v) => ({
          ok: true as const,
          result: {
            data:
              v.maxSize >= FULL_MAX_SIZE
                ? new Uint8Array([9, 8, 7])
                : new Uint8Array([1, 2, 3]),
            format: "image/jpeg",
            keptOriginal: false,
          },
        }));
      },
    );

    const { getTrackMetadata, metadataCache: memCache } = await fresh();
    const controller = new AbortController();
    const p = getTrackMetadata(
      "pic-late-abort",
      "tok",
      2048,
      "pic.mp3",
      controller.signal,
    );
    // Swallow-side handler attached NOW so the abort rejection is never
    // unhandled while the awaits below run; `p` itself still rejects.
    void p.catch(() => undefined);
    await vi.waitFor(() => {
      expect(vi.mocked(compressCoverVariants)).toHaveBeenCalledTimes(1);
    });

    controller.abort();
    // Let the abort land (refcount drop + shared-work abort) before the cover
    // gate opens; the aborting caller is dropped either way.
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseCovers();
    await p.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(memCache.has("pic-late-abort")).toBe(false);
    expect(memoryStore.has(metadataRowKey("pic-late-abort"))).toBe(false);
  });
});
