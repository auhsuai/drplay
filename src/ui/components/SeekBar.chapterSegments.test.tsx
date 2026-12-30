// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SKIP_CATEGORY_STYLE } from "../../utils/skipSegments/types";
import type { ClassifiedChapter } from "../../utils/chapters/types";
import { useSkipSegmentsStore } from "../../store/skipSegmentsStore";
import en from "../../locales/en/translation.json";
import { installFakeOn, mockBarRect, renderSeekBar } from "./SeekBar.testUtils";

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

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../utils/errorLog", () => ({ captureError: captureErrorMock }));

const { fakeController } = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const fakeController = {
    on: vi.fn(),
    getDuration: vi.fn(() => 0),
    getCurrentTime: vi.fn(() => 0),
    getCurrentTrackId: vi.fn<() => string | null>(() => "track-1"),
    getBuffered: vi.fn(),
    seek: vi.fn(),
    _handlers: {} as Record<string, Handler[]>,
    _emit(event: string, payload?: unknown) {
      for (const h of fakeController._handlers[event] ?? []) h(payload);
    },
  };
  return { fakeController };
});

const OPENING: ClassifiedChapter = {
  title: "Opening",
  start: 0,
  end: 30,
  duration: 100,
  kind: "intro",
  score: 4,
  reason: "test",
};
const PART_A: ClassifiedChapter = {
  title: "Part A",
  start: 30,
  end: 60,
  duration: 100,
  kind: null,
  score: 0,
  reason: "test",
};
const ENDING: ClassifiedChapter = {
  title: "Ending",
  start: 60,
  end: 100,
  duration: 100,
  kind: "outro",
  score: 4,
  reason: "test",
};
const CHAPTERS: ClassifiedChapter[] = [OPENING, PART_A, ENDING];

function setChapters(chapters: ClassifiedChapter[] = CHAPTERS): void {
  act(() => {
    useSkipSegmentsStore.setState({ chapters });
  });
}

function chapterSegments(): HTMLElement[] {
  return screen.queryAllByTestId("chapter-segment");
}

function segmentByStart(start: number): HTMLElement {
  const segment = chapterSegments().find(
    (el) => el.dataset["chapterStartSeconds"] === String(start),
  );
  if (segment === undefined) {
    throw new Error(`chapter segment starting at ${String(start)} not found`);
  }
  return segment;
}

function chapterSpan(segment: HTMLElement): HTMLElement {
  const span = segment.querySelector<HTMLElement>('[data-chapter-span="true"]');
  if (span === null) {
    throw new Error("chapter span wrapper missing");
  }
  return span;
}

function colorRegion(
  start: number,
  state: "played" | "buffered" | "unloaded",
): HTMLElement {
  const el = colorState(start, state);
  if (el === null) throw new Error(`color state ${state} missing`);
  return el;
}

function colorLayers(start: number): HTMLElement[] {
  return Array.from(
    segmentByStart(start).querySelectorAll<HTMLElement>(
      '[data-chapter-color-layer="true"]',
    ),
  );
}

function colorState(
  start: number,
  state: "played" | "buffered" | "unloaded",
): HTMLElement | null {
  return segmentByStart(start).querySelector<HTMLElement>(
    `[data-chapter-color-state="${state}"]`,
  );
}

function playedLayer(start: number): HTMLElement {
  const layer = segmentByStart(start).querySelector<HTMLElement>(
    '[data-chapter-played-layer="true"]',
  );
  if (layer === null) throw new Error("played layer missing");
  return layer;
}

function bufferLayer(start: number): HTMLElement | null {
  return segmentByStart(start).querySelector<HTMLElement>(
    '[data-chapter-buffer-layer="true"]',
  );
}

function bufferChildren(start: number): HTMLElement[] {
  const layer = bufferLayer(start);
  if (layer === null) return [];
  return Array.from(layer.children) as HTMLElement[];
}

function mockBuffered(
  ranges: Array<[number, number]>,
  duration = 100,
  currentTime = 0,
): void {
  fakeController.getBuffered.mockReturnValue({
    duration,
    currentTime,
    buffered: {
      length: ranges.length,
      start: (i: number) => ranges[i]?.[0] ?? 0,
      end: (i: number) => ranges[i]?.[1] ?? 0,
    } as TimeRanges,
  });
}

function emitTime(currentTime: number, duration = 100): void {
  act(() => {
    fakeController._emit("timeupdate", { currentTime, duration });
  });
}

function emitDuration(duration = 100): void {
  act(() => {
    fakeController._emit("durationchange", { duration });
  });
}

function maskOf(el: HTMLElement): string {
  return el.style.getPropertyValue("--chapter-gap-mask");
}

function fillClipper(): HTMLElement {
  return screen.getByTestId("progress-fill").parentElement as HTMLElement;
}

beforeEach(() => {
  fakeController.on.mockClear();
  fakeController.getDuration.mockClear();
  fakeController.getCurrentTime.mockClear();
  fakeController.getCurrentTrackId.mockClear();
  fakeController.getBuffered.mockClear();
  fakeController.seek.mockReset();
  captureErrorMock.mockClear();
  installFakeOn(fakeController);
  fakeController.getDuration.mockReturnValue(0);
  fakeController.getCurrentTrackId.mockReturnValue("track-1");
  mockBuffered([]);
  fakeController._handlers = {};
  useSkipSegmentsStore.setState({ chapters: [] });
});

afterEach(() => {
  cleanup();
  fakeController._handlers = {};
  useSkipSegmentsStore.setState({ chapters: [] });
  vi.restoreAllMocks();
});

