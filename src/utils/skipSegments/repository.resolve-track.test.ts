// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { ROOT_FOLDER_ID } from "../driveConstants";
import { listAllSegmentsForSync, resolveSegmentsForTrack, saveSegment } from "./repository";
import { EMAIL, setUser, folderRow, idsOf, seedFolders } from "./repository.testUtils";

interface CapturedError {
  level?: string;
  source: string;
  message: string;
}
const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
    async () => {},
  ),
}));
vi.mock("../errorLog", () => ({ captureError: captureErrorMock }));
function lastLoggedError(): CapturedError | undefined {
  const calls = captureErrorMock.mock.calls;
  return calls[calls.length - 1]?.[0];
}
beforeEach(async () => {
  captureErrorMock.mockClear();
  await db.skipSegments.clear();
  await db.files.clear();
  setUser(EMAIL);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.skipSegments.clear();
  await db.files.clear();
  setUser(null);
});

describe("resolveSegmentsForTrack", () => {
  it("returns the file's own segments with no folders involved", async () => {
    const saved = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });
    expect(saved.ok).toBe(true);

    const resolution = await resolveSegmentsForTrack({ trackId: "track-1" });

    expect(resolution.fileSegmentCount).toBe(1);
    expect(resolution.folderLevelCount).toBe(0);
    expect(resolution.active.map((segment) => segment.source)).toEqual([
      "file",
    ]);
  });

  it("inherits a folder segment from a grandparent", async () => {
    await seedFolders([
      folderRow("series", ROOT_FOLDER_ID),
      folderRow("S01", "series"),
    ]);
    await saveSegment({
      scope: { kind: "folder", folderId: "series" },
      start: 30,
      end: 45,
      category: "intro",
    });

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      parentId: "S01",
    });

    expect(resolution.folderLevelCount).toBe(1);
    expect(resolution.active).toHaveLength(1);
    expect(resolution.active[0]?.source).toBe("folder");
    expect(resolution.active[0]?.start).toBe(30);
  });

  it("lets the nearest folder win over the grandparent on overlap", async () => {
    await seedFolders([
      folderRow("series", ROOT_FOLDER_ID),
      folderRow("S01", "series"),
    ]);
    const far = await saveSegment({
      scope: { kind: "folder", folderId: "series" },
      start: 30,
      end: 45,
      category: "recap",
    });
    const near = await saveSegment({
      scope: { kind: "folder", folderId: "S01" },
      start: 30,
      end: 45,
      category: "intro",
    });
    expect(far.ok && near.ok).toBe(true);
    if (!near.ok) return;

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      parentId: "S01",
    });

    expect(idsOf(resolution.active)).toEqual([near.segment.id]);
  });

  // A1: the disabled row claims the range, so the grandparent stays out.
  it("lets a disabled nearer segment block the grandparent (A1)", async () => {
    await seedFolders([
      folderRow("series", ROOT_FOLDER_ID),
      folderRow("S01", "series"),
    ]);
    await saveSegment({
      scope: { kind: "folder", folderId: "series" },
      start: 30,
      end: 45,
      category: "intro",
    });
    const near = await saveSegment({
      scope: { kind: "folder", folderId: "S01" },
      start: 30,
      end: 45,
      category: "intro",
      enabled: false,
    });
    expect(near.ok).toBe(true);

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      parentId: "S01",
    });

    expect(resolution.active).toEqual([]);
    expect(resolution.folderLevelCount).toBe(2);
  });

  it("lets a file segment beat a nearer folder segment", async () => {
    await seedFolders([folderRow("S01", ROOT_FOLDER_ID)]);
    const folder = await saveSegment({
      scope: { kind: "folder", folderId: "S01" },
      start: 10,
      end: 20,
      category: "recap",
    });
    const file = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 12,
      end: 18,
      category: "intro",
    });
    expect(folder.ok && file.ok).toBe(true);
    if (!file.ok) return;

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      parentId: "S01",
    });

    expect(idsOf(resolution.active)).toEqual([file.segment.id]);
    expect(resolution.active[0]?.source).toBe("file");
  });

  it("falls back to the other category for an unknown stored value", async () => {
    // Simulate a row written by a newer build: db.ts types `category` as string
    // so an unknown value is representable there, as it is on the wire.
    await db.skipSegments.put({
      id: "future-row",
      userEmail: EMAIL,
      scopeKind: "file",
      trackId: "track-1",
      start: 0,
      end: 10,
      category: "cold-open",
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    });

    const resolution = await resolveSegmentsForTrack({ trackId: "track-1" });

    expect(resolution.active).toHaveLength(1);
    expect(resolution.active[0]?.category).toBe("other");
    expect(lastLoggedError()?.message).toBe("read-unknown-category");
  });

  it("skips a malformed row instead of inventing a scope", async () => {
    // `scopeKind: "file"` with no trackId has no legal SkipSegmentScope. It is
    // unreachable through the per-track index (that is the index's job), so the
    // row is read through the sync index, which covers every row.
    await db.skipSegments.put({
      id: "broken",
      userEmail: EMAIL,
      scopeKind: "file",
      start: 0,
      end: 10,
      category: "intro",
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    });

    const synced = await listAllSegmentsForSync();

    expect(synced).toEqual([]);
    expect(lastLoggedError()?.message).toBe("read-skipped-malformed-scope");
  });

  it("degrades to an empty resolution and logs when Dexie fails", async () => {
    vi.spyOn(db.skipSegments, "where").mockImplementation(() => {
      throw new Error("index corrupt");
    });

    const resolution = await resolveSegmentsForTrack({ trackId: "track-1" });

    expect(resolution).toEqual({
      active: [],
      chapterSuppressed: [],
      fileSegmentCount: 0,
      folderLevelCount: 0,
    });
    expect(lastLoggedError()?.level).toBe("error");
    expect(lastLoggedError()?.message).toContain("resolve-track-failed");
  });

  it("returns an empty resolution for the no-account sentinel", async () => {
    setUser("default");

    expect(await resolveSegmentsForTrack({ trackId: "track-1" })).toEqual({
      active: [],
      chapterSuppressed: [],
      fileSegmentCount: 0,
      folderLevelCount: 0,
    });
  });
});
