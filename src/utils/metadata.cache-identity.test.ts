import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache } from "./metadata";
import { metadataRowKey } from "./metadata/cacheKeys";
import { captureError } from "./errorLog";
import {
  memoryStore,
  buildMp3Fixture,
  makeFetchMock,
  putCacheRow,
  makeRealEntry,
} from "./metadata.testUtils";

vi.mock("./coverStore", () => ({
  postCoverToCache: vi.fn(() => Promise.resolve()),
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
    files: { update: vi.fn(() => 1) },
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
    DriveRangeTokenizer: class extends actual.DriveRangeTokenizer {},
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
  vi.mocked(captureError).mockClear();
  refreshAccessTokenOnceMock.mockReset();
  refreshAccessTokenOnceMock.mockImplementation(() => Promise.resolve(null));
  waitForSwTokenPushMock.mockReset();
  waitForSwTokenPushMock.mockImplementation(() => Promise.resolve());
  clearAllMetadataCache();
  const { resetDriveCircuitBreakerForTests } =
    await import("./driveRangeTokenizer");
  resetDriveCircuitBreakerForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const MODIFIED_A = "2025-01-01T00:00:00.000Z";
const MODIFIED_B = "2025-06-01T00:00:00.000Z";

describe("Phase 8 metadata cache identity (ID + size/md5/modified)", () => {
  const fresh = () => import("./metadata");

  it("stores identity on the cached entry and hits on the same identity without network", async () => {
    const mod = await fresh();
    const fixture = buildMp3Fixture("Id Title", "Id Artist", "Id Album");
    const first = makeFetchMock(fixture);
    const identity = {
      size: fixture.length,
      md5Checksum: "ABCDEF",
      modifiedTime: MODIFIED_A,
    };
    const r1 = await mod.getTrackMetadata(
      "id-hit",
      "tok",
      fixture.length,
      "id.mp3",
      undefined,
      false,
      "viewport",
      identity,
    );
    expect(r1.title).toBe("Id Title");
    expect(first.mock).toHaveBeenCalled();
    expect(r1.md5Checksum).toBe("abcdef");
    expect(r1.modifiedTime).toBe(MODIFIED_A);
    expect(r1.size).toBe(fixture.length);
    expect(r1.enrichmentVersion).toBe(1);
    const row = memoryStore.get(metadataRowKey("id-hit"));
    expect(row?.entry).toMatchObject({
      version: 3,
      data: { md5Checksum: "abcdef", modifiedTime: MODIFIED_A },
    });

    // Drop the memory cache so the IDB row (not the mem map) answers.
    mod.clearAllMetadataCache();
    const second = makeFetchMock(fixture);
    const r2 = await mod.getTrackMetadata(
      "id-hit",
      "tok",
      fixture.length,
      "id.mp3",
      undefined,
      false,
      "viewport",
      identity,
    );
    expect(r2.title).toBe("Id Title");
    expect(second.mock).not.toHaveBeenCalled();
  });

  it("invalidates when size changes", async () => {
    const mod = await fresh();
    const fixture = buildMp3Fixture("Old Size", "A", "B");
    makeFetchMock(fixture);
    await mod.getTrackMetadata(
      "id-size",
      "tok",
      2048,
      "s.mp3",
      undefined,
      false,
      "viewport",
      { size: 2048, md5Checksum: "aa", modifiedTime: MODIFIED_A },
    );
    mod.clearAllMetadataCache();
    const nextFixture = buildMp3Fixture("New Size", "A", "B");
    const { mock } = makeFetchMock(nextFixture);
    const r = await mod.getTrackMetadata(
      "id-size",
      "tok",
      4096,
      "s.mp3",
      undefined,
      false,
      "viewport",
      { size: 4096, md5Checksum: "bb", modifiedTime: MODIFIED_B },
    );
    expect(mock).toHaveBeenCalled();
    expect(r.title).toBe("New Size");
    expect(r.size).toBe(4096);
  });

  it("invalidates when md5 changes even with the same size", async () => {
    const mod = await fresh();
    const fixture = buildMp3Fixture("Old Md5", "A", "B");
    makeFetchMock(fixture);
    await mod.getTrackMetadata(
      "id-md5",
      "tok",
      2048,
      "m.mp3",
      undefined,
      false,
      "viewport",
      { size: 2048, md5Checksum: "aaaa", modifiedTime: MODIFIED_A },
    );
    mod.clearAllMetadataCache();
    const nextFixture = buildMp3Fixture("New Md5", "A", "B");
    const { mock } = makeFetchMock(nextFixture);
    const r = await mod.getTrackMetadata(
      "id-md5",
      "tok",
      2048,
      "m.mp3",
      undefined,
      false,
      "viewport",
      { size: 2048, md5Checksum: "bbbb", modifiedTime: MODIFIED_A },
    );
    expect(mock).toHaveBeenCalled();
    expect(r.title).toBe("New Md5");
  });

  it("falls back to size/modifiedTime when md5 is absent and still catches modified changes", async () => {
    const mod = await fresh();
    const fixture = buildMp3Fixture("Fallback", "A", "B");
    makeFetchMock(fixture);
    await mod.getTrackMetadata(
      "id-md5-missing",
      "tok",
      2048,
      "f.mp3",
      undefined,
      false,
      "viewport",
      { size: 2048, md5Checksum: "aaaa", modifiedTime: MODIFIED_A },
    );
    mod.clearAllMetadataCache();
    // Caller has no md5 but the same size/modifiedTime: tolerated hit.
    const noMd5Fixtures = makeFetchMock(fixture);
    const same = await mod.getTrackMetadata(
      "id-md5-missing",
      "tok",
      2048,
      "f.mp3",
      undefined,
      false,
      "viewport",
      { size: 2048, modifiedTime: MODIFIED_A },
    );
    expect(same.title).toBe("Fallback");
    expect(noMd5Fixtures.mock).not.toHaveBeenCalled();

    // modifiedTime changed and no md5 to prove sameness -> refetch.
    mod.clearAllMetadataCache();
    const nextFixture = buildMp3Fixture("Modified Newer", "A", "B");
    const { mock } = makeFetchMock(nextFixture);
    const changed = await mod.getTrackMetadata(
      "id-md5-missing",
      "tok",
      2048,
      "f.mp3",
      undefined,
      false,
      "viewport",
      { size: 2048, modifiedTime: MODIFIED_B },
    );
    expect(mock).toHaveBeenCalled();
    expect(changed.title).toBe("Modified Newer");
  });

  it("tolerates a hits from a legacy row (no md5 stored) only when size matches", async () => {
    putCacheRow(
      metadataRowKey("legacy-md5"),
      makeRealEntry({ title: "Legacy Hit", size: 2048 }),
    );
    const mod = await fresh();
    const { mock } = makeFetchMock(buildMp3Fixture("Network", "A", "B"));
    const r = await mod.getTrackMetadata(
      "legacy-md5",
      "tok",
      2048,
      "l.mp3",
      undefined,
      false,
      "viewport",
      { size: 2048, md5Checksum: "ffff", modifiedTime: MODIFIED_A },
    );
    expect(r.title).toBe("Legacy Hit");
    expect(mock).not.toHaveBeenCalled();
  });
});