describe("SeekBar chapter segments — 2 layers, 3-state colours, no active overlay", () => {
  it("has NO active/hover highlight overlay anymore; time ticks move coloured played regions and layer-1 played widths", () => {
    setChapters();
    renderSeekBar(fakeController);
    emitDuration(100);
    emitTime(45, 100);

    expect(screen.queryByTestId("chapter-highlight-layer")).toBeNull();
    expect(screen.queryAllByTestId("chapter-segment-highlight")).toHaveLength(
      0,
    );
    for (const segment of chapterSegments()) {
      expect(segment.dataset["active"]).toBeUndefined();
      expect(segment.dataset["hovered"]).toBeUndefined();
      expect(segment.className).not.toContain("data-[active=true]");
      expect(segment.className).not.toContain("brightness");
      expect(segment.className).not.toContain("opacity-40");
    }
    expect(document.body.innerHTML).not.toContain("opacity-40");
    expect(document.body.innerHTML).not.toContain("brightness");

    // Coloured intro/outro: played colour-region widths; uncoloured Part A:
    // layer-1 played width. Intro full, Part A half, Ending empty.
    expect(colorRegion(0, "played").style.width).toBe("100%");
    expect(Number.parseFloat(playedLayer(30).style.width)).toBeCloseTo(
      ((45 - 30) / 30) * 100,
      5,
    );
    expect(colorRegion(60, "played").style.width).toBe("0%");
  });

  it("shows 3 intensity states inside one classified segment (played 100 / buffer-ahead 60 / unloaded 30) while uncoloured keeps layer 1", () => {
    setChapters([
      { ...OPENING, title: "Opening", start: 0, end: 100, kind: "intro" },
      { ...PART_A, title: "Part A", start: 100, end: 200, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(200);
    mockBuffered([[0, 60]], 200, 20);
    emitTime(20, 200);
    act(() => {
      fakeController._emit("progress");
    });

    // Classified segment [0,100]: playhead 20% → played [0,20], buffered-ahead
    // [20,60], unloaded [60,100]. All three use the exact category bar token
    // with the existing opacity utilities.
    const intro = segmentByStart(0);
    const layers = colorLayers(0);
    expect(layers).toHaveLength(3);
    for (const layer of layers) {
      expect(layer.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
      expect(layer.className).toContain("pointer-events-none");
      expect(layer.parentElement).toBe(chapterSpan(intro));
      expect(layer.className).not.toContain("opacity-40");
    }
    const played = colorState(0, "played") as HTMLElement;
    const buffered = colorState(0, "buffered") as HTMLElement;
    const unloaded = colorState(0, "unloaded") as HTMLElement;
    expect(played.className).toContain("opacity-100");
    expect(buffered.className).toContain("opacity-60");
    expect(unloaded.className).toContain("opacity-30");
    expect(played.style.left).toBe("0%");
    expect(played.style.width).toBe("20%");
    expect(buffered.style.left).toBe("20%");
    expect(buffered.style.width).toBe("40%");
    expect(unloaded.style.left).toBe("60%");
    expect(unloaded.style.width).toBe("40%");
    // Buffer-ahead never starts before the playhead.
    expect(Number.parseFloat(buffered.style.left)).toBeGreaterThanOrEqual(
      Number.parseFloat(played.style.width),
    );
    // Classified segments do not paint layer-1 blue/gray children underneath
    // the colour scale (avoids blue/gray bleed through the alpha token).
    expect(bufferLayer(0)).toBeNull();
    expect(
      intro.querySelector('[data-chapter-played-layer="true"]'),
    ).toBeNull();

    // Uncoloured main segment: no colour-scale layers; layer 1 untouched.
    expect(colorLayers(100)).toHaveLength(0);
    const mainCls = segmentByStart(100).className.split(" ");
    expect(mainCls).toContain("bg-gray-300");
    expect(mainCls).toContain("dark:bg-[#2A2A2A]");
    expect(bufferLayer(100)).not.toBeNull();
    expect(bufferChildren(100)).toHaveLength(0);
    expect(playedLayer(100).style.width).toBe("0%");
    expect(playedLayer(100).className).toContain("bg-brand-primary");
    expect(playedLayer(100).className).toContain("rounded-full");
    expect(playedLayer(100).className).not.toContain("rounded-l-full");
    expect(playedLayer(100).className).not.toContain("rounded-r-full");
  });

  it("keeps the buffer-ahead colour region clipped at the playhead and recalculates on seek back/forward (no buffer behind playhead)", () => {
    setChapters([
      { ...OPENING, title: "Opening", start: 0, end: 100, kind: "intro" },
      { ...PART_A, title: "Part A", start: 100, end: 200, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(200);
    mockBuffered([[0, 60]], 200, 50);
    emitTime(50, 200);
    act(() => {
      fakeController._emit("progress");
    });

    // Playhead 50: played [0,50], buffered-ahead [50,60], unloaded [60,100].
    expect(colorRegion(0, "played").style.width).toBe("50%");
    expect(colorRegion(0, "buffered").style.left).toBe("50%");
    expect(colorRegion(0, "buffered").style.width).toBe("10%");
    expect(colorState(0, "unloaded")?.style.left).toBe("60%");
    expect(colorState(0, "unloaded")?.style.width).toBe("40%");

    // Seek back to 20 into the buffered range: buffer shows [20,60], never
    // behind the new playhead and never the old [50,60]-only window.
    emitTime(20, 200);
    expect(colorRegion(0, "played").style.width).toBe("20%");
    expect(colorRegion(0, "buffered").style.left).toBe("20%");
    expect(colorRegion(0, "buffered").style.width).toBe("40%");
    expect(colorState(0, "unloaded")?.style.left).toBe("60%");
    expect(colorState(0, "unloaded")?.style.width).toBe("40%");
    expect(
      Number.parseFloat(colorRegion(0, "buffered").style.left),
    ).toBeGreaterThanOrEqual(
      Number.parseFloat(colorRegion(0, "played").style.width),
    );

    // Seek forward past the buffered end (65): no buffer-ahead region at all;
    // unloaded starts exactly at the new playhead.
    emitTime(65, 200);
    expect(colorRegion(0, "played").style.width).toBe("65%");
    expect(colorRegion(0, "buffered").style.left).toBe("65%");
    expect(colorRegion(0, "buffered").style.width).toBe("0%");
    expect(colorState(0, "unloaded")?.style.left).toBe("65%");
    expect(colorState(0, "unloaded")?.style.width).toBe("35%");
  });

  it("applies the category bar token to classified segments, leaves main uncoloured, and keeps layer-1 tokens unchanged", () => {
    setChapters([
      { ...OPENING, title: "Opening", start: 0, end: 25, kind: "intro" },
      { ...PART_A, title: "Part A", start: 25, end: 50, kind: null },
      {
        ...OPENING,
        title: "Sponsor",
        start: 50,
        end: 70,
        kind: "sponsor",
      },
      { ...ENDING, title: "Ending", start: 70, end: 100, kind: "outro" },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 50]], 100, 10);
    emitTime(10, 100);
    act(() => {
      fakeController._emit("progress");
    });

    // Classified chapters: 3 colour layers with their exact category token.
    for (const [start, token] of [
      [0, SKIP_CATEGORY_STYLE.intro.bar],
      [50, SKIP_CATEGORY_STYLE.sponsor.bar],
      [70, SKIP_CATEGORY_STYLE.outro.bar],
    ] as const) {
      const layers = colorLayers(start);
      expect(layers).toHaveLength(3);
      for (const layer of layers) {
        expect(layer.className).toContain(token);
      }
      expect(colorState(start, "played")?.className).toContain("opacity-100");
      expect(colorState(start, "buffered")?.className).toContain("opacity-60");
      expect(colorState(start, "unloaded")?.className).toContain("opacity-30");
      expect(
        colorLayers(start).every(
          (l) => l.parentElement === chapterSpan(segmentByStart(start)),
        ),
      ).toBe(true);
    }
    // Intro (classified, [0,25]): playhead 10/25 = 40%; buffered fills to end.
    expect(colorRegion(0, "played").style.width).toBe("40%");
    expect(colorRegion(0, "buffered").style.left).toBe("40%");
    expect(colorRegion(0, "buffered").style.width).toBe("60%");
    // Sponsor/Ending have no buffered data in their spans.
    expect(colorRegion(50, "played").style.width).toBe("0%");
    expect(colorRegion(50, "buffered").style.width).toBe("0%");
    expect(colorState(50, "unloaded")?.style.width).toBe("100%");
    expect(colorState(70, "unloaded")?.style.width).toBe("100%");

    // Main content [25,50]: no colour layers; layer-1 base + buffer tokens.
    expect(colorLayers(25)).toHaveLength(0);
    const mainCls = segmentByStart(25).className.split(" ");
    expect(mainCls).toContain("bg-gray-300");
    expect(mainCls).toContain("dark:bg-[#2A2A2A]");
    const mainBuffer = bufferChildren(25);
    expect(mainBuffer).toHaveLength(1);
    expect(mainBuffer[0]?.style.left).toBe("0%");
    expect(mainBuffer[0]?.style.width).toBe("100%");
    expect(mainBuffer[0]?.className).toContain("bg-gray-400");
    expect(mainBuffer[0]?.className).toContain("dark:bg-gray-500");
    expect(playedLayer(25).className).toContain("bg-brand-primary");
    expect(playedLayer(25).className).toContain("rounded-full");
    expect(playedLayer(25).className).not.toContain("rounded-l-full");
    expect(playedLayer(25).className).not.toContain("rounded-r-full");
    expect(playedLayer(25).style.width).toBe("0%");

    // Legacy full-width layers hidden in segmented mode (layer 1 is per-segment).
    expect(screen.getByTestId("buffer-fill").className.split(" ")).toContain(
      "hidden",
    );
    expect(fillClipper().className.split(" ")).toContain("hidden");

    // White thumb with a thin dark ring for contrast on bright segment colours.
    const thumb = screen.getByTestId("seek-thumb");
    expect(thumb.className).toContain("bg-white");
    expect(thumb.className).toContain("ring-1");
    expect(thumb.className).toContain("ring-black/20");
    expect(thumb.parentElement).toBe(screen.getByRole("slider"));
  });

  it("keeps a classified segment at full intensity after it is played through, while uncoloured shows layer-1 blue played fill", () => {
    setChapters([
      { ...OPENING, start: 0, end: 40 },
      { ...PART_A, start: 40, end: 70 },
      { ...ENDING, start: 70, end: 100 },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    emitTime(80, 100);

    // Intro is fully played: colour stays at 100% intensity, no colour state
    // layers left for buffer/unloaded.
    expect(colorState(0, "played")?.className).toContain(
      SKIP_CATEGORY_STYLE.intro.bar,
    );
    expect(colorRegion(0, "played").style.width).toBe("100%");
    expect(colorRegion(0, "buffered").style.width).toBe("0%");
    expect(colorState(0, "unloaded")?.style.width).toBe("0%");
    // Main content (uncoloured) is fully played → layer-1 blue fill.
    expect(colorLayers(40)).toHaveLength(0);
    expect(playedLayer(40).style.width).toBe("100%");
    expect(playedLayer(40).className).toContain("bg-brand-primary");
    // Outro is partially played: played 33.33%, unloaded the rest.
    expect(
      Number.parseFloat(colorRegion(70, "played").style.width),
    ).toBeCloseTo((10 / 30) * 100, 5);
    expect(colorState(70, "unloaded")?.style.left).toBe(
      `${String((10 / 30) * 100)}%`,
    );
    expect(colorState(70, "unloaded")?.className).toContain(
      SKIP_CATEGORY_STYLE.outro.bar,
    );
  });

  it("clips layers to each segment, keeps 2px gaps across played/buffered/unplayed boundaries, and clips uncoloured layer-1 buffer at the playhead", () => {
    setChapters([
      { ...OPENING, start: 0, end: 40 },
      { ...PART_A, start: 40, end: 70 },
      { ...ENDING, start: 70, end: 100 },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 60]], 100, 50);
    emitTime(50, 100);
    act(() => {
      fakeController._emit("progress");
    });

    // Intro (classified, [0,40]) fully played: played 100%, no buffer/unloaded.
    expect(colorRegion(0, "played").style.width).toBe("100%");
    expect(colorRegion(0, "buffered").style.width).toBe("0%");
    expect(colorState(0, "unloaded")?.style.width).toBe("0%");
    expect(bufferLayer(0)).toBeNull();

    // Part A (uncoloured, [40,70]): local playhead 10/30 = 33.33%; buffered
    // [0,60] clipped to segment [0,20] then clipped at local playhead → [10,20].
    expect(Number.parseFloat(playedLayer(40).style.width)).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    const seg1Buffer = bufferChildren(40);
    expect(seg1Buffer).toHaveLength(1);
    expect(Number.parseFloat(seg1Buffer[0]?.style.left ?? "")).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(seg1Buffer[0]?.style.width ?? "")).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    expect(
      Number.parseFloat(seg1Buffer[0]?.style.left ?? ""),
    ).toBeGreaterThanOrEqual(Number.parseFloat(playedLayer(40).style.width));
    expect(seg1Buffer[0]?.className).toContain("bg-gray-400");
    expect(seg1Buffer[0]?.className).toContain("dark:bg-gray-500");

    // Ending (classified, [70,100]): no buffer reached it; unloaded 100%.
    expect(colorRegion(70, "played").style.width).toBe("0%");
    expect(colorRegion(70, "buffered").style.width).toBe("0%");
    expect(colorState(70, "unloaded")?.style.width).toBe("100%");
    expect(bufferLayer(70)).toBeNull();

    // Every child lives inside its segment's overflow-hidden box, so nothing
    // paints across the 2px boundary gap.
    const seg0 = segmentByStart(0);
    const seg1 = segmentByStart(40);
    expect(seg0.className).toContain("overflow-hidden");
    expect(seg1.className).toContain("overflow-hidden");
    expect(seg0.style.width).toBe("calc(40% - 1px)");
    expect(seg1.style.left).toBe("calc(40% + 1px)");
    expect(seg1.style.width).toBe("calc(30% - 2px)");
    expect(seg1Buffer[0]?.closest('[data-chapter-segment="true"]')).toBe(seg1);
    expect(playedLayer(40).parentElement).toBe(chapterSpan(seg1));
    expect(screen.getByTestId("buffer-fill").className.split(" ")).toContain(
      "hidden",
    );
    expect(fillClipper().className.split(" ")).toContain("hidden");
  });

  it("keeps 2px gaps on unplayed boundaries and the short sponsor chapter visible", () => {
    setChapters([
      { ...OPENING, title: "Part A", start: 0, end: 900, kind: null },
      {
        ...OPENING,
        title: "Sponsor",
        start: 900,
        end: 921,
        kind: "sponsor",
      },
      { ...ENDING, title: "Part B", start: 921, end: 1380, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(1380);
    emitTime(100, 1380);

    const rail = screen.getByRole("slider");
    expect(rail.className.split(" ")).toContain("bg-gray-300");
    expect(rail.className.split(" ")).toContain("dark:bg-[#2A2A2A]");
    expect(rail.className.split(" ")).not.toContain("bg-transparent");
    const sponsor = segmentByStart(900);
    expect(sponsor.style.width).toMatch(/^calc\(1\.5217\d*% - 2px\)$/);
    expect(sponsor.style.left).toMatch(/^calc\(65\.217\d*% \+ 1px\)$/);
    expect(sponsor.style.minWidth).toBe("2px");
    const sponsorLayers = colorLayers(900);
    expect(sponsorLayers).toHaveLength(3);
    for (const layer of sponsorLayers) {
      expect(layer.className).toContain(SKIP_CATEGORY_STYLE.sponsor.bar);
    }
    expect(colorLayers(0)).toHaveLength(0);
    expect(colorLayers(921)).toHaveLength(0);
    expect(segmentByStart(0).className).toContain("bg-gray-300");
    expect(segmentByStart(921).className).toContain("bg-gray-300");
    expect(sponsor.className).toContain("overflow-hidden");
  });

  it("updates hovered/thick segment, colour regions and layer-1 played widths during drag without snapping seeks to chapter starts", () => {
    setChapters();
    renderSeekBar(fakeController);
    emitDuration(100);
    const rail = mockBarRect(); // 200px wide, duration 100s → 1px = 0.5s

    act(() => {
      fireEvent.pointerDown(rail, { clientX: 40, pointerId: 1 }); // 20s
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
    expect(chapterSegments()[0]?.dataset["hovered"]).toBe("true");
    expect(chapterSegments()[1]?.dataset["hovered"]).toBeUndefined();
    expect(chapterSegments()[0]?.dataset["active"]).toBeUndefined();

    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 }); // 50s
    });
    expect(chapterSegments()[1]?.dataset["hovered"]).toBe("true");
    // Anchor was ch1 at pointerdown: ch1 stays expanded showing drag range 1→2.
    expect(chapterSegments()[0]?.dataset["hovered"]).toBe("true");
    expect(colorRegion(0, "played").style.width).toBe("100%");
    expect(Number.parseFloat(playedLayer(30).style.width)).toBeCloseTo(
      (20 / 30) * 100,
      5,
    );
    expect(colorRegion(60, "played").style.width).toBe("0%");
    expect(rail.className.split(" ")).toContain("scale-y-100");
    expect(rail.className.split(" ")).not.toContain("scale-y-[1.6667]");
    expect(screen.queryByTestId("chapter-highlight-layer")).toBeNull();

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(50);

    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(chapterSegments()[1]?.dataset["hovered"]).toBeUndefined();
    expect(chapterSegments()[0]?.dataset["hovered"]).toBeUndefined();
  });
});

describe("SeekBar chapter segments — disconnected buffer policy (contiguous run at playhead only)", () => {
  it("hides disconnected buffered ranges in future segments while keeping only the run at the playhead (including coloured segments)", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
      { ...PART_A, title: "Main 2", start: 30, end: 60, kind: null },
      { ...OPENING, title: "Intro", start: 60, end: 100, kind: "intro" },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered(
      [
        [0, 30],
        [60, 90],
      ],
      100,
      20,
    );
    emitTime(20, 100);
    act(() => {
      fakeController._emit("progress");
    });

    // Main 1 [0,30]: contiguous run [20,30] → local left 66.67%, width 33.33%.
    const first = bufferChildren(0);
    expect(first).toHaveLength(1);
    expect(Number.parseFloat(first[0]?.style.left ?? "")).toBeCloseTo(
      (20 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(first[0]?.style.width ?? "")).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    // Main 2 [30,60]: nothing buffered contiguously from playhead 20.
    expect(bufferChildren(30)).toHaveLength(0);
    // Coloured Intro [60,100]: the disconnected [60,90] range must NOT leak
    // into the colour scale or paint a gray buffer child behind it.
    expect(bufferLayer(60)).toBeNull();
    expect(colorRegion(60, "played").style.width).toBe("0%");
    expect(colorRegion(60, "buffered").style.width).toBe("0%");
    expect(colorRegion(60, "buffered").style.left).toBe("0%");
    expect(colorState(60, "unloaded")?.style.left).toBe("0%");
    expect(colorState(60, "unloaded")?.style.width).toBe("100%");

    // The disconnected range must not affect the light gap at the 60%
    // boundary either: frontier is [0,30]'s end (30), so 60% stays light.
    const gap60 = screen
      .queryAllByTestId("chapter-gap-highlight")
      .find((g) => g.style.left === "calc(60% - 1px)");
    expect(gap60?.style.display).not.toBe("none");

    // Seek forward to 70 (inside [60,90]): now only [70,90] shows, in the
    // coloured Intro segment [60,100].
    emitTime(70, 100);
    act(() => {
      fakeController._emit("progress");
    });
    expect(bufferChildren(0)).toHaveLength(0);
    expect(bufferChildren(30)).toHaveLength(0);
    expect(
      Number.parseFloat(colorRegion(60, "played").style.width),
    ).toBeCloseTo((10 / 40) * 100, 5);
    expect(
      Number.parseFloat(colorRegion(60, "buffered").style.left),
    ).toBeCloseTo((10 / 40) * 100, 5);
    expect(
      Number.parseFloat(colorRegion(60, "buffered").style.width),
    ).toBeCloseTo((20 / 40) * 100, 5);
    expect(
      Number.parseFloat(colorState(60, "unloaded")?.style.left ?? ""),
    ).toBeCloseTo((30 / 40) * 100, 5);
    // Buffer crosses the 60% boundary now → its light gap is off.
    expect(
      screen
        .queryAllByTestId("chapter-gap-highlight")
        .find((g) => g.style.left === "calc(60% - 1px)")?.style.display,
    ).toBe("none");

    // Seek back into the uncovered gap (40): every buffer segment disappears.
    emitTime(40, 100);
    act(() => {
      fakeController._emit("progress");
    });
    expect(bufferChildren(0)).toHaveLength(0);
    expect(bufferChildren(30)).toHaveLength(0);
    expect(colorRegion(60, "buffered").style.width).toBe("0%");
    expect(colorState(60, "unloaded")?.style.width).toBe("100%");
  });

  it("merges contiguous buffered ranges (end == next start) into a continuous run from playhead to loaded end", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
      { ...PART_A, title: "Main 2", start: 30, end: 60, kind: null },
      { ...OPENING, title: "Intro", start: 60, end: 100, kind: "intro" },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered(
      [
        [0, 30],
        [30, 60],
      ],
      100,
      20,
    );
    emitTime(20, 100);
    act(() => {
      fakeController._emit("progress");
    });

    // Main 1: [20,30]; Main 2: [30,60] fully buffered (no fake gap at 30).
    const first = bufferChildren(0);
    expect(first).toHaveLength(1);
    expect(Number.parseFloat(first[0]?.style.left ?? "")).toBeCloseTo(
      (20 / 30) * 100,
      5,
    );
    const second = bufferChildren(30);
    expect(second).toHaveLength(1);
    expect(second[0]?.style.left).toBe("0%");
    expect(second[0]?.style.width).toBe("100%");
    // Intro starts at 60: no contiguous buffer beyond 60.
    expect(colorRegion(60, "buffered").style.width).toBe("0%");
    expect(colorState(60, "unloaded")?.style.width).toBe("100%");
  });
});

describe("SeekBar chapter segments — light gap highlight at boundaries", () => {
  function gapHighlights(): HTMLElement[] {
    return screen.queryAllByTestId("chapter-gap-highlight");
  }

  function visibleGapLefts(): string[] {
    return gapHighlights()
      .filter((gap) => gap.style.display !== "none")
      .map((gap) => gap.style.left);
  }

  it("draws bg-white/15 light strips behind the rounded segment containers on uncoloured/uncoloured boundaries, unmasked", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 40, kind: null },
      { ...PART_A, title: "Main 2", start: 40, end: 70, kind: null },
      { ...PART_A, title: "Main 3", start: 70, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);

    const gaps = gapHighlights();
    expect(gaps).toHaveLength(2);
    expect(gaps.map((g) => g.style.left)).toEqual([
      "calc(40% - 1px)",
      "calc(70% - 1px)",
    ]);
    for (const gap of gaps) {
      // Uniform 2px vertical pill, clean white/15, no blob/shadow/blur.
      expect(gap.className.split(" ")).toContain("bg-white/15");
      expect(gap.className).toContain("rounded-full");
      expect(gap.className).toContain("pointer-events-none");
      expect(gap.style.width).toBe("2px");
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
    }
    const layer = screen.getByTestId("chapter-gap-layer");
    const segmentLayer = screen.getByTestId("chapter-segment-layer");
    expect(layer.parentElement).toBe(screen.getByRole("slider"));
    expect(layer.contains(segmentLayer)).toBe(false);
    expect(layer.className.split(" ")).not.toContain("overflow-hidden");
    expect(maskOf(layer)).toBe("");
    expect(gapHighlights().every((g) => maskOf(g) === "")).toBe(true);
    // Gap highlight backing paints BEFORE the segment layer; segments keep
    // full pill radius and clip the wider before: pseudo pill to the gap lens.
    expect(
      layer.compareDocumentPosition(segmentLayer) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("draws a light gap when exactly one side is coloured, and NO light gap between two coloured segments", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
      { ...OPENING, title: "Intro", start: 30, end: 60, kind: "intro" },
      { ...ENDING, title: "Outro", start: 60, end: 90, kind: "outro" },
      { ...PART_A, title: "Main 2", start: 90, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);

    const gaps = gapHighlights();
    // Boundary 30 (main|intro) and 90 (outro|main) are light; 60 (intro|outro)
    // is coloured|coloured → no light gap.
    expect(gaps).toHaveLength(2);
    expect(gaps.map((g) => g.style.left)).toEqual([
      "calc(30% - 1px)",
      "calc(90% - 1px)",
    ]);
    expect(gaps.some((g) => g.style.left === "calc(60% - 1px)")).toBe(false);
    for (const gap of gaps) {
      expect(gap.className.split(" ")).toContain("bg-white/15");
      expect(gap.className).toContain("rounded-full");
      expect(gap.style.width).toBe("2px");
    }
    // The light gap at 30% stays visible next to the coloured intro's palest
    // state (unloaded opacity-30 at playhead 0).
    expect(colorState(30, "unloaded")?.className).toContain("opacity-30");
    expect(colorState(30, "unloaded")?.style.width).toBe("100%");
    const layer = screen.getByTestId("chapter-gap-layer");
    expect(layer.className.split(" ")).not.toContain("overflow-hidden");
    expect(maskOf(layer)).toBe("");
  });

  it("does not draw any light gap for the legacy no-chapter path", () => {
    renderSeekBar(fakeController);
    emitDuration(100);
    expect(gapHighlights()).toHaveLength(0);
    expect(screen.queryByTestId("chapter-gap-layer")).toBeNull();
  });

  it("keeps gap strips at fixed 6px (no hover growth) while adjacent segments thicken to 10px", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
      { ...OPENING, title: "Intro", start: 30, end: 60, kind: "intro" },
      { ...ENDING, title: "Outro", start: 60, end: 90, kind: "outro" },
      { ...PART_A, title: "Main 2", start: 90, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    const gaps = gapHighlights();
    expect(gaps).toHaveLength(2);
    for (const gap of gaps) {
      expect(gap.className).toContain("h-1.5");
      expect(gap.className).not.toContain("h-2.5");
      expect(gap.dataset["hovered"]).toBeUndefined();
      expect(gap.dataset["bothHovered"]).toBeUndefined();
    }
    const gap30 = gaps.find((g) => g.style.left === "calc(30% - 1px)");
    const gap90 = gaps.find((g) => g.style.left === "calc(90% - 1px)");

    const rail = mockBarRect(); // 200px → 1px = 0.5s; 30% boundary = 60px
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 90, pointerId: 1 }); // 45s intro
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 90, pointerId: 1 });
    });
    expect(segmentByStart(30).dataset["hovered"]).toBe("true");
    expect(segmentByStart(30).className).toContain("data-[hovered=true]:h-2.5");
    // Gap strips never carry hover state / never grow; the rounded segment
    // pill shapes the gap edge.
    expect(gap30?.className).toContain("h-1.5");
    expect(gap30?.className).not.toContain("h-2.5");
    expect(gap30?.dataset["hovered"]).toBeUndefined();
    expect(gap30?.dataset["bothHovered"]).toBeUndefined();
    expect(gap90?.dataset["hovered"]).toBeUndefined();

    // Pointer on the exact 30% gap (60px): BOTH neighbour segments thicken.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 60, pointerId: 1 });
    });
    expect(segmentByStart(0).dataset["hovered"]).toBe("true");
    expect(segmentByStart(30).dataset["hovered"]).toBe("true");
    expect(segmentByStart(60).dataset["hovered"]).toBeUndefined();
    expect(gap30?.dataset["hovered"]).toBeUndefined();
    expect(gap30?.dataset["bothHovered"]).toBeUndefined();

    // Drag into Outro (65s / 130px): single-side segment hover.
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 130, pointerId: 1 });
    });
    expect(segmentByStart(60).dataset["hovered"]).toBe("true");
    expect(gap90?.className).toContain("h-1.5");
    expect(gap90?.dataset["hovered"]).toBeUndefined();
    expect(gap30?.dataset["hovered"]).toBeUndefined();

    act(() => {
      fireEvent.pointerMove(rail, { clientX: 130, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 130, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(gaps.every((g) => g.className.includes("h-1.5"))).toBe(true);
    expect(gaps.every((g) => g.dataset["hovered"] === undefined)).toBe(true);
  });

  it("turns a light gap off when BUFFER crosses it and keeps it on ahead of the buffer", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 40, kind: null },
      { ...PART_A, title: "Main 2", start: 40, end: 70, kind: null },
      { ...PART_A, title: "Main 3", start: 70, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 50]], 100, 20);
    emitTime(20, 100);
    act(() => {
      fakeController._emit("progress");
    });

    // Buffer ahead covers [20,50]: crosses the 40% boundary (off), does not
    // reach the 70% boundary (still on).
    expect(visibleGapLefts()).toEqual(["calc(70% - 1px)"]);
    expect(
      gapHighlights().find((g) => g.style.left === "calc(40% - 1px)")?.style
        .display,
    ).toBe("none");

    // Buffer grows past the 70% boundary on a `progress` event (no time
    // change, no re-render): the 70% light gap turns off immediately.
    mockBuffered([[0, 80]], 100, 20);
    act(() => {
      fakeController._emit("progress");
    });
    expect(visibleGapLefts()).toEqual([]);

    // Seeking forward past both boundaries (played fill crosses them) keeps
    // both light gaps off; seeking back re-evaluates against buffer/playhead.
    mockBuffered([[0, 50]], 100, 80);
    emitTime(80, 100);
    act(() => {
      fakeController._emit("progress");
    });
    expect(visibleGapLefts()).toEqual([]);
    emitTime(20, 100);
    // Playhead 20 with buffered [0,50]: 40% still buffer-covered, 70% free.
    expect(visibleGapLefts()).toEqual(["calc(70% - 1px)"]);
  });

  it("turns a light gap off when PLAYED fill crosses it and back on after seeking back", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 40, kind: null },
      { ...PART_A, title: "Main 2", start: 40, end: 70, kind: null },
      { ...PART_A, title: "Main 3", start: 70, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    emitTime(20, 100);
    expect(visibleGapLefts()).toEqual(["calc(40% - 1px)", "calc(70% - 1px)"]);

    // Playhead 45 crosses the 40% boundary → only 70% stays light.
    emitTime(45, 100);
    expect(visibleGapLefts()).toEqual(["calc(70% - 1px)"]);

    // Playhead 80 crosses both boundaries → no light gaps.
    emitTime(80, 100);
    expect(visibleGapLefts()).toEqual([]);

    // Seek back before both boundaries → both light gaps return.
    emitTime(10, 100);
    expect(visibleGapLefts()).toEqual(["calc(40% - 1px)", "calc(70% - 1px)"]);
  });
});

