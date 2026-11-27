// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import type { DriveFile } from "../../db/db";
import { ROOT_FOLDER_ID } from "../driveConstants";
import { USER_EMAIL_KEY } from "../storageKeys";
import type { SkipSegment } from "./types";
import {
  SKIP_SEGMENTS_CHANGED_EVENT,
  listAllSegmentsForSync,
  listSegmentsForScope,
  resolveSegmentsForTrack,
  saveSegment,
  setSegmentEnabled,
  softDeleteSegment,
} from "./repository";

// captureError is mocked so the failure paths can be asserted without touching
// the real error-log table (and so nothing here depends on log redaction).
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

/** The most recent log call, typed — avoids `expect.objectContaining`'s `any`. */
function lastLoggedError(): CapturedError | undefined {
  const calls = captureErrorMock.mock.calls;
  return calls[calls.length - 1]?.[0];
}

const EMAIL = "listener@example.com";

function setUser(email: string | null): void {
  if (email === null) localStorage.removeItem(USER_EMAIL_KEY);
  else localStorage.setItem(USER_EMAIL_KEY, email);
}

function folderRow(id: string, parentId: string): DriveFile {
  return {
    id,
    name: `folder-${id}`,
    mimeType: "application/vnd.google-apps.folder",
    parentId,
    trashed: false,
    isFolder: true,
    userEmail: EMAIL,
  };
}

function idsOf(segments: readonly SkipSegment[]): string[] {
  return segments.map((segment) => segment.id);
}

async function seedFolders(rows: DriveFile[]): Promise<void> {
  await db.files.bulkPut(rows);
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

describe("saveSegment", () => {
  it("round-trips a file-scoped segment with every field intact", async () => {
    const result = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 12.5,
      category: "intro",
      label: "Cold open",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.segment.scope).toEqual({ kind: "file", trackId: "track-1" });
    expect(result.segment.start).toBe(0);
    expect(result.segment.end).toBe(12.5);
    expect(result.segment.category).toBe("intro");
    expect(result.segment.label).toBe("Cold open");
    expect(result.segment.enabled).toBe(true);
    expect(result.segment.deleted).toBeUndefined();
    expect(result.segment.id).toMatch(/[0-9a-f-]{36}/);

    const listed = await listSegmentsForScope({
      kind: "file",
      trackId: "track-1",
    });
    expect(listed).toEqual([result.segment]);
  });

  it("round-trips a folder-scoped segment", async () => {
    const saved = await saveSegment({
      scope: { kind: "folder", folderId: "S01" },
      start: 200,
      end: 215,
      category: "outro",
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const listed = await listSegmentsForScope({
      kind: "folder",
      folderId: "S01",
    });
    expect(listed).toEqual([saved.segment]);
    expect(listed[0]?.scope).toEqual({ kind: "folder", folderId: "S01" });
  });

  it("defaults enabled to true and honours an explicit false", async () => {
    const enabledByDefault = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 5,
      category: "intro",
    });
    const explicitlyOff = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 15,
      category: "recap",
      enabled: false,
    });

    expect(enabledByDefault.ok && enabledByDefault.segment.enabled).toBe(true);
    expect(explicitlyOff.ok && explicitlyOff.segment.enabled).toBe(false);
  });

  it("rejects an overlapping segment in the same scope with reason overlap", async () => {
    await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });

    const result = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 15,
      end: 25,
      category: "recap",
    });

    expect(result).toEqual({ ok: false, reason: "overlap" });
    // Nothing was written by the rejected attempt.
    expect(
      await listSegmentsForScope({ kind: "file", trackId: "track-1" }),
    ).toHaveLength(1);
  });

  it("accepts a candidate that only touches an existing endpoint", async () => {
    await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });

    const result = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 20,
      end: 30,
      category: "recap",
    });

    expect(result.ok).toBe(true);
    expect(
      await listSegmentsForScope({ kind: "file", trackId: "track-1" }),
    ).toHaveLength(2);
  });

  it("does not treat another scope's rows as overlapping", async () => {
    await saveSegment({
      scope: { kind: "folder", folderId: "folder-1" },
      start: 10,
      end: 20,
      category: "intro",
    });

    const result = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });

    expect(result.ok).toBe(true);
  });

  it("propagates a validation reason verbatim", async () => {
    const result = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 10.1,
      category: "intro",
    });

    expect(result).toEqual({ ok: false, reason: "too-short" });
  });

  it("edits in place: same id, preserved createdAt, bumped updatedAt", async () => {
    const original = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });
    expect(original.ok).toBe(true);
    if (!original.ok) return;

    // Force a measurable clock difference so a "does not bump" bug is visible.
    const before = original.segment.updatedAt;
    vi.spyOn(Date, "now").mockReturnValue(before + 5_000);

    const edited = await saveSegment(
      {
        scope: { kind: "file", trackId: "track-1" },
        start: 10,
        end: 22,
        category: "recap",
        label: "Renamed",
      },
      original.segment.id,
    );

    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    expect(edited.segment.id).toBe(original.segment.id);
    expect(edited.segment.createdAt).toBe(original.segment.createdAt);
    expect(edited.segment.updatedAt).toBe(before + 5_000);
    expect(edited.segment.end).toBe(22);
    expect(edited.segment.category).toBe("recap");

    const listed = await listSegmentsForScope({
      kind: "file",
      trackId: "track-1",
    });
    expect(idsOf(listed)).toEqual([original.segment.id]);
  });

  it("still rejects an edit that would collide with a neighbour", async () => {
    const first = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 10,
      end: 20,
      category: "intro",
    });
    const second = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 30,
      end: 40,
      category: "recap",
    });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const result = await saveSegment(
      {
        scope: { kind: "file", trackId: "track-1" },
        start: 30,
        end: 35,
        category: "intro",
      },
      first.segment.id,
    );

    expect(result).toEqual({ ok: false, reason: "overlap" });
  });

  it("refuses the no-account sentinel: write dropped, read empty", async () => {
    setUser("default");

    const result = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });

    expect(result).toEqual({ ok: false, reason: "no-account" });
    expect(
      await listSegmentsForScope({ kind: "file", trackId: "track-1" }),
    ).toEqual([]);
    expect(await listAllSegmentsForSync()).toEqual([]);
    expect(await db.skipSegments.count()).toBe(0);
  });

  it("refuses when no email is stored at all", async () => {
    setUser(null);

    const result = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });

    expect(result).toEqual({ ok: false, reason: "no-account" });
  });

  it("fires the change event after a successful save only", async () => {
    const listener = vi.fn();
    window.addEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);

    await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });
    expect(listener).toHaveBeenCalledTimes(1);

    // A rejected write must not wake the UI up.
    await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 5,
      end: 8,
      category: "recap",
    });
    expect(listener).toHaveBeenCalledTimes(1);

    window.removeEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);
  });

  it("degrades to persistence on a Dexie failure and logs once", async () => {
    vi.spyOn(db.skipSegments, "put").mockRejectedValue(
      new Error("quota exceeded"),
    );

    const result = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });

    expect(result).toEqual({ ok: false, reason: "persistence" });
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
    const logged = lastLoggedError();
    expect(logged?.level).toBe("error");
    expect(logged?.source).toBe("skipSegments/repository");
    expect(logged?.message).toContain("save-failed");
  });
});

describe("listSegmentsForScope", () => {
  it("returns live rows sorted and hides tombstones", async () => {
    const late = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 60,
      end: 70,
      category: "outro",
    });
    const early = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });
    expect(late.ok && early.ok).toBe(true);
    if (!late.ok) return;

    await softDeleteSegment(late.segment.id);

    const listed = await listSegmentsForScope({
      kind: "file",
      trackId: "track-1",
    });
    expect(listed.map((segment) => segment.start)).toEqual([0]);
  });

  it("degrades to empty and logs when Dexie fails", async () => {
    vi.spyOn(db.skipSegments, "where").mockImplementation(() => {
      throw new Error("db closed");
    });

    const listed = await listSegmentsForScope({
      kind: "file",
      trackId: "track-1",
    });

    expect(listed).toEqual([]);
    expect(lastLoggedError()?.level).toBe("error");
    expect(lastLoggedError()?.message).toContain("list-failed");
  });
});

