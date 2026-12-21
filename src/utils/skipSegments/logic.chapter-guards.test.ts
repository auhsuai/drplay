import { describe, expect, it } from "vitest";
import type { ActiveSkipSegment } from "./types";
import { END_GUARD_SECONDS, applyChapterPrecedence, decideAutoSkip, findChapterAt, resolvePromptSegment } from "./logic";
import type { ChapterCandidateInput } from "./logic";
import { makeActive, allActions, makeInput } from "./logic.testUtils";

describe("applyChapterPrecedence — chapters ARE candidates", () => {
  /**
   * The bug this pins: with no user-drawn segment and a file full of chapters,
   * the resolver returned an EMPTY `active` list, so `decideAutoSkip` and
   * `resolvePromptSegment` had nothing to act on. Chapters were only ever used
   * to SUPPRESS the user's own segments.
   */
  function chapter(
    start: number,
    end: number,
    kind: string | null = "intro",
    title = `Chapter @${String(start)}`,
  ): ChapterCandidateInput {
    return { title, start, end, kind };
  }

  it("returns the chapters as candidates when the user drew NOTHING", () => {
    const result = applyChapterPrecedence(
      [],
      [chapter(0, 26), chapter(1314, 1385, "outro")],
      "t-1",
    );

    expect(result.suppressed).toEqual([]);
    expect(
      result.active.map((segment) => [segment.start, segment.end]),
    ).toEqual([
      [0, 26],
      [1314, 1385],
    ]);
    expect(result.active.every((segment) => segment.source === "chapter")).toBe(
      true,
    );
  });

  it("offers ONE candidate per classified chapter, and none for main content", () => {
    const result = applyChapterPrecedence(
      [],
      [
        chapter(0, 26, "intro", "Intro"),
        chapter(26, 110, "intro", "Opening"),
        // Parte A / Parte B: main content, no candidate, no band, no skip.
        chapter(110, 710, null, "Parte A"),
        chapter(710, 1314, null, "Parte B"),
        chapter(1314, 1385, "outro", "Ending"),
        chapter(1385, 1418, "preview", "Adelanto"),
      ],
      "t-1",
    );

    expect(result.active.map((segment) => segment.start)).toEqual([
      0, 26, 1314, 1385,
    ]);
    // The two "Parte" chapters never appear — the whole point of the classifier.
    expect(result.active.some((segment) => segment.start === 110)).toBe(false);
    expect(result.active.some((segment) => segment.start === 710)).toBe(false);
  });

  it("emits the list in the module's total order, mixed with user rows", () => {
    const user = makeActive({ id: "file-1", start: 40, end: 50 });
    const result = applyChapterPrecedence(
      [user],
      [chapter(0, 10), chapter(20, 30, "recap")],
      "t-1",
    );

    expect(result.active.map((segment) => segment.start)).toEqual([0, 20, 40]);
  });

  it("keeps a user segment in a GAP between chapters", () => {
    const user = makeActive({ id: "file-1", start: 40, end: 50 });
    const result = applyChapterPrecedence(
      [user],
      [chapter(0, 30), chapter(60, 90)],
      "t-1",
    );

    expect(result.active.map((segment) => segment.id)).toContain("file-1");
    expect(result.suppressed).toEqual([]);
  });
});

describe("chapter candidates obey the SAME guards as user segments", () => {
  /** The single candidate a one-chapter resolution produces. */
  function candidateOf(
    start: number,
    end: number,
    category: string = "intro",
  ): ActiveSkipSegment[] {
    return applyChapterPrecedence(
      [],
      [{ title: "Chapter", start, end, kind: category }],
      "track-1",
    ).active;
  }

  it("decideAutoSkip jumps to a chapter's end on auto", () => {
    const segments = candidateOf(10, 20);

    const decision = decideAutoSkip(segments, makeInput({ time: 10.2 }));

    expect(decision).not.toBeNull();
    expect(decision?.segment.source).toBe("chapter");
    expect(decision?.target).toBe(20);
  });

  it("decideAutoSkip refuses a chapter whose category is not auto", () => {
    const segments = candidateOf(10, 20);

    const decision = decideAutoSkip(
      segments,
      makeInput({ time: 10.2, categoryActions: allActions("ask") }),
    );

    expect(decision).toBeNull();
  });

  it("decideAutoSkip clamps a chapter that ends at the track end, and still skips it", () => {
    const segments = candidateOf(290, 300);

    // The chapter ends AT the duration. The end guard must not cancel the skip
    // (that refusal is the reported bug) — it only moves the destination just
    // short of the end, because seeking to the very end races the player's own
    // `ended` transition (A3).
    const decision = decideAutoSkip(
      segments,
      makeInput({ time: 290.4, previousTime: 290.1 }),
    );

    expect(decision).not.toBeNull();
    expect(decision?.target).toBe(300 - END_GUARD_SECONDS);
    expect(decision?.target).toBeGreaterThan(290);
    expect(decision?.target).toBeLessThan(300);
  });

  it("decideAutoSkip applies the natural-entry rule to a chapter (A4)", () => {
    const segments = candidateOf(10, 20);

    // A deliberate seek INTO the chapter is not a natural entry.
    expect(
      decideAutoSkip(segments, makeInput({ time: 12, previousTime: 45 })),
    ).toBeNull();
  });

  it("decideAutoSkip honours skippedIds for a chapter (one jump per load, A2)", () => {
    const segments = candidateOf(10, 20);
    const id = segments[0]?.id ?? "";

    const decision = decideAutoSkip(
      segments,
      makeInput({ time: 10.2, skippedIds: [id] }),
    );

    expect(decision).toBeNull();
  });

  it("decideAutoSkip honours suppressedIds for a chapter", () => {
    const segments = candidateOf(10, 20);
    const id = segments[0]?.id ?? "";

    expect(
      decideAutoSkip(segments, makeInput({ time: 10.2, suppressedIds: [id] })),
    ).toBeNull();
  });

  it("resolvePromptSegment offers a chapter whose category is ask", () => {
    const segments = candidateOf(10, 20);

    const prompt = resolvePromptSegment(segments, 12, {
      suppressedIds: [],
      isFirstTick: false,
      isPlayable: true,
      categoryActions: allActions("ask"),
    });

    expect(prompt?.source).toBe("chapter");
    expect(prompt?.end).toBe(20);
  });

  it("resolvePromptSegment never offers a chapter whose category is off", () => {
    const segments = candidateOf(10, 20, "sponsor");

    expect(
      resolvePromptSegment(segments, 12, {
        suppressedIds: [],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: { ...allActions("ask"), sponsor: "off" },
      }),
    ).toBeNull();
  });

  it("resolvePromptSegment honours suppressedIds for a chapter", () => {
    const segments = candidateOf(10, 20);
    const id = segments[0]?.id ?? "";

    expect(
      resolvePromptSegment(segments, 12, {
        suppressedIds: [id],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: allActions("ask"),
      }),
    ).toBeNull();
  });
});

describe("findChapterAt", () => {
  function chapter(title: string, start: number, end: number) {
    return { title, start, end };
  }

  it("returns the chapter containing the instant (half-open)", () => {
    const chapters = [chapter("A", 0, 10), chapter("B", 10, 20)];

    expect(findChapterAt(chapters, 0)?.title).toBe("A");
    expect(findChapterAt(chapters, 9.999)?.title).toBe("A");
    // The instant a chapter ends belongs to the NEXT one, never both.
    expect(findChapterAt(chapters, 10)?.title).toBe("B");
    expect(findChapterAt(chapters, 20)).toBeNull();
  });

  it("returns null for a non-finite time (a media clock mid-load reports NaN)", () => {
    const chapters = [chapter("A", 0, 10)];
    expect(findChapterAt(chapters, Number.NaN)).toBeNull();
    expect(findChapterAt(chapters, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("returns null for an empty list", () => {
    expect(findChapterAt([], 5)).toBeNull();
  });
});