describe("SeekBar chapter segments — hover expansion paints full 10px with the right layer", () => {
  it("coloured hovered segment: all 3 colour states live inside the scaled container with correct intensity", () => {
    setChapters([
      { ...OPENING, title: "Opening", start: 0, end: 30, kind: "intro" },
      { ...PART_A, title: "Part A", start: 30, end: 60, kind: null },
      { ...ENDING, title: "Ending", start: 60, end: 100, kind: "outro" },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 20]], 100, 10);
    emitTime(10, 100);
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 20, pointerId: 1 }); // 10s intro
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 20, pointerId: 1 });
    });

    const intro = segmentByStart(0);
    expect(intro.dataset["hovered"]).toBe("true");
    // Real height 6px→10px keeps rounded-full a true pill radius (no scaleY
    // radius distortion); all 3 colour states inside the same clipped box.
    expect(intro.className).toContain("data-[hovered=true]:h-2.5");
    expect(intro.className).not.toContain("scale-y");
    const played = colorState(0, "played") as HTMLElement;
    const buffered = colorState(0, "buffered") as HTMLElement;
    const unloaded = colorState(0, "unloaded") as HTMLElement;
    expect(played.parentElement).toBe(chapterSpan(intro));
    expect(buffered.parentElement).toBe(chapterSpan(intro));
    expect(unloaded.parentElement).toBe(chapterSpan(intro));
    expect(played.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(played.className).toContain("opacity-100");
    expect(buffered.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(buffered.className).toContain("opacity-60");
    expect(unloaded.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(unloaded.className).toContain("opacity-30");
    expect(Number.parseFloat(colorRegion(0, "played").style.width)).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    expect(
      Number.parseFloat(colorRegion(0, "buffered").style.left),
    ).toBeCloseTo((10 / 30) * 100, 5);
    expect(
      Number.parseFloat(colorRegion(0, "buffered").style.width),
    ).toBeCloseTo(((20 - 10) / 30) * 100, 5);
    expect(Number.parseFloat(unloaded.style.left)).toBeCloseTo(
      (20 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(unloaded.style.width)).toBeCloseTo(
      ((30 - 20) / 30) * 100,
      5,
    );
    expect(screen.getByTestId("seek-tooltip").textContent).toBe(
      "0:10 - Opening",
    );
    expect(screen.queryByTestId("chapter-highlight-layer")).toBeNull();
  });

  it("uncoloured hovered segment: base + buffer + played layers are all inside the same scaled container (played/buffer/unplayed)", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 40, kind: null },
      { ...PART_A, title: "Main 2", start: 40, end: 70, kind: null },
      { ...PART_A, title: "Main 3", start: 70, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 60]], 100, 45);
    emitTime(45, 100);
    act(() => {
      fakeController._emit("progress");
    });
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 100, pointerId: 1 }); // 50s seg1
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });

    // No colour layers at all.
    for (const start of [0, 40, 70]) {
      expect(colorLayers(start)).toHaveLength(0);
    }
    const seg0 = segmentByStart(0); // fully played
    const seg1 = segmentByStart(40); // buffer + partial played (hovered)
    const seg2 = segmentByStart(70); // unplayed
    for (const seg of [seg0, seg1, seg2]) {
      expect(seg.className).toContain("bg-gray-300");
      expect(seg.className).toContain("dark:bg-[#2A2A2A]");
      expect(seg.className).toContain("overflow-hidden");
      expect(seg.className).toContain("data-[hovered=true]:h-2.5");
      expect(seg.className).not.toContain("scale-y");
      // Played + buffer layers are children of the thickened container.
      const played = seg.querySelector<HTMLElement>(
        '[data-chapter-played-layer="true"]',
      );
      const buffer = seg.querySelector<HTMLElement>(
        '[data-chapter-buffer-layer="true"]',
      );
      expect(played?.parentElement).toBe(chapterSpan(seg));
      expect(buffer?.parentElement).toBe(chapterSpan(seg));
    }
    expect(playedLayer(0).style.width).toBe("100%");
    // Fully played local segment drops its buffer children.
    expect(bufferChildren(0)).toHaveLength(0);

    expect(seg1.dataset["hovered"]).toBe("true");
    expect(Number.parseFloat(playedLayer(40).style.width)).toBeCloseTo(
      (5 / 30) * 100,
      5,
    );
    const seg1Buffer = bufferChildren(40);
    expect(seg1Buffer).toHaveLength(1);
    // local playhead 5/30 = 16.67%; buffered ahead to 20/30 = 66.67%.
    expect(Number.parseFloat(seg1Buffer[0]?.style.left ?? "")).toBeCloseTo(
      (5 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(seg1Buffer[0]?.style.width ?? "")).toBeCloseTo(
      ((20 - 5) / 30) * 100,
      5,
    );
    expect(seg1Buffer[0]?.className).toContain("bg-gray-400");
    expect(seg1Buffer[0]?.className).toContain("dark:bg-gray-500");
    expect(seg1Buffer[0]?.closest('[data-chapter-segment="true"]')).toBe(seg1);

    expect(playedLayer(70).style.width).toBe("0%");
    expect(bufferChildren(70)).toHaveLength(0);
    expect(screen.getByTestId("seek-tooltip").textContent).toBe(
      "0:50 - Main 2",
    );
  });
});

describe("SeekBar chapter segments — buffer DOM stability (no flicker) & boundary hover geometry", () => {
  it("keeps the same buffer DOM node across time ticks, chapter boundary crossing and hover re-renders (no clear/recreate)", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 40, kind: null },
      { ...PART_A, title: "Main 2", start: 40, end: 70, kind: null },
      { ...PART_A, title: "Main 3", start: 70, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 60]], 100, 20);
    emitTime(20, 100);
    act(() => {
      fakeController._emit("progress");
    });

    const seg0Layer = bufferLayer(0) as HTMLElement;
    const seg1Layer = bufferLayer(40) as HTMLElement;
    expect(seg0Layer.children).toHaveLength(1);
    expect(seg1Layer.children).toHaveLength(1);
    const seg1Node = seg1Layer.children[0] as HTMLElement;

    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => {
      mutations.push(...records);
    });
    observer.observe(seg1Layer, { childList: true });

    // Ticks inside the same segment and across the 40% boundary: the node in
    // the containing segment must be updated IN PLACE (same identity), never
    // removed and recreated.
    for (const t of [25, 35, 39.9, 40.5, 45, 50]) {
      emitTime(t, 100);
      expect(seg1Layer.children).toHaveLength(1);
      expect(seg1Layer.children[0]).toBe(seg1Node);
    }
    // Played segment behind the playhead is cleared once, not thrashing.
    expect(seg0Layer.children).toHaveLength(0);

    // Hover enter/leave triggers React state updates — imperative buffer
    // children must survive the re-render untouched.
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });
    expect(seg1Layer.children[0]).toBe(seg1Node);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(seg1Layer.children[0]).toBe(seg1Node);

    // Duplicate progress/time writes with the same run geometry must not
    // clear/recreate children.
    for (let i = 0; i < 3; i++) {
      act(() => {
        fakeController._emit("progress");
      });
      emitTime(50, 100);
    }
    expect(seg1Layer.children[0]).toBe(seg1Node);
    observer.disconnect();
    const childListMutations = mutations.filter((m) => m.type === "childList");
    expect(childListMutations).toHaveLength(0);
  });

  it("classified segment colour-state layers keep the same DOM nodes across ticks, boundary crossing and hover", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 40, kind: null },
      { ...OPENING, title: "Intro", start: 40, end: 70, kind: "intro" },
      { ...ENDING, title: "Outro", start: 70, end: 100, kind: "outro" },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 90]], 100, 45);
    emitTime(45, 100);
    const introPlayed = colorState(40, "played") as HTMLElement;
    const introBuffered = colorState(40, "buffered") as HTMLElement;
    const introUnloaded = colorState(40, "unloaded") as HTMLElement;
    emitTime(50, 100);
    emitTime(60, 100);
    expect(colorState(40, "played")).toBe(introPlayed);
    expect(colorState(40, "buffered")).toBe(introBuffered);
    expect(colorState(40, "unloaded")).toBe(introUnloaded);
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 110, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 110, pointerId: 1 });
    });
    expect(colorState(40, "played")).toBe(introPlayed);
    expect(colorState(40, "buffered")).toBe(introBuffered);
    expect(colorState(40, "unloaded")).toBe(introUnloaded);
    // Cross into Outro (75s): all three states of Outro were already mounted
    // as nodes, and they stay the same nodes.
    const outroPlayed = colorState(70, "played") as HTMLElement;
    const outroBuffered = colorState(70, "buffered") as HTMLElement;
    const outroUnloaded = colorState(70, "unloaded") as HTMLElement;
    emitTime(75, 100);
    expect(colorState(70, "played")).toBe(outroPlayed);
    expect(colorState(70, "buffered")).toBe(outroBuffered);
    expect(colorState(70, "unloaded")).toBe(outroUnloaded);
  });

  it("legacy full-width buffer keeps the same DOM node across time ticks and hover (no clear/recreate)", () => {
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 60]], 100, 20);
    emitTime(20, 100);
    act(() => {
      fakeController._emit("progress");
    });
    const container = screen.getByTestId("buffer-fill");
    expect(container.childElementCount).toBe(1);
    const child = container.children[0] as HTMLElement;
    emitTime(25, 100);
    emitTime(35, 100);
    expect(container.children[0]).toBe(child);
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 60, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 80, pointerId: 1 });
    });
    expect(container.children[0]).toBe(child);
    emitTime(40, 100);
    expect(container.children[0]).toBe(child);
    expect(child.style.left).toBe("40%");
    expect(child.style.width).toBe("20%");
  });

  it("marks BOTH adjacent segments hovered when the pointer is on their chapter gap, while the gap strip stays 6px", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
      { ...PART_A, title: "Main 2", start: 30, end: 60, kind: null },
      { ...PART_A, title: "Main 3", start: 60, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    const rail = mockBarRect(); // 200px → 30% = 60px exact boundary

    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 60, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 60, pointerId: 1 });
    });
    // Pointer is on the 2px gap at the 30% chapter boundary: both neighbours
    // thicken together (10px) with circular pill radius; no lopsided 10/6 step.
    expect(segmentByStart(0).dataset["hovered"]).toBe("true");
    expect(segmentByStart(30).dataset["hovered"]).toBe("true");
    expect(segmentByStart(60).dataset["hovered"]).toBeUndefined();
    const gap30 = screen
      .queryAllByTestId("chapter-gap-highlight")
      .find((g) => g.style.left === "calc(30% - 1px)");
    expect(gap30?.dataset["bothHovered"]).toBeUndefined();
    expect(gap30?.dataset["hovered"]).toBeUndefined();
    expect(gap30?.className).not.toContain("data-[hovered=true]:h-2.5");
    expect(gap30?.className).toContain("h-1.5");

    // Entered on the boundary (anchor covers both neighbours): moving inside
    // Main 2 keeps the anchor→current range (Main 1 + Main 2) expanded.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 90, pointerId: 1 }); // 45s Main 2
    });
    expect(segmentByStart(0).dataset["hovered"]).toBe("true");
    expect(segmentByStart(30).dataset["hovered"]).toBe("true");
    expect(gap30?.dataset["bothHovered"]).toBeUndefined();
    expect(gap30?.dataset["hovered"]).toBeUndefined();
  });
});

