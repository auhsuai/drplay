import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache } from "./metadata";
import { HEAD_TAG_FETCH_BYTES } from "./metadata/constants";
import { captureError } from "./errorLog";
import { compressCoverVariants, FULL_MAX_SIZE } from "./coverCompress";
import { memoryStore, makeJpeg, buildMp3WithPicture, buildHugeTagMp3, buildSparseMp3, buildFlacWithPicture, buildM4aNonFaststart, makeFetchMock } from "./metadata.testUtils";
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
describe("getTrackMetadata prefetchRange (one request per region, was many chunk requests)", () => {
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
  it("MP3 with a 600KB ID3v2 tag: the whole file arrives in ONE blind head request (was head + byte-0 refetch)", async () => {
    const fixture = buildHugeTagMp3(600 * 1024, {
      title: "Big Tag",
      artist: "Big Artist",
      album: "Big Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "prefetch-tag-600k",
      "tok",
      fixture.length,
      "big.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag");
    // SLICE 2 CONTRACT CHANGE: the file (~615KB) fits the 1.5MB blind head,
    // so ONE request covers head + the whole tag — the old byte-0 tag-region
    // refetch (calls[1] = bytes=0-{len-1}) is gone by design. Before the
    // blind fetch existed the tag body alone cost 8 chunk reads.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.range).toBe(`bytes=0-${String(fixture.length - 1)}`);
  });
  it("MP3 with a 4MB ID3v2 tag (fits the chunk-cache LRU): 2 requests total (was ~64)", async () => {
    const fixture = buildHugeTagMp3(4 * 1024 * 1024, {
      title: "Big Tag Song",
      artist: "Big Tag Artist",
      album: "Big Tag Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "prefetch-tag-4m",
      "tok",
      fixture.length,
      "big-tag.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag Song");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    // head prefetch on the default tokenizer (1) + tag-region prefetch (1) —
    // the whole 4MB tag parse is served from the seeded cache.
    expect(calls.length).toBeLessThanOrEqual(3);
  });
  it("MP3 with a 25MB ID3v2 tag (region exceeds the chunk-cache LRU): prefetch skipped, raised-budget parse still yields v:8", async () => {
    const fixture = buildHugeTagMp3(25 * 1024 * 1024, {
      title: "Big Tag Song",
      artist: "Big Tag Artist",
      album: "Big Tag Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "prefetch-tag-25m-skip",
      "tok",
      fixture.length,
      "big-tag.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag Song");
    expect(tokenizerConstructions).toHaveLength(2);
    // The raised-budget tokenizer starts on an EMPTY chunk cache — the head
    // is restored by ONE prefetchHead request (calls[1]) instead of the ~24
    // 64KB chunked re-reads it would otherwise trigger (calls[1] would be
    // bytes=0-65535 before that reseed existed).
    expect(calls[1]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    // A 25MB region cannot survive the 128-chunk LRU — seeding it would
    // double-spend the raised budget (evicted chunks re-fetched), so the
    // remainder prefetch is skipped and the parse reads it chunked within
    // the raised budget (the head itself comes from the reseed above).
    expect(calls.length).toBeGreaterThan(100);
  });
  it("m4a non-faststart with a 1MB tail: tail scan prefetch (3 requests total, was 17)", async () => {
    const fixture = buildM4aNonFaststart(3 * 1024 * 1024);
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "m4a-prefetch-tail",
      "tok",
      fixture.length,
      "slow.m4a",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("slow");
    // D19: no files row write — the flag is carried by the cached entry only.
    expect(filesUpdate).not.toHaveBeenCalled();
    // PHASE B2 CONTRACT: head (1) + ONE pre-parse tail prewarm (1), which is
    // then REUSED by music-metadata's scanAppendingHeaders EOF probe AND by
    // the authoritative moov scan. Previously: head + probe + tail prefetch
    // = 3 requests (and 17 before the tail prefetch existed).
    expect(calls.length).toBe(2);
  });
  it("a failed tag-remainder prefetch falls back to the chunked parse and still yields v:8", async () => {
    // SLICE 2 CONTRACT CHANGE: the tag prefetch now covers ONLY the part past
    // the blind head, so the fixture needs a 2MB tag for the prefetch
    // ([1.5MB, EOF)) to fire at all (the old 600KB fixture fit the blind
    // head entirely and no longer triggers it).
    const fixture = buildHugeTagMp3(2 * 1024 * 1024, {
      title: "Big Tag",
      artist: "Big Artist",
      album: "Big Album",
      image: makeJpeg(),
    });
    const { mock } = makeFetchMock(fixture);
    const serveSlice = mock.getMockImplementation();
    if (!serveSlice)
      throw new Error("makeFetchMock must install an implementation");
    // blind head succeeds; the tag-remainder prefetch request fails;
    // everything after is served normally so the chunked fallback can
    // complete the parse.
    mock
      .mockImplementationOnce((...args) => serveSlice(...args))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementation((...args) => serveSlice(...args));
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "prefetch-fail",
      "tok",
      fixture.length,
      "big.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Big Tag");
    // 1 blind head + 1 failed remainder prefetch + 9 chunked reads of the
    // tag tail past the blind head (chunks 24-32 of the 2MB tag body).
    expect(mock).toHaveBeenCalledTimes(11);
  });
  it("LARGE file (150MB) with a tag larger than the clamped head: NO tag prefetch, head-only fetch", async () => {
    const fixture = buildSparseMp3(200 * 1024, 131_072);
    const { calls } = makeFetchMock(fixture, {
      virtualSize: 150 * 1024 * 1024,
    });
    const { getTrackMetadata } = await fresh();
    await getTrackMetadata(
      "large-huge-tag",
      "tok",
      150 * 1024 * 1024,
      "huge.mp3",
    );
    // the head prefetch is the ONLY request: the tag region must NOT be
    // re-fetched for a large file whose tag cannot fit the clamped head.
    expect(calls).toHaveLength(1);
    // SLICE 2 GUARD: the blind fetch still clamps to the 128KB head for
    // large files (min(HEAD_TAG_FETCH_BYTES, parseSize) == HEAD_BYTES) —
    // byte pattern identical to the pre-slice behavior.
    expect(calls[0]?.range).toBe("bytes=0-131071");
  });
});
describe("getTrackMetadata FLAC picture prefetch (one request past the head, was ~8 chunk requests)", () => {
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
  it("FLAC with a ~2MB picture spilling past the head: head + 1 prefetch (was ~10 requests)", async () => {
    const fixture = buildFlacWithPicture("FLAC Cover", "FLAC Artist", [
      makeJpeg(2 * 1024 * 1024),
    ]);
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "flac-prefetch-2m",
      "tok",
      fixture.length,
      "cover.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("FLAC Cover");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    // head (1) + ONE picture-remainder prefetch (1); the EOF probe chunk is
    // already seeded by the prefetch so no third request is needed.
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    expect(calls[1]?.range).toBe(
      `bytes=${String(HEAD_TAG_FETCH_BYTES)}-${String(fixture.length - 1)}`,
    );
  });
  it("FLAC without a picture block: no extra prefetch request (pattern unchanged)", async () => {
    const fixture = buildFlacWithPicture("Plain FLAC", "Plain Artist", []);
    const { mock } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "flac-prefetch-plain",
      "tok",
      fixture.length,
      "plain.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Plain FLAC");
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it("a failed FLAC picture prefetch falls back to chunked reads and still yields v:8", async () => {
    const fixture = buildFlacWithPicture("FLAC Fallback", "FLAC Artist", [
      makeJpeg(2 * 1024 * 1024),
    ]);
    const { mock } = makeFetchMock(fixture);
    const serveSlice = mock.getMockImplementation();
    if (!serveSlice)
      throw new Error("makeFetchMock must install an implementation");
    // blind head succeeds; the picture-remainder prefetch fails (network
    // errors are NOT retried by the chunk fetcher); the chunked fallback
    // serves the rest.
    mock
      .mockImplementationOnce((...args) => serveSlice(...args))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementation((...args) => serveSlice(...args));
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "flac-prefetch-fail",
      "tok",
      fixture.length,
      "fallback.flac",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("FLAC Fallback");
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "picture-prefetch-failed",
        ) as unknown as string,
      }),
    );
    // head + failed prefetch + EOF probe + 8 chunked picture reads.
    expect(mock.mock.calls.length).toBeGreaterThan(3);
  });
  it("MP3 with a 2MB tag: head + slot-aligned tag-remainder prefetch (2 requests)", async () => {
    const fixture = buildHugeTagMp3(2 * 1024 * 1024, {
      title: "MP3 Guard",
      artist: "MP3 Artist",
      album: "MP3 Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "mp3-prefetch-guard",
      "tok",
      fixture.length,
      "guard.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("MP3 Guard");
    // C12 (+ S5 align-up): the remainder now stops at the tag's chunk boundary
    // instead of tagEnd + COVER_SLACK_BYTES. Here alignUp(tagEnd) falls PAST
    // EOF, so the range is clamped to parseSize = EOF: the last chunk ends at
    // EOF and is cacheable, which makes the EOF probe AND the single MPEG frame
    // at tagEnd cache hits — 2 requests, same as before C12.
    expect(calls).toHaveLength(2);
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    expect(calls[1]?.range).toBe(
      `bytes=${String(HEAD_TAG_FETCH_BYTES)}-${String(fixture.length - 1)}`,
    );
  });
});
describe("getTrackMetadata blind head fetch (1.5MB head, no byte-0 tag refetch)", () => {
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
  it("tag > 1.5MB: request 2 fetches ONLY the remainder (bytes=1572864-...), never a byte-0 refetch", async () => {
    // 4MB tag body: the blind 1.5MB head covers the first chunk of the tag;
    // the tag-region prefetch must start AT the blind boundary (64KB-aligned)
    // and stop at the tag's chunk boundary (C12 — it used to run to
    // tagEnd + 1MB). alignUp(tagEnd) lands past EOF here, so the range is
    // clamped to the file end: the last chunk ends at EOF, stays cacheable and
    // keeps the EOF probe + the trailing MPEG frame as cache hits → 2 requests.
    const fixture = buildHugeTagMp3(4 * 1024 * 1024, {
      title: "Blind Split",
      artist: "Blind Artist",
      album: "Blind Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "blind-split",
      "tok",
      fixture.length,
      "blind-split.mp3",
    );
    expect(r.v).toBe(8);
    expect(r.title).toBe("Blind Split");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls).toHaveLength(2);
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_TAG_FETCH_BYTES - 1)}`);
    expect(calls[1]?.range).toBe(
      `bytes=${String(HEAD_TAG_FETCH_BYTES)}-${String(fixture.length - 1)}`,
    );
  });
  it("passes skipPostHeaders: true to every parseFromTokenizer call (drops the EOF-probe request)", async () => {
    const fixture = buildMp3WithPicture(
      "Post Headers",
      "Post Artist",
      "Post Album",
      makeJpeg(),
    );
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "post-headers",
      "tok",
      fixture.length,
      "post.mp3",
    );
    expect(r.v).toBe(8);
    const mm = await import("music-metadata");
    const optionSets = vi
      .mocked(mm.parseFromTokenizer)
      .mock.calls.map((call) => call[1]);
    expect(optionSets.length).toBeGreaterThan(0);
    for (const opt of optionSets) {
      expect(opt?.skipPostHeaders).toBe(true);
    }
  });
});