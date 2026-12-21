import { describe, expect, it } from "vitest";
import type { ActiveSkipSegment } from "./types";
import { applyChapterPrecedence, chapterCandidateId, chapterToSkipCandidate } from "./logic";
import type { ChapterCandidateInput } from "./logic";
import { makeSegment, makeActive } from "./logic.testUtils";

describe("applyChapterPrecedence", () => {
  /** A classified chapter; `kind` is the only field that gates suppression. */
  function chapter(
    start: number,
    end: number,
    kind: string | null = "intro",
  ): { title: string; start: number; end: number; kind: string | null } {
    return { title: `Chapter @${String(start)}`, start, end, kind };
  }

  it("suppresses nothing when there are no chapters", () => {
    const file = makeActive({ start: 10, end: 20 });
    const result = applyChapterPrecedence([file], [], "track-1");

    expect(result.active).toEqual([file]);
    expect(result.suppressed).toEqual([]);
  });

  it("REPLACES a FILE segment a chapter covers with the chapter's own candidate", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 20 });
    const result = applyChapterPrecedence([file], [chapter(5, 25)], "track-1");

    // The chapter does not merely veto the user's row — it becomes the thing the
    // player acts on. Dropping the row and adding nothing is the bug: a file
    // whose chapters cover the track must skip even with no drawn segment.
    expect(result.suppressed).toHaveLength(1);
    expect(result.suppressed[0]?.segment.id).toBe("file-1");
    expect(result.suppressed[0]?.reason).toBe("chapter-metadata");
    expect(result.suppressed[0]?.chapter).toEqual({
      title: "Chapter @5",
      start: 5,
      end: 25,
    });

    expect(result.active).toHaveLength(1);
    const candidate = result.active[0];
    expect(candidate?.source).toBe("chapter");
    expect(candidate?.start).toBe(5);
    expect(candidate?.end).toBe(25);
    expect(candidate?.category).toBe("intro");
  });

  it("suppresses a FOLDER segment just the same (metadata outranks every level)", () => {
    const folder: ActiveSkipSegment = {
      ...makeSegment({ id: "folder-1", start: 30, end: 40 }),
      source: "folder",
    };
    const result = applyChapterPrecedence(
      [folder],
      [chapter(0, 60, "sponsor")],
      "track-1",
    );

    expect(result.suppressed.map((entry) => entry.segment.id)).toEqual([
      "folder-1",
    ]);
    expect(result.active.map((segment) => segment.source)).toEqual(["chapter"]);
    expect(result.active[0]?.category).toBe("sponsor");
  });

  it("suppresses a file segment AND a folder segment that both overlap", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 20 });
    const folder: ActiveSkipSegment = {
      ...makeSegment({ id: "folder-1", start: 30, end: 40 }),
      source: "folder",
    };
    const result = applyChapterPrecedence(
      [file, folder],
      [chapter(0, 100)],
      "track-1",
    );

    expect(result.suppressed.map((entry) => entry.segment.id).sort()).toEqual([
      "file-1",
      "folder-1",
    ]);
    // ONE candidate replaces both user levels: metadata outranks every one of
    // them, and the player still has exactly one thing to act on.
    expect(result.active).toHaveLength(1);
    expect(result.active[0]?.source).toBe("chapter");
  });

  it("suppresses NEITHER when the chapter and the segments do not overlap", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 20 });
    const folder: ActiveSkipSegment = {
      ...makeSegment({ id: "folder-1", start: 30, end: 40 }),
      source: "folder",
    };
    const result = applyChapterPrecedence(
      [file, folder],
      [chapter(50, 60), chapter(80, 90)],
      "track-1",
    );

    // The two user rows survive untouched; the chapters ride alongside them.
    expect(
      result.active
        .filter((segment) => segment.source !== "chapter")
        .map((segment) => segment.id),
    ).toEqual(["file-1", "folder-1"]);
    expect(result.active.map((segment) => segment.start)).toEqual([
      10, 30, 50, 80,
    ]);
    expect(result.suppressed).toEqual([]);
  });

  it("does not suppress on a touching endpoint (half-open, like every other range)", () => {
    const file = makeActive({ id: "file-1", start: 20, end: 30 });
    const result = applyChapterPrecedence([file], [chapter(10, 20)], "track-1");

    expect(
      result.active
        .filter((segment) => segment.source !== "chapter")
        .map((segment) => segment.id),
    ).toEqual(["file-1"]);
    expect(result.suppressed).toEqual([]);
  });

  it("a part-overlapping chapter still suppresses the WHOLE segment (no trim)", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 40 });
    const result = applyChapterPrecedence([file], [chapter(35, 50)], "track-1");

    // A trimmed result would leave a range the user never drew.
    expect(result.suppressed[0]?.segment).toBe(file);
    expect(result.active.map((segment) => segment.source)).toEqual(["chapter"]);
    expect(result.active[0]?.start).toBe(35);
  });

  it("a main-content chapter (kind null) never suppresses and never competes", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 20 });
    const result = applyChapterPrecedence(
      [file],
      [chapter(0, 100, null)],
      "track-1",
    );

    // `Parte A` is main content: it is not a competing claim about skipping, so
    // it neither erases the user's row nor becomes a candidate of its own.
    expect(result.active).toEqual([file]);
    expect(result.suppressed).toEqual([]);
  });

  it("suppresses only the overlapping segment when a sibling survives", () => {
    const inside = makeActive({ id: "inside", start: 10, end: 20 });
    const outside = makeActive({ id: "outside", start: 40, end: 50 });
    const result = applyChapterPrecedence(
      [inside, outside],
      [chapter(5, 25, "intro")],
      "track-1",
    );

    expect(
      result.active
        .filter((segment) => segment.source !== "chapter")
        .map((segment) => segment.id),
    ).toEqual(["outside"]);
    expect(result.suppressed.map((entry) => entry.segment.id)).toEqual([
      "inside",
    ]);
  });

  it("never MUTATES the input or the segment objects it reports", () => {
    const file = makeActive({
      id: "file-1",
      start: 10,
      end: 20,
      enabled: true,
    });
    const input = [file];

    const result = applyChapterPrecedence(input, [chapter(0, 100)], "track-1");

    // The row is the user's data: suppression is a view-time verdict, so the
    // object must come back byte-identical and still enabled.
    expect(input).toEqual([file]);
    expect(file.enabled).toBe(true);
    expect(file.start).toBe(10);
    expect(result.suppressed[0]?.segment).toBe(file);
  });
});