describe("SeekBar chapter segments — pill rounding at ends, boundaries, seams and hover", () => {
  it("uncoloured segments: containers clip to rounded-full at both ends/boundaries; played has a flat playhead seam with rounded outer clipping; buffer has rounded-r-sm and a flat seam head; no seam underlay", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 40, kind: null },
      { ...PART_A, title: "Main 2", start: 40, end: 70, kind: null },
      { ...PART_A, title: "Main 3", start: 70, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 60]], 100, 50);
    emitTime(50, 100);
    act(() => {
      fakeController._emit("progress");
    });

    for (const segment of chapterSegments()) {
      expect(segment.className).toContain("rounded-full");
      expect(segment.className).toContain("overflow-hidden");
    }
    // First/last chapters reach the rail ends (0% / 100%) and are clipped to
    // the pill contour by their rounded-full overflow-hidden box.
    const first = segmentByStart(0);
    const last = segmentByStart(70);
    expect(first.style.left).toBe("calc(0% + 0px)");
    expect(first.style.width).toBe("calc(40% - 1px)");
    expect(last.style.left).toBe("calc(70% + 1px)");
    expect(last.style.width).toBe("calc(30% - 1px)");

    // Fully played chapter 1: container clips the right (boundary) end round.
    expect(playedLayer(0).style.width).toBe("100%");
    expect(playedLayer(0).className).toContain("rounded-full");

    // Partially played chapter 2: played is a full rounded-full pill (no flat
    // override); buffer starts flat at the playhead and rounds only its tail
    // (rounded-r-sm). Buffer seam backing fills the two cap corner pockets.
    const played = playedLayer(40);
    expect(played.className).toContain("rounded-full");
    expect(played.className).not.toContain("rounded-l-full");
    expect(played.className).not.toContain("rounded-r-full");
    expect(played.style.borderTopRightRadius).toBe("");
    expect(played.style.borderBottomRightRadius).toBe("");
    const buffer = bufferChildren(40)[0] as HTMLElement;
    expect(buffer.className).toContain("rounded-r-sm");
    expect(buffer.className).not.toContain("rounded-l-sm");
    expect(buffer.className).not.toContain("rounded-r-full");
    expect(Number.parseFloat(buffer.style.left)).toBeCloseTo(
      Number.parseFloat(played.style.width),
      5,
    );
    expect(played.parentElement).toBe(chapterSpan(segmentByStart(40)));
    expect(buffer.closest('[data-chapter-segment="true"]')).toBe(
      segmentByStart(40),
    );
    const seam = segmentByStart(40).querySelector<HTMLElement>(
      '[data-chapter-seam="true"]',
    );
    expect(seam).not.toBeNull();
    expect(seam?.style.display).not.toBe("none");
    expect(seam?.className).toContain("bg-gray-400");
    expect(seam?.className).toContain("dark:bg-gray-500");
    expect(seam?.style.width).toBe("5px");
    expect(seam?.style.left).toMatch(/^calc\(33\.3333\d*% - 5px\)$/);
    // Seam backing paints below the buffer layer and played fill.
    expect(
      (seam as HTMLElement).compareDocumentPosition(
        buffer.parentElement as HTMLElement,
      ) & 4,
    ).toBeTruthy();
    expect(
      (seam as HTMLElement).compareDocumentPosition(played) & 4,
    ).toBeTruthy();

    // Hover/drag 10px: the SAME clipped rounded-full container thickens, so
    // the pill contour stays intact at 10px.
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 100, pointerId: 1 }); // 50s
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });
    const hovered = segmentByStart(40);
    expect(hovered.dataset["hovered"]).toBe("true");
    expect(hovered.className).toContain("data-[hovered=true]:h-2.5");
    expect(hovered.className).toContain("rounded-full");
    expect(hovered.className).toContain("overflow-hidden");
    expect(hovered.className).not.toContain("scale-y");
    expect(playedLayer(40).className).toContain("rounded-full");
    expect(buffer.className).toContain("rounded-r-sm");
  });

  it("hover thickness uses real height (no scaleY radius distortion) and light gap strips sit behind rounded segments with matching 6→10px height", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
      { ...OPENING, title: "Intro", start: 30, end: 60, kind: "intro" },
      { ...ENDING, title: "Outro", start: 60, end: 90, kind: "outro" },
      { ...PART_A, title: "Main 2", start: 90, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 45]], 100, 45);
    emitTime(45, 100);
    act(() => {
      fakeController._emit("progress");
    });

    for (const segment of chapterSegments()) {
      expect(segment.className).toContain("rounded-full");
      expect(segment.className).toContain("overflow-hidden");
      expect(segment.className).toContain("h-1.5");
      expect(segment.className).toContain("top-1/2");
      expect(segment.className).toContain("-translate-y-1/2");
      expect(segment.className).toContain("transition-[height]");
      expect(segment.className).toContain("duration-150");
      expect(segment.className).toContain("ease-out");
      expect(segment.className).toContain("data-[hovered=true]:h-2.5");
      expect(segment.className).not.toContain("scale-y-100");
      expect(segment.className).not.toContain(
        "data-[hovered=true]:scale-y-[1.6667]",
      );
    }
    // Gap highlight backing paints before the segment layer; segments keep
    // full pill radius and clip the wider pseudo pill to the gap lens.
    const gapLayer = screen.getByTestId("chapter-gap-layer");
    const segmentLayer = screen.getByTestId("chapter-segment-layer");
    expect(
      gapLayer.compareDocumentPosition(segmentLayer) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    for (const gap of screen.queryAllByTestId("chapter-gap-highlight")) {
      expect(gap.style.width).toBe("2px");
      expect(gap.style.left).toMatch(/^calc\((30|90)% - 1px\)$/);
      expect(gap.className).toContain("h-1.5");
      expect(gap.className).toContain("top-1/2");
      expect(gap.className).toContain("-translate-y-1/2");
      expect(gap.className).not.toContain("transition-[height]");
      expect(gap.className).not.toContain("duration-150");
      expect(gap.className).not.toContain("ease-out");
      expect(gap.className).not.toContain("h-2.5");
      expect(gap.className).not.toContain("data-[hovered=true]");
      expect(gap.className.split(" ")).toContain("bg-white/15");
      expect(gap.className).toContain("rounded-full");
      expect(gap.className).toContain("pointer-events-none");
      expect(gap.className).not.toContain("scale-y");
      expect(gap.className).not.toContain("shadow");
      expect(gap.className).not.toContain("blur");
      expect(gap.className).not.toContain("gradient");
    }

    // Hover inside Intro (45s): Intro 10px; adjacent 2px gap strip also 10px.
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 90, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 90, pointerId: 1 });
    });
    const intro = segmentByStart(30);
    expect(intro.dataset["hovered"]).toBe("true");
    expect(intro.className).toContain("data-[hovered=true]:h-2.5");
    const gaps = screen.queryAllByTestId("chapter-gap-highlight");
    const gap30 = gaps.find(
      (g) => g.style.left === "calc(30% - 1px)",
    ) as HTMLElement;
    const gap90 = gaps.find(
      (g) => g.style.left === "calc(90% - 1px)",
    ) as HTMLElement;
    expect(gap30.dataset["hovered"]).toBeUndefined();
    expect(gap90.dataset["hovered"]).toBeUndefined();
    expect(gap30.className).not.toContain("h-2.5");
    expect(gap90.className).not.toContain("h-2.5");
  });

  it("classified segments rely on the rounded-full overflow-hidden container for end/boundary rounding (no square corners or own right cap)", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
      { ...OPENING, title: "Intro", start: 30, end: 60, kind: "intro" },
      { ...ENDING, title: "Outro", start: 60, end: 100, kind: "outro" },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 80]], 100, 100);
    emitTime(100, 100);
    act(() => {
      fakeController._emit("progress");
    });

    for (const start of [30, 60]) {
      const segment = segmentByStart(start);
      expect(segment.className).toContain("rounded-full");
      expect(segment.className).toContain("overflow-hidden");
      const layers = colorLayers(start);
      expect(layers).toHaveLength(3);
      for (const layer of layers) {
        expect(layer.parentElement).toBe(chapterSpan(segment));
        // Direct body colour layers keep their old geometry/classes; the
        // rounded tail is supplied by the separate cap wrapper, never by a
        // rounded override on the body layer.
        expect(layer.className).not.toContain("rounded");
      }
    }
    // Outro ends at 100%: its container reaches the right rail end and clips
    // the 100%-opacity played band to the pill contour.
    const outro = segmentByStart(60);
    expect(outro.style.left).toBe("calc(60% + 1px)");
    expect(outro.style.width).toBe("calc(40% - 1px)");
    expect(colorRegion(60, "played").style.width).toBe("100%");

    // Hover 10px keeps the container's rounded-full overflow-hidden clip.
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 20, pointerId: 1 }); // 45s? → intro
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 90, pointerId: 1 }); // 45s intro
    });
    const intro = segmentByStart(30);
    expect(intro.dataset["hovered"]).toBe("true");
    expect(intro.className).toContain("data-[hovered=true]:h-2.5");
    expect(intro.className).not.toContain("scale-y");
    expect(intro.className).toContain("rounded-full");
    expect(intro.className).toContain("overflow-hidden");
  });
});

describe("SeekBar chapter segments — opacity scale is scoped to classified segments only", () => {
  function hasOpacityClass(el: HTMLElement): boolean {
    return el.className
      .split(" ")
      .some((token) => token.startsWith("opacity-"));
  }

  it("uncoloured segments keep original layer-1 colours (base/buffer/played) while the adjacent classified segment uses the 3 opacity states", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
      { ...OPENING, title: "Intro", start: 30, end: 60, kind: "intro" },
      { ...PART_A, title: "Main 2", start: 60, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 80]], 100, 50);
    emitTime(50, 100);
    act(() => {
      fakeController._emit("progress");
    });

    // Uncoloured Main 1 [0,30] fully played: original tokens, no opacity.
    const main1 = segmentByStart(0);
    expect(main1.className.split(" ")).toContain("bg-gray-300");
    expect(main1.className.split(" ")).toContain("dark:bg-[#2A2A2A]");
    expect(hasOpacityClass(main1)).toBe(false);
    expect(colorLayers(0)).toHaveLength(0);
    const played1 = playedLayer(0);
    expect(played1.className).toContain("bg-brand-primary");
    expect(hasOpacityClass(played1)).toBe(false);
    expect(played1.style.width).toBe("100%");
    expect(played1.style.opacity).toBe("");

    // Classified Intro [30,60] at playhead 50: 3 states with opacity tokens.
    expect(colorState(30, "played")?.className).toContain("opacity-100");
    expect(colorState(30, "buffered")?.className).toContain("opacity-60");
    expect(colorState(30, "unloaded")?.className).toContain("opacity-30");
    expect(
      Number.parseFloat(colorRegion(30, "played").style.width),
    ).toBeCloseTo((20 / 30) * 100, 5);
    expect(
      Number.parseFloat(colorRegion(30, "buffered").style.left),
    ).toBeCloseTo((20 / 30) * 100, 5);
    expect(
      Number.parseFloat(colorRegion(30, "buffered").style.width),
    ).toBeCloseTo((10 / 30) * 100, 5);
    expect(colorState(30, "unloaded")?.style.width).toBe("0%");

    // Uncoloured Main 2 [60,100]: buffer ahead from local 0 to 20/40 = 50%.
    // Base container, buffer token and played layer all stay full-strength.
    const main2 = segmentByStart(60);
    expect(main2.className.split(" ")).toContain("bg-gray-300");
    expect(main2.className.split(" ")).toContain("dark:bg-[#2A2A2A]");
    expect(hasOpacityClass(main2)).toBe(false);
    expect(colorLayers(60)).toHaveLength(0);
    const played2 = playedLayer(60);
    expect(played2.className).toContain("bg-brand-primary");
    expect(hasOpacityClass(played2)).toBe(false);
    expect(played2.style.width).toBe("0%");
    const buf2 = bufferChildren(60);
    expect(buf2).toHaveLength(1);
    expect(buf2[0]?.className).toContain("bg-gray-400");
    expect(buf2[0]?.className).toContain("dark:bg-gray-500");
    expect(hasOpacityClass(buf2[0] as HTMLElement)).toBe(false);
    expect(Number.parseFloat(buf2[0]?.style.width ?? "")).toBeCloseTo(50, 5);
    expect(hasOpacityClass(bufferLayer(60) as HTMLElement)).toBe(false);

    // Hovering the uncoloured segment only changes thickness: colours stay
    // full-strength (no opacity applied to the segment/layers); hover on the
    // classified segment keeps its exact 3 opacity states.
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 160, pointerId: 1 }); // 80s
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 160, pointerId: 1 }); // 80s Main 2
    });
    expect(main2.dataset["hovered"]).toBe("true");
    expect(hasOpacityClass(main2)).toBe(false);
    expect(hasOpacityClass(playedLayer(60))).toBe(false);
    expect(hasOpacityClass(bufferChildren(60)[0] as HTMLElement)).toBe(false);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 90, pointerId: 1 }); // 45s Intro
    });
    const intro = segmentByStart(30);
    expect(intro.dataset["hovered"]).toBe("true");
    expect(colorState(30, "played")?.className).toContain("opacity-100");
    expect(colorState(30, "buffered")?.className).toContain("opacity-60");
    expect(colorState(30, "unloaded")?.className).toContain("opacity-30");
  });

  it("legacy/no-chapter path keeps original full-strength base/buffer/played tokens (no opacity scale leaks outside classified segments)", () => {
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 80]], 100, 50);
    emitTime(50, 100);
    act(() => {
      fakeController._emit("progress");
    });

    expect(chapterSegments()).toHaveLength(0);
    const rail = screen.getByRole("slider");
    expect(hasOpacityClass(rail)).toBe(false);
    expect(rail.className.split(" ")).toContain("bg-gray-300");
    expect(rail.className.split(" ")).toContain("dark:bg-[#2A2A2A]");
    const fill = screen.getByTestId("progress-fill");
    expect(fill.className).toContain("bg-brand-primary");
    expect(hasOpacityClass(fill)).toBe(false);
    expect(fill.style.opacity).toBe("");
    const buffer = bufferChildrenOf(screen.getByTestId("buffer-fill"));
    expect(buffer).toHaveLength(1);
    expect(buffer[0]?.className).toContain("bg-gray-400");
    expect(buffer[0]?.className).toContain("dark:bg-gray-500");
    expect(hasOpacityClass(buffer[0] as HTMLElement)).toBe(false);
  });
});

function bufferChildrenOf(container: HTMLElement): HTMLElement[] {
  return Array.from(container.children) as HTMLElement[];
}

describe("SeekBar chapter segments — hover + thumb integrity", () => {
  it("hovering keeps the existing chapter tooltip, masks the preview, and keeps thumb outside all clipped layers with a contrast ring", () => {
    setChapters();
    renderSeekBar(fakeController);
    emitDuration(100);
    const rail = mockBarRect();

    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 }); // 50s
    });

    const segments = chapterSegments();
    // Playhead is at 0s (chapter 1 anchor): hovering chapter 2 expands 1+2.
    expect(segments[1]?.dataset["hovered"]).toBe("true");
    expect(segments[0]?.dataset["hovered"]).toBe("true");
    expect(screen.getByTestId("seek-tooltip").textContent).toBe(
      "0:50 - Part A",
    );

    const thumb = screen.getByTestId("seek-thumb");
    const segmentLayer = screen.getByTestId("chapter-segment-layer");
    expect(segmentLayer.className).not.toContain("overflow-hidden");
    expect(segmentLayer.contains(thumb)).toBe(false);
    expect(thumb.parentElement).toBe(rail);
    expect(thumb.className).toContain("opacity-100");
    expect(thumb.className).toContain("bg-white");
    expect(thumb.className).toContain("ring-1");
    expect(thumb.className).toContain("ring-black/20");
    expect(thumb.style.transform).toBe("");
    // No legacy preview overlay in segmented mode (unified per-segment state).
    expect(screen.queryByTestId("buffer-preview")).toBeNull();
    // Segmented mode: root never scales; hovered piece thickens via real height.
    expect(rail.className.split(" ")).not.toContain("scale-y-[1.6667]");
    expect(segments[1]?.className).toContain("data-[hovered=true]:h-2.5");
    expect(segments[0]?.className).toContain("h-1.5");
    expect(segments[0]?.className).toContain("data-[hovered=true]:h-2.5");
    expect(rail.className).not.toContain("overflow-hidden");
    expect(rail.parentElement?.className).not.toContain("overflow-hidden");

    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(segments.every((s) => s.dataset["hovered"] === undefined)).toBe(
      true,
    );
  });

  it("keeps the thumb visible and unclipped while dragging across a segment boundary", () => {
    setChapters();
    renderSeekBar(fakeController);
    emitDuration(100);
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 60, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });
    const thumb = screen.getByTestId("seek-thumb");
    expect(thumb.className).toContain("opacity-100");
    expect(thumb.style.left).toBe("50%");
    expect(thumb.parentElement).toBe(rail);
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledWith(50);
  });

  it("keeps original rail/buffer/fill/thumb tokens, clips legacy buffer at the playhead, and keeps A2 root scaling for the legacy no-chapter path", () => {
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 50]], 100, 10);
    emitTime(10, 100);
    act(() => {
      fakeController._emit("progress");
    });

    expect(chapterSegments()).toHaveLength(0);
    expect(screen.queryByTestId("chapter-gap-layer")).toBeNull();
    const rail = screen.getByRole("slider");
    expect(rail.className.split(" ")).toContain("bg-gray-300");
    expect(rail.className.split(" ")).toContain("dark:bg-[#2A2A2A]");
    const bufferFill = screen.getByTestId("buffer-fill");
    expect(bufferFill.className.split(" ")).not.toContain("hidden");
    expect(bufferFill.className).not.toContain(
      "[mask-image:var(--chapter-gap-mask)]",
    );
    expect(maskOf(bufferFill)).toBe("");
    const fill = screen.getByTestId("progress-fill");
    expect(fill.className).toContain("bg-brand-primary");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-l-full");
    expect(fill.className).not.toContain("rounded-r-full");
    expect(fill.style.borderTopRightRadius).toBe("");
    expect(fill.style.borderBottomRightRadius).toBe("");
    expect(fill.parentElement?.className.split(" ")).not.toContain("hidden");
    expect(fill.parentElement?.className).toContain("overflow-hidden");
    expect(fill.parentElement?.className).toContain("rounded-full");
    const legacySeam = screen.getByTestId("chapter-legacy-seam");
    expect(legacySeam.style.display).not.toBe("none");
    expect(legacySeam.className).toContain("bg-gray-400");
    expect(legacySeam.className).toContain("dark:bg-gray-500");
    expect(legacySeam.style.left).toMatch(/^calc\(10% - 5px\)$/);
    expect(legacySeam.style.width).toBe("5px");
    expect(maskOf(fill.parentElement as HTMLElement)).toBe("");
    const thumb = screen.getByTestId("seek-thumb");
    expect(thumb.className).toContain("bg-white");
    expect(thumb.className).toContain("ring-1");
    expect(thumb.className).toContain("ring-black/20");
    const bufferChildren = Array.from(bufferFill.children) as HTMLElement[];
    expect(bufferChildren).toHaveLength(1);
    // Legacy buffer is also ahead-of-playhead only: playhead 10 → [10,50].
    expect(bufferChildren[0]?.style.left).toBe("10%");
    expect(bufferChildren[0]?.style.width).toBe("40%");
    expect(bufferChildren[0]?.className).toContain("bg-gray-400");
    expect(bufferChildren[0]?.className).toContain("dark:bg-gray-500");
    expect(bufferChildren[0]?.className).toContain("rounded-r-sm");
    expect(bufferChildren[0]?.className).not.toContain("rounded-r-full");
    expect(screen.queryByTestId("chapter-highlight-layer")).toBeNull();

    // Legacy A2 still scales the whole rail and counter-scales the thumb.
    const bar = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(bar, { pointerId: 1 });
    });
    expect(rail.className.split(" ")).toContain("scale-y-[1.6667]");
    expect(thumb.style.transform).toBe("scaleY(0.6)");
  });
});

describe("SeekBar chapter segments — spec regression coverage (geometry, colour mix, gaps, drag/thumb)", () => {
  function mockRailWidth(width: number): HTMLElement {
    const rail = screen.getByRole("slider");
    Object.defineProperty(rail, "clientWidth", {
      value: width,
      configurable: true,
    });
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: width,
      width,
      top: 0,
      bottom: 10,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => undefined,
    });
    return rail;
  }

  it("classified segments use the configured category bar token (with /85 /75 alpha) + 100/60/30 opacity over the track base; preview unviewed stays visible at 30%", () => {
    setChapters([
      { ...OPENING, title: "Opening", start: 0, end: 30, kind: "intro" },
      {
        ...OPENING,
        title: "Preview",
        start: 30,
        end: 60,
        kind: "preview",
      },
      { ...PART_A, title: "Part A", start: 60, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 20]], 100, 10);
    emitTime(10, 100);
    act(() => {
      fakeController._emit("progress");
    });

    const preview = segmentByStart(30);
    const unloaded = colorState(30, "unloaded") as HTMLElement;
    const buffered = colorState(30, "buffered") as HTMLElement;
    // Playhead 10 is before [30,60]; no buffer reached it.
    expect(buffered.style.width).toBe("0%");
    expect(unloaded.style.width).toBe("100%");
    expect(unloaded.style.left).toBe("0%");
    expect(unloaded.className).toContain("opacity-30");
    expect(unloaded.className).not.toContain("opacity-0");
    expect(unloaded.className).not.toContain("hidden");
    // Configured category bar token restored verbatim, including its /85 /75 alpha.
    for (const token of SKIP_CATEGORY_STYLE.preview.bar.split(" ")) {
      expect(unloaded.className).toContain(token);
    }
    expect(unloaded.className).toContain("/85");
    expect(unloaded.className).toContain("/75");
    expect(unloaded.className).not.toContain("opacity-0");
    // Original track-base class stays on the segment container behind the
    // 100/60/30 opacity state layers.
    expect(preview.className.split(" ")).toContain("bg-gray-300");
    expect(preview.className.split(" ")).toContain("dark:bg-[#2A2A2A]");
    // The three opacity state layers partition the whole width and cover full height.
    let totalWidth = 0;
    for (const state of ["played", "buffered", "unloaded"] as const) {
      const layer = colorState(30, state) as HTMLElement;
      expect(layer.className).toContain("h-full");
      expect(layer.className).toContain("top-0");
      totalWidth += Number.parseFloat(layer.style.width);
    }
    expect(totalWidth).toBeCloseTo(100, 5);
  });

  it("buffer seam backing fills the rounded played-cap corner pockets with buffer gray only when buffer-ahead exists; no fake backing without buffer; cap stays rounded-full", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 40, kind: null },
      { ...PART_A, title: "Main 2", start: 40, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 60]], 100, 50);
    emitTime(50, 100);
    act(() => {
      fakeController._emit("progress");
    });

    const seam = segmentByStart(40).querySelector<HTMLElement>(
      '[data-chapter-seam="true"]',
    ) as HTMLElement;
    expect(seam.style.display).not.toBe("none");
    expect(seam.className).toContain("bg-gray-400");
    expect(seam.className).toContain("dark:bg-gray-500");
    expect(seam.style.width).toBe("5px");
    expect(seam.style.left).toMatch(/^calc\(16\.666\d*% - 5px\)$/);
    const buffer = bufferChildren(40)[0] as HTMLElement;
    expect(buffer.className).toContain("rounded-r-sm");
    expect(buffer.className).not.toContain("rounded-l-sm");
    expect(buffer.className).not.toContain("rounded-full");
    expect(playedLayer(40).className).toContain("rounded-full");
    expect(playedLayer(40).style.borderTopRightRadius).toBe("");
    expect(document.body.innerHTML).not.toContain("clip-path");

    // No buffer → no fake seam backing (pockets show natural track base).
    mockBuffered([], 100, 50);
    act(() => {
      fakeController._emit("progress");
    });
    expect(
      segmentByStart(40).querySelector<HTMLElement>(
        '[data-chapter-seam="true"]',
      )?.style.display,
    ).toBe("none");
  });

  it("buffer length follows the real buffered span exactly (short bursts stay short, no min width, no stretch to chapter end) and absent or disconnected buffers render nothing", () => {
    setChapters([
      { ...OPENING, title: "Intro", start: 0, end: 100, kind: "intro" },
      { ...PART_A, title: "Part A", start: 100, end: 200, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(200);
    // Playhead 20s, buffered only [20, 23] (3s = 3% of the 100s chapter).
    mockBuffered([[20, 23]], 200, 20);
    emitTime(20, 200);
    act(() => {
      fakeController._emit("progress");
    });

    const buffered = colorRegion(0, "buffered");
    const unloaded = colorState(0, "unloaded") as HTMLElement;
    expect(buffered.style.left).toBe("20%");
    expect(Number.parseFloat(buffered.style.width)).toBeCloseTo(3, 5);
    expect(unloaded.style.left).toBe("23%");
    expect(Number.parseFloat(unloaded.style.width)).toBeCloseTo(77, 5);
    expect(buffered.style.minWidth).toBe("");
    expect(unloaded.style.minWidth).toBe("");
    // Uncoloured Part A [100,200] must not get a padded/buffer child either.
    expect(bufferChildren(100)).toHaveLength(0);

    // Empty buffered: no buffer UI anywhere. Coloured segment keeps unviewed
    // 30% from the playhead; uncoloured buffer layer has no child.
    mockBuffered([], 200, 20);
    act(() => {
      fakeController._emit("progress");
    });
    expect((colorState(0, "buffered") as HTMLElement).style.width).toBe("0%");
    expect(
      Number.parseFloat((colorState(0, "unloaded") as HTMLElement).style.left),
    ).toBeCloseTo(20, 5);
    expect(
      Number.parseFloat((colorState(0, "unloaded") as HTMLElement).style.width),
    ).toBeCloseTo(80, 5);
    expect(bufferChildren(100)).toHaveLength(0);

    // Disconnected future range [150,190]: playhead 20 sits in a gap → no buffer.
    mockBuffered([[150, 190]], 200, 20);
    act(() => {
      fakeController._emit("progress");
    });
    expect((colorState(0, "buffered") as HTMLElement).style.width).toBe("0%");
    expect(bufferChildren(100)).toHaveLength(0);
  });

  it("recomputes buffer/played/state immediately on seek commit (paused, no timeupdate/progress event) using post-seek buffered data", () => {
    setChapters([
      { ...OPENING, title: "Intro", start: 0, end: 100, kind: "intro" },
      { ...PART_A, title: "Part A", start: 100, end: 200, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(200);
    mockBuffered([[0, 20]], 200, 0);
    emitTime(0, 200);
    const rail = mockBarRect(); // 200px → 1px = 1s
    fakeController.seek.mockImplementation((time: number) => {
      mockBuffered([[time, time + 4]], 200, time);
    });

    act(() => {
      fireEvent.pointerDown(rail, { clientX: 50, pointerId: 1 }); // 25s? wait 50/200*200=50s
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 50, pointerId: 1 });
    });

    // 50px of 200px over 200s = 50s, inside colored Intro [0,100].
    expect(fakeController.seek).toHaveBeenCalledWith(50);
    expect(colorRegion(0, "played").style.width).toBe("50%");
    expect(colorRegion(0, "buffered").style.left).toBe("50%");
    expect(
      Number.parseFloat(colorRegion(0, "buffered").style.width),
    ).toBeCloseTo(4, 5);
    expect(colorState(0, "unloaded")?.style.left).toBe("54%");
    expect(
      Number.parseFloat(colorState(0, "unloaded")?.style.width ?? ""),
    ).toBeCloseTo(46, 5);
  });

  it("keeps the 2px gap trim only at contiguous boundaries and keeps gap strips 6px with no hover growth", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
      { ...PART_A, title: "Main 2", start: 60, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    const seg0 = segmentByStart(0);
    const seg1 = segmentByStart(60);
    expect(seg0.style.width).toBe("calc(30% - 0px)");
    expect(seg1.style.left).toBe("calc(60% + 0px)");
    expect(seg1.style.width).toBe("calc(40% - 0px)");
    expect(screen.queryAllByTestId("chapter-gap-highlight")).toHaveLength(0);
  });

  it("keeps gap strip fixed at 6px while the hovered segment grows to 10px (no hover grow/attributes on the strip)", () => {
    setChapters();
    renderSeekBar(fakeController);
    emitDuration(100);
    const rail = mockBarRect();
    const gap = screen
      .queryAllByTestId("chapter-gap-highlight")
      .find((g) => g.style.left === "calc(30% - 1px)") as HTMLElement;
    expect(gap).toBeDefined();
    expect(gap.className).toContain("h-1.5");
    expect(gap.className).not.toContain("h-2.5");
    expect(gap.className).not.toContain("data-[hovered=true]");
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 90, pointerId: 1 }); // 45s → Intro
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 90, pointerId: 1 });
    });
    expect(segmentByStart(30).dataset["hovered"]).toBe("true");
    expect(gap.className).toContain("h-1.5");
    expect(gap.className).not.toContain("h-2.5");
    expect(gap.dataset["hovered"]).toBeUndefined();
    expect(gap.dataset["bothHovered"]).toBeUndefined();
  });

  it("keeps the dragged segment at 10px when the pointer leaves the rail, and clears on pointercancel/blur/lostcapture", () => {
    setChapters();
    renderSeekBar(fakeController);
    emitDuration(100);
    const rail = mockBarRect(); // 200px, 100s
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 90, pointerId: 1 }); // 45s → Part A
    });
    expect(segmentByStart(30).dataset["hovered"]).toBe("true");
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 260, pointerId: 1 }); // past right end
    });
    expect(segmentByStart(60).dataset["hovered"]).toBe("true");
    act(() => {
      fireEvent.pointerMove(rail, { clientX: -30, pointerId: 1 }); // past left end
    });
    expect(segmentByStart(0).dataset["hovered"]).toBe("true");
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 90, pointerId: 1 });
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    // Drag continues outside the rail: active segment stays hovered/thick.
    expect(segmentByStart(30).dataset["hovered"]).toBe("true");
    act(() => {
      fireEvent.pointerCancel(rail, { pointerId: 1 });
    });
    expect(segmentByStart(30).dataset["hovered"]).toBeUndefined();

    // Blur mid-drag clears the hover/thick state.
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 90, pointerId: 2 });
    });
    expect(segmentByStart(30).dataset["hovered"]).toBe("true");
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(
      chapterSegments().every((s) => s.dataset["hovered"] === undefined),
    ).toBe(true);

    // lostpointercapture mid-drag clears too.
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 90, pointerId: 3 });
    });
    expect(segmentByStart(30).dataset["hovered"]).toBe("true");
    act(() => {
      rail.dispatchEvent(new Event("lostpointercapture"));
    });
    expect(
      chapterSegments().every((s) => s.dataset["hovered"] === undefined),
    ).toBe(true);
  });

  it("keeps the 21s sponsor segment visible with min-width 2px and clamps the 12px thumb inside narrow rails", () => {
    setChapters([
      { ...PART_A, title: "Part A", start: 0, end: 900, kind: null },
      { ...OPENING, title: "Sponsor", start: 900, end: 921, kind: "sponsor" },
      { ...PART_A, title: "Part B", start: 921, end: 1380, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(1380);
    const sponsor = segmentByStart(900);
    expect(sponsor.style.minWidth).toBe("2px");
    expect(sponsor.className).toContain("rounded-full");
    // Thumb clamp at 0/50/100% on a 200px rail.
    mockRailWidth(200);
    emitTime(0, 1380);
    expect(screen.getByTestId("seek-thumb").style.left).toBe("6px");
    emitTime(690, 1380);
    expect(screen.getByTestId("seek-thumb").style.left).toBe("100px");
    emitTime(1380, 1380);
    expect(screen.getByTestId("seek-thumb").style.left).toBe("194px");
    // Rail narrower than the 12px thumb: center the thumb at width/2.
    const narrow = mockRailWidth(8);
    emitTime(690, 1380);
    expect(screen.getByTestId("seek-thumb").style.left).toBe("4px");
    expect(narrow.className).not.toContain("overflow-hidden");
  });
});

describe("SeekBar chapter segments — unified hover preview (same buffer state/layer, no legacy overlay)", () => {
  it("uncoloured segment: hover preview extends the real buffer child continuously to hover target, then leave restores it (no double tail/overlay)", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 50, kind: null },
      { ...PART_A, title: "Main 2", start: 50, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 30]], 100, 20);
    emitTime(20, 100);
    act(() => {
      fakeController._emit("progress");
    });

    // Real buffer: [20,30] inside chapter [0,50] -> left 40%, width 20%.
    const before = bufferChildren(0);
    expect(before).toHaveLength(1);
    const node = before[0] as HTMLElement;
    expect(Number.parseFloat(node.style.left)).toBeCloseTo(40, 5);
    expect(Number.parseFloat(node.style.width)).toBeCloseTo(20, 5);
    const rail = mockBarRect(); // 200px, 100s -> clientX 80 = 40s

    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 80, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 80, pointerId: 1 });
    });
    expect(screen.queryByTestId("buffer-preview")).toBeNull();
    const during = bufferChildren(0);
    // Single merged run [20,40] in the SAME buffer layer/node.
    expect(during).toHaveLength(1);
    expect(during[0]).toBe(node);
    expect(Number.parseFloat(during[0]?.style.left ?? "")).toBeCloseTo(40, 5);
    expect(Number.parseFloat(during[0]?.style.width ?? "")).toBeCloseTo(40, 5);
    expect(during[0]?.className).toContain("bg-gray-400");
    expect(during[0]?.className).toContain("dark:bg-gray-500");
    expect(during[0]?.className).toContain("rounded-r-sm");

    // Hover inside the already-buffered range: same merged geometry (no tail).
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 50, pointerId: 1 }); // 25s
    });
    expect(
      Number.parseFloat(bufferChildren(0)[0]?.style.width ?? ""),
    ).toBeCloseTo(20, 5);

    // Hover before playhead → no preview, real buffer unchanged.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 20, pointerId: 1 }); // 10s
    });
    expect(
      Number.parseFloat(bufferChildren(0)[0]?.style.width ?? ""),
    ).toBeCloseTo(20, 5);

    // Hover ahead beyond real buffer: single continuous run [20,40].
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 80, pointerId: 1 });
    });
    expect(
      Number.parseFloat(bufferChildren(0)[0]?.style.width ?? ""),
    ).toBeCloseTo(40, 5);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(
      Number.parseFloat(bufferChildren(0)[0]?.style.width ?? ""),
    ).toBeCloseTo(20, 5);
  });

  it("coloured segment: hover preview extends the category buffered state layer with `.bar` + opacity-60 (never gray overlay), covers 10px when hovered, leave restores", () => {
    setChapters([
      { ...OPENING, title: "Intro", start: 0, end: 50, kind: "intro" },
      { ...PART_A, title: "Part A", start: 50, end: 100, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 30]], 100, 20);
    emitTime(20, 100);
    act(() => {
      fakeController._emit("progress");
    });

    const seg = segmentByStart(0);
    const buffered = colorRegion(0, "buffered");
    const unloaded = colorState(0, "unloaded") as HTMLElement;
    // Real buffer [20,30] in [0,50]: left 40%, width 20%, unloaded left 60%.
    expect(buffered.style.left).toBe("40%");
    expect(buffered.style.width).toBe("20%");
    expect(unloaded.style.left).toBe("60%");
    expect(buffered.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(buffered.className).toContain("opacity-60");
    const rail = mockBarRect();

    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 80, pointerId: 1 }); // 40s
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 80, pointerId: 1 });
    });
    expect(screen.queryByTestId("buffer-preview")).toBeNull();
    expect(seg.dataset["hovered"]).toBe("true");
    expect(seg.className).toContain("data-[hovered=true]:h-2.5");
    // Buffered state layer now [20,40] -> left40%, width40%; unloaded 20%.
    expect(buffered.style.left).toBe("40%");
    expect(buffered.style.width).toBe("40%");
    expect(unloaded.style.left).toBe("80%");
    expect(unloaded.style.width).toBe("20%");
    expect(buffered.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(buffered.className).toContain("opacity-60");
    expect(buffered.className).toContain("h-full");
    expect(bufferLayer(0)).toBeNull();

    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(buffered.style.width).toBe("20%");
    expect(unloaded.style.left).toBe("60%");
    expect(unloaded.style.width).toBe("40%");
  });
});

describe("SeekBar chapter segments — hover preview controls gap marker visibility", () => {
  const TWO_MAIN: ClassifiedChapter[] = [
    { ...PART_A, title: "Main 1", start: 0, end: 50, kind: null },
    { ...PART_A, title: "Main 2", start: 50, end: 100, kind: null },
  ];

  function gapAt(left: string): HTMLElement {
    const gap = screen
      .queryAllByTestId("chapter-gap-highlight")
      .find((g) => g.style.left === left);
    if (gap === undefined) throw new Error(`gap at ${left} not found`);
    return gap;
  }

  it("hides the light gap marker immediately when the hover preview crosses the boundary (actual buffer has not), and restores it by the actual frontier on leave", () => {
    setChapters(TWO_MAIN);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 30]], 100, 20);
    emitTime(20, 100);
    act(() => {
      fakeController._emit("progress");
    });
    const gap = gapAt("calc(50% - 1px)");
    // Actual frontier 30s < boundary 50s → marker visible.
    expect(gap.style.display).not.toBe("none");

    const rail = mockBarRect(); // 200px, 100s → 2px per second; boundary at 100px
    // Hover 60s: ahead of playhead 20 and past boundary 50 → hidden.
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 120, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 120, pointerId: 1 });
    });
    expect(gap.style.display).toBe("none");
    // Unified hover preview still extends the real per-segment buffer to 60s
    // (clipped to chapter [0,50]: [20,50] → left 40%, width 60%).
    const previewNode = bufferChildren(0)[0];
    expect(Number.parseFloat(previewNode?.style.left ?? "")).toBeCloseTo(40, 5);
    expect(Number.parseFloat(previewNode?.style.width ?? "")).toBeCloseTo(
      60,
      5,
    );

    // Time ticks and buffered progress while still hovering keep it hidden
    // (every write point uses the same hover-extended effective frontier).
    emitTime(22, 100);
    act(() => {
      fakeController._emit("progress");
    });
    expect(gap.style.display).toBe("none");

    // Hovering exactly at the boundary (50s) also hides it.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });
    expect(gap.style.display).toBe("none");

    // Ahead of playhead but before the boundary (40s) → preview frontier
    // 40 < 50, marker returns.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 80, pointerId: 1 });
    });
    expect(gap.style.display).not.toBe("none");

    // Hover behind playhead (10s < 22s) → falls back to actual frontier
    // 30 < 50, marker stays visible.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 20, pointerId: 1 });
    });
    expect(gap.style.display).not.toBe("none");

    // Hover past the boundary again then leave: actual buffer still ends at
    // 30s < 50s, so the marker comes back on leave.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 120, pointerId: 1 });
    });
    expect(gap.style.display).toBe("none");
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(gap.style.display).not.toBe("none");
  });

  it("keeps the marker hidden once the actual buffer/played frontier crossed the boundary, even when hovering before it or leaving", () => {
    setChapters(TWO_MAIN);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 60]], 100, 20);
    emitTime(20, 100);
    act(() => {
      fakeController._emit("progress");
    });
    const gap = gapAt("calc(50% - 1px)");
    // Actual frontier 60s ≥ boundary 50s → hidden.
    expect(gap.style.display).toBe("none");

    const rail = mockBarRect();
    // Hover ahead of playhead but before boundary (30s): effective frontier is
    // max(60, 30) = 60 → stays hidden (hover never resurrects it).
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 60, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 60, pointerId: 1 });
    });
    expect(gap.style.display).toBe("none");
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(gap.style.display).toBe("none");

    // Played frontier alone crossing the boundary also keeps it hidden.
    mockBuffered([[0, 60]], 100, 55);
    emitTime(55, 100);
    act(() => {
      fakeController._emit("progress");
    });
    expect(gap.style.display).toBe("none");
  });

  it("never renders a light gap marker between two coloured segments, even while hover preview crosses the boundary", () => {
    setChapters([
      { ...OPENING, title: "Intro", start: 0, end: 50, kind: "intro" },
      { ...ENDING, title: "Outro", start: 50, end: 100, kind: "outro" },
    ]);
    renderSeekBar(fakeController);
    emitDuration(100);
    mockBuffered([[0, 20]], 100, 10);
    emitTime(10, 100);
    act(() => {
      fakeController._emit("progress");
    });
    expect(screen.queryAllByTestId("chapter-gap-highlight")).toHaveLength(0);
    expect(screen.queryByTestId("chapter-gap-layer")).toBeNull();

    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 160, pointerId: 1 }); // 80s
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 160, pointerId: 1 });
    });
    expect(screen.queryAllByTestId("chapter-gap-highlight")).toHaveLength(0);
    expect(screen.queryByTestId("chapter-gap-layer")).toBeNull();
  });
});

