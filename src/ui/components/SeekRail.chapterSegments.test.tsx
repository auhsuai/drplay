// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import type { RefObject } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SKIP_CATEGORY_STYLE } from "../../utils/skipSegments/types";
import type { ClassifiedChapter } from "../../utils/chapters/types";
import en from "../../locales/en/translation.json";
import {
  makeChapter,
  makeSegment,
  renderRail,
  renderHoverableRail,
  markers,
} from "./SeekRail.testUtils";

vi.mock("react-i18next", () => {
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
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const THREE_CHAPTERS: ClassifiedChapter[] = [
  makeChapter({ title: "Opening", start: 0, end: 30, kind: "intro" }),
  makeChapter({ title: "Part A", start: 30, end: 60, kind: null }),
  makeChapter({ title: "Ending", start: 60, end: 100, kind: "outro" }),
];

function chapterSegments(): HTMLElement[] {
  return screen.queryAllByTestId("chapter-segment");
}

function mockRailRect(width = 1000): HTMLElement {
  const rail = screen.getByRole("slider");
  vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
    left: 0,
    right: width,
    width,
    top: 600,
    bottom: 604,
    height: 4,
    x: 0,
    y: 600,
    toJSON: () => undefined,
  });
  return rail;
}

function maskOf(el: HTMLElement): string {
  return el.style.getPropertyValue("--chapter-gap-mask");
}

function colorLayers(segment: HTMLElement): HTMLElement[] {
  return Array.from(
    segment.querySelectorAll<HTMLElement>('[data-chapter-color-layer="true"]'),
  );
}

function colorState(
  segment: HTMLElement,
  state: "played" | "buffered" | "unloaded",
): HTMLElement | null {
  return segment.querySelector<HTMLElement>(
    `[data-chapter-color-state="${state}"]`,
  );
}