describe("chapterToSkipCandidate", () => {
  function chapter(
    start: number,
    end: number,
    kind: string | null = "intro",
  ): ChapterCandidateInput {
    return { title: `Chapter @${String(start)}`, start, end, kind };
  }

  it("turns a classified chapter into a complete skip candidate", () => {
    const candidate = chapterToSkipCandidate(
      chapter(26, 110, "preview"),
      "t-1",
    );

    expect(candidate).not.toBeNull();
    expect(candidate?.start).toBe(26);
    expect(candidate?.end).toBe(110);
    expect(candidate?.category).toBe("preview");
    expect(candidate?.source).toBe("chapter");
    expect(candidate?.enabled).toBe(true);
    // A chapter belongs to exactly one file: that is what the file scope means,
    // and the prompt/PiP DTOs read the scope union.
    expect(candidate?.scope).toEqual({ kind: "file", trackId: "t-1" });
  });

  it("NEVER turns a main-content chapter into a candidate (the Parte A case)", () => {
    expect(chapterToSkipCandidate(chapter(110, 710, null), "t-1")).toBeNull();
  });

  it("drops a kind this build does not know instead of guessing a category", () => {
    // A row from a newer build (or a container that classified into a category
    // this build dropped) must not silently adopt some other category's action.
    expect(
      chapterToSkipCandidate(chapter(0, 10, "cold-open"), "t-1"),
    ).toBeNull();
  });

  it("drops an unusable range rather than emitting a zero-length candidate", () => {
    expect(chapterToSkipCandidate(chapter(10, 10), "t-1")).toBeNull();
    expect(chapterToSkipCandidate(chapter(20, 10), "t-1")).toBeNull();
    expect(chapterToSkipCandidate(chapter(Number.NaN, 10), "t-1")).toBeNull();
  });
});

describe("chapterCandidateId", () => {
  it("is stable across calls for the same chapter", () => {
    const id = chapterCandidateId({
      trackId: "t-1",
      start: 26.151,
      kind: "intro",
    });

    expect(
      chapterCandidateId({ trackId: "t-1", start: 26.151, kind: "intro" }),
    ).toBe(id);
    // A re-read of the same container can carry float noise; the id must not
    // change, or the "already skipped" record would stop applying.
    expect(
      chapterCandidateId({ trackId: "t-1", start: 26.1514, kind: "intro" }),
    ).toBe(id);
  });

  it("differs per chapter within a track and per track", () => {
    const first = chapterCandidateId({
      trackId: "t-1",
      start: 0,
      kind: "intro",
    });
    const second = chapterCandidateId({
      trackId: "t-1",
      start: 26.151,
      kind: "intro",
    });
    const otherTrack = chapterCandidateId({
      trackId: "t-2",
      start: 0,
      kind: "intro",
    });

    expect(second).not.toBe(first);
    expect(otherTrack).not.toBe(first);
  });

  it("separates two chapters whose KIND differs, so a re-classification is a new candidate", () => {
    const intro = chapterCandidateId({
      trackId: "t-1",
      start: 5,
      kind: "intro",
    });
    const sponsor = chapterCandidateId({
      trackId: "t-1",
      start: 5,
      kind: "sponsor",
    });

    expect(intro).not.toBe(sponsor);
  });

  it("cannot collide with a stored user row id", () => {
    // Stored ids are `crypto.randomUUID()`; the namespace prefix is what makes
    // the two namespaces disjoint by construction.
    const id = chapterCandidateId({ trackId: "t-1", start: 0, kind: "intro" });

    expect(id.startsWith("chapter:")).toBe(true);
    expect(crypto.randomUUID().startsWith("chapter:")).toBe(false);
  });
});