describe("SeekBar chapter segments — boundary hover region thickens both neighbours", () => {
  const THREE_MAIN: ClassifiedChapter[] = [
    { ...PART_A, title: "Main 1", start: 0, end: 30, kind: null },
    { ...PART_A, title: "Main 2", start: 30, end: 60, kind: null },
    { ...PART_A, title: "Main 3", start: 60, end: 100, kind: null },
  ];

  function hoveredStarts(): number[] {
    return chapterSegments()
      .filter((el) => el.dataset["hovered"] === "true")
      .map((el) => Number(el.dataset["chapterStartSeconds"]));
  }

  it("expands from the enter anchor to current, thickens BOTH boundary neighbours, and shrinks back on reverse", () => {
    setChapters(THREE_MAIN);
    renderSeekBar(fakeController);
    emitDuration(100);
    const rail = mockBarRect(); // 200px, 100s → 2px per second; boundaries at 60px / 120px
    // Anchor inside Main 1 (10s = x20).
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 20, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0]);
    // Boundary hover radius 6px around boundary 60px: 54..66 → both neighbours,
    // range anchor(0)→current(0,30) = [0,30].
    for (const x of [54, 57, 60, 63, 66]) {
      act(() => {
        fireEvent.pointerMove(rail, { clientX: x, pointerId: 1 });
      });
      expect(hoveredStarts()).toEqual([0, 30]);
      // Tooltip stays position-accurate: exact boundary 60px = 30s → Main 2.
      if (x === 60) {
        expect(screen.getByTestId("seek-tooltip").textContent).toBe(
          "0:30 - Main 2",
        );
      }
    }
    // Just outside the radius on the anchor side → only Main 1.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 53, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0]);
    // Just outside on the Main 2 side → anchor Main 1 + current Main 2.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 67, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30]);

    // Deep inside the middle chapter: range anchor(0)→current(30) stays [0,30].
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 90, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30]);
    expect(screen.getByTestId("seek-tooltip").textContent).toBe(
      "0:45 - Main 2",
    );

    // Second boundary (120px = 60s): current includes Main 2 + Main 3, so the
    // whole anchor(0)→current(30,60) range [0,30,60] is expanded.
    for (const x of [114, 120, 126]) {
      act(() => {
        fireEvent.pointerMove(rail, { clientX: x, pointerId: 1 });
      });
      expect(hoveredStarts()).toEqual([0, 30, 60]);
      if (x === 120) {
        expect(screen.getByTestId("seek-tooltip").textContent).toBe(
          "1:00 - Main 3",
        );
      }
    }

    // Deep inside Main 3 → range anchor(0)→current(60) = all three.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 160, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30, 60]);

    // Reversing to Main 2 collapses Main 3: anchor(0)→current(30) = [0,30].
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30]);
    // Back near boundary 60px → [0,30] (both neighbours, no Main 3).
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 65, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30]);
    // Back in Main 1 → only Main 1.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 10, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0]);

    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([]);
  });

  it("keeps the anchor→current range expanded while dragging across a boundary and clears on release/leave", () => {
    setChapters(THREE_MAIN);
    renderSeekBar(fakeController);
    emitDuration(100);
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 40, pointerId: 1 }); // 20s Main 1
    });
    expect(hoveredStarts()).toEqual([0]);

    act(() => {
      fireEvent.pointerMove(rail, { clientX: 56, pointerId: 1 }); // inside boundary radius
    });
    expect(hoveredStarts()).toEqual([0, 30]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 64, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 }); // 50s Main 2
    });
    expect(hoveredStarts()).toEqual([0, 30]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 118, pointerId: 1 }); // near 60s boundary
    });
    expect(hoveredStarts()).toEqual([0, 30, 60]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 180, pointerId: 1 }); // 90s Main 3
    });
    expect(hoveredStarts()).toEqual([0, 30, 60]);
    // Drag beyond the right edge clamps current to last → full range stays.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 260, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30, 60]);
    // Leaving the rail mid-drag keeps the active drag range.
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30, 60]);

    // Release outside (window pointerup) clears the range.
    act(() => {
      fireEvent.pointerUp(window, { clientX: 260, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([]);
  });

  it("hover anchor follows the playhead chapter: playhead ch1 + direct hover ch3 expands 1-2-3", () => {
    setChapters(THREE_MAIN);
    renderSeekBar(fakeController);
    emitDuration(100);
    emitTime(10, 100); // playhead ch1 (0-30)
    const rail = mockBarRect();
    // Direct hover chapter 3 (90s = x180) without passing 1/2.
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 180, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30, 60]);
    // Reverse to chapter 2 -> chapter 3 collapses (endpoint = current).
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30]);
    // Hover chapter 1 -> only chapter 1.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 20, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([]);
  });

  it("playhead ch2 + hover ch4 expands 2-3-4 (ch1 stays 6px); hover ch1 expands 1-2 two-way; playhead ch3 + hover ch1 expands 1-2-3", () => {
    const FOUR = [
      { ...PART_A, title: "C1", start: 0, end: 25, kind: null },
      { ...PART_A, title: "C2", start: 25, end: 50, kind: null },
      { ...PART_A, title: "C3", start: 50, end: 75, kind: null },
      { ...PART_A, title: "C4", start: 75, end: 100, kind: null },
    ];
    setChapters(FOUR);
    renderSeekBar(fakeController);
    emitDuration(100);
    emitTime(30, 100); // playhead ch2 (25-50)
    const rail = mockBarRect(); // 200px: 25% = 50px steps
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 170, pointerId: 1 }); // ch4 (85s)
    });
    expect(hoveredStarts()).toEqual([25, 50, 75]); // ch2,3,4; ch1 stays 6px
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 10, pointerId: 1 }); // ch1 (5s)
    });
    expect(hoveredStarts()).toEqual([0, 25]); // ch1,2 only
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 170, pointerId: 1 }); // ch4 again
    });
    expect(hoveredStarts()).toEqual([25, 50, 75]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([]);

    // Playhead moves to ch3 while hover continues: anchor updates live.
    emitTime(60, 100); // ch3 (50-75)
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 10, pointerId: 1 }); // ch1
    });
    expect(hoveredStarts()).toEqual([0, 25, 50]); // ch1,2,3; ch4 stays 6px
    // Playing moves playhead to ch4 while pointer still hovers ch1: anchor
    // updates to ch4 → all four expand.
    emitTime(80, 100);
    expect(hoveredStarts()).toEqual([0, 25, 50, 75]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([]);
  });

  it("drag snapshots the playhead chapter on pointerdown (before draft time moves playhead) and updates by endpoint while dragging", () => {
    setChapters(THREE_MAIN);
    renderSeekBar(fakeController);
    emitDuration(100);
    emitTime(45, 100); // playhead ch2 (30-60)
    const rail = mockBarRect();
    // Press in ch1 (10s = x20): anchor snapshots pre-drag playhead ch2 →
    // immediate range ch1..ch2.
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 20, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30]);
    // Drag to ch3 (90s = x180): anchor remains ch2 → ch2+ch3, ch1 collapses.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 180, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([30, 60]);
    // Drag back to ch1: anchor ch2 → ch1+ch2.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 20, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30]);
    // Drag past right edge clamps current to last ch3 → ch2+ch3.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 300, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([30, 60]);
    // Release inside on ch3 (180px = 90s): new playhead ch3 anchors there →
    // collapses to the release chapter.
    act(() => {
      fireEvent.pointerUp(rail, { clientX: 180, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([60]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([]);
  });

  it("after a seek commit, hover still on the rail re-anchors to the new playhead chapter (no stale range)", () => {
    setChapters(THREE_MAIN);
    renderSeekBar(fakeController);
    emitDuration(100);
    emitTime(45, 100); // playhead ch2
    const rail = mockBarRect();
    // Hover ch3 -> range ch2..ch3.
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 180, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([30, 60]);
    // Click/seek to ch3 (90s): anchor becomes new playhead ch3.
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 180, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(rail, { clientX: 180, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledWith(90);
    expect(hoveredStarts()).toEqual([60]);
    // Hover ch2 now: anchor is the new playhead ch3 → ch2+ch3 (ch1 stays 6px).
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([30, 60]);
    // Hover ch1 -> new anchor ch3 to ch1 expands all three.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 20, pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([0, 30, 60]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hoveredStarts()).toEqual([]);
  });

  it("picks the nearest boundary when two boundaries of a very narrow chapter both fall inside the hover radius (union on tie)", () => {
    setChapters([
      { ...PART_A, title: "Part A", start: 0, end: 900, kind: null },
      { ...OPENING, title: "Sponsor", start: 900, end: 921, kind: "sponsor" },
      { ...PART_A, title: "Part B", start: 921, end: 1380, kind: null },
    ]);
    renderSeekBar(fakeController);
    emitDuration(1380);
    const rail = mockBarRect(); // 200px, 1380s: sponsor is ~3px wide
    const leftBoundary = (900 / 1380) * 200;
    const rightBoundary = (921 / 1380) * 200;
    act(() => {
      fireEvent.pointerEnter(rail, {
        clientX: leftBoundary + 0.3,
        pointerId: 1,
      });
    });
    act(() => {
      fireEvent.pointerMove(rail, {
        clientX: leftBoundary + 0.3,
        pointerId: 1,
      });
    });
    expect(hoveredStarts()).toEqual([0, 900]);
    // Moving to the right boundary keeps the anchor range: anchor includes
    // Part A + Sponsor (0,900), current includes Sponsor + Part B (900,921)
    // → union range covers all three, no flicker.
    act(() => {
      fireEvent.pointerMove(rail, {
        clientX: rightBoundary - 0.3,
        pointerId: 1,
      });
    });
    expect(hoveredStarts()).toEqual([0, 900, 921]);
    // Exact midpoint ties → both boundaries' neighbours (all three segments).
    act(() => {
      fireEvent.pointerMove(rail, {
        clientX: (leftBoundary + rightBoundary) / 2,
        pointerId: 1,
      });
    });
    expect(hoveredStarts()).toEqual([0, 900, 921]);
  });

  it("keeps full pill radius on every segment container with no inline border-radius or clip-path override", () => {
    setChapters(THREE_MAIN);
    renderSeekBar(fakeController);
    emitDuration(100);
    const rail = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 60, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 60, pointerId: 1 });
    });
    expect(document.body.innerHTML).not.toContain("clip-path");
    for (const segment of chapterSegments()) {
      expect(segment.className).toContain("rounded-full");
      expect(segment.className).not.toMatch(/rounded-(?:l|r|t|b|tl|tr|bl|br)-/);
      expect(segment.className).not.toMatch(/rounded-\[/);
      expect(segment.style.borderRadius).toBe("");
      expect(segment.style.borderTopLeftRadius).toBe("");
      expect(segment.style.borderTopRightRadius).toBe("");
      expect(segment.style.borderBottomLeftRadius).toBe("");
      expect(segment.style.borderBottomRightRadius).toBe("");
      expect(segment.style.clipPath).toBe("");
    }
  });
});