describe("SeekRail chapter segments — 2 layers, gaps, hover", () => {
  it("renders one clipped segment per chapter with layer 1 inside, layer-2 colour only for classified chapters, and no active/hover overlay", () => {
    renderRail({ duration: 100, chapters: THREE_CHAPTERS });

    const segments = chapterSegments();
    expect(segments).toHaveLength(3);
    expect(screen.queryAllByTestId("chapter-marker")).toHaveLength(0);
    // The old active/hover highlight overlay is gone.
    expect(screen.queryByTestId("chapter-highlight-layer")).toBeNull();
    expect(screen.queryAllByTestId("chapter-segment-highlight")).toHaveLength(
      0,
    );

    expect(segments.map((el) => el.dataset["chapterStart"])).toEqual([
      "chapter-0",
      "chapter-30",
      "chapter-60",
    ]);
    expect(segments.map((el) => el.dataset["chapterKind"])).toEqual([
      "intro",
      "main",
      "outro",
    ]);

    // First edge flush; internal boundaries trim 1px per side (2px gap total).
    expect(segments[0]?.style.left).toBe("calc(0% + 0px)");
    expect(segments[0]?.style.width).toBe("calc(30% - 1px)");
    expect(segments[1]?.style.left).toBe("calc(30% + 1px)");
    expect(segments[1]?.style.width).toBe("calc(30% - 2px)");
    expect(segments[2]?.style.left).toBe("calc(60% + 1px)");
    expect(segments[2]?.style.width).toBe("calc(40% - 1px)");

    for (const segment of segments) {
      expect(segment.style.minWidth).toBe("2px");
      expect(segment.className).toContain("overflow-hidden");
      expect(segment.className).toContain("rounded-full");
      // Full pill radius on every edge (no small-radius/flat override on the
      // internal gap-facing corners).
      expect(segment.style.borderTopLeftRadius).toBe("");
      expect(segment.style.borderBottomLeftRadius).toBe("");
      expect(segment.style.borderTopRightRadius).toBe("");
      expect(segment.style.borderBottomRightRadius).toBe("");
      expect(segment.className).toContain("pointer-events-none");
      expect(segment.className).not.toContain("data-[active=true]");
      expect(segment.className).not.toContain("brightness");
      expect(segment.dataset["active"]).toBeUndefined();
    }

    // Every segment keeps the original track-base class on its container.
    for (const segment of segments) {
      expect(segment.className).toContain("bg-gray-300");
      expect(segment.className).toContain("dark:bg-[#2A2A2A]");
    }

    // Classified chapters (intro, outro): 3 colour-intensity layers with the
    // configured category `.bar` token (with its /85 /75 alpha) + opacity
    // utilities; no layer-1 blue/gray buffer/played children.
    for (const [index, token] of [
      [0, SKIP_CATEGORY_STYLE.intro.bar],
      [2, SKIP_CATEGORY_STYLE.outro.bar],
    ] as const) {
      const segment = segments[index] as HTMLElement;
      const layers = colorLayers(segment);
      expect(layers).toHaveLength(3);
      for (const layer of layers) {
        expect(layer.className).toContain(token);
        expect(layer.className).toContain("/85");
        expect(layer.className).toContain("/75");
        expect(layer.className).toContain("absolute");
        expect(layer.className).toContain("pointer-events-none");
        expect(layer.parentElement?.getAttribute("data-chapter-span")).toBe(
          "true",
        );
      }
      expect(colorState(segment, "played")?.className).toContain("opacity-100");
      expect(colorState(segment, "buffered")?.className).toContain(
        "opacity-60",
      );
      expect(colorState(segment, "unloaded")?.className).toContain(
        "opacity-30",
      );
      expect(colorState(segment, "unloaded")?.style.width).toBe("100%");
      expect(
        segment.querySelector('[data-chapter-buffer-layer="true"]'),
      ).toBeNull();
      expect(
        segment.querySelector('[data-chapter-played-layer="true"]'),
      ).toBeNull();
    }

    // Uncoloured main content: NO colour-scale layers, keeps layer 1
    // (buffer layer + played layer with original tokens).
    const mainSegment = segments[1] as HTMLElement;
    expect(colorLayers(mainSegment)).toHaveLength(0);
    const buffer = mainSegment.querySelector<HTMLElement>(
      '[data-chapter-buffer-layer="true"]',
    );
    const played = mainSegment.querySelector<HTMLElement>(
      '[data-chapter-played-layer="true"]',
    );
    expect(buffer).not.toBeNull();
    expect(played).not.toBeNull();
    expect(played?.className).toContain("bg-brand-primary");
    // Left pill cap; right edge flat so it meets the buffer/base ahead flush
    // (no rounded right cap exposing dark base corner pockets). Rounded ends
    // at chapter/rail ends come from the container's overflow-hidden
    // rounded-full clip.
    expect(played?.className).toContain("rounded-full");
    expect(played?.className).not.toContain("rounded-l-full");
    expect(played?.className).not.toContain("rounded-r-full");

    // Layer-1 base track stays continuous behind the gaps/ends (rounded-full),
    // so gap wedges/lens show track base instead of the page background.
    const root = screen.getByRole("slider");
    expect(root.className.split(" ")).toContain("bg-gray-300");
    expect(root.className.split(" ")).toContain("dark:bg-[#2A2A2A]");
    expect(root.className.split(" ")).toContain("rounded-full");
    expect(root.className.split(" ")).not.toContain("bg-transparent");
    expect(document.body.innerHTML).not.toContain("opacity-40");
    expect(document.body.innerHTML).not.toContain("brightness");
  });

  it("keeps the 21s sponsor colour and exact 2px gaps with a 2px minimum visible width", () => {
    renderRail({
      duration: 1380,
      chapters: [
        makeChapter({ title: "Part A", start: 0, end: 900, kind: null }),
        makeChapter({
          title: "Sponsor",
          start: 900,
          end: 921,
          kind: "sponsor",
        }),
        makeChapter({ title: "Part B", start: 921, end: 1380, kind: null }),
      ],
    });
    const segments = chapterSegments();
    const sponsor = segments.find(
      (el) => el.dataset["chapterKind"] === "sponsor",
    );
    const prev = segments[0];
    const next = segments[2];

    expect(sponsor).toBeDefined();
    expect(sponsor?.style.left).toMatch(/^calc\(65\.217\d*% \+ 1px\)$/);
    expect(sponsor?.style.width).toMatch(/^calc\(1\.5217\d*% - 2px\)$/);
    expect(sponsor?.style.minWidth).toBe("2px");
    const sponsorColors = colorLayers(sponsor as HTMLElement);
    expect(sponsorColors).toHaveLength(3);
    for (const layer of sponsorColors) {
      expect(layer.className).toContain(SKIP_CATEGORY_STYLE.sponsor.bar);
    }
    expect(colorLayers(prev as HTMLElement)).toHaveLength(0);
    expect(colorLayers(next as HTMLElement)).toHaveLength(0);
    expect(prev?.style.width).toMatch(/- 1px\)$/);
    expect(next?.style.left).toMatch(/\+ 1px\)$/);
  });

  it("keeps the original rail + layers without gaps/masks for no/one chapter (legacy path)", () => {
    const empty = renderRail({ duration: 100 });
    const emptyRoot = screen.getByRole("slider");
    expect(emptyRoot.className.split(" ")).toContain("bg-gray-300");
    expect(emptyRoot.className.split(" ")).toContain("dark:bg-[#2A2A2A]");
    expect(chapterSegments()).toHaveLength(0);
    expect(screen.queryAllByTestId("chapter-marker")).toHaveLength(0);
    const bufferFill = screen.getByTestId("buffer-fill");
    const fillClipper = screen.getByTestId("progress-fill")
      .parentElement as HTMLElement;
    expect(bufferFill.className.split(" ")).not.toContain("hidden");
    expect(fillClipper.className.split(" ")).not.toContain("hidden");
    expect(maskOf(bufferFill)).toBe("");
    expect(maskOf(fillClipper)).toBe("");
    expect(screen.queryByTestId("chapter-highlight-layer")).toBeNull();
    expect(screen.queryByTestId("chapter-gap-layer")).toBeNull();
    empty.unmount();

    const singleClassified = renderRail({
      duration: 100,
      chapters: [makeChapter({ start: 0, end: 100, kind: "intro" })],
    });
    expect(chapterSegments()).toHaveLength(0);
    expect(screen.queryByTestId("chapter-gap-layer")).toBeNull();
    const legacyMarkers = screen.queryAllByTestId("chapter-marker");
    expect(legacyMarkers).toHaveLength(1);
    expect(legacyMarkers[0]?.style.left).toBe("0%");
    expect(legacyMarkers[0]?.style.width).toBe("100%");
    expect(legacyMarkers[0]?.style.minWidth).toBe("");
    expect(legacyMarkers[0]?.className).toContain(
      SKIP_CATEGORY_STYLE.intro.bar,
    );
    expect(maskOf(screen.getByTestId("buffer-fill"))).toBe("");
    singleClassified.unmount();

    renderRail({
      duration: 100,
      chapters: [makeChapter({ start: 0, end: 100, kind: null })],
    });
    expect(chapterSegments()).toHaveLength(0);
    expect(screen.queryAllByTestId("chapter-marker")).toHaveLength(0);
  });

  it("keeps layer 1 clipped inside each segment; legacy full-width fill/buffer stay hidden; preview/marker layers are gap-masked; thumb stays outside with contrast ring", () => {
    renderRail({
      duration: 100,
      segments: [makeSegment({ start: 10, end: 20 })],
      chapters: THREE_CHAPTERS,
    });
    const markerLayer = screen.getByTestId("skip-marker-layer");
    const segmentLayer = screen.getByTestId("chapter-segment-layer");
    const segment = chapterSegments()[0] as HTMLElement;
    const userBand = markers()[0] as HTMLElement;
    const bufferFill = screen.getByTestId("buffer-fill");
    const fillClipper = screen.getByTestId("progress-fill")
      .parentElement as HTMLElement;
    const thumb = screen.getByTestId("seek-thumb");

    // Legacy full-width layers keep refs alive for drag but are display:none
    // in segmented mode (layer 1 is painted per segment instead).
    expect(bufferFill.className.split(" ")).toContain("hidden");
    expect(fillClipper.className.split(" ")).toContain("hidden");
    expect(markerLayer.className).toContain(
      "[mask-image:var(--chapter-gap-mask)]",
    );
    expect(maskOf(markerLayer)).toContain("transparent calc(30% - 1px)");
    expect(maskOf(markerLayer)).toContain("black calc(30% + 1px)");

    expect(segmentLayer.className).not.toContain("overflow-hidden");
    expect(segmentLayer.contains(segment)).toBe(true);
    expect(segment.className).toContain("overflow-hidden");
    expect(
      userBand.compareDocumentPosition(segmentLayer) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Thumb contrast: white thumb + thin dark ring token (repo ring-1
    // pattern with black/20), never inside a clipped segment/bar layer.
    expect(thumb.className).toContain("bg-white");
    expect(thumb.className).toContain("ring-1");
    expect(thumb.className).toContain("ring-black/20");
    expect(thumb.parentElement).toBe(screen.getByRole("slider"));
    expect(segment.contains(thumb)).toBe(false);
    expect(segmentLayer.contains(thumb)).toBe(false);
    expect(markerLayer.contains(thumb)).toBe(false);
  });

  it("grows the anchor-to-current chapter range 6→10px while the rest keep 6px; no overlay/brightness; segmented root does not scale", () => {
    renderHoverableRail({ duration: 100, chapters: THREE_CHAPTERS });
    const rail = mockRailRect();
    const segments = chapterSegments();
    const thumb = screen.getByTestId("seek-thumb");

    expect(screen.queryAllByTestId("chapter-segment-highlight")).toHaveLength(
      0,
    );
    for (const segment of segments) {
      // Real height animation (6px↔10px, centered) keeps rounded-full a true
      // circular pill radius in both states — no scaleY ellipse distortion.
      expect(segment.className).toContain("h-1.5");
      expect(segment.className).toContain("top-1/2");
      expect(segment.className).toContain("-translate-y-1/2");
      expect(segment.className).toContain("data-[hovered=true]:h-2.5");
      expect(segment.className).toContain("transition-[height]");
      expect(segment.className).toContain("duration-150");
      expect(segment.className).toContain("ease-out");
      expect(segment.className).not.toContain("scale-y-100");
      expect(segment.className).not.toContain(
        "data-[hovered=true]:scale-y-[1.6667]",
      );
      expect(segment.className).not.toContain("brightness");
    }
    expect(segments.every((s) => s.dataset["hovered"] === undefined)).toBe(
      true,
    );

    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 500, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 500, pointerId: 1 });
    });

    // playhead 0s (chapter 1) is anchor; 50% of 100s = 50s → Part A (ch2):
    // chapters 1+2 expand, chapter 3 stays 6px.
    expect(segments[1]?.dataset["hovered"]).toBe("true");
    expect(segments[0]?.dataset["hovered"]).toBe("true");
    expect(segments[2]?.dataset["hovered"]).toBeUndefined();
    expect(screen.getByTestId("seek-tooltip").textContent).toBe(
      "0:50 - Part A",
    );
    expect(rail.className.split(" ")).toContain("scale-y-100");
    expect(rail.className.split(" ")).not.toContain("scale-y-[1.6667]");
    expect(thumb.style.transform).toBe("");
    // Segmented mode has NO legacy buffer-preview overlay; the hover preview
    // is painted in the same per-segment buffer state layers.
    expect(screen.queryByTestId("buffer-preview")).toBeNull();

    // Moved to Ending: anchor ch1→ch3 expands all three.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 900, pointerId: 1 });
    });
    expect(segments[2]?.dataset["hovered"]).toBe("true");
    expect(segments[1]?.dataset["hovered"]).toBe("true");
    expect(segments[0]?.dataset["hovered"]).toBe("true");
    expect(screen.getByTestId("seek-tooltip").textContent).toBe(
      "1:30 - Ending",
    );

    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(segments.every((s) => s.dataset["hovered"] === undefined)).toBe(
      true,
    );
    expect(rail.className.split(" ")).toContain("scale-y-100");
  });

  it("hovering DIRECTLY on chapter 3 with playhead in chapter 1 expands 1-2-3 with no prior pass", () => {
    const playheadRef = { current: 10 } as RefObject<number>;
    renderHoverableRail({
      duration: 100,
      chapters: THREE_CHAPTERS,
      playheadRef,
    });
    const rail = mockRailRect();
    const hovered = () =>
      chapterSegments()
        .filter((s) => s.dataset["hovered"] === "true")
        .map((s) => s.dataset["chapterStart"]);
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 800, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 450, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hovered()).toEqual([]);
  });

  it("playhead in chapter 2 + hover chapter peeks the two-way range (1↔2), not chapter 3", () => {
    const playheadRef = { current: 45 } as RefObject<number>;
    renderHoverableRail({
      duration: 100,
      chapters: THREE_CHAPTERS,
      playheadRef,
    });
    const rail = mockRailRect();
    const hovered = () =>
      chapterSegments()
        .filter((s) => s.dataset["hovered"] === "true")
        .map((s) => s.dataset["chapterStart"]);
    // hover ch1 from playhead ch2 -> 1+2, ch3 stays 6px.
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 100, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    // hover ch2 -> only ch2.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 450, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-30"]);
    // hover ch3 -> ch2+ch3, ch1 collapses.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 800, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-30", "chapter-60"]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hovered()).toEqual([]);
  });

  it("keeps every chapter from the playhead anchor to current expanded, shrinks on reverse, expands through a boundary, and clears on leave", () => {
    renderHoverableRail({ duration: 100, chapters: THREE_CHAPTERS });
    const rail = mockRailRect();
    const segments = chapterSegments();
    const hovered = () =>
      segments
        .filter((s) => s.dataset["hovered"] === "true")
        .map((s) => s.dataset["chapterStart"]);

    // enter ch1 (10s) -> only ch1
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 100, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0"]);
    // move ch2 (45s) -> ch1+ch2
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 450, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    // move ch3 (80s) -> ch1+ch2+ch3
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 800, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    // reverse to ch2 (45s) -> ch1+ch2, ch3 collapses
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 450, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    // boundary ch2/ch3 (60s = x600) -> all ch1..ch3
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 600, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hovered()).toEqual([]);
  });

  it("anchor at ch1 then boundary ch2/ch3 expands all three, with the boundary's both neighbours 10px", () => {
    renderHoverableRail({ duration: 100, chapters: THREE_CHAPTERS });
    const rail = mockRailRect();
    const segments = chapterSegments();
    const hovered = () =>
      segments
        .filter((s) => s.dataset["hovered"] === "true")
        .map((s) => s.dataset["chapterStart"]);
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 100, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0"]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 600, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hovered()).toEqual([]);
  });

  it("pointerdown snapshots the playhead chapter as drag anchor and keeps the range expanded out of bounds", () => {
    const playheadRef = { current: 10 } as RefObject<number>;
    renderHoverableRail({
      duration: 100,
      chapters: THREE_CHAPTERS,
      playheadRef,
    });
    const rail = mockRailRect();
    const hovered = () =>
      chapterSegments()
        .filter((s) => s.dataset["hovered"] === "true")
        .map((s) => s.dataset["chapterStart"]);
    // playhead ch1; pointerdown in ch2 snapshots anchor ch1 -> 1+2.
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 450, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 450, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    // drag to ch3 -> anchor ch1..ch3 = all three.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 800, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    // drag past right edge clamps current to last -> all three remains.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 1200, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    act(() => {
      fireEvent.pointerCancel(rail, { pointerId: 1 });
    });
    expect(hovered()).toEqual([]);

    // playhead ch2; pointerdown in ch1 snapshots anchor ch2 -> 1+2 only.
    playheadRef.current = 45;
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 100, pointerId: 2 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 800, pointerId: 2 });
    });
    expect(hovered()).toEqual(["chapter-30", "chapter-60"]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 1200, pointerId: 2 });
    });
    expect(hovered()).toEqual(["chapter-30", "chapter-60"]);
    act(() => {
      fireEvent.pointerCancel(rail, { pointerId: 2 });
    });
    expect(hovered()).toEqual([]);
  });

  it("drag from ch1 to ch3 keeps 1-2-3 expanded; releasing inside re-anchors to the new playhead chapter and leave clears", () => {
    const playheadRef = { current: 0 } as RefObject<number>;
    renderHoverableRail({
      duration: 100,
      chapters: THREE_CHAPTERS,
      playheadRef,
    });
    const rail = mockRailRect();
    const hovered = () =>
      chapterSegments()
        .filter((s) => s.dataset["hovered"] === "true")
        .map((s) => s.dataset["chapterStart"]);
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 100, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0"]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 450, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 800, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30", "chapter-60"]);
    // The drag machine updates the shared playheadRef draft to the release
    // chapter before pointerup; release re-anchors to it and collapses.
    playheadRef.current = 80;
    act(() => {
      fireEvent.pointerUp(rail, { clientX: 800, pointerId: 1 });
    });
    expect(hovered()).toEqual(["chapter-60"]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hovered()).toEqual([]);
  });

  it("draws bg-white/15 2px light gaps only on boundaries where at least one side is uncoloured, above all layers and unmasked", () => {
    renderRail({
      duration: 100,
      chapters: [
        makeChapter({ title: "Main 1", start: 0, end: 30, kind: null }),
        makeChapter({ title: "Intro", start: 30, end: 60, kind: "intro" }),
        makeChapter({ title: "Outro", start: 60, end: 90, kind: "outro" }),
        makeChapter({ title: "Main 2", start: 90, end: 100, kind: null }),
      ],
    });
    const gaps = screen.queryAllByTestId("chapter-gap-highlight");
    // 30% (main|intro) and 90% (outro|main) are light; 60% (intro|outro) is
    // coloured|coloured → no light gap.
    expect(gaps).toHaveLength(2);
    expect(gaps.map((gap) => gap.style.left)).toEqual([
      "calc(30% - 1px)",
      "calc(90% - 1px)",
    ]);
    for (const gap of gaps) {
      // Uniform 2px vertical pill strip, top-most, clean white/15.
      expect(gap.className.split(" ")).toContain("bg-white/15");
      expect(gap.className).toContain("rounded-full");
      expect(gap.className).toContain("pointer-events-none");
      expect(gap.style.width).toBe("2px");
      expect(maskOf(gap)).toBe("");
      expect(gap.className).toContain("top-1/2");
      expect(gap.className).toContain("-translate-y-1/2");
      expect(gap.className).toContain("h-1.5");
      expect(gap.className).not.toContain("transition-[height]");
      expect(gap.className).not.toContain("duration-150");
      expect(gap.className).not.toContain("ease-out");
      expect(gap.className).not.toContain("h-2.5");
      expect(gap.className).not.toContain("data-[hovered=true]");
      expect(gap.className).not.toContain("scale-y");
      expect(gap.className).not.toContain("shadow");
      expect(gap.className).not.toContain("blur");
      expect(gap.className).not.toContain("gradient");
      expect(gap.className).not.toContain("ring");
      // Wider before: pseudo pill covers the full physical lens/lens gap
      // behind the full-radius segment ends (no floating 2px strip on dark).
      expect(gap.className).toContain("before:w-2");
      expect(gap.className).toContain("before:bg-white/15");
      expect(gap.className).toContain("before:rounded-full");
    }
    const layer = screen.getByTestId("chapter-gap-layer");
    const segmentLayer = screen.getByTestId("chapter-segment-layer");
    expect(layer.parentElement).toBe(screen.getByRole("slider"));
    expect(layer.className.split(" ")).not.toContain("overflow-hidden");
    expect(maskOf(layer)).toBe("");
    // The gap highlight backing paints BEHIND the full-radius segment layer:
    // segments clip the wider before: pseudo pill to the real gap/lens shape.
    expect(
      layer.compareDocumentPosition(segmentLayer) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The unloaded state of the coloured Intro next to the 30% gap is the
    // 30% opacity layer, so the light gap stays visible beside it.
    const introSegment = chapterSegments()[1] as HTMLElement;
    expect(colorState(introSegment, "unloaded")?.className).toContain(
      "opacity-30",
    );
    expect(colorState(introSegment, "unloaded")?.style.width).toBe("100%");
  });

  it("draws light gaps on uncoloured/uncoloured boundaries and none between two coloured segments", () => {
    const uncoloured = renderRail({
      duration: 100,
      chapters: [
        makeChapter({ title: "Main 1", start: 0, end: 40, kind: null }),
        makeChapter({ title: "Main 2", start: 40, end: 70, kind: null }),
        makeChapter({ title: "Main 3", start: 70, end: 100, kind: null }),
      ],
    });
    const mainGaps = screen.queryAllByTestId("chapter-gap-highlight");
    expect(mainGaps).toHaveLength(2);
    expect(mainGaps.map((gap) => gap.style.left)).toEqual([
      "calc(40% - 1px)",
      "calc(70% - 1px)",
    ]);
    for (const gap of mainGaps) {
      expect(gap.className).toContain("bg-white/15");
      expect(gap.className).toContain("rounded-full");
      expect(gap.className).toContain("h-1.5");
      expect(gap.className).not.toContain("transition-[height]");
      expect(gap.className).not.toContain("duration-150");
      expect(gap.className).not.toContain("ease-out");
      expect(gap.className).not.toContain("h-2.5");
      expect(gap.className).not.toContain("data-[hovered=true]");
      expect(gap.style.width).toBe("2px");
      expect(gap.className).not.toContain("scale-y");
      expect(gap.className).not.toContain("shadow");
      expect(gap.className).not.toContain("blur");
      expect(gap.className).not.toContain("gradient");
    }
    uncoloured.unmount();

    renderRail({
      duration: 100,
      chapters: [
        makeChapter({ title: "Intro", start: 0, end: 40, kind: "intro" }),
        makeChapter({ title: "Outro", start: 40, end: 100, kind: "outro" }),
      ],
    });
    expect(screen.queryAllByTestId("chapter-gap-highlight")).toHaveLength(0);
    expect(screen.queryByTestId("chapter-gap-layer")).toBeNull();
  });

  it("keeps gap strips fixed at 6px while adjacent segments thicken to 10px (pointer leave clears)", () => {
    renderHoverableRail({
      duration: 100,
      chapters: [
        makeChapter({ title: "Main 1", start: 0, end: 30, kind: null }),
        makeChapter({ title: "Intro", start: 30, end: 60, kind: "intro" }),
        makeChapter({ title: "Outro", start: 60, end: 90, kind: "outro" }),
        makeChapter({ title: "Main 2", start: 90, end: 100, kind: null }),
      ],
    });
    const rail = mockRailRect(1000);
    const gaps = screen.queryAllByTestId("chapter-gap-highlight");
    expect(gaps).toHaveLength(2);
    const gap30 = gaps.find((g) => g.style.left === "calc(30% - 1px)");
    const gap90 = gaps.find((g) => g.style.left === "calc(90% - 1px)");
    expect(gap30).toBeDefined();
    expect(gap90).toBeDefined();
    expect(gaps.every((g) => g.dataset["hovered"] === undefined)).toBe(true);
    expect(gaps.every((g) => g.className.includes("h-1.5"))).toBe(true);

    // Pointer inside Intro (45s): Intro thickens; gap strips stay 6px.
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 450, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 450, pointerId: 1 });
    });
    expect(chapterSegments()[1]?.dataset["hovered"]).toBe("true");
    expect(chapterSegments()[1]?.className).toContain(
      "data-[hovered=true]:h-2.5",
    );
    expect(gap30?.dataset["hovered"]).toBeUndefined();
    expect(gap30?.className).not.toContain("h-2.5");
    expect(gap90?.dataset["hovered"]).toBeUndefined();

    // Pointer on the exact 30% gap → BOTH adjacent segments thicken together.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 300, pointerId: 1 });
    });
    expect(chapterSegments()[0]?.dataset["hovered"]).toBe("true");
    expect(chapterSegments()[1]?.dataset["hovered"]).toBe("true");
    expect(chapterSegments()[2]?.dataset["hovered"]).toBeUndefined();
    expect(gap30?.dataset["hovered"]).toBeUndefined();
    expect(gap30?.className).not.toContain("h-2.5");
    expect(gap90?.dataset["hovered"]).toBeUndefined();

    // Pointer inside Outro (75s): Outro thickens; gap strips stay 6px.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 750, pointerId: 1 });
    });
    expect(chapterSegments()[2]?.dataset["hovered"]).toBe("true");
    expect(gap90?.dataset["hovered"]).toBeUndefined();
    expect(gap90?.className).not.toContain("h-2.5");
    expect(gap30?.dataset["hovered"]).toBeUndefined();

    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(
      chapterSegments().every((s) => s.dataset["hovered"] === undefined),
    ).toBe(true);
    expect(gaps.every((g) => g.dataset["hovered"] === undefined)).toBe(true);
  });

  it("does not mark a segment hovered when the pointer is over an uncovered gap", () => {
    renderHoverableRail({
      duration: 100,
      chapters: [
        makeChapter({ title: "A", start: 0, end: 40, kind: null }),
        makeChapter({ title: "B", start: 60, end: 100, kind: null }),
      ],
    });
    const rail = mockRailRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 500, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 500, pointerId: 1 });
    });
    for (const segment of chapterSegments()) {
      expect(segment.dataset["hovered"]).toBeUndefined();
    }
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("0:50");
  });
});