describe("listAllSegmentsForSync", () => {
  it("includes tombstones with deleted true and enabled false", async () => {
    const kept = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });
    const removed = await saveSegment({
      scope: { kind: "folder", folderId: "folder-1" },
      start: 20,
      end: 30,
      category: "sponsor",
    });
    expect(kept.ok && removed.ok).toBe(true);
    if (!kept.ok || !removed.ok) return;

    await softDeleteSegment(removed.segment.id);

    const all = await listAllSegmentsForSync();
    const tombstone = all.find((segment) => segment.id === removed.segment.id);

    expect(tombstone?.deleted).toBe(true);
    expect(tombstone?.enabled).toBe(false);
    expect(all.some((segment) => segment.id === kept.segment.id)).toBe(true);
  });
});

describe("setSegmentEnabled", () => {
  it("toggles the flag and bumps updatedAt", async () => {
    const saved = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    vi.spyOn(Date, "now").mockReturnValue(saved.segment.updatedAt + 1_000);

    expect(await setSegmentEnabled(saved.segment.id, false)).toBe(true);

    const [stored] = await listSegmentsForScope({
      kind: "file",
      trackId: "track-1",
    });
    expect(stored?.enabled).toBe(false);
    expect(stored?.updatedAt).toBe(saved.segment.updatedAt + 1_000);
    expect(stored?.createdAt).toBe(saved.segment.createdAt);
  });

  it("returns false for an unknown id", async () => {
    expect(await setSegmentEnabled("does-not-exist", false)).toBe(false);
  });

  it("does not touch another account's row", async () => {
    await db.skipSegments.put({
      id: "foreign",
      userEmail: "other@example.com",
      scopeKind: "file",
      trackId: "track-1",
      start: 0,
      end: 10,
      category: "intro",
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    });

    expect(await setSegmentEnabled("foreign", false)).toBe(false);
    expect(await softDeleteSegment("foreign")).toBe(false);

    const row = await db.skipSegments.get("foreign");
    expect(row?.enabled).toBe(true);
    expect(row?.deleted).toBeUndefined();
  });

  it("degrades to false and logs when Dexie fails", async () => {
    const saved = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    vi.spyOn(db.skipSegments, "put").mockRejectedValue(new Error("tx aborted"));

    expect(await setSegmentEnabled(saved.segment.id, false)).toBe(false);
    expect(lastLoggedError()?.message).toContain("toggle-failed");
  });
});

describe("softDeleteSegment", () => {
  it("keeps the row as a tombstone instead of deleting it", async () => {
    const saved = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    expect(await softDeleteSegment(saved.segment.id)).toBe(true);

    expect(
      await listSegmentsForScope({ kind: "file", trackId: "track-1" }),
    ).toEqual([]);
    const row = await db.skipSegments.get(saved.segment.id);
    expect(row?.deleted).toBe(true);
    expect(row?.enabled).toBe(false);
  });

  it("returns false for an unknown id", async () => {
    expect(await softDeleteSegment("nope")).toBe(false);
  });
});

describe("account scoping", () => {
  // Decision 3 (locked): segments share `db.playlists`' lifetime — they are
  // scoped by userEmail and NOT wiped on logout. This test pins the observable
  // half of that: signing out and back in finds the rows again, while another
  // account in between sees none of them.
  it("keeps an account's segments across a sign-out and sign-in", async () => {
    const saved = await saveSegment({
      scope: { kind: "file", trackId: "track-1" },
      start: 0,
      end: 10,
      category: "intro",
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    // Sign out: no email at all.
    setUser(null);
    expect(
      await listSegmentsForScope({ kind: "file", trackId: "track-1" }),
    ).toEqual([]);

    // A different account signs in: strict per-user isolation.
    setUser("someone-else@example.com");
    expect(
      await listSegmentsForScope({ kind: "file", trackId: "track-1" }),
    ).toEqual([]);

    // The original account signs back in: the row was never wiped.
    setUser(EMAIL);
    const listed = await listSegmentsForScope({
      kind: "file",
      trackId: "track-1",
    });
    expect(idsOf(listed)).toEqual([saved.segment.id]);
    expect(await db.skipSegments.count()).toBe(1);
  });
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