describe("SeekBar chapter segments — colored tails use a pill cap wrapper + next-state backing, body unchanged", () => {
  const COLORED: ClassifiedChapter[] = [
    { ...OPENING, title: "Intro", start: 0, end: 100, kind: "intro" },
    { ...PART_A, title: "Part A", start: 100, end: 200, kind: null },
  ];

  it("keeps the old direct 3-layer body and adds radius-tall pill cap wrappers with plain next-state backings (no masks)", () => {
    setChapters(COLORED);
    renderSeekBar(fakeController);
    emitDuration(200);
    mockBuffered([[0, 60]], 200, 20);
    emitTime(20, 200);
    act(() => {
      fakeController._emit("progress");
    });

    const played = colorState(0, "played") as HTMLElement;
    const buffered = colorState(0, "buffered") as HTMLElement;
    const unloaded = colorState(0, "unloaded") as HTMLElement;
    const segment = segmentByStart(0);

    // Direct body layers keep old geometry/color only—no rounding/base added.
    for (const el of [played, buffered, unloaded]) {
      expect(el.parentElement).toBe(chapterSpan(segment));
      expect(el.className).not.toContain("overflow-hidden");
      expect(el.className).not.toContain("rounded");
      expect(el.className).not.toContain("bg-gray-300");
      expect(el.className).not.toContain("dark:bg-[#2A2A2A]");
      expect(el.className).toContain("h-full");
      expect(el.className).toContain("pointer-events-none");
    }
    expect(played.style.left).toBe("0%");
    expect(played.style.width).toBe("20%");
    expect(played.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(played.className).toContain("opacity-100");
    expect(buffered.style.left).toBe("20%");
    expect(buffered.style.width).toBe("40%");
    expect(buffered.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(buffered.className).toContain("opacity-60");
    expect(unloaded.style.left).toBe("60%");
    expect(unloaded.style.width).toBe("40%");
    expect(unloaded.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(unloaded.className).toContain("opacity-30");

    // Cap geometry uses explicit widths (3px rest / 5px hover) via group-data —
    // no CSS var or aspect-ratio sizing.
    expect(segment.className).not.toContain("--chapter-cap-r");
    expect(segment.className).toContain("group");
    expect(segment.className).toContain("overflow-hidden");
    expect(segment.className).toContain("rounded-full");
    expect(segment.className).toContain("bg-gray-300");
    expect(segment.className).toContain("dark:bg-[#2A2A2A]");
    expect(
      segment.querySelectorAll("[data-chapter-color-region]"),
    ).toHaveLength(0);

    // Cap wrappers: radius-wide strip (height/2), opaque track base + state
    // colour inside, overflow-hidden rounded-r-full = true half-pill cap.
    const cap = (state: string) => {
      const el = segment.querySelector<HTMLElement>(
        `[data-chapter-color-cap="${state}"]`,
      );
      if (el === null) throw new Error(`cap ${state} missing`);
      return el;
    };
    const playedCap = cap("played");
    const bufferedCap = cap("buffered");
    expect(playedCap.style.display).not.toBe("none");
    expect(playedCap.style.right).toBe("80%");
    expect(playedCap.style.height).toBe("100%");
    expect(playedCap.className).toContain("w-[3px]");
    expect(playedCap.className).toContain("group-data-[hovered=true]:w-[5px]");
    expect(playedCap.className).toContain("overflow-hidden");
    expect(playedCap.className).toContain("rounded-r-full");
    expect(playedCap.className).toContain("bg-gray-300");
    expect(playedCap.className).toContain("dark:bg-[#2A2A2A]");
    const playedFill = playedCap.firstElementChild as HTMLElement;
    expect(playedFill.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(playedFill.className).toContain("opacity-100");
    expect(bufferedCap.style.display).not.toBe("none");
    expect(bufferedCap.style.right).toBe("40%");
    expect(bufferedCap.style.height).toBe("100%");
    expect(bufferedCap.className).toContain("w-[3px]");
    expect(bufferedCap.className).toContain(
      "group-data-[hovered=true]:w-[5px]",
    );
    expect(bufferedCap.className).toContain("rounded-r-full");
    expect(bufferedCap.className).toContain("bg-gray-300");
    const bufferedFill = bufferedCap.firstElementChild as HTMLElement;
    expect(bufferedFill.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(bufferedFill.className).toContain("opacity-60");

    // Plain rectangular backings behind each cap (same radius strip, opaque
    // base + next-state colour); no masks/radial/clip paths anywhere.
    const backing = (key: string) => {
      const el = segment.querySelector<HTMLElement>(
        `[data-chapter-color-backing="${key}"]`,
      );
      if (el === null) throw new Error(`backing ${key} missing`);
      return el;
    };
    const playedBuffered = backing("played-buffered");
    const playedUnloaded = backing("played-unloaded");
    const bufferedUnloaded = backing("buffered-unloaded");
    expect(playedBuffered.style.display).not.toBe("none");
    expect(playedUnloaded.style.display).toBe("none");
    expect(playedBuffered.style.right).toBe("80%");
    expect(playedBuffered.style.height).toBe("100%");
    expect(playedBuffered.className).toContain("w-[3px]");
    expect(playedBuffered.className).toContain(
      "group-data-[hovered=true]:w-[5px]",
    );
    expect(playedBuffered.className).toContain("bg-gray-300");
    const pbFill = playedBuffered.firstElementChild as HTMLElement;
    expect(pbFill.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(pbFill.className).toContain("opacity-60");
    expect(bufferedUnloaded.style.display).not.toBe("none");
    expect(bufferedUnloaded.style.right).toBe("40%");
    expect(bufferedUnloaded.style.height).toBe("100%");
    expect(bufferedUnloaded.className).toContain("w-[3px]");
    expect(bufferedUnloaded.className).toContain(
      "group-data-[hovered=true]:w-[5px]",
    );
    const buFill = bufferedUnloaded.firstElementChild as HTMLElement;
    expect(buFill.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(buFill.className).toContain("opacity-30");
    expect(segment.innerHTML).not.toContain("radial-gradient");
    expect(segment.innerHTML).not.toContain("mask-image");
    expect(segment.innerHTML).not.toContain("clip-path");

    // Paint order: body → backing → cap wrapper for each state.
    expect(
      buffered.compareDocumentPosition(bufferedUnloaded) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      bufferedUnloaded.compareDocumentPosition(bufferedCap) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      played.compareDocumentPosition(playedBuffered) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      playedBuffered.compareDocumentPosition(playedCap) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps body layers unchanged with no buffer-ahead; hides buffered cap/backing and uses unloaded backing under played cap", () => {
    setChapters(COLORED);
    renderSeekBar(fakeController);
    emitDuration(200);
    // Playhead 20, buffered ends at 10 (behind playhead) → no buffer ahead.
    mockBuffered([[0, 10]], 200, 20);
    emitTime(20, 200);
    act(() => {
      fakeController._emit("progress");
    });

    const played = colorState(0, "played") as HTMLElement;
    const buffered = colorState(0, "buffered") as HTMLElement;
    const unloaded = colorState(0, "unloaded") as HTMLElement;
    expect(played.style.width).toBe("20%");
    expect(buffered.style.left).toBe("20%");
    expect(buffered.style.width).toBe("0%");
    expect(unloaded.style.left).toBe("20%");
    expect(unloaded.style.width).toBe("80%");
    for (const el of [played, buffered, unloaded]) {
      expect(el.parentElement).toBe(chapterSpan(segmentByStart(0)));
    }
    const segment = segmentByStart(0);
    expect(
      segment.querySelectorAll("[data-chapter-color-region]"),
    ).toHaveLength(0);
    expect(
      segment.querySelector<HTMLElement>('[data-chapter-color-cap="played"]')
        ?.style.display,
    ).not.toBe("none");
    expect(
      segment.querySelector<HTMLElement>('[data-chapter-color-cap="buffered"]')
        ?.style.display,
    ).toBe("none");
    expect(
      segment.querySelector<HTMLElement>(
        '[data-chapter-color-backing="played-buffered"]',
      )?.style.display,
    ).toBe("none");
    expect(
      segment.querySelector<HTMLElement>(
        '[data-chapter-color-backing="played-unloaded"]',
      )?.style.display,
    ).not.toBe("none");
    expect(
      segment.querySelector<HTMLElement>(
        '[data-chapter-color-backing="buffered-unloaded"]',
      )?.style.display,
    ).toBe("none");
  });

  it("hover preview updates the direct buffered layer tail widths while hovered 10px", () => {
    setChapters(COLORED);
    renderSeekBar(fakeController);
    emitDuration(200);
    mockBuffered([[0, 20]], 200, 20);
    emitTime(20, 200);
    act(() => {
      fakeController._emit("progress");
    });
    expect(colorRegion(0, "buffered").style.width).toBe("0%");

    const rail = mockBarRect(); // 200px, 200s → 1px = 1s
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 60, pointerId: 1 }); // 60s preview
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 60, pointerId: 1 });
    });
    const buffered = colorState(0, "buffered") as HTMLElement;
    const unloaded = colorState(0, "unloaded") as HTMLElement;
    expect(buffered.style.left).toBe("20%");
    expect(buffered.style.width).toBe("40%");
    expect(buffered.className).not.toContain("rounded");
    expect(buffered.className).toContain("opacity-60");
    expect(unloaded.style.left).toBe("60%");
    expect(unloaded.style.width).toBe("40%");
    const seg = segmentByStart(0);
    expect(seg.dataset["hovered"]).toBe("true");
    expect(seg.className).toContain("data-[hovered=true]:h-2.5");
    expect(seg.className).not.toContain("--chapter-cap-r");
    expect(
      seg.querySelector<HTMLElement>('[data-chapter-color-cap="buffered"]')
        ?.style.right,
    ).toBe("40%");
    // Hover preview switches the played-cap pocket backing to buffered and
    // moves the buffered tail cap/backing to the preview frontier.
    expect(
      seg.querySelector<HTMLElement>(
        '[data-chapter-color-backing="played-buffered"]',
      )?.style.display,
    ).not.toBe("none");
    expect(
      seg.querySelector<HTMLElement>(
        '[data-chapter-color-backing="buffered-unloaded"]',
      )?.style.right,
    ).toBe("40%");
  });
});

describe("SeekBar chapter segments — linear time axis across the 2px visual gap", () => {
  const RAIL_WIDTH = 1000;
  const TOTAL_SECONDS = 100;

  function resolvePx(value: string, railWidth: number): number {
    const trimmed = value.trim();
    const calc = /^calc\((-?[\d.]+)%\s*([+-])\s*([\d.]+)px\)$/.exec(trimmed);
    if (calc !== null) {
      const pct = Number(calc[1]);
      const sign = calc[2] === "-" ? -1 : 1;
      const px = Number(calc[3]) * sign;
      return (pct / 100) * railWidth + px;
    }
    if (trimmed.endsWith("%")) {
      return (Number.parseFloat(trimmed) / 100) * railWidth;
    }
    return Number.parseFloat(trimmed);
  }

  function pxValue(value: string): number {
    return Number.parseFloat(value === "" ? "0" : value);
  }

  function segmentContainerBox(
    segment: HTMLElement,
    railWidth: number,
  ): { left: number; right: number; width: number } {
    const left = resolvePx(segment.style.left, railWidth);
    const width = resolvePx(segment.style.width, railWidth);
    return { left, right: left + width, width };
  }

  function segmentSpanBox(
    segment: HTMLElement,
    railWidth: number,
  ): { left: number; right: number; width: number } {
    const container = segmentContainerBox(segment, railWidth);
    const span = segment.querySelector<HTMLElement>(
      '[data-chapter-span="true"]',
    );
    if (span === null) {
      // Pre-fix layout: content percentages resolve against the 2px-trimmed
      // container, which is the bug this suite measures.
      return container;
    }
    const left = container.left + pxValue(span.style.left);
    const right = container.right - pxValue(span.style.right);
    return { left, right, width: right - left };
  }

  function childBoxInSegment(
    segment: HTMLElement,
    child: HTMLElement,
    railWidth: number,
  ): { left: number; right: number; width: number } {
    const span = segmentSpanBox(segment, railWidth);
    const leftPct = Number.parseFloat(child.style.left || "0");
    const widthPct = Number.parseFloat(child.style.width || "0");
    const left = span.left + (leftPct / 100) * span.width;
    const right = left + (widthPct / 100) * span.width;
    return { left, right, width: right - left };
  }

  function bufferGeometryBox(start: number, railWidth = RAIL_WIDTH) {
    const segment = segmentByStart(start);
    const layerChild = bufferChildren(start)[0];
    if (layerChild !== undefined) {
      return childBoxInSegment(segment, layerChild, railWidth);
    }
    const colored = colorState(start, "buffered");
    if (colored === null) {
      throw new Error(`no buffer state on chapter ${String(start)}`);
    }
    return childBoxInSegment(segment, colored, railWidth);
  }

  function toSeconds(px: number, railWidth = RAIL_WIDTH): number {
    return (px / railWidth) * TOTAL_SECONDS;
  }

  function mockRailWidth(width: number): HTMLElement {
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

  it("maps a buffer ending at the 30s chapter boundary to exactly 30s (0 lost seconds) and leaves the next chapter bufferless", () => {
    setChapters(CHAPTERS);
    renderSeekBar(fakeController);
    emitDuration(TOTAL_SECONDS);
    mockBuffered([[0, 30]], TOTAL_SECONDS, 0);
    emitTime(0, TOTAL_SECONDS);
    act(() => {
      fakeController._emit("progress");
    });

    const segA = segmentByStart(0);
    const segB = segmentByStart(30);
    const bufferABox = bufferGeometryBox(0);
    // MEASURED: buffer geometry ends at 300px == 30.00s (old trimmed layout: 299px == 29.90s).
    expect(bufferABox.right).toBeCloseTo(300, 6);
    expect(toSeconds(bufferABox.right)).toBeCloseTo(30, 4);
    expect(bufferABox.width).toBeCloseTo(300, 6);
    expect(toSeconds(segmentSpanBox(segA, RAIL_WIDTH).width)).toBeCloseTo(
      30,
      4,
    );
    expect(bufferChildren(30)).toHaveLength(0);

    // Visual gap stays exactly 2px centered on the 30% boundary (299px..301px).
    const containerA = segmentContainerBox(segA, RAIL_WIDTH);
    const containerB = segmentContainerBox(segB, RAIL_WIDTH);
    expect(containerA.right).toBeCloseTo(299, 6);
    expect(containerB.left).toBeCloseTo(301, 6);
    expect(containerB.left - containerA.right).toBeCloseTo(2, 6);
  });

  it("keeps a buffer crossing the boundary continuous in geometry/time and clipped only by the 2px gap (buffer [0,35] → 35s total, 34.8s visible)", () => {
    setChapters(CHAPTERS);
    renderSeekBar(fakeController);
    emitDuration(TOTAL_SECONDS);
    mockBuffered([[0, 35]], TOTAL_SECONDS, 0);
    emitTime(0, TOTAL_SECONDS);
    act(() => {
      fakeController._emit("progress");
    });

    const segA = segmentByStart(0);
    const segB = segmentByStart(30);
    expect(bufferChildren(30)).toHaveLength(1);

    const boxA = bufferGeometryBox(0);
    const boxB = bufferGeometryBox(30);
    // Geometry is continuous: chapter A ends at 300px (30s), chapter B starts
    // at the same 300px and ends at 350px (35s) — no dead time at the boundary.
    expect(boxA.left).toBeCloseTo(0, 6);
    expect(boxA.right).toBeCloseTo(300, 6);
    expect(boxB.left).toBeCloseTo(300, 6);
    expect(boxB.left).toBeCloseTo(boxA.right, 6);
    expect(boxB.right).toBeCloseTo(350, 6);
    expect(toSeconds(boxA.right)).toBeCloseTo(30, 4);
    expect(toSeconds(boxB.right)).toBeCloseTo(35, 4);

    // Only the existing 2px visual gap clips the painted buffer: 2px of the
    // 350px geometric span = 0.2s; displayed buffer time = 35s - 0.2s = 34.8s.
    const visualA = segmentContainerBox(segA, RAIL_WIDTH);
    const visualB = segmentContainerBox(segB, RAIL_WIDTH);
    const visibleA = Math.max(
      0,
      Math.min(boxA.right, visualA.right) - Math.max(boxA.left, visualA.left),
    );
    const visibleB = Math.max(
      0,
      Math.min(boxB.right, visualB.right) - Math.max(boxB.left, visualB.left),
    );
    const visibleSeconds = toSeconds(visibleA + visibleB);
    expect(visibleA).toBeCloseTo(299, 6);
    expect(visibleB).toBeCloseTo(49, 6);
    expect(visibleSeconds).toBeCloseTo(35 - (2 / RAIL_WIDTH) * 100, 4);
    expect(visibleSeconds).toBeCloseTo(34.8, 4);
  });

  it("keeps buffer and played exact across multiple consecutive boundaries with no cumulative drift", () => {
    setChapters([
      { ...PART_A, title: "Main 1", start: 0, end: 25, kind: null },
      { ...OPENING, title: "Intro", start: 25, end: 50, kind: "intro" },
      { ...PART_A, title: "Main 2", start: 50, end: 75, kind: null },
      { ...ENDING, title: "Outro", start: 75, end: 100, kind: "outro" },
    ]);
    renderSeekBar(fakeController);
    emitDuration(TOTAL_SECONDS);
    mockBuffered([[0, 63]], TOTAL_SECONDS, 0);
    emitTime(0, TOTAL_SECONDS);
    act(() => {
      fakeController._emit("progress");
    });

    // Buffer geometry per chapter: [0,25], [25,50], [50,63], none in [75,100].
    const bufferA = childBoxInSegment(
      segmentByStart(0),
      bufferChildren(0)[0] as HTMLElement,
      RAIL_WIDTH,
    );
    expect(bufferA.left).toBeCloseTo(0, 6);
    expect(bufferA.right).toBeCloseTo(250, 6);
    expect(toSeconds(bufferA.right)).toBeCloseTo(25, 4);

    const introBuffered = colorRegion(25, "buffered");
    const introSpan = segmentSpanBox(segmentByStart(25), RAIL_WIDTH);
    const introBufferEnd =
      introSpan.left +
      ((Number.parseFloat(introBuffered.style.left || "0") +
        Number.parseFloat(introBuffered.style.width || "0")) /
        100) *
        introSpan.width;
    expect(introBufferEnd).toBeCloseTo(500, 6);
    expect(toSeconds(introBufferEnd)).toBeCloseTo(50, 4);

    const bufferC = childBoxInSegment(
      segmentByStart(50),
      bufferChildren(50)[0] as HTMLElement,
      RAIL_WIDTH,
    );
    expect(bufferC.left).toBeCloseTo(500, 6);
    expect(bufferC.right).toBeCloseTo(630, 6);
    expect(toSeconds(bufferC.right)).toBeCloseTo(63, 4);
    expect(bufferChildren(75)).toHaveLength(0);

    // Played at 51s: chapter fills stay exact (0..25, 25..50) and Main 2 played
    // ends at 510px == 51.00s (old compressed layout: 510.92px == 51.09s).
    emitTime(51, TOTAL_SECONDS);
    const playedA = childBoxInSegment(
      segmentByStart(0),
      playedLayer(0),
      RAIL_WIDTH,
    );
    expect(playedA.right).toBeCloseTo(250, 6);
    const introPlayed = colorRegion(25, "played");
    const introPlayedSpan = segmentSpanBox(segmentByStart(25), RAIL_WIDTH);
    const introPlayedEnd =
      introPlayedSpan.left +
      (Number.parseFloat(introPlayed.style.width || "0") / 100) *
        introPlayedSpan.width;
    expect(introPlayedEnd).toBeCloseTo(500, 6);
    const playedC = childBoxInSegment(
      segmentByStart(50),
      playedLayer(50),
      RAIL_WIDTH,
    );
    expect(playedC.right).toBeCloseTo(510, 6);
    expect(toSeconds(playedC.right)).toBeCloseTo(51, 4);
  });

  it("maps hover preview and seek linearly at the gap center to the exact 30s boundary, and the gap edges stay continuous", () => {
    setChapters(CHAPTERS);
    renderSeekBar(fakeController);
    emitDuration(TOTAL_SECONDS);
    mockBuffered([[0, 10]], TOTAL_SECONDS, 0);
    emitTime(0, TOTAL_SECONDS);
    act(() => {
      fakeController._emit("progress");
    });
    const rail = mockRailWidth(RAIL_WIDTH);

    // Hover at 300px = exact 30s boundary (center of the 2px gap).
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 300, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 300, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-tooltip").textContent).toBe(
      "0:30 - Part A",
    );
    const previewA = bufferGeometryBox(0);
    expect(previewA.right).toBeCloseTo(300, 6);
    expect(toSeconds(previewA.right)).toBeCloseTo(30, 4);
    expect(bufferChildren(30)).toHaveLength(0);

    // Click/drag at the same boundary seeks to exactly 30s.
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 300, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 300, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek.mock.calls[0]?.[0] as number).toBeCloseTo(30, 6);

    // Right edge of the gap (301px = 30.1s): hover preview starts in chapter B
    // and ends at 301px == 30.1s linearly (old layout: 301.99px == 30.20s).
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 301, pointerId: 1 });
    });
    const previewB = childBoxInSegment(
      segmentByStart(30),
      bufferChildren(30)[0] as HTMLElement,
      RAIL_WIDTH,
    );
    expect(previewB.left).toBeCloseTo(300, 6);
    expect(previewB.right).toBeCloseTo(301, 6);
    expect(toSeconds(previewB.right)).toBeCloseTo(30.1, 4);
  });

  it("keeps the existing visual design frozen: 2px gap, pill rounding, colors, hover height (only the coordinate span is expanded)", () => {
    setChapters(CHAPTERS);
    renderSeekBar(fakeController);
    emitDuration(TOTAL_SECONDS);

    const segments = chapterSegments();
    expect(segments).toHaveLength(3);
    expect(segments[0]?.style.left).toBe("calc(0% + 0px)");
    expect(segments[0]?.style.width).toBe("calc(30% - 1px)");
    expect(segments[1]?.style.left).toBe("calc(30% + 1px)");
    expect(segments[1]?.style.width).toBe("calc(30% - 2px)");
    expect(segments[2]?.style.left).toBe("calc(60% + 1px)");
    expect(segments[2]?.style.width).toBe("calc(40% - 1px)");
    for (const segment of segments) {
      const classes = segment.className.split(" ");
      expect(classes).toContain("overflow-hidden");
      expect(classes).toContain("rounded-full");
      expect(classes).toContain("h-1.5");
      expect(classes).toContain("data-[hovered=true]:h-2.5");
      expect(classes).toContain("bg-gray-300");
      expect(classes).toContain("dark:bg-[#2A2A2A]");
      expect(segment.style.minWidth).toBe("2px");
      const span = segment.querySelector<HTMLElement>(
        '[data-chapter-span="true"]',
      );
      expect(span).not.toBeNull();
      const spanClasses = span?.className.split(" ") ?? [];
      // Purely a coordinate wrapper — no color, radius, opacity or layout look.
      expect(spanClasses).not.toContain("bg-gray-300");
      expect(spanClasses).not.toContain("rounded-full");
      expect(spanClasses).not.toContain("opacity-60");
      expect(spanClasses).not.toContain("overflow-hidden");
      expect(spanClasses).toContain("pointer-events-none");
    }
    expect(
      segments[1]?.querySelector<HTMLElement>('[data-chapter-span="true"]')
        ?.style.left,
    ).toBe("-1px");
    expect(
      segments[1]?.querySelector<HTMLElement>('[data-chapter-span="true"]')
        ?.style.right,
    ).toBe("-1px");

    const gaps = screen.queryAllByTestId("chapter-gap-highlight");
    expect(gaps).toHaveLength(2);
    expect(gaps.map((gap) => gap.style.left)).toEqual([
      "calc(30% - 1px)",
      "calc(60% - 1px)",
    ]);
    expect(gaps.every((gap) => gap.style.width === "2px")).toBe(true);
    for (const gap of gaps) {
      expect(gap.className).toContain("bg-white/15");
      expect(gap.className).toContain("rounded-full");
    }
    // Colour tokens/opacities untouched.
    expect(colorState(0, "played")?.className).toContain("opacity-100");
    expect(colorState(0, "buffered")?.className).toContain("opacity-60");
    expect(colorState(0, "unloaded")?.className).toContain("opacity-30");
  });
});
