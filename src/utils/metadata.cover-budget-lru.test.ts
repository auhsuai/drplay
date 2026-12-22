import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import {
  clearAllMetadataCache,
  V_PLACEHOLDER,
  TAG_BUDGET_MAX,
} from "./metadata";
import { HEAD_TAG_FETCH_BYTES } from "./metadata/constants";
import { BUDGET_CAP } from "./driveRangeTokenizer";
import { captureError } from "./errorLog";
import { compressCoverVariants, FULL_MAX_SIZE } from "./coverCompress";
import {
  memoryStore,
  makeJpeg,
  makeRealEntry,
  putCacheRow,
  buildMp3WithPicture,
  buildHugeTagMp3,
  buildSparseMp3,
  buildFlacWithPicture,
  buildFlacWithoutComment,
  makeFetchMock,
  totalFetchedBytes,
} from "./metadata.testUtils";
import { metadataRowKey } from "./metadata/cacheKeys";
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
  it("gives the skipCovers retry tokenizer the raised 32MB budget", async () => {
    const { getTrackMetadata } = await fresh();
    // Same trigger as the salvage test: two 12MB picture blocks whose
    // combined reads blow the 20MB default budget mid-way through the second
    // block, forcing the skipCovers retry on a fresh tokenizer.
    const fixture = buildFlacWithPicture("Retry Budget FLAC", "Retry Artist", [
      makeJpeg(12 * 1024 * 1024),
      makeJpeg(12 * 1024 * 1024),
    ]);
    const { calls } = makeFetchMock(fixture);

    const r = await getTrackMetadata(
      "pic-g2",
      "tok",
      fixture.length,
      "pic.flac",
    );
    expect(r.v).toBe(8);
    // The retry must NOT run on the 20MB default: with ID3v2-carrying files
    // skipCovers still reads the whole tag up-front, so a 20-32MB tag would
    // blow the retry a second time and fall to the placeholder. The retry
    // gets the raised TAG_BUDGET_MAX instead.
    expect(tokenizerConstructions).toHaveLength(2);
    expect(tokenizerConstructions[0]?.budgetBytes).toBeUndefined();
    expect(tokenizerConstructions[1]?.budgetBytes).toBe(TAG_BUDGET_MAX);
    // C13: the salvage tokenizer INHERITS the bytes the first tokenizer already
    // spent, so it cannot start over with a fresh 32MB and let ONE op push
    // 20 + 32 = 52MB through the network (that is what thrashed the 8MB chunk
    // LRU). The whole op stays under TAG_BUDGET_MAX.
    expect(tokenizerConstructions[0]?.budgetUsedBytes).toBeUndefined();
    expect(tokenizerConstructions[1]?.budgetUsedBytes).toBeGreaterThan(0);
    expect(tokenizerConstructions[1]?.budgetUsedBytes).toBeLessThanOrEqual(
      BUDGET_CAP,
    );
    expect(totalFetchedBytes(calls)).toBeLessThanOrEqual(TAG_BUDGET_MAX);
    // C14: the m4a tail scan is skipped once the cover read degraded — on a
    // tokenizer whose budget is already exhausted it could only fail and emit
    // a noisy `m4a-tail-scan-failed` warn. (Partial pin: this fixture is a
    // FLAC, so the m4a branch never runs; the tokenizer reassignment itself is
    // proven indirectly by the inherited budgetUsedBytes above.)
    const tailScanLogs = vi
      .mocked(captureError)
      .mock.calls.filter(([args]) => args.message.includes("m4a-tail-scan"));
    expect(tailScanLogs).toHaveLength(0);
  });
  it("C15: a FLAC with no tags whose cover blows the budget reports 'partial', not 'no_metadata'", async () => {
    const { getTrackMetadata } = await fresh();
    // STREAMINFO + two 12MB PICTURE blocks, NO VORBIS_COMMENT: the salvage
    // retry recovers no title/artist at all, so before C15 the outcome fell
    // through to "no_metadata" and the lost cover signal disappeared.
    const fixture = buildFlacWithoutComment([
      makeJpeg(12 * 1024 * 1024),
      makeJpeg(12 * 1024 * 1024),
    ]);
    makeFetchMock(fixture);

    const r = await getTrackMetadata(
      "pic-c15",
      "tok",
      fixture.length,
      "c15.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("c15");
    expect(r.pictureData).toBeNull();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        message: expect.stringContaining(
          "cover-degraded-budget",
        ) as unknown as string,
      }),
    );
    // The cover was lost to the budget: "partial" must win over "no_metadata"
    // so the UI can still show that this entry is not a plain cache miss.
    expect(r.outcome).toBe("partial");
  });
  it("evicts the oldest full picture when the entry cap (64) is exceeded", async () => {
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    makeFetchMock(
      buildMp3WithPicture(
        "Evict Song",
        "Evict Artist",
        "Evict Album",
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
                  ? new Uint8Array(1024)
                  : new Uint8Array([1, 2, 3]),
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );

    for (let i = 0; i < 65; i++) {
      await getTrackMetadata(`ev-e${String(i)}`, "tok", 2048, "ev.mp3");
    }

    expect(getFullPictureData("ev-e0")).toBeNull();
    expect(getFullPictureData("ev-e64")).not.toBeNull();
    let resident = 0;
    for (let i = 0; i < 65; i++) {
      if (getFullPictureData(`ev-e${String(i)}`) !== null) resident++;
    }
    expect(resident).toBe(64);
  });
  it("evicts the oldest full picture when the byte cap (16MB) is exceeded", async () => {
    const mod = await fresh();
    const { getTrackMetadata, getFullPictureData } = mod;
    makeFetchMock(
      buildMp3WithPicture(
        "Evict Song",
        "Evict Artist",
        "Evict Album",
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
                  ? new Uint8Array(300 * 1024)
                  : new Uint8Array([1, 2, 3]),
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );

    for (let i = 0; i < 55; i++) {
      await getTrackMetadata(`ev-b${String(i)}`, "tok", 2048, "ev.mp3");
    }

    expect(getFullPictureData("ev-b0")).toBeNull();
    expect(getFullPictureData("ev-b1")).not.toBeNull();
    expect(getFullPictureData("ev-b54")).not.toBeNull();
  });
  it("re-setting a full picture refreshes its write-recency (write-LRU eviction order)", async () => {
    const cacheMod = await import("./metadata/cache");
    const { setFullPictureCache, getFullPictureData } = cacheMod;
    // Entry-count cap (64) drives eviction with tiny payloads.
    setFullPictureCache("lru-a", new Uint8Array(8));
    setFullPictureCache("lru-b", new Uint8Array(8));
    // Re-set = write-touch: A is now newer than B.
    setFullPictureCache("lru-a", new Uint8Array(8));
    for (let i = 0; i < 63; i++) {
      setFullPictureCache(`lru-fill-${String(i)}`, new Uint8Array(8));
    }
    // 65 distinct keys: the least-recently-WRITTEN (B) is evicted, A survives.
    expect(getFullPictureData("lru-b")).toBeNull();
    expect(getFullPictureData("lru-a")).not.toBeNull();
  });
  it("FLAC without a picture block yields a v:8 entry with null picture fields", async () => {
    const { getTrackMetadata } = await fresh();
    const fixture = buildFlacWithPicture("Plain FLAC", "Plain Artist", []);
    makeFetchMock(fixture);

    const r = await getTrackMetadata(
      "pic-i",
      "tok",
      fixture.length,
      "pic.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Plain FLAC");
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(compressCoverVariants).not.toHaveBeenCalled();
  });
  it("MP3 with a 25MB ID3v2 tag parses with a raised tokenizer budget (v:8 + cover)", async () => {
    const tagBody = 25 * 1024 * 1024;
    const fixture = buildHugeTagMp3(tagBody, {
      title: "Big Tag Song",
      artist: "Big Tag Artist",
      album: "Big Tag Album",
      image: makeJpeg(),
    });
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "big-tag-id",
      "tok",
      fixture.length,
      "big-tag.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag Song");
    expect(r.artist).toBe("Big Tag Artist");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    // Default tokenizer + one raised-budget tokenizer (tag + header + 1MB
    // slack + the head bytes the raised tokenizer INHERITS, C13).
    expect(tokenizerConstructions).toHaveLength(2);
    // C13: the raised tokenizer starts with the head spend already counted, so
    // its own budget only has to cover the local spend plus that prefix — the
    // whole op still lands under TAG_BUDGET_MAX. The +HEAD_TAG_FETCH_BYTES is
    // the head region the fresh tokenizer re-fetches in prefetchHead (already
    // paid once by the head tokenizer, charged twice on purpose so the
    // inherited prefix and the local budget cannot be double-spent).
    expect(tokenizerConstructions[1]?.budgetUsedBytes).toBe(
      HEAD_TAG_FETCH_BYTES,
    );
    expect(tokenizerConstructions[1]?.budgetBytes).toBe(
      tagBody + 10 + 1024 * 1024 + HEAD_TAG_FETCH_BYTES,
    );
    expect(tokenizerConstructions[1]?.budgetBytes).toBeLessThanOrEqual(
      TAG_BUDGET_MAX,
    );
  });
  it("MP3 with a small ID3v2 tag uses a single tokenizer with the default budget", async () => {
    const fixture = buildMp3WithPicture(
      "Small Tag",
      "Small Artist",
      "Small Album",
      makeJpeg(),
    );
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "small-tag-id",
      "tok",
      fixture.length,
      "small.mp3",
    );
    expect(r.v).toBe(8);
    expect(tokenizerConstructions).toHaveLength(1);
    expect(tokenizerConstructions[0]?.budgetBytes).toBeUndefined();
  });
  it("MP3 without an ID3v2 header keeps the default budget (no ID3v2 logic)", async () => {
    const noTags = new Uint8Array(2048);
    noTags.set([0xff, 0xfb, 0x90, 0x00, ...new Array<number>(413).fill(0)], 0);
    makeFetchMock(noTags);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "untagged-budget-id",
      "tok",
      2048,
      "untagged.mp3",
    );
    expect(r.v).toBe(8);
    expect(tokenizerConstructions).toHaveLength(1);
    expect(tokenizerConstructions[0]?.budgetBytes).toBeUndefined();
  });
  it("syncsafe above TAG_BUDGET_MAX caps the raised budget at 32MB and falls back to the placeholder", async () => {
    // Declared tag body must FIT the file (a shorter file would end the read
    // with EndOfStreamError before the budget is ever hit), while still
    // exceeding the 32MB cap: declared 33MB body in a 33MB+ file.
    const declared = 33 * 1024 * 1024;
    const fixture = buildSparseMp3(declared, declared + 10 + 417);
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "huge-sync-id",
      "tok",
      fixture.length,
      "huge.mp3",
    );
    expect(r.v).toBe(V_PLACEHOLDER);
    // D24: a budget-exceeded parse is deterministic for THIS file, so its
    // outcome is the explicit "parse_error" (still pinned, never retried).
    expect(r.outcome).toBe("parse_error");
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "metadata-fetch-failed",
        ) as unknown as string,
      }),
    );
    expect(tokenizerConstructions[1]?.budgetBytes).toBe(TAG_BUDGET_MAX);
  });
  it("rehydrateFullPictureFromIdb returns the persisted full and re-seeds an evicted LRU entry", async () => {
    const full = new Uint8Array([4, 5, 6, 7]);
    putCacheRow(
      metadataRowKey("rehydrate-lru"),
      makeRealEntry({
        pictureData: new Uint8Array([1, 2, 3]),
        pictureDataFull: full,
      }),
    );
    const cacheMod = await import("./metadata/cache");
    cacheMod.setFullPictureCache("rehydrate-lru", full);
    for (let i = 0; i < 64; i++) {
      cacheMod.setFullPictureCache(
        `rehydrate-fill-${String(i)}`,
        new Uint8Array(8),
      );
    }
    expect(cacheMod.getFullPictureData("rehydrate-lru")).toBeNull();

    const restored =
      await cacheMod.rehydrateFullPictureFromIdb("rehydrate-lru");
    expect(restored).toEqual(full);
    expect(cacheMod.getFullPictureData("rehydrate-lru")).toEqual(full);
  });
  it("rehydrateFullPictureFromIdb returns null when the row or full picture is absent", async () => {
    const cacheMod = await import("./metadata/cache");
    expect(
      await cacheMod.rehydrateFullPictureFromIdb("no-such-row"),
    ).toBeNull();
    putCacheRow(
      metadataRowKey("rehydrate-thumb-only"),
      makeRealEntry({ pictureData: new Uint8Array([1, 2, 3]) }),
    );
    expect(
      await cacheMod.rehydrateFullPictureFromIdb("rehydrate-thumb-only"),
    ).toBeNull();
  });
  it("rehydrateFullPictureFromIdb rejects a row for a different file identity", async () => {
    const full = new Uint8Array([4, 5, 6, 7]);
    putCacheRow(
      metadataRowKey("rehydrate-identity"),
      makeRealEntry({ pictureDataFull: full, size: 2048 }),
    );
    const cacheMod = await import("./metadata/cache");
    expect(
      await cacheMod.rehydrateFullPictureFromIdb("rehydrate-identity", {
        size: 4096,
      }),
    ).toBeNull();
    expect(cacheMod.getFullPictureData("rehydrate-identity")).toBeNull();
  });
  it("rehydrateFullPictureFromIdb logs a warn and returns null when the IDB read fails", async () => {
    const { db } = await import("../db/db");
    const cacheMod = await import("./metadata/cache");
    const spy = vi
      .spyOn(db.metadataCache, "get")
      .mockRejectedValueOnce(new Error("idb boom"));
    try {
      const result =
        await cacheMod.rehydrateFullPictureFromIdb("rehydrate-error");
      expect(result).toBeNull();
      expect(vi.mocked(captureError)).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          source: "metadata",
          message: expect.stringContaining(
            "idb-rehydrate-full-failed (fileId=rehydrate-error)",
          ) as unknown as string,
        }),
      );
    } finally {
      spy.mockRestore();
    }
  });
});
