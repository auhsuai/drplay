import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache } from "./metadata";
import { captureError } from "./errorLog";
import { compressCoverVariants, CoverEncodeError, FULL_MAX_SIZE } from "./coverCompress";
import { memoryStore, buildMp3Fixture, makeJpeg, buildMp3WithPicture, makeFetchMock } from "./metadata.testUtils";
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
describe("cover POST to the Rust disk cache (S4)", () => {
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
    postCoverToCacheMock.mockReset();
    vi.mocked(compressCoverVariants).mockReset();
    mockCompress(new Uint8Array([1, 2, 3]), new Uint8Array([9, 8, 7]));
  });
  it("POSTs thumb+full with the exact compressed bytes, then never again on cache-first hits", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );
    await getTrackMetadata("pic-post-1", "tok", 2048, "pic.mp3");
    expect(postCoverToCacheMock).toHaveBeenCalledTimes(2);
    expect(postCoverToCacheMock).toHaveBeenCalledWith(
      "pic-post-1",
      true,
      new Uint8Array([1, 2, 3]),
    );
    expect(postCoverToCacheMock).toHaveBeenCalledWith(
      "pic-post-1",
      false,
      new Uint8Array([9, 8, 7]),
    );
    postCoverToCacheMock.mockClear();
    await getTrackMetadata("pic-post-1", "tok", 2048, "pic.mp3");
    expect(postCoverToCacheMock).not.toHaveBeenCalled();
  });
  it("POSTs only the thumb when full compression fails (per-variant independence)", async () => {
    // Encode failures are isolated per variant: the full outcome carries the
    // error while the thumb still succeeds (one compressCoverVariants call
    // yields both outcomes from the shared decode).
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
        ok: false as const,
        error: new CoverEncodeError("full encode failed"),
      },
    ]);
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );
    const r = await getTrackMetadata("pic-post-2", "tok", 2048, "pic.mp3");
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(r.pictureDataFull).toBeNull();
    expect(postCoverToCacheMock).toHaveBeenCalledTimes(1);
    expect(postCoverToCacheMock).toHaveBeenCalledWith(
      "pic-post-2",
      true,
      new Uint8Array([1, 2, 3]),
    );
  });
  it("does not POST any variant when the cover is not JPEG (PNG bytes kept original)", async () => {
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
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("PNG Song", "PNG Artist", "PNG Album", makeJpeg()),
    );
    const r = await getTrackMetadata("pic-post-png", "tok", 2048, "pic.mp3");
    expect(r.pictureFormat).toBe("image/png");
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    // Rust disk cache contract is JPEG-only — original PNG/WEBP bytes never POST.
    expect(postCoverToCacheMock).not.toHaveBeenCalled();
  });
  it("POSTs only the JPEG thumb when the full variant is a PNG original (mixed formats)", async () => {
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
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture(
        "Mixed Song",
        "Mixed Artist",
        "Mixed Album",
        makeJpeg(),
      ),
    );
    await getTrackMetadata("pic-post-mixed", "tok", 2048, "pic.mp3");
    expect(postCoverToCacheMock).toHaveBeenCalledTimes(1);
    expect(postCoverToCacheMock).toHaveBeenCalledWith(
      "pic-post-mixed",
      true,
      new Uint8Array([1, 2, 3]),
    );
  });
  it("does not POST when there is no picture at all", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(buildMp3Fixture("No Pic", "No Pic Artist", "No Pic Album"));
    await getTrackMetadata("pic-post-3", "tok", 2048, "pic.mp3");
    expect(postCoverToCacheMock).not.toHaveBeenCalled();
  });
  it("a rejecting POST never blocks the entry (fire-and-forget, non-fatal)", async () => {
    const rejecting = Promise.reject(new Error("post boom"));
    rejecting.catch(() => {});
    postCoverToCacheMock.mockReturnValue(rejecting);
    const { getTrackMetadata } = await fresh();
    makeFetchMock(
      buildMp3WithPicture("Pic Song", "Pic Artist", "Pic Album", makeJpeg()),
    );
    const r = await getTrackMetadata("pic-post-4", "tok", 2048, "pic.mp3");
    expect(r.v).toBe(8);
    expect(r.pictureData).toEqual(new Uint8Array([1, 2, 3]));
    expect(r.pictureDataFull).toEqual(new Uint8Array([9, 8, 7]));
    expect(postCoverToCacheMock).toHaveBeenCalledTimes(2);
  });
});