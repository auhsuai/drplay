// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { SKIP_CATEGORY_STYLE } from "../../utils/skipSegments/types";
import type { ClassifiedChapter } from "../../utils/chapters/types";
import {
  CHAPTER_BOUNDARY_HOVER_RADIUS_PX,
  CHAPTER_COLOR_OPACITY_CLASSES,
  CHAPTER_LIGHT_GAP_CLASSES,
  CHAPTER_SEGMENT_BASE_CLASSES,
  CHAPTER_SEGMENT_GAP_PX,
  CHAPTER_SEGMENT_HEIGHT_PX,
  CHAPTER_SEGMENT_HOVER_HEIGHT_PX,
  CHAPTER_SEGMENT_MIN_WIDTH_PX,
  CHAPTER_SEGMENT_PLAYED_CLASSES,
  buildChapterLayersMask,
  buildChapterLightGaps,
  buildChapterRailSegments,
  chapterRailSegmentColorClass,
  clampThumbCenterPx,
  computeChapterBufferFrontier,
  computeChapterGapFrontier,
  getChapterStateColor,
  getChapterStateMix,
  getChapterVisibleWidthPx,
  getPillRadius,
  isChapterGapVisible,
  clearHoveredChapterSegment,
  syncHoveredChapterSegment,
} from "./chapterRailSegments";

function chapter(
  start: number,
  end: number,
  kind: ClassifiedChapter["kind"] = "intro",
  title = `Chapter ${String(start)}`,
): ClassifiedChapter {
  return {
    title,
    start,
    end,
    duration: 100,
    kind,
    score: 1,
    reason: "test",
  };
}

