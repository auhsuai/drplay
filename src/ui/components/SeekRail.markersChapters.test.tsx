// @vitest-environment jsdom
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SKIP_CATEGORY_LABEL_KEYS,
  SKIP_CATEGORY_STYLE,
} from "../../utils/skipSegments/types";
import type { SkipCategory } from "../../utils/skipSegments/types";
import en from "../../locales/en/translation.json";
import {
  makeSegment,
  makeChapter,
  renderRail,
  markers,
  chapterMarkers,
  fillClipper,
} from "./SeekRail.testUtils";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the shipped
  // copy instead of hard-coded fallbacks.
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (
        key: string,
        options?: string | { defaultValue?: string },
      ): string => {
        const fallback =
          typeof options === "string" ? options : options?.defaultValue;
        return resolveKey(key) ?? fallback ?? key;
      },
    }),
  };
});

afterEach(() => {
  cleanup();
});

describe("SeekRail skip-segment marker layer", () => {
  it("renders no band when no segments are passed (the default for every existing caller)", () => {
    renderRail();
    expect(markers()).toHaveLength(0);
    expect(screen.queryByTestId("skip-marker-layer")).toBeNull();
  });

  it("renders no band for an empty segment list", () => {
    renderRail({ segments: [] });
    expect(markers()).toHaveLength(0);
  });

  it("renders one band at the exact percentages of a known duration", () => {
    renderRail({ segments: [makeSegment({ start: 10, end: 20 })] });

    const bands = markers();
    expect(bands).toHaveLength(1);
    expect(bands[0]?.style.left).toBe("10%");
    expect(bands[0]?.style.width).toBe("10%");
  });

  it("renders one band per segment, each carrying its own category bar class", () => {
    const categories = ["intro", "sponsor", "outro"] as const;
    renderRail({
      segments: [
        makeSegment({ id: "a", start: 0, end: 10, category: categories[0] }),
        makeSegment({ id: "b", start: 20, end: 30, category: categories[1] }),
        makeSegment({ id: "c", start: 40, end: 50, category: categories[2] }),
      ],
    });

    const bands = markers();
    expect(bands).toHaveLength(3);
    // Assert the class SUBSTRING: the static string is the contract, and an
    // exact whole-string compare would break on an unrelated utility added to
    // the band later.
    categories.forEach((category, index) => {
      const bar = SKIP_CATEGORY_STYLE[category].bar;
      // The class map is two tokens (light + dark) â€” both must be present.
      for (const token of bar.split(" ")) {
        expect(bands[index]?.className).toContain(token);
      }
    });
  });

  it("renders no band when the track has no duration (nothing positionable)", () => {
    renderRail({
      duration: 0,
      segments: [makeSegment({ start: 0, end: 10 })],
    });

    expect(markers()).toHaveLength(0);
    expect(screen.queryByTestId("skip-marker-layer")).toBeNull();
  });

  it("clamps a segment whose end exceeds the duration into the rail", () => {
    renderRail({ segments: [makeSegment({ start: 90, end: 400 })] });

    const band = markers()[0] as HTMLElement;
    expect(band.style.left).toBe("90%");
    // 400s of a 100s track would be 310% â€” clamped to the rail's end.
    expect(band.style.width).toBe("10%");

    for (const band of markers()) {
      expect(Number.parseFloat(band.style.left)).toBeGreaterThanOrEqual(0);
      expect(Number.parseFloat(band.style.left)).toBeLessThanOrEqual(100);
      expect(Number.parseFloat(band.style.width)).toBeGreaterThanOrEqual(0);
      expect(
        Number.parseFloat(band.style.left) +
          Number.parseFloat(band.style.width),
      ).toBeLessThanOrEqual(100);
    }
  });

  it("clamps a segment that starts before zero (stale row from a longer file)", () => {
    renderRail({ segments: [makeSegment({ start: -50, end: 20 })] });

    const band = markers()[0] as HTMLElement;
    expect(band.style.left).toBe("0%");
    expect(band.style.width).toBe("20%");
  });

  it("does not render a zero-width segment (clamping emptied it)", () => {
    renderRail({
      segments: [
        makeSegment({ id: "empty", start: 40, end: 40 }),
        makeSegment({ id: "outside", start: 200, end: 300 }),
        makeSegment({ id: "visible", start: 0, end: 10 }),
      ],
    });

    // Both unusable ranges are dropped, not painted as invisible divs.
    expect(markers()).toHaveLength(1);
  });

  it("keeps the bands inert (pointer-events-none on the band and its clipper)", () => {
    renderRail({ segments: [makeSegment()] });

    expect(markers()[0]?.className).toContain("pointer-events-none");
    expect(screen.getByTestId("skip-marker-layer").className).toContain(
      "pointer-events-none",
    );
  });

  it("BUG regression: clips the marker layer to the rail pill so bands cannot show square rail-end corners", () => {
    renderRail({ segments: [makeSegment({ start: 0, end: 20 })] });

    const layer = screen.getByTestId("skip-marker-layer");
    expect(layer.className).toContain("overflow-hidden");
    expect(layer.className).toContain("rounded-full");
  });

  it("BUG regression: marker bands carry the rail's full radius on their trailing corners (flat head kept for the fill seam)", () => {
    renderRail({ segments: [makeSegment({ start: 0, end: 20 })] });

    const band = markers()[0] as HTMLElement;
    expect(band.className).toContain("rounded-r-full");
    expect(band.className).not.toContain("rounded-r-sm");
    expect(band.className).not.toContain("rounded-l-full");
  });

  it("BUG regression: chapter bands carry the same full trailing radius as the rail", () => {
    renderRail({ chapters: [makeChapter({ start: 0, end: 20 })] });

    const band = chapterMarkers()[0] as HTMLElement;
    expect(band.className).toContain("rounded-r-full");
    expect(band.className).not.toContain("rounded-r-sm");
    expect(band.className).not.toContain("rounded-l-full");
  });

  it("draws the marker layer BEFORE the fill clipper, so the fill covers the played part", () => {
    renderRail({ segments: [makeSegment()] });

    const layer = screen.getByTestId("skip-marker-layer");
    const clipper = fillClipper();

    expect(layer.compareDocumentPosition(clipper)).toBe(
      // B's implementation-specific "A precedes B" bit: the order is the
      // contract â€” bands advertise what is COMING, so a band under the played
      // part must be covered by the fill, not drawn over it.
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("BUG regression: draws the buffer layer AFTER the marker layer so buffered ranges stay visible over skip bands", () => {
    renderRail({ segments: [makeSegment()] });

    const buffer = screen.getByTestId("buffer-fill");
    const layer = screen.getByTestId("skip-marker-layer");

    expect(layer.compareDocumentPosition(buffer)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
});

describe("SeekRail category label keys", () => {
  it("translates every category the style map can paint", () => {
    for (const category of Object.keys(SKIP_CATEGORY_STYLE) as SkipCategory[]) {
      const key = SKIP_CATEGORY_LABEL_KEYS[category];
      expect(key.startsWith("skip_segments.category.")).toBe(true);
      // The key must exist in the shipped resources, otherwise the pill would
      // fall back to the generic label for that category.
      const resolved = (
        en.skip_segments.category as Record<string, string | undefined>
      )[category];
      expect(resolved).toBeTruthy();
    }
  });
});

describe("SeekRail chapter bands", () => {
  it("paints a band for a classified chapter, at its exact percentages", () => {
    renderRail({
      chapters: [makeChapter({ start: 0, end: 10, kind: "intro" })],
    });

    const bands = chapterMarkers();
    expect(bands).toHaveLength(1);
    expect(bands[0]?.style.left).toBe("0%");
    expect(bands[0]?.style.width).toBe("10%");
  });

  it("renders original-base chapter segments for null-kind chapters (rail structure, not a skip band)", () => {
    renderRail({
      chapters: [
        makeChapter({ start: 10, end: 90, kind: null }),
        makeChapter({ start: 90, end: 100, kind: null }),
      ],
    });

    // Main content is not a skip band (the old chapter-marker stays empty),
    // but the segmented rail shows its chapter structure with the original
    // rail base colour.
    expect(chapterMarkers()).toHaveLength(0);
    const segments = screen.queryAllByTestId("chapter-segment");
    expect(segments).toHaveLength(2);
    for (const segment of segments) {
      expect(segment.className).toContain("bg-gray-300");
      expect(segment.className).toContain("dark:bg-[#2A2A2A]");
      expect(segment.className).not.toContain(SKIP_CATEGORY_STYLE.other.bar);
    }
  });

  it("restores classified chapter colours (bar token) and keeps main-content segments at the default rail base", () => {
    renderRail({
      chapters: [
        makeChapter({ start: 0, end: 10, kind: "intro" }),
        makeChapter({ start: 10, end: 80, kind: null }),
        makeChapter({ start: 80, end: 90, kind: "outro" }),
        makeChapter({ start: 90, end: 95, kind: "sponsor" }),
        makeChapter({ start: 95, end: 100, kind: null }),
      ],
    });

    const segments = screen.queryAllByTestId("chapter-segment");
    expect(segments).toHaveLength(5);
    expect(segments.map((s) => s.dataset["chapterKind"])).toEqual([
      "intro",
      "main",
      "outro",
      "sponsor",
      "main",
    ]);
    const colorLayers = (index: number): HTMLElement[] =>
      Array.from(
        segments[index]?.querySelectorAll<HTMLElement>(
          '[data-chapter-color-layer="true"]',
        ) ?? [],
      );

    for (const [index, token] of [
      [0, SKIP_CATEGORY_STYLE.intro.bar],
      [2, SKIP_CATEGORY_STYLE.outro.bar],
      [3, SKIP_CATEGORY_STYLE.sponsor.bar],
    ] as const) {
      const layers = colorLayers(index);
      expect(layers).toHaveLength(3);
      for (const layer of layers) {
        expect(layer.className).toContain(token);
      }
      expect(
        segments[index]?.querySelector('[data-chapter-color-state="played"]')
          ?.className,
      ).toContain("opacity-100");
      expect(
        segments[index]?.querySelector('[data-chapter-color-state="buffered"]')
          ?.className,
      ).toContain("opacity-60");
      expect(
        segments[index]?.querySelector('[data-chapter-color-state="unloaded"]')
          ?.className,
      ).toContain("opacity-30");
    }
    for (const mainIndex of [1, 4]) {
      expect(colorLayers(mainIndex)).toHaveLength(0);
      expect(segments[mainIndex]?.className).toContain("bg-gray-300");
      expect(segments[mainIndex]?.className).toContain("dark:bg-[#2A2A2A]");
    }
    expect(screen.getByTestId("chapter-segment-layer")).toBeTruthy();
    expect(screen.queryByTestId("chapter-highlight-layer")).toBeNull();
  });

  it("reuses the category bar class for the chapter's kind", () => {
    renderRail({
      chapters: [makeChapter({ start: 0, end: 10, kind: "sponsor" })],
    });

    const bar = SKIP_CATEGORY_STYLE.sponsor.bar;
    for (const token of bar.split(" ")) {
      expect(chapterMarkers()[0]?.className).toContain(token);
    }
  });

  it("paints chapter bands even when there is no user segment", () => {
    renderRail({ chapters: [makeChapter()] });

    expect(markers()).toHaveLength(0);
    expect(chapterMarkers()).toHaveLength(1);
  });

  it("does NOT paint a chapter CANDIDATE as a user band (one band per chapter)", () => {
    // `segments` is the one list the player acts on, so it now also carries a
    // candidate per classified chapter. Its BAND comes from `chapters`, which is
    // the only list that knows the title and which chapters never paint at all.
    // Painting the candidate here too would draw every metadata band twice.
    renderRail({
      segments: [
        {
          ...makeSegment({ id: "chapter:track-1:0:intro", start: 5, end: 25 }),
          source: "chapter",
        },
      ],
      chapters: [makeChapter({ start: 5, end: 25, kind: "intro" })],
    });

    expect(markers()).toHaveLength(0);
    expect(chapterMarkers()).toHaveLength(1);
    // The chapter band carries the title; a candidate band would not have one.
    expect(chapterMarkers()[0]?.getAttribute("title")).toBe("Chapter");
  });

  it("paints BOTH kinds of band in the SAME layer, chapters AFTER segments", () => {
    renderRail({
      segments: [makeSegment({ start: 10, end: 20 })],
      chapters: [makeChapter({ start: 20, end: 30, kind: "outro" })],
    });

    // One layer, not two: the chapter band must not be a second marker system.
    expect(screen.getAllByTestId("skip-marker-layer")).toHaveLength(1);
    const layer = screen.getByTestId("skip-marker-layer");
    const segmentBand = within(layer).getByTestId("skip-marker");
    const chapterBand = within(layer).getByTestId("chapter-marker");

    // Later in DOM order = painted on top: metadata outranks the user's drawing
    // wherever the two overlap.
    expect(
      segmentBand.compareDocumentPosition(chapterBand) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("drops an unmeasurable chapter band instead of painting a zero-width node", () => {
    renderRail({
      chapters: [
        makeChapter({ start: 40, end: 40, kind: "intro" }),
        makeChapter({ start: 200, end: 300, kind: "outro" }),
        makeChapter({ start: 0, end: 10, kind: "recap" }),
      ],
    });

    expect(chapterMarkers()).toHaveLength(1);
  });

  it("paints no chapter band when the track has no duration", () => {
    renderRail({ duration: 0, chapters: [makeChapter()] });

    expect(chapterMarkers()).toHaveLength(0);
    expect(screen.queryByTestId("skip-marker-layer")).toBeNull();
  });

  it("clamps a chapter whose bounds exceed the duration into the rail", () => {
    renderRail({
      chapters: [makeChapter({ start: 90, end: 400, kind: "outro" })],
    });

    const band = chapterMarkers()[0] as HTMLElement;
    expect(band.style.left).toBe("90%");
    expect(band.style.width).toBe("10%");
  });

  it("keeps the chapter bands inert like the segment bands", () => {
    renderRail({ chapters: [makeChapter()] });

    expect(chapterMarkers()[0]?.className).toContain("pointer-events-none");
  });

  it("carries the chapter title as a tooltip attribute (hover still works)", () => {
    renderRail({
      chapters: [makeChapter({ title: "Opening — «Hikari E»", kind: "intro" })],
    });

    expect(chapterMarkers()[0]?.getAttribute("title")).toBe(
      "Opening — «Hikari E»",
    );
  });

  it("renders no chapter band without the prop (every existing caller)", () => {
    renderRail();

    expect(chapterMarkers()).toHaveLength(0);
  });
});
