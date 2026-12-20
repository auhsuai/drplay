// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { SKIP_SEGMENTS_CHANGED_EVENT, listAllSegmentsForSync, listSegmentsForScope, saveSegment, setSegmentEnabled, softDeleteSegment } from "./repository";
import { EMAIL, setUser, idsOf } from "./repository.testUtils";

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