describe("buildChapterRailSegments", () => {
  it("returns no segments for no chapters, a single chapter, or unknown duration", () => {
    expect(buildChapterRailSegments(undefined, 100)).toEqual([]);
    expect(buildChapterRailSegments([], 100)).toEqual([]);
    expect(buildChapterRailSegments([chapter(0, 100)], 100)).toEqual([]);
    expect(
      buildChapterRailSegments([chapter(0, 40), chapter(40, 100)], 0),
    ).toEqual([]);
    expect(
      buildChapterRailSegments([chapter(0, 40), chapter(40, 100)], Number.NaN),
    ).toEqual([]);
  });

  it("maps each chapter to its exact percentage span and trims half a 2px gap at internal edges", () => {
    const chapters = [
      chapter(0, 40, "intro", "Opening"),
      chapter(40, 70, null, "Part A"),
      chapter(70, 100, "outro", "Ending"),
    ];
    const segments = buildChapterRailSegments(chapters, 100);

    expect(segments).toHaveLength(3);
    expect(segments.map((s) => s.key)).toEqual([
      "chapter-0",
      "chapter-40",
      "chapter-70",
    ]);
    expect(segments.map((s) => s.leftPct)).toEqual([0, 40, 70]);
    expect(segments.map((s) => s.widthPct)).toEqual([40, 30, 30]);
    // First/last touch the rail edge: no trim there. Internal edges trim 1px
    // each, so two adjacent chapters leave a 2px gap (1px + 1px).
    expect(segments.map((s) => s.trimLeftPx)).toEqual([0, 1, 1]);
    expect(segments.map((s) => s.trimRightPx)).toEqual([1, 1, 0]);
    expect(
      (segments[0]?.trimRightPx ?? 0) + (segments[1]?.trimLeftPx ?? 0),
    ).toBe(CHAPTER_SEGMENT_GAP_PX);
    expect(
      (segments[1]?.trimRightPx ?? 0) + (segments[2]?.trimLeftPx ?? 0),
    ).toBe(CHAPTER_SEGMENT_GAP_PX);
  });

  it("keeps a 21s sponsor chapter visible in a 23min track with an exact 2px gap (no min-width eating the gap)", () => {
    const duration = 23 * 60; // 1380s
    const chapters = [
      chapter(0, 900, null, "Part A"),
      chapter(900, 921, "sponsor", "Sponsor"),
      chapter(921, duration, null, "Part B"),
    ];
    const segments = buildChapterRailSegments(chapters, duration);
    const sponsor = segments.find((s) => s.chapter.kind === "sponsor");
    const prev = segments[0];
    const next = segments[2];

    expect(segments).toHaveLength(3);
    expect(sponsor).toBeDefined();
    expect(sponsor?.leftPct).toBeCloseTo((900 / duration) * 100, 6);
    expect(sponsor?.widthPct).toBeCloseTo((21 / duration) * 100, 6);
    expect(sponsor?.trimLeftPx).toBe(1);
    expect(sponsor?.trimRightPx).toBe(1);
    // Gap to each neighbor is ALWAYS 1px + 1px = 2px; nothing grows past its
    // own trimmed span to swallow it.
    expect((prev?.trimRightPx ?? 0) + (sponsor?.trimLeftPx ?? 0)).toBe(2);
    expect((sponsor?.trimRightPx ?? 0) + (next?.trimLeftPx ?? 0)).toBe(2);
    // At a 1000px rail the 21s chapter is ~15.2px wide; after its 2px gaps it
    // still has >13px of visible rail. Even at a 200px PiP rail it stays >1px.
    expect(((sponsor?.widthPct ?? 0) / 100) * 1000 - 2).toBeGreaterThan(13);
    expect(((sponsor?.widthPct ?? 0) / 100) * 200 - 2).toBeGreaterThan(1);
  });

  it("clamps chapter bounds into [0, duration] and drops unusable spans", () => {
    const segments = buildChapterRailSegments(
      [
        chapter(-10, 20, "intro", "Before zero"),
        chapter(40, 40, "intro", "Empty"),
        chapter(200, 300, "outro", "Past end"),
        chapter(20, 90, null, "Body"),
      ],
      100,
    );

    expect(segments).toHaveLength(2);
    expect(segments[0]?.start).toBe(0);
    expect(segments[0]?.leftPct).toBe(0);
    expect(segments[0]?.widthPct).toBe(20);
    expect(segments[0]?.trimLeftPx).toBe(0);
    expect(segments[1]?.leftPct).toBe(20);
    expect(segments[1]?.widthPct).toBe(70);
    // No following contiguous chapter → no right trim.
    expect(segments[1]?.trimRightPx).toBe(0);
  });

  it("does not segment when fewer than two chapters remain usable", () => {
    expect(
      buildChapterRailSegments(
        [chapter(40, 40), chapter(200, 300), chapter(0, 10)],
        100,
      ),
    ).toEqual([]);
  });

  it("layer-2 colour class: configured SKIP_CATEGORY_STYLE[kind].bar token (with its /85 /75 alpha) + opacity states, none for main content", () => {
    expect(chapterRailSegmentColorClass("intro")).toBe(
      SKIP_CATEGORY_STYLE.intro.bar,
    );
    expect(chapterRailSegmentColorClass("sponsor")).toBe(
      SKIP_CATEGORY_STYLE.sponsor.bar,
    );
    expect(chapterRailSegmentColorClass("outro")).toBe(
      SKIP_CATEGORY_STYLE.outro.bar,
    );
    expect(chapterRailSegmentColorClass("preview")).toBe(
      SKIP_CATEGORY_STYLE.preview.bar,
    );
    expect(chapterRailSegmentColorClass(null)).toBeNull();
    for (const kind of [
      "intro",
      "outro",
      "recap",
      "sponsor",
      "preview",
    ] as const) {
      const token = chapterRailSegmentColorClass(kind) ?? "";
      expect(token.split(" ")).toEqual(
        SKIP_CATEGORY_STYLE[kind].bar.split(" "),
      );
      expect(token).toContain("/85");
      expect(token).toContain("/75");
    }
    expect(getChapterStateColor("intro", "played")).toBe(
      `${SKIP_CATEGORY_STYLE.intro.bar} opacity-100`,
    );
    expect(getChapterStateColor("intro", "buffered")).toBe(
      `${SKIP_CATEGORY_STYLE.intro.bar} opacity-60`,
    );
    expect(getChapterStateColor("intro", "unloaded")).toBe(
      `${SKIP_CATEGORY_STYLE.intro.bar} opacity-30`,
    );
  });

  it("keeps HEAD colour/radius tokens: base gray, played brand-primary rounded-full, gap white/15 rounded-full, solid category states 100/60/30", () => {
    expect(CHAPTER_SEGMENT_BASE_CLASSES).toBe("bg-gray-300 dark:bg-[#2A2A2A]");
    expect(CHAPTER_SEGMENT_PLAYED_CLASSES).toContain("bg-brand-primary");
    expect(CHAPTER_SEGMENT_PLAYED_CLASSES).toContain("rounded-full");
    expect(CHAPTER_LIGHT_GAP_CLASSES.split(" ")).toContain("bg-white/15");
    expect(CHAPTER_LIGHT_GAP_CLASSES.split(" ")).toContain("rounded-full");
    expect(CHAPTER_COLOR_OPACITY_CLASSES).toEqual({
      played: "opacity-100",
      buffered: "opacity-60",
      unloaded: "opacity-30",
    });
    expect(getChapterStateMix("played")).toBe(1);
    expect(getChapterStateMix("buffered")).toBe(0.6);
    expect(getChapterStateMix("unloaded")).toBe(0.3);
  });

  it("pill radius = height / 2 (3px at 6px, 5px at 10px), non-negative and finite-safe", () => {
    expect(CHAPTER_SEGMENT_HEIGHT_PX).toBe(6);
    expect(CHAPTER_SEGMENT_HOVER_HEIGHT_PX).toBe(10);
    expect(getPillRadius(CHAPTER_SEGMENT_HEIGHT_PX)).toBe(3);
    expect(getPillRadius(CHAPTER_SEGMENT_HOVER_HEIGHT_PX)).toBe(5);
    expect(getPillRadius(0)).toBe(0);
    expect(getPillRadius(Number.NaN)).toBe(0);
    expect(getPillRadius(-4)).toBe(0);
  });

  it("trims the 2px gap ONLY at real contiguous chapter boundaries, never blindly toward uncovered gaps or rail ends", () => {
    // Uncovered gap between chapters (30 -> 60) and chapters stopping at 80.
    const gaps = buildChapterRailSegments(
      [chapter(0, 30, null), chapter(60, 100, null), chapter(100, 100)],
      100,
    );
    expect(gaps.map((s) => s.trimLeftPx)).toEqual([0, 0]);
    expect(gaps.map((s) => s.trimRightPx)).toEqual([0, 0]);

    const partial = buildChapterRailSegments(
      [chapter(0, 30, null), chapter(30, 80, null)],
      100,
    );
    expect(partial.map((s) => s.trimLeftPx)).toEqual([0, 1]);
    expect(partial.map((s) => s.trimRightPx)).toEqual([1, 0]);

    const contiguous = buildChapterRailSegments(
      [chapter(0, 30, null), chapter(30, 60, "intro"), chapter(60, 100, null)],
      100,
    );
    expect(contiguous.map((s) => s.trimLeftPx)).toEqual([0, 1, 1]);
    expect(contiguous.map((s) => s.trimRightPx)).toEqual([1, 1, 0]);
    expect(CHAPTER_SEGMENT_GAP_PX).toBe(2);
  });

  it("gives the 21s sponsor chapter a visible width >= 2px at rail widths 1000/200/131/120/80", () => {
    expect(CHAPTER_SEGMENT_MIN_WIDTH_PX).toBe(2);
    const duration = 23 * 60;
    const segments = buildChapterRailSegments(
      [
        chapter(0, 900, null, "Part A"),
        chapter(900, 921, "sponsor", "Sponsor"),
        chapter(921, duration, null, "Part B"),
      ],
      duration,
    );
    const sponsor = segments.find((s) => s.chapter.kind === "sponsor");
    if (sponsor === undefined) throw new Error("sponsor segment missing");
    for (const railWidth of [1000, 200, 131, 120, 80]) {
      const visible = getChapterVisibleWidthPx(sponsor, railWidth);
      expect(visible).toBeGreaterThanOrEqual(2);
      expect(visible).toBeGreaterThan(0);
    }
    // At 1000px the exact proportional width is preserved (> 13px).
    expect(getChapterVisibleWidthPx(sponsor, 1000)).toBeGreaterThan(13);
  });

  it("light gap visibility: visible only while frontier is strictly before the boundary", () => {
    expect(isChapterGapVisible(29.99, 30)).toBe(true);
    expect(isChapterGapVisible(30, 30)).toBe(false);
    expect(isChapterGapVisible(30.01, 30)).toBe(false);
    expect(isChapterGapVisible(10, 30)).toBe(true);
  });

  it("clamps the 12px thumb center inside the rail and centers it on a degenerate rail narrower than the thumb", () => {
    expect(clampThumbCenterPx(0, 200)).toBe(6);
    expect(clampThumbCenterPx(50, 200)).toBe(100);
    expect(clampThumbCenterPx(100, 200)).toBe(194);
    // Rail narrower than 12px: center it instead of producing a negative/out-of-range offset.
    expect(clampThumbCenterPx(50, 8)).toBe(4);
    expect(clampThumbCenterPx(0, 8)).toBe(4);
    expect(clampThumbCenterPx(100, 8)).toBe(4);
    expect(clampThumbCenterPx(50, 12)).toBe(6);
    expect(clampThumbCenterPx(50, 0)).toBeNull();
  });

  it("light gaps: only boundaries where at least one side is uncoloured; none between two coloured chapters", () => {
    const gapClassTokens = CHAPTER_LIGHT_GAP_CLASSES.split(" ");
    expect(gapClassTokens).toContain("bg-white/15");
    // Straight rectangular strip: no rounding, shadow, blur or gradient.
    expect(CHAPTER_LIGHT_GAP_CLASSES).toContain("rounded-full");
    expect(CHAPTER_LIGHT_GAP_CLASSES).not.toContain("shadow");
    expect(CHAPTER_LIGHT_GAP_CLASSES).not.toContain("blur");
    expect(CHAPTER_LIGHT_GAP_CLASSES).not.toContain("gradient");
    const segments = buildChapterRailSegments(
      [
        chapter(0, 30, null, "Main 1"),
        chapter(30, 60, "intro", "Intro"),
        chapter(60, 90, "outro", "Outro"),
        chapter(90, 100, null, "Main 2"),
      ],
      100,
    );
    const gaps = buildChapterLightGaps(segments);
    // 30% (main|intro) and 90% (outro|main) are light; 60% (intro|outro) is
    // coloured|coloured → skipped.
    expect(gaps.map((gap) => gap.boundaryPct)).toEqual([30, 90]);
    expect(gaps.map((gap) => gap.boundarySeconds)).toEqual([30, 90]);
    expect(gaps.map((gap) => gap.key)).toEqual([
      "gap-chapter-0",
      "gap-chapter-60",
    ]);
    expect(gaps.map((gap) => gap.leftKey)).toEqual(["chapter-0", "chapter-60"]);
    expect(gaps.map((gap) => gap.rightKey)).toEqual([
      "chapter-30",
      "chapter-90",
    ]);

    const allMain = buildChapterRailSegments(
      [chapter(0, 40, null), chapter(40, 100, null)],
      100,
    );
    expect(
      buildChapterLightGaps(allMain).map((gap) => gap.boundaryPct),
    ).toEqual([40]);

    const allColoured = buildChapterRailSegments(
      [chapter(0, 40, "intro"), chapter(40, 100, "outro")],
      100,
    );
    expect(buildChapterLightGaps(allColoured)).toEqual([]);
    expect(buildChapterLightGaps([])).toEqual([]);
    expect(buildChapterLightGaps(segments.slice(0, 1))).toEqual([]);
  });

  it("computeChapterBufferFrontier mirrors the visible-buffer policy (played to playhead + the range containing it)", () => {
    const source = (
      ranges: Array<[number, number]>,
      currentTime: number,
      duration = 100,
    ) => ({
      duration,
      currentTime,
      buffered: {
        length: ranges.length,
        start: (i: number) => ranges[i]?.[0] ?? 0,
        end: (i: number) => ranges[i]?.[1] ?? 0,
      } as TimeRanges,
    });

    // Buffered [0,60] at playhead 30 → frontier 60 (buffer ahead covers 30..60).
    expect(computeChapterBufferFrontier(source([[0, 60]], 30), 30)).toBe(60);
    // Ranges in the past are already played: frontier = playhead.
    expect(computeChapterBufferFrontier(source([[0, 20]], 30), 30)).toBe(30);
    // Disjoint future range (stale ahead) is dropped: frontier = playhead.
    expect(computeChapterBufferFrontier(source([[60, 80]], 20), 20)).toBe(20);
    // Range starting exactly at the playhead extends the frontier.
    expect(computeChapterBufferFrontier(source([[50, 100]], 50), 50)).toBe(100);
    // Disconnected future range does NOT extend the frontier (only the
    // contiguous run at the playhead counts).
    expect(
      computeChapterBufferFrontier(
        source(
          [
            [0, 30],
            [60, 90],
          ],
          20,
        ),
        20,
      ),
    ).toBe(30);
    // Contiguous ranges (end == next start) merge and extend continuously.
    expect(
      computeChapterBufferFrontier(
        source(
          [
            [0, 30],
            [30, 60],
          ],
          20,
        ),
        20,
      ),
    ).toBe(60);
  });

  it("computeChapterGapFrontier extends the real frontier to a hover preview target only when hover is ahead of playhead", () => {
    const source = (
      ranges: Array<[number, number]>,
      currentTime: number,
      duration = 100,
    ) => ({
      duration,
      currentTime,
      buffered: {
        length: ranges.length,
        start: (i: number) => ranges[i]?.[0] ?? 0,
        end: (i: number) => ranges[i]?.[1] ?? 0,
      } as TimeRanges,
    });

    // Real buffer [0,30] at playhead 20 → actual frontier 30; hover at 60
    // previews ahead so the effective frontier reaches the hover target.
    expect(computeChapterGapFrontier(source([[0, 30]], 20), 20, 60)).toBe(60);
    // Hover target shorter than the actual buffer keeps the real frontier.
    expect(computeChapterGapFrontier(source([[0, 60]], 20), 20, 40)).toBe(60);
    // Hover at/before the playhead never creates a preview.
    expect(computeChapterGapFrontier(source([[0, 30]], 20), 20, 20)).toBe(30);
    expect(computeChapterGapFrontier(source([[0, 30]], 20), 20, 10)).toBe(30);
    // No hover / hover null falls back to the real frontier.
    expect(computeChapterGapFrontier(source([[0, 30]], 20), 20, null)).toBe(30);
    expect(
      computeChapterGapFrontier(source([[0, 30]], 20), 20, undefined),
    ).toBe(30);
    // No real buffer: actual frontier = playhead, hover ahead extends it.
    expect(computeChapterGapFrontier(source([], 20), 20, 55)).toBe(55);
    // Non-finite hover is ignored.
    expect(
      computeChapterGapFrontier(source([[0, 30]], 20), 20, Number.NaN),
    ).toBe(30);
    // Non-finite playhead falls back to actual frontier (no hover preview).
    expect(
      computeChapterGapFrontier(source([[0, 30]], Number.NaN), undefined, 55),
    ).toBe(30);
  });

  it("boundary hover radius covers the widest pill cap (5px at 10px height) plus half the 2px gap", () => {
    expect(CHAPTER_SEGMENT_HOVER_HEIGHT_PX / 2).toBe(5);
    expect(CHAPTER_BOUNDARY_HOVER_RADIUS_PX).toBe(
      CHAPTER_SEGMENT_HOVER_HEIGHT_PX / 2 + CHAPTER_SEGMENT_GAP_PX / 2,
    );
    expect(CHAPTER_BOUNDARY_HOVER_RADIUS_PX).toBeGreaterThanOrEqual(5);
  });

  it("builds a CSS mask visiting every segment's trimmed visual interval (2px gap at every boundary)", () => {
    const segments = buildChapterRailSegments(
      [
        chapter(0, 40, "intro"),
        chapter(40, 70, null),
        chapter(70, 100, "outro"),
      ],
      100,
    );
    const mask = buildChapterLayersMask(segments);
    expect(mask).toBeDefined();
    expect(mask).toMatch(/^linear-gradient\(to right, /);
    // Boundary at 40%: left piece ends at 40%-1px, right piece starts at
    // 40%+1px; the mask is transparent exactly in that 2px gap.
    expect(mask).toContain("black calc(40% - 1px)");
    expect(mask).toContain("transparent calc(40% - 1px)");
    expect(mask).toContain("transparent calc(40% + 1px)");
    expect(mask).toContain("black calc(40% + 1px)");
    // Boundary at 70%: same 2px gap.
    expect(mask).toContain("black calc(70% - 1px)");
    expect(mask).toContain("black calc(70% + 1px)");
    // Outer ends flush: no trim at 0%/100%.
    expect(mask).toContain("black calc(0% + 0px)");
    expect(mask).toContain("black calc(100% - 0px)");
    expect(buildChapterLayersMask([])).toBeUndefined();
    expect(buildChapterLayersMask(segments.slice(0, 1))).toBeUndefined();
  });
});

describe("syncHoveredChapterSegment — playhead-anchor to current range expansion", () => {
  function makeRail(bounds: Array<[number, number]>): HTMLElement {
    const rail = document.createElement("div");
    for (const [start, end] of bounds) {
      const el = document.createElement("div");
      el.dataset["chapterSegment"] = "true";
      el.dataset["chapterBase"] = "true";
      el.dataset["chapterStart"] = `chapter-${String(start)}`;
      el.dataset["chapterStartSeconds"] = String(start);
      el.dataset["chapterEndSeconds"] = String(end);
      rail.appendChild(el);
    }
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 1000,
      width: 1000,
      top: 0,
      bottom: 6,
      height: 6,
      x: 0,
      y: 0,
      toJSON: () => undefined,
    });
    document.body.appendChild(rail);
    return rail;
  }

  function hovered(rail: HTMLElement): string[] {
    return Array.from(
      rail.querySelectorAll<HTMLElement>('[data-chapter-segment="true"]'),
    )
      .filter((el) => el.getAttribute("data-hovered") === "true")
      .map((el) => el.dataset["chapterStart"] ?? "");
  }

  it("expands every chapter from the playhead anchor to current, shrinks back when reversing, and clears on leave", () => {
    const rail = makeRail([
      [0, 30],
      [30, 60],
      [60, 100],
    ]);
    // playhead in chapter 1 (10s); enter chapter 1 -> only chapter 1
    syncHoveredChapterSegment(rail, 100, 100, { playheadSeconds: 10 });
    expect(hovered(rail)).toEqual(["chapter-0"]);
    // move to chapter 2 (45s) -> 1 + 2
    syncHoveredChapterSegment(rail, 450, 100, { playheadSeconds: 10 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-30"]);
    // move to chapter 3 (80s) -> 1 + 2 + 3
    syncHoveredChapterSegment(rail, 800, 100, { playheadSeconds: 10 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    // reverse to chapter 2 -> 1 + 2, chapter 3 collapses
    syncHoveredChapterSegment(rail, 450, 100, { playheadSeconds: 10 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-30"]);
    clearHoveredChapterSegment(rail);
    expect(hovered(rail)).toEqual([]);
    rail.remove();
  });

  it("hovering DIRECTLY on chapter 3 with playhead in chapter 1 expands 1-2-3 (no need to pass 1/2)", () => {
    const rail = makeRail([
      [0, 30],
      [30, 60],
      [60, 100],
    ]);
    syncHoveredChapterSegment(rail, 800, 100, { playheadSeconds: 10 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    clearHoveredChapterSegment(rail);
    rail.remove();
  });

  it("anchors on the chapter containing the playhead: playhead ch2 + hover ch4 expands 2-3-4; hover ch1 expands 1-2", () => {
    const rail = makeRail([
      [0, 25],
      [25, 50],
      [50, 75],
      [75, 100],
    ]);
    // playhead ch3 (60s); hover chapter 4 (85s) -> 2? no: anchor ch3..ch4.
    syncHoveredChapterSegment(rail, 850, 100, { playheadSeconds: 60 });
    expect(hovered(rail)).toEqual(["chapter-50", "chapter-75"]);
    // playhead ch2 (30s); hover ch4 (85s) -> 2 + 3 + 4 (ch1 stays 6px)
    syncHoveredChapterSegment(rail, 850, 100, { playheadSeconds: 30 });
    expect(hovered(rail)).toEqual(["chapter-25", "chapter-50", "chapter-75"]);
    // hover ch1 (10s) -> two-way range 1 + 2 (ch3/4 stay 6px)
    syncHoveredChapterSegment(rail, 100, 100, { playheadSeconds: 30 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-25"]);
    // hover chapter 2 (35s) -> only chapter 2
    syncHoveredChapterSegment(rail, 350, 100, { playheadSeconds: 30 });
    expect(hovered(rail)).toEqual(["chapter-25"]);
    clearHoveredChapterSegment(rail);
    rail.remove();
  });

  it("includes both neighbours at a boundary and expands the whole anchor->boundary range", () => {
    const rail = makeRail([
      [0, 30],
      [30, 60],
      [60, 100],
    ]);
    // playhead in chapter 1
    syncHoveredChapterSegment(rail, 100, 100, { playheadSeconds: 10 });
    // move to the exact ch2/ch3 boundary (60s = x600) -> all 1..3
    syncHoveredChapterSegment(rail, 600, 100, { playheadSeconds: 10 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    // move back to chapter 2 -> chapter 3 collapses
    syncHoveredChapterSegment(rail, 450, 100, { playheadSeconds: 10 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-30"]);
    clearHoveredChapterSegment(rail);
    rail.remove();
  });

  it("snapshots the playhead chapter on drag start and keeps it frozen while dragging; release re-anchors to the new playhead", () => {
    const rail = makeRail([
      [0, 30],
      [30, 60],
      [60, 100],
    ]);
    // playhead ch1 (10s); pointerdown at ch2 (45s) snapshots anchor ch1.
    syncHoveredChapterSegment(rail, 450, 100, {
      playheadSeconds: 10,
      beginDrag: true,
    });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-30"]);
    // drag to ch3 (80s): anchor stays ch1 -> all 1-2-3 even though the draft
    // playhead would be moving with the drag.
    syncHoveredChapterSegment(rail, 800, 100, { playheadSeconds: 80 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    // drag back to ch2 -> 1 + 2, ch3 collapses
    syncHoveredChapterSegment(rail, 450, 100, { playheadSeconds: 80 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-30"]);
    // drag past left edge clamps current to ch1 -> only ch1
    syncHoveredChapterSegment(rail, -20, 100, { playheadSeconds: 80 });
    expect(hovered(rail)).toEqual(["chapter-0"]);
    // release inside on ch3 with new playhead at ch3 -> anchor becomes ch3
    syncHoveredChapterSegment(rail, 800, 100, {
      playheadSeconds: 80,
      endDrag: true,
    });
    expect(hovered(rail)).toEqual(["chapter-60"]);
    clearHoveredChapterSegment(rail);
    rail.remove();
  });

  it("drag started while playhead is in chapter 2 keeps ch1 at 6px until the pointer reaches chapter 1", () => {
    const rail = makeRail([
      [0, 25],
      [25, 50],
      [50, 75],
      [75, 100],
    ]);
    // playhead ch2 (30s); pointerdown at ch3 (60s) -> range ch2..ch3.
    syncHoveredChapterSegment(rail, 600, 100, {
      playheadSeconds: 30,
      beginDrag: true,
    });
    expect(hovered(rail)).toEqual(["chapter-25", "chapter-50"]);
    // drag to ch4 (85s) -> ch2..ch4, ch1 stays 6px.
    syncHoveredChapterSegment(rail, 850, 100, { playheadSeconds: 85 });
    expect(hovered(rail)).toEqual(["chapter-25", "chapter-50", "chapter-75"]);
    // drag back to ch1 (10s) -> ch1..ch2 only.
    syncHoveredChapterSegment(rail, 100, 100, { playheadSeconds: 85 });
    expect(hovered(rail)).toEqual(["chapter-0", "chapter-25"]);
    clearHoveredChapterSegment(rail);
    rail.remove();
  });
});
