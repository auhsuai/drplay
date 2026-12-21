// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { ROOT_FOLDER_ID } from "../driveConstants";
import { resolveSegmentsForTrack, saveSegment } from "./repository";
import { EMAIL, setUser, folderRow, seedFolders } from "./repository.testUtils";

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

describe("resolveSegmentsForTrack — chapter precedence (Part D)", () => {
  /** A classified chapter as the reader hands it to the resolver. */
  function chapter(
    start: number,
    end: number,
    kind: string | null = "intro",
  ): { title: string; start: number; end: number; kind: string | null } {
    return { title: `Chapter @${String(start)}`, start, end, kind };
  }

  it("REPLACES a FILE segment a chapter covers with the chapter's candidate", async () => {
    const file = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });
    if (!file.ok) throw new Error("seed failed");

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [chapter(5, 25)],
    });

    expect(
      resolution.chapterSuppressed.map((entry) => entry.segment.id),
    ).toEqual([file.segment.id]);
    expect(resolution.chapterSuppressed[0]?.chapter.title).toBe("Chapter @5");

    // ... and the chapter itself is what the player acts on.
    expect(resolution.active).toHaveLength(1);
    expect(resolution.active[0]?.source).toBe("chapter");
    expect(resolution.active[0]?.start).toBe(5);
    expect(resolution.active[0]?.end).toBe(25);
  });

  it("resolves a file with chapters and NO user segments into real candidates", async () => {
    // The user's exact situation: every category on `ask`, a chaptered file, and
    // nothing drawn by hand. `active` must not be empty.
    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [
        chapter(0, 26.151, "intro"),
        chapter(26.151, 110.544, "intro"),
        chapter(110.544, 710.543, null),
        chapter(710.543, 1314.547, null),
        chapter(1314.547, 1385.551, "outro"),
        chapter(1385.551, 1418.016, "preview"),
      ],
    });

    expect(resolution.active.map((segment) => segment.start)).toEqual([
      0, 26.151, 1314.547, 1385.551,
    ]);
    // The two main-content chapters never become candidates.
    expect(resolution.active.some((segment) => segment.start === 110.544)).toBe(
      false,
    );
    expect(resolution.active.some((segment) => segment.start === 710.543)).toBe(
      false,
    );
    expect(resolution.active.map((segment) => segment.category)).toEqual([
      "intro",
      "intro",
      "outro",
      "preview",
    ]);
  });

  it("gives every chapter candidate an id stable across resolutions", async () => {
    const first = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [chapter(0, 26), chapter(1314, 1385, "outro")],
    });
    const second = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [chapter(0, 26), chapter(1314, 1385, "outro")],
    });

    // `skippedIds`/`suppressedIds` are keyed by id, so an id that moved between
    // two resolutions of the SAME track would re-offer a range the user already
    // dismissed.
    expect(second.active.map((segment) => segment.id)).toEqual(
      first.active.map((segment) => segment.id),
    );
    expect(new Set(first.active.map((segment) => segment.id)).size).toBe(2);
  });

  it("suppresses a FILE segment AND a FOLDER segment in one pass", async () => {
    await seedFolders([folderRow("S01", ROOT_FOLDER_ID)]);
    const file = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });
    const folder = await saveSegment({
      scope: { kind: "folder", folderId: "S01" },
      start: 30,
      end: 40,
      category: "sponsor",
    });
    if (!file.ok || !folder.ok) throw new Error("seed failed");

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      parentId: "S01",
      chapters: [chapter(0, 100, "intro")],
    });

    // Metadata outranks EVERY user level, not just the file's own rows.
    expect(
      resolution.chapterSuppressed.map((entry) => entry.segment.id).sort(),
    ).toEqual([file.segment.id, folder.segment.id].sort());
    expect(resolution.active).toHaveLength(1);
    expect(resolution.active[0]?.source).toBe("chapter");
  });

  it("suppresses NEITHER when the chapter does not overlap", async () => {
    const file = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });
    if (!file.ok) throw new Error("seed failed");

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [chapter(40, 50), chapter(60, 70)],
    });

    expect(
      resolution.active
        .filter((segment) => segment.source !== "chapter")
        .map((segment) => segment.id),
    ).toEqual([file.segment.id]);
    expect(
      resolution.active.filter((segment) => segment.source === "chapter"),
    ).toHaveLength(2);
    expect(resolution.chapterSuppressed).toEqual([]);
  });

  it("does not suppress on a touching endpoint (half-open)", async () => {
    await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 20,
      end: 30,
      category: "intro",
    });

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [chapter(10, 20)],
    });

    expect(resolution.chapterSuppressed).toEqual([]);
    // The user's row survives AND the chapter adds its own candidate. Order is
    // `sortSegments` order (start, then end), so the chapter at 10 precedes the
    // row at 20 — the append order is deliberately not observable.
    expect(resolution.active.map((segment) => segment.source)).toEqual([
      "chapter",
      "file",
    ]);
    expect(resolution.active.map((segment) => segment.start)).toEqual([10, 20]);
  });

  it("a main-content chapter suppresses nothing and adds no candidate", async () => {
    const file = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });
    if (!file.ok) throw new Error("seed failed");

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [chapter(0, 100, null)],
    });

    // Exactly the one stored row: `Parte A` neither erases it nor competes.
    expect(resolution.active.map((segment) => segment.id)).toEqual([
      file.segment.id,
    ]);
    expect(resolution.chapterSuppressed).toEqual([]);
  });

  it("WRITES NOTHING: the suppressed row survives byte-identical", async () => {
    const file = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
      label: "My intro",
    });
    if (!file.ok) throw new Error("seed failed");
    const before = await db.skipSegments.toArray();

    // Spies on the mutating repository entry points: suppression is a VIEW-TIME
    // decision, so a delete/toggle here would be the data loss this rule exists
    // to prevent. A chapter becoming a CANDIDATE is likewise view-time — it must
    // not materialise as a stored row either, or the user's own library would
    // grow a fake segment per chapter on every play.
    const deleteSpy = vi.spyOn(db.skipSegments, "delete");
    const putSpy = vi.spyOn(db.skipSegments, "put");
    const bulkPutSpy = vi.spyOn(db.skipSegments, "bulkPut");
    const updateSpy = vi.spyOn(db.skipSegments, "update");
    const bulkAddSpy = vi.spyOn(db.skipSegments, "bulkAdd");
    const addSpy = vi.spyOn(db.skipSegments, "add");

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [chapter(0, 100)],
    });

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
    expect(bulkPutSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(bulkAddSpy).not.toHaveBeenCalled();
    expect(addSpy).not.toHaveBeenCalled();

    // The chapter WAS resolved into a candidate...
    expect(resolution.active).toHaveLength(1);
    // ... and the row is exactly as stored, enabled and unlabelled-changed.
    expect(await db.skipSegments.toArray()).toEqual(before);
    deleteSpy.mockRestore();
    putSpy.mockRestore();
    bulkPutSpy.mockRestore();
    updateSpy.mockRestore();
    bulkAddSpy.mockRestore();
    addSpy.mockRestore();
  });

  it("reports the file's own row count independently of suppression", async () => {
    await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });

    const resolution = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [chapter(0, 100)],
    });

    // The count describes the STORED rows, which is what the editor's header
    // says — suppression does not make the row disappear, and a chapter
    // candidate is not a stored row.
    expect(resolution.fileSegmentCount).toBe(1);
    expect(resolution.active).toHaveLength(1);
    expect(resolution.active[0]?.source).toBe("chapter");
  });

  it("an empty chapter list leaves the layered resolution untouched", async () => {
    const file = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });
    if (!file.ok) throw new Error("seed failed");

    const withChapters = await resolveSegmentsForTrack({
      trackId: "track-1",
      chapters: [chapter(0, 100)],
    });
    const withoutChapters = await resolveSegmentsForTrack({
      trackId: "track-1",
    });

    // A chapter read that failed (or is still in flight) must not change the
    // answer, which is why the resolver takes the list as an INPUT.
    expect(withoutChapters.active.map((segment) => segment.id)).toEqual([
      file.segment.id,
    ]);
    expect(withChapters.active.map((segment) => segment.source)).toEqual([
      "chapter",
    ]);
  });
});
