import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { CachedMetadata } from "./metadata";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache, FULL_PERSIST_MAX_BYTES } from "./metadata";
import { metadataRowKey } from "./metadata/cacheKeys";
import { captureError } from "./errorLog";
import {
  compressCoverVariants,
  InvalidImageError,
  FULL_MAX_SIZE,
} from "./coverCompress";
import {
  memoryStore,
  makeRealEntry,
  putCacheRow,
  buildMp3Fixture,
  makeJpeg,
  buildMp3WithPicture,
  buildFlacWithPicture,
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
describe("cover extraction + full picture LRU", () => {
  const fresh = () => import("./metadata");
  function mockCompress(thumbBytes: Uint8Array, fullBytes: Uint8Array) {
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data: v.maxSize >= FULL_MAX_SIZE ? fullBytes : thumbBytes,
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );
  }
  beforeEach(() => {
    vi.mocked(compressCoverVariants).mockReset();
    mockCompress(new Uint8Array([1, 2, 3]), new Uint8Array([9, 8, 7]));
  });
  it("stores the compressed thumb + format and persists a small JPEG full variant to IDB", async () => {
    const mod = await fresh();
    const { getTrackMetadata, metadataCache: memCache } = mod;
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );

    const r = await getTrackMetadata("pic-a", "tok", 2048, "pic.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Pic Song");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(r.pictureFormat).toBe("image/jpeg");
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));

    const row = memoryStore.get(metadataRowKey("pic-a"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    expect(stored?.data.pictureData?.byteLength ?? 0).toBeGreaterThan(0);
    // JPEG full ≤ FULL_PERSIST_MAX_BYTES → persisted for post-restart sharpness.
    expect(stored?.data.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    // The memory cache never holds full bytes (the LRU is the single owner).
    expect(memCache.get("pic-a")?.pictureDataFull).toBeNull();
  });
  it("serves the full picture from the in-memory LRU after parse", async () => {
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );

    await getTrackMetadata("pic-b", "tok", 2048, "pic.mp3");
    expect(getFullPictureData("pic-b")).toEqual(new Uint8Array([9, 8, 7]));
    expect(getFullPictureData("missing-id")).toBeNull();
  });
  it("cache-first mem hit: pictureData from memory, pictureDataFull merged from LRU, no new fetch", async () => {
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    const { mock, calls } = makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );

    await getTrackMetadata("pic-c", "tok", 2048, "pic.mp3");
    const fetchCountAfterParse = calls.length;

    const second = await getTrackMetadata("pic-c", "tok", 2048, "pic.mp3");
    expect(mock).toHaveBeenCalledTimes(fetchCountAfterParse);
    expect(second.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(second.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(getFullPictureData("pic-c")).toEqual(new Uint8Array([9, 8, 7]));
  });
  it("persists a JPEG full variant larger than 1MiB but within FULL_PERSIST_MAX_BYTES", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture(
        "Jumbo Full",
        "Jumbo Artist",
        "Jumbo Album",
        makeJpeg(),
      ),
    );
    const jumboFull = new Uint8Array(2 * 1024 * 1024);
    jumboFull[0] = 0xff;
    jumboFull[1] = 0xd8;
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? jumboFull
                  : new Uint8Array([1, 2, 3]),
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );

    const r = await getTrackMetadata("pic-jumbo", "tok", 2048, "pic.mp3");
    const row = memoryStore.get(metadataRowKey("pic-jumbo"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    expect(r.pictureDataFull?.byteLength).toBe(2 * 1024 * 1024);
    expect(stored?.data.pictureDataFull?.byteLength).toBe(2 * 1024 * 1024);
  });
  it("keeps a full variant larger than FULL_PERSIST_MAX_BYTES out of IDB (LRU still serves it)", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture(
        "Big Full",
        "Big Full Artist",
        "Big Full Album",
        makeJpeg(),
      ),
    );
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array(FULL_PERSIST_MAX_BYTES + 1)
                  : new Uint8Array([1, 2, 3]),
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );

    const r = await getTrackMetadata("pic-bigfull", "tok", 2048, "pic.mp3");
    const row = memoryStore.get(metadataRowKey("pic-bigfull"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    // Memory still serves the full bytes this session...
    expect(r.pictureDataFull?.byteLength).toBe(FULL_PERSIST_MAX_BYTES + 1);
    // ...but IDB refuses to persist the oversized variant.
    expect(stored?.data.pictureDataFull).toBeNull();
    expect(stored?.data.pictureDataFull?.byteLength).toBeUndefined();
  });
  it("persists a PNG full variant to IDB with its own format", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("PNG Pic", "PNG Artist", "PNG Album", makeJpeg()),
    );
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array([9, 8, 7])
                  : new Uint8Array([1, 2, 3]),
              format: "image/png",
              keptOriginal: true,
            },
          })),
        ),
    );

    const r = await getTrackMetadata("pic-png", "tok", 2048, "pic.mp3");
    const row = memoryStore.get(metadataRowKey("pic-png"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(stored?.data.pictureFormat).toBe("image/png");
    // PNG fulls are no longer format-gated out of IDB.
    expect(stored?.data.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(stored?.data.pictureFullFormat).toBe("image/png");
  });
  it("persists a WebP full variant to IDB", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("WebP Pic", "WebP Artist", "WebP Album", makeJpeg()),
    );
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array([6, 6, 6])
                  : new Uint8Array([1, 2, 3]),
              format: "image/webp",
              keptOriginal: true,
            },
          })),
        ),
    );

    const r = await getTrackMetadata("pic-webp", "tok", 2048, "pic.mp3");
    const row = memoryStore.get(metadataRowKey("pic-webp"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    expect(r.pictureFullFormat).toBe("image/webp");
    expect(stored?.data.pictureDataFull).toEqual(new Uint8Array([6, 6, 6]));
    expect(stored?.data.pictureFullFormat).toBe("image/webp");
  });
  it("persists a mixed-format full variant (JPEG thumb, PNG full) with its own format", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture(
        "Mixed Full",
        "Mixed Full Artist",
        "Mixed Full Album",
        makeJpeg(),
      ),
    );
    vi.mocked(compressCoverVariants).mockResolvedValue([
      {
        ok: true as const,
        result: {
          data: new Uint8Array([1, 2, 3]),
          format: "image/jpeg",
          keptOriginal: false,
        },
      },
      {
        ok: true as const,
        result: {
          data: new Uint8Array([9, 8, 7]),
          format: "image/png",
          keptOriginal: true,
        },
      },
    ]);

    const r = await getTrackMetadata("pic-mixed-full", "tok", 2048, "pic.mp3");
    const row = memoryStore.get(metadataRowKey("pic-mixed-full"));
    const stored = row?.entry as { data: CachedMetadata } | undefined;
    // The full bytes — including a PNG original behind a re-encoded JPEG
    // thumb — persist with their own format recorded for the consumer MIME.
    expect(stored?.data.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(stored?.data.pictureFullFormat).toBe("image/png");
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(r.pictureFullFormat).toBe("image/png");
  });
  it("treats a row written with the previous CACHE_VERSION as a miss and re-parses", async () => {
    putCacheRow(
      metadataRowKey("pic-old-version"),
      makeRealEntry({
        title: "Old Version Title",
        pictureData: new Uint8Array([1, 2, 3]),
        pictureFormat: "image/jpeg",
        size: 2048,
      }),
      2,
    );
    const { getTrackMetadata } = await fresh();
    const { mock } = makeFetchMock(
      buildMp3WithPicture(
        "New Version Title",
        "New Artist",
        "New Album",
        makeJpeg(),
      ),
    );

    const r = await getTrackMetadata("pic-old-version", "tok", 2048, "pic.mp3");
    expect(mock).toHaveBeenCalled();
    expect(r.title).toBe("New Version Title");
  });
  it("IDB hit with a persisted full variant seeds the memory LRU and returns the merged full", async () => {
    const fullBytes = new Uint8Array([7, 6, 5, 4]);
    putCacheRow(
      metadataRowKey("pic-idb-seed"),
      makeRealEntry({
        pictureData: new Uint8Array([1, 2, 3]),
        pictureDataFull: fullBytes,
        pictureFormat: "image/jpeg",
        size: 2048,
      }),
    );
    const mod = await fresh();
    const {
      getTrackMetadata,
      getFullPictureData,
      metadataCache: memCache,
    } = mod;
    const { mock } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));

    const r = await getTrackMetadata("pic-idb-seed", "tok", 2048, "pic.mp3");
    expect(mock).not.toHaveBeenCalled();
    // Full bytes are re-attached via the seeded LRU, so restart is sharp.
    expect(r.pictureDataFull).toEqual(fullBytes);
    expect(getFullPictureData("pic-idb-seed")).toEqual(fullBytes);
    // The mem entry itself stays full-free (LRU is the single owner).
    expect(memCache.get("pic-idb-seed")?.pictureDataFull).toBeNull();
  });
  it("a corrupt IDB full-picture value rejects the whole row (miss, no LRU poisoning)", async () => {
    putCacheRow(
      metadataRowKey("pic-idb-corrupt"),
      makeRealEntry({
        pictureData: new Uint8Array([1, 2, 3]),
        pictureFormat: "image/jpeg",
        size: 2048,
        // Truthy but not bytes — a row written by a broken or foreign build.
        // isCacheEntry rejects it: consuming it would poison the LRU byte
        // budget (NaN) and never fall back to the thumb.
        pictureDataFull: { byteLength: "nope" } as unknown as Uint8Array,
      }),
    );
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    const { mock } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));

    const r = await getTrackMetadata("pic-idb-corrupt", "tok", 2048, "pic.mp3");
    // The malformed row is a MISS: the pipeline refetches from the network,
    // and the garbage reaches neither the entry nor the LRU.
    expect(mock).toHaveBeenCalled();
    expect(r.pictureDataFull).toBeNull();
    expect(getFullPictureData("pic-idb-corrupt")).toBeNull();
  });
  it("an empty IDB full-picture array rejects the whole row (miss, no 0-byte cover)", async () => {
    putCacheRow(
      metadataRowKey("pic-idb-empty"),
      makeRealEntry({
        pictureData: new Uint8Array([1, 2, 3]),
        pictureFormat: "image/jpeg",
        size: 2048,
        pictureDataFull: new Uint8Array(0),
      }),
    );
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    const { mock } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));

    const r = await getTrackMetadata("pic-idb-empty", "tok", 2048, "pic.mp3");
    // A 0-byte full variant would render an empty blob (still non-null, so
    // the UI would NOT fall back to the thumb) — the row is rejected instead.
    expect(mock).toHaveBeenCalled();
    expect(r.pictureDataFull).toBeNull();
    expect(getFullPictureData("pic-idb-empty")).toBeNull();
  });
  it("skips a picture larger than COVER_MAX_BYTES with a warning but keeps the v:8 text entry", async () => {
    const mm = await import("music-metadata");
    const parseSpy = mm.parseFromTokenizer as unknown as {
      mockImplementationOnce: (fn: () => Promise<unknown>) => void;
    };
    parseSpy.mockImplementationOnce(() =>
      Promise.resolve({
        common: {
          title: "Huge Title",
          artist: "Huge Artist",
          album: "Huge Album",
          picture: [
            { data: new Uint8Array(51 * 1024 * 1024), format: "image/jpeg" },
          ],
        },
        format: { duration: 60 },
      }),
    );
    const { getTrackMetadata } = await fresh();
    makeFetchMock(buildMp3Fixture("X", "Y", "Z"));

    const r = await getTrackMetadata("pic-d", "tok", 2048, "pic.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Huge Title");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        message: expect.stringContaining(
          "cover-degraded-too-large",
        ) as unknown as string,
      }),
    );
    expect(compressCoverVariants).not.toHaveBeenCalled();
  });
  it("skips a truncated picture with a warning but keeps the v:8 text entry", async () => {
    const { getTrackMetadata } = await fresh();
    const truncated = makeJpeg();
    truncated[truncated.length - 2] = 0x00;
    makeFetchMock(
      buildMp3WithPicture(
        "Trunc Song",
        "Trunc Artist",
        "Trunc Album",
        truncated,
      ),
    );

    const r = await getTrackMetadata("pic-e", "tok", 2048, "pic.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Trunc Song");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        message: expect.stringContaining(
          "cover-degraded-truncated",
        ) as unknown as string,
      }),
    );
    expect(compressCoverVariants).not.toHaveBeenCalled();
  });
  it("decode failure keeps the v:8 text entry and drops both variants (shared decode)", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("Fail Song", "Fail Artist", "Fail Album", makeJpeg()),
    );
    // One shared decode feeds both variants — a decode rejection now drops
    // the thumb AND the full (previously each variant decoded separately, so
    // the full could survive a thumb decode failure).
    vi.mocked(compressCoverVariants).mockRejectedValueOnce(
      new InvalidImageError("decode boom"),
    );

    const r = await getTrackMetadata("pic-f", "tok", 2048, "pic.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Fail Song");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        kind: "InvalidImageError",
        message: expect.stringContaining(
          "cover-compress-failed",
        ) as unknown as string,
      }),
    );
    // Exactly ONE cover-compress-failed log (was: two per-variant decode logs).
    const coverLogs = vi
      .mocked(captureError)
      .mock.calls.filter(([args]) =>
        args.message.includes("cover-compress-failed"),
      );
    expect(coverLogs).toHaveLength(1);
  });
  it("salvages the v:8 text entry when the cover read blows the range budget", async () => {
    const { getTrackMetadata } = await fresh();
    // Two valid <16MB FLAC picture blocks whose combined reads (24MB) exceed
    // the 20MB tokenizer budget mid-way through the second block.
    const fixture = buildFlacWithPicture("Budget FLAC", "Budget Artist", [
      makeJpeg(12 * 1024 * 1024),
      makeJpeg(12 * 1024 * 1024),
    ]);
    makeFetchMock(fixture);

    const r = await getTrackMetadata(
      "pic-g",
      "tok",
      fixture.length,
      "pic.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Budget FLAC");
    expect(r.artist).toBe("Budget Artist");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        message: expect.stringContaining(
          "cover-degraded-budget",
        ) as unknown as string,
      }),
    );
    expect(compressCoverVariants).not.toHaveBeenCalled();
  });
});
