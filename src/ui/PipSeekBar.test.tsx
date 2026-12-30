// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PipSeekBar, toTimeRanges } from "./PipSeekBar";
import { createPipPlayhead } from "./PipWindow/pipPlayhead";
import type { BufferedRangePayload } from "../lib/pipWindow";
import { SKIP_CATEGORY_STYLE } from "../utils/skipSegments/types";
import type { ClassifiedChapter } from "../utils/chapters/types";
import en from "../locales/en/translation.json";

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

const BAR_WIDTH_PX = 200;

function mockRailRect(width = BAR_WIDTH_PX): HTMLElement {
  const rail = screen.getByRole("slider");
  const rect = {
    left: 0,
    right: width,
    top: 0,
    bottom: 10,
    width,
    height: 10,
    x: 0,
    y: 0,
    toJSON: () => undefined,
  } as DOMRect;
  vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(rect);
  return rail;
}

interface RenderPipSeekBarOverrides {
  currentTime?: number;
  duration?: number;
  buffered?: BufferedRangePayload[];
  disabled?: boolean;
  showClocks?: boolean;
  onSeek?: (time: number) => void;
  chapters?: ClassifiedChapter[];
}

/**
 * Render the bar over a playhead channel seeded with `currentTime`.
 *
 * The bar subscribes to the channel instead of taking a value prop (the PiP
 * view publishes ~4/s and only the playhead moves), so a test that used to pass
 * `currentTime` seeds the channel and then publishes through it to simulate the
 * next `pip-state` arrival.
 */
function renderPipSeekBar(overrides: RenderPipSeekBarOverrides = {}) {
  const onSeek = overrides.onSeek ?? vi.fn();
  const playhead = createPipPlayhead(overrides.currentTime ?? 0);
  const view = render(
    <PipSeekBar
      playhead={playhead}
      duration={overrides.duration ?? 100}
      buffered={overrides.buffered ?? []}
      disabled={overrides.disabled ?? false}
      onSeek={onSeek}
      {...(overrides.showClocks === undefined
        ? {}
        : { showClocks: overrides.showClocks })}
      {...(overrides.chapters === undefined
        ? {}
        : { chapters: overrides.chapters })}
    />,
  );
  /** Publish a new position, exactly as a `pip-state` arrival would. */
  const publishTime = (time: number): void => {
    act(() => {
      playhead.publish(time);
    });
  };
  return { ...view, onSeek, playhead, publishTime };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("toTimeRanges adapter", () => {
  it("adapts plain {start,end} segments to the TimeRanges shape", () => {
    const ranges = toTimeRanges([
      { start: 5, end: 12 },
      { start: 20, end: 30 },
    ]);

    expect(ranges.length).toBe(2);
    expect(ranges.start(0)).toBe(5);
    expect(ranges.end(0)).toBe(12);
    expect(ranges.start(1)).toBe(20);
    expect(ranges.end(1)).toBe(30);
  });

  it("is empty (and never throws) for an empty list or an out-of-range index", () => {
    const empty = toTimeRanges([]);
    expect(empty.length).toBe(0);
    expect(empty.start(0)).toBe(0);
    expect(empty.end(3)).toBe(0);
  });
});

describe("PipSeekBar a11y", () => {
  it("exposes the rail as a bounded slider with an accessible name", () => {
    renderPipSeekBar();
    const rail = screen.getByRole("slider");

    // The name comes from the SHARED SeekRail (now_playing.progress), not from
    // a PiP-local label: the rail is one component, so its a11y contract is one
    // label across PlayerBar / full-screen / PiP.
    expect(rail.getAttribute("aria-label")).toBe("Playback progress");
    expect(rail.getAttribute("aria-valuemin")).toBe("0");
    expect(rail.getAttribute("aria-valuemax")).toBe("100");
    expect(rail.tabIndex).toBe(0);
  });

  it("mirrors the playhead into aria-valuenow / aria-valuetext", () => {
    renderPipSeekBar({ currentTime: 65, duration: 240 });
    const rail = screen.getByRole("slider");

    // 65 / 240 ≈ 27%.
    expect(rail.getAttribute("aria-valuenow")).toBe("27");
    expect(rail.getAttribute("aria-valuetext")).toBe("1:05");
  });
});

describe("PipSeekBar progress sync", () => {
  it("sizes the fill from currentTime/duration", () => {
    renderPipSeekBar({ currentTime: 25, duration: 100 });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");
  });

  it("clamps the fill into 0..100 when currentTime overshoots duration", () => {
    renderPipSeekBar({ currentTime: 150, duration: 100 });
    expect(screen.getByTestId("progress-fill").style.width).toBe("100%");
  });

  it("renders the current clock and the duration clock", () => {
    renderPipSeekBar({ currentTime: 65, duration: 240 });
    expect(screen.getByText("1:05")).toBeTruthy();
    expect(screen.getByText("4:00")).toBeTruthy();
  });

  it("shows the --:-- placeholder before a duration is known", () => {
    renderPipSeekBar({ duration: 0 });
    expect(screen.getByText("--:--")).toBeTruthy();
  });

  it("omits both clocks when showClocks is false (compact row)", () => {
    const { container } = renderPipSeekBar({
      currentTime: 65,
      duration: 240,
      showClocks: false,
    });

    expect(container.textContent).toBe("");
    expect(screen.getByRole("slider")).toBeTruthy();
  });

  it("updates the fill when the playhead moves, without a re-render", () => {
    const { onSeek, playhead, rerender } = renderPipSeekBar({
      currentTime: 10,
      duration: 100,
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("10%");

    // A publish through the channel — the live path — moves the fill without
    // asking React to re-render the bar.
    playhead.publish(40);
    expect(screen.getByTestId("progress-fill").style.width).toBe("40%");

    // A re-render with a new `buffered` array must resync from the channel, so
    // a bar whose effect re-runs cannot fall back to a stale position.
    playhead.publish(60);
    rerender(
      <PipSeekBar
        playhead={playhead}
        duration={100}
        buffered={[]}
        disabled={false}
        onSeek={onSeek}
      />,
    );
    expect(screen.getByTestId("progress-fill").style.width).toBe("60%");
  });
});

describe("PipSeekBar buffer segments", () => {
  it("cuts the buffered segment head at the playhead (no buffer behind the playhead)", () => {
    renderPipSeekBar({
      currentTime: 5,
      duration: 100,
      buffered: [{ start: 5, end: 12 }],
    });

    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    // Range [5,12] starts exactly at the playhead 5 → [5%, 12%].
    expect(seg.style.left).toBe("5%");
    expect(Number.parseFloat(seg.style.width)).toBeCloseTo(7, 6);
  });

  it("keeps the same PiP buffer DOM node across publishes and hover re-renders (stable, no flicker)", () => {
    const { publishTime } = renderPipSeekBar({
      currentTime: 20,
      duration: 100,
      buffered: [{ start: 0, end: 60 }],
    });
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(1);
    const child = buffer.children[0] as HTMLElement;
    publishTime(25);
    publishTime(35);
    expect(buffer.children[0]).toBe(child);
    const rail = mockRailRect();
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 60, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 80, pointerId: 1 });
    });
    expect(buffer.children[0]).toBe(child);
    publishTime(50);
    expect(buffer.children[0]).toBe(child);
    expect(child.style.left).toBe("50%");
    expect(child.style.width).toBe("10%");
  });

  it("SPEC: PiP hides disconnected buffered ranges and only shows the contiguous run at the playhead", () => {
    const { publishTime } = renderPipSeekBar({
      currentTime: 20,
      duration: 100,
      buffered: [
        { start: 0, end: 30 },
        { start: 60, end: 90 },
      ],
    });
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(1);
    let seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("20%");
    expect(seg.style.width).toBe("10%");

    // Seek into the disconnected range: [70,90] only.
    publishTime(70);
    expect(buffer.childElementCount).toBe(1);
    seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("70%");
    expect(seg.style.width).toBe("20%");

    // Seek into the gap: the stale buffer child is removed.
    publishTime(40);
    expect(buffer.childElementCount).toBe(0);

    // Seek back: only the contiguous [10,30] run shows.
    publishTime(10);
    expect(buffer.childElementCount).toBe(1);
    seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("10%");
    expect(seg.style.width).toBe("20%");
  });

  it("SPEC: PiP buffer only paints ahead of the playhead and recalculates on seek back", () => {
    const { publishTime } = renderPipSeekBar({
      currentTime: 50,
      duration: 100,
      buffered: [{ start: 0, end: 60 }],
    });
    const buffer = screen.getByTestId("buffer-fill");
    let seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("50%");
    expect(seg.style.width).toBe("10%");

    publishTime(20);
    expect(buffer.childElementCount).toBe(1);
    seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("20%");
    expect(seg.style.width).toBe("40%");
  });

  it("renders nothing for an empty buffered list (no crash)", () => {
    renderPipSeekBar({ currentTime: 5, duration: 100, buffered: [] });
    expect(screen.getByTestId("buffer-fill").childElementCount).toBe(0);
  });

  it("clears stale segments when buffered becomes empty", () => {
    const { rerender, onSeek, playhead } = renderPipSeekBar({
      currentTime: 5,
      duration: 100,
      buffered: [{ start: 5, end: 12 }],
    });
    expect(screen.getByTestId("buffer-fill").childElementCount).toBe(1);

    rerender(
      <PipSeekBar
        playhead={playhead}
        duration={100}
        buffered={[]}
        disabled={false}
        onSeek={onSeek}
      />,
    );

    expect(screen.getByTestId("buffer-fill").childElementCount).toBe(0);
  });
});

describe("PipSeekBar hover", () => {
  it("shows the time tooltip and the thumb while hovering", () => {
    renderPipSeekBar({ currentTime: 0, duration: 240 });
    const rail = mockRailRect();

    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });

    const tooltip = screen.getByTestId("seek-tooltip");
    // 100 / 200 px of a 240s track = 2:00.
    expect(tooltip.textContent).toBe("2:00");
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-100");
  });

  it("hides the thumb again on pointer leave", () => {
    renderPipSeekBar({ currentTime: 0, duration: 240 });
    const rail = mockRailRect();

    act(() => {
      fireEvent.pointerEnter(rail, { pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });

    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-0");
  });

  it("inherits the shared rail's symmetric hover growth (6px → 10px) without changing layout height", () => {
    renderPipSeekBar({ currentTime: 0, duration: 240 });
    const rail = mockRailRect();

    expect(rail.className.split(" ")).toContain("h-1.5");
    expect(rail.className.split(" ")).toContain("scale-y-100");

    act(() => {
      fireEvent.pointerEnter(rail, { pointerId: 1 });
    });
    expect(rail.className.split(" ")).toContain("scale-y-[1.6667]");
    expect(rail.className.split(" ")).toContain("h-1.5");
    expect(screen.getByTestId("seek-thumb").style.transform).toBe(
      "scaleY(0.6)",
    );

    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(rail.className.split(" ")).toContain("scale-y-100");
    expect(screen.getByTestId("seek-thumb").style.transform).toBe("");
  });
});

describe("PipSeekBar drag", () => {
  it("commits the pressed position through onSeek", () => {
    const { onSeek } = renderPipSeekBar({ currentTime: 0, duration: 100 });
    const rail = mockRailRect();

    act(() => {
      fireEvent.pointerDown(rail, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith(50);
  });

  it("does not commit on a failsafe blur (no phantom seek)", () => {
    const { onSeek } = renderPipSeekBar({ currentTime: 0, duration: 100 });
    const rail = mockRailRect();

    act(() => {
      fireEvent.pointerDown(rail, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.blur(window);
    });

    expect(onSeek).not.toHaveBeenCalled();
  });
});

describe("PipSeekBar chapter segments (shared SeekRail)", () => {
  const chapters = [
    {
      title: "Opening",
      start: 0,
      end: 30,
      duration: 100,
      kind: "intro" as const,
      score: 4,
      reason: "test",
    },
    {
      title: "Part A",
      start: 30,
      end: 70,
      duration: 100,
      kind: null,
      score: 0,
      reason: "test",
    },
    {
      title: "Ending",
      start: 70,
      end: 100,
      duration: 100,
      kind: "outro" as const,
      score: 4,
      reason: "test",
    },
  ];

  function segments(): HTMLElement[] {
    return screen.queryAllByTestId("chapter-segment");
  }

  function segmentAt(start: number): HTMLElement {
    const segment = segments().find(
      (el) => el.dataset["chapterStartSeconds"] === String(start),
    );
    if (segment === undefined) {
      throw new Error(`chapter segment ${String(start)} missing`);
    }
    return segment;
  }

  function colorLayers(start: number): HTMLElement[] {
    return Array.from(
      segmentAt(start).querySelectorAll<HTMLElement>(
        '[data-chapter-color-layer="true"]',
      ),
    );
  }

  function colorState(
    start: number,
    state: "played" | "buffered" | "unloaded",
  ): HTMLElement {
    const layer = segmentAt(start).querySelector<HTMLElement>(
      `[data-chapter-color-state="${state}"]`,
    );
    if (layer === null) throw new Error(`color state ${state} missing`);
    return layer;
  }

  function colorRegion(
    start: number,
    state: "played" | "buffered" | "unloaded",
  ): HTMLElement {
    return colorState(start, state);
  }

  function playedOf(start: number): HTMLElement {
    const played = segmentAt(start).querySelector<HTMLElement>(
      '[data-chapter-played-layer="true"]',
    );
    if (played === null) throw new Error("played layer missing");
    return played;
  }

  function bufferOf(start: number): HTMLElement[] {
    const layer = segmentAt(start).querySelector<HTMLElement>(
      '[data-chapter-buffer-layer="true"]',
    );
    return layer === null
      ? []
      : Array.from(layer.children as HTMLCollectionOf<HTMLElement>);
  }

  it("renders the shared chapter segments with 3-state classified colours and layer-1 played updates from the PiP playhead (no active overlay)", () => {
    const { publishTime } = renderPipSeekBar({
      currentTime: 10,
      duration: 100,
      chapters,
    });
    expect(segments()).toHaveLength(3);
    expect(screen.queryByTestId("chapter-highlight-layer")).toBeNull();
    expect(screen.queryAllByTestId("chapter-segment-highlight")).toHaveLength(
      0,
    );
    for (const segment of segments()) {
      expect(segment.dataset["active"]).toBeUndefined();
    }
    // Classified chapters: 3 colour layers (played 100 / buffered-ahead 60 /
    // unloaded 30) with the category token; main has none and keeps layer 1.
    for (const start of [0, 70]) {
      const layers = colorLayers(start);
      expect(layers).toHaveLength(3);
      const token =
        start === 0
          ? SKIP_CATEGORY_STYLE.intro.bar
          : SKIP_CATEGORY_STYLE.outro.bar;
      for (const layer of layers) expect(layer.className).toContain(token);
    }
    expect(colorLayers(30)).toHaveLength(0);
    expect(segments()[1]?.className).toContain("bg-gray-300");
    expect(segments()[1]?.className).toContain("dark:bg-[#2A2A2A]");
    expect(colorState(0, "played").className).toContain("opacity-100");
    expect(colorState(0, "buffered").className).toContain("opacity-60");
    expect(colorState(0, "unloaded").className).toContain("opacity-30");

    // Intro coloured: played wrapper follows the PiP playhead.
    expect(Number.parseFloat(colorRegion(0, "played").style.width)).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    publishTime(50);
    expect(colorRegion(0, "played").style.width).toBe("100%");
    // Main content (uncoloured): layer-1 played fill.
    expect(Number.parseFloat(playedOf(30).style.width)).toBeCloseTo(
      (20 / 40) * 100,
      5,
    );
    publishTime(85);
    expect(playedOf(30).style.width).toBe("100%");
    expect(
      Number.parseFloat(colorRegion(70, "played").style.width),
    ).toBeCloseTo((15 / 30) * 100, 5);
  });

  it("clips PiP buffer/played into their own chapter segments, and coloured segments show 3 states with no buffer behind the playhead", () => {
    const { publishTime } = renderPipSeekBar({
      currentTime: 10,
      duration: 100,
      chapters,
      buffered: [{ start: 0, end: 60 }],
    });

    // Intro (classified, 0-30): no layer-1 buffer/played children; its colour
    // layers split at playhead 10 (33.33%) and buffer end 60→clipped 30 (100%).
    expect(
      segmentAt(0).querySelector('[data-chapter-buffer-layer="true"]'),
    ).toBeNull();
    expect(
      segmentAt(0).querySelector('[data-chapter-played-layer="true"]'),
    ).toBeNull();
    expect(Number.parseFloat(colorRegion(0, "played").style.width)).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    expect(
      Number.parseFloat(colorRegion(0, "buffered").style.left),
    ).toBeCloseTo((10 / 30) * 100, 5);
    expect(
      Number.parseFloat(colorRegion(0, "buffered").style.width),
    ).toBeCloseTo(((30 - 10) / 30) * 100, 5);
    expect(
      Number.parseFloat(colorState(0, "unloaded").style.width),
    ).toBeCloseTo(0, 5);

    // Part A (uncoloured, 30-70): layer-1 buffer ahead of playhead. Playhead 10
    // is before this segment so local playhead is 0; buffered [0,60] clipped to
    // the segment is [0,30] → left 0%, width 75%.
    const second = bufferOf(30);
    expect(second).toHaveLength(1);
    expect(second[0]?.style.left).toBe("0%");
    expect(Number.parseFloat(second[0]?.style.width ?? "")).toBeCloseTo(
      (30 / 40) * 100,
      5,
    );
    expect(second[0]?.className).toContain("bg-gray-400");
    expect(second[0]?.className).toContain("dark:bg-gray-500");
    // Original HEAD buffer token (rounded-r-sm) + rounded-full clipped
    // segment containers.
    expect(second[0]?.className).toContain("rounded-r-sm");
    expect(second[0]?.className).not.toContain("rounded-r-full");
    expect(segmentAt(30).className).toContain("rounded-full");
    expect(segmentAt(30).className).toContain("overflow-hidden");
    expect(segmentAt(0).className).toContain("rounded-full");
    expect(segmentAt(0).className).toContain("overflow-hidden");
    expect(playedOf(30).style.width).toBe("0%");

    // Ending (classified, 70-100): no buffered data reached it → unloaded 30%.
    expect(bufferOf(70)).toHaveLength(0);
    expect(colorRegion(70, "played").style.width).toBe("0%");
    expect(colorRegion(70, "buffered").style.width).toBe("0%");
    expect(colorState(70, "unloaded").style.left).toBe("0%");
    expect(colorState(70, "unloaded").style.width).toBe("100%");

    // Seek forward into Part A (40s): its layer-1 buffer is clipped at the new
    // playhead (local 25%) — nothing is painted behind it.
    publishTime(40);
    expect(Number.parseFloat(playedOf(30).style.width)).toBeCloseTo(
      (10 / 40) * 100,
      5,
    );
    const afterSeek = bufferOf(30);
    expect(afterSeek).toHaveLength(1);
    expect(Number.parseFloat(afterSeek[0]?.style.left ?? "")).toBeCloseTo(
      (10 / 40) * 100,
      5,
    );
    expect(Number.parseFloat(afterSeek[0]?.style.width ?? "")).toBeCloseTo(
      ((30 - 10) / 40) * 100,
      5,
    );
    expect(screen.getByTestId("buffer-fill").className.split(" ")).toContain(
      "hidden",
    );
    expect(
      screen.getByTestId("progress-fill").parentElement?.className.split(" "),
    ).toContain("hidden");
  });

  it("SHORT BUFFER: PiP renders the exact buffered span (not stretched/min-width) and nothing when buffered is empty or disconnected", () => {
    const view = renderPipSeekBar({
      currentTime: 10,
      duration: 100,
      buffered: [{ start: 10, end: 12 }],
      chapters,
    });
    const introBuffered = colorRegion(0, "buffered");
    const introUnloaded = colorState(0, "unloaded");
    // 2s of the 30s Intro = 6.666...%; starts at playhead 10/30 = 33.33%.
    expect(Number.parseFloat(introBuffered.style.left)).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(introBuffered.style.width)).toBeCloseTo(
      (2 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(introUnloaded.style.left)).toBeCloseTo(
      (12 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(introUnloaded.style.width)).toBeCloseTo(
      ((30 - 12) / 30) * 100,
      5,
    );
    expect(introBuffered.style.minWidth).toBe("");
    // Main content [30,70] gets no padded buffer child.
    expect(bufferOf(30)).toHaveLength(0);

    // Empty buffered list: no buffer UI (coloured buffered width 0%, uncoloured none).
    view.rerender(
      <PipSeekBar
        playhead={view.playhead}
        duration={100}
        buffered={[]}
        disabled={false}
        onSeek={view.onSeek}
        chapters={chapters}
      />,
    );
    expect(colorRegion(0, "buffered").style.width).toBe("0%");
    expect(Number.parseFloat(colorState(0, "unloaded").style.left)).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    expect(
      Number.parseFloat(colorState(0, "unloaded").style.width),
    ).toBeCloseTo(((30 - 10) / 30) * 100, 5);
    expect(bufferOf(30)).toHaveLength(0);

    // Disconnected future range [80,90] with playhead 10: no buffer anywhere.
    view.rerender(
      <PipSeekBar
        playhead={view.playhead}
        duration={100}
        buffered={[{ start: 80, end: 90 }]}
        disabled={false}
        onSeek={view.onSeek}
        chapters={chapters}
      />,
    );
    expect(colorRegion(0, "buffered").style.width).toBe("0%");
    expect(colorRegion(70, "buffered").style.width).toBe("0%");
    expect(bufferOf(30)).toHaveLength(0);
  });

  it("unifies PiP hover preview with the real chapter buffer state (no legacy buffer-preview overlay; category `.bar` + opacity-60)", () => {
    renderPipSeekBar({
      currentTime: 10,
      duration: 100,
      buffered: [{ start: 10, end: 15 }],
      chapters,
    });
    const rail = mockRailRect(); // 200px, 100s
    const bufferedRegion = colorRegion(0, "buffered");
    const buffered = colorState(0, "buffered");
    const unloaded = colorState(0, "unloaded");
    // Real buffer [10,15] in Intro [0,30]: left 33.33%, width 16.67%.
    expect(Number.parseFloat(bufferedRegion.style.left)).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(bufferedRegion.style.width)).toBeCloseTo(
      (5 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(unloaded.style.left)).toBeCloseTo(
      (15 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(unloaded.style.width)).toBeCloseTo(
      ((30 - 15) / 30) * 100,
      5,
    );

    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 50, pointerId: 1 }); // 25s
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 50, pointerId: 1 });
    });
    expect(screen.queryByTestId("buffer-preview")).toBeNull();
    // Hover preview extends the SAME buffered wrapper to 25s: [10,25].
    expect(Number.parseFloat(bufferedRegion.style.left)).toBeCloseTo(
      (10 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(bufferedRegion.style.width)).toBeCloseTo(
      (15 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(unloaded.style.left)).toBeCloseTo(
      (25 / 30) * 100,
      5,
    );
    expect(buffered.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
    expect(buffered.className).toContain("opacity-60");

    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(Number.parseFloat(bufferedRegion.style.width)).toBeCloseTo(
      (5 / 30) * 100,
      5,
    );
    expect(Number.parseFloat(unloaded.style.left)).toBeCloseTo(
      (15 / 30) * 100,
      5,
    );
  });

  it("hides PiP light gap markers when the hover preview crosses a boundary and restores them on leave; boundary hover thickens both neighbours", () => {
    renderPipSeekBar({
      currentTime: 10,
      duration: 100,
      buffered: [{ start: 10, end: 15 }],
      chapters,
    });
    const gaps = () => screen.queryAllByTestId("chapter-gap-highlight");
    const gapAt = (left: string): HTMLElement => {
      const gap = gaps().find((g) => g.style.left === left);
      if (gap === undefined) throw new Error(`gap at ${left} not found`);
      return gap;
    };
    const gap30 = gapAt("calc(30% - 1px)");
    const gap70 = gapAt("calc(70% - 1px)");
    expect(gap30.style.display).not.toBe("none");
    expect(gap70.style.display).not.toBe("none");

    const rail = mockRailRect(); // 200px, 100s → 2px per second
    // Hover 40s: ahead of playhead 10 and past the 30s boundary, before 70s.
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 80, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 80, pointerId: 1 });
    });
    expect(gap30.style.display).toBe("none");
    expect(gap70.style.display).not.toBe("none");

    // Hover at 25s (ahead of playhead, before 30s) → marker returns.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 50, pointerId: 1 });
    });
    expect(gap30.style.display).not.toBe("none");

    // Hover 80s crosses both boundaries → both markers hidden.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 160, pointerId: 1 });
    });
    expect(gap30.style.display).toBe("none");
    expect(gap70.style.display).toBe("none");

    // Leave restores both by the real buffered frontier (15s).
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(gap30.style.display).not.toBe("none");
    expect(gap70.style.display).not.toBe("none");

    // Boundary hover region: exact 70s boundary (140px) → both neighbours
    // (Part A start 30 and Ending start 70) thicken together. Playhead is 10s
    // (Opening, chapter 1) so the playhead-anchored range also includes it.
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 140, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 140, pointerId: 1 });
    });
    expect(segments()[0]?.dataset["hovered"]).toBe("true");
    expect(segments()[1]?.dataset["hovered"]).toBe("true");
    expect(segments()[2]?.dataset["hovered"]).toBe("true");

    // Move inside Part A: anchor Opening (playhead ch1) → current Part A
    // (ch2) = Opening + Part A; Ending collapses back to 6px.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 });
    });
    expect(segments()[0]?.dataset["hovered"]).toBe("true");
    expect(segments()[1]?.dataset["hovered"]).toBe("true");
    expect(segments()[2]?.dataset["hovered"]).toBeUndefined();
    // Leaving clears every expanded chapter.
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(segments().every((s) => s.dataset["hovered"] === undefined)).toBe(
      true,
    );
  });

  it("expands PiP chapter range from enter anchor to current and shrinks when reversing", () => {
    renderPipSeekBar({ currentTime: 0, duration: 100, chapters });
    const rail = mockRailRect(); // 200px, 100s; chapters 0-30,30-70,70-100
    const hovered = () =>
      segments()
        .filter((s) => s.dataset["hovered"] === "true")
        .map((s) => s.dataset["chapterStart"]);
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 20, pointerId: 1 }); // 10s Intro
    });
    expect(hovered()).toEqual(["chapter-0"]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 }); // 50s Part A
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 170, pointerId: 1 }); // 85s Ending
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30", "chapter-70"]);
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 }); // back to Part A
    });
    expect(hovered()).toEqual(["chapter-0", "chapter-30"]);
    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(hovered()).toEqual([]);
  });

  it("keeps the PiP playhead subscription alive when buffered/duration change during a drag (no early return) and resyncs after release", () => {
    const onSeek = vi.fn();
    const playhead = createPipPlayhead(10);
    const view = render(
      <PipSeekBar
        playhead={playhead}
        duration={100}
        buffered={[{ start: 0, end: 20 }]}
        disabled={false}
        onSeek={onSeek}
        chapters={chapters}
      />,
    );
    const rail = mockRailRect();
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 60, pointerId: 1 }); // 30s
    });
    // buffered/duration props change mid-drag -> effect re-runs; it must NOT
    // return before subscribing and drop the playhead subscription.
    view.rerender(
      <PipSeekBar
        playhead={playhead}
        duration={200}
        buffered={[{ start: 80, end: 86 }]}
        disabled={false}
        onSeek={onSeek}
        chapters={chapters}
      />,
    );
    act(() => {
      fireEvent.pointerUp(window, { clientX: 60, pointerId: 1 });
    });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    // A later publish must still move the fill and colour state.
    act(() => {
      playhead.publish(80);
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("40%");
    expect(Number.parseFloat(colorRegion(0, "played").style.width)).toBeCloseTo(
      100,
      5,
    );
    // Ending (70-100): played 10/30 = 33.33%, buffer ahead [80,86] = 6/30 = 20%.
    expect(
      Number.parseFloat(colorRegion(70, "played").style.width),
    ).toBeCloseTo((10 / 30) * 100, 5);
    expect(
      Number.parseFloat(colorRegion(70, "buffered").style.width),
    ).toBeCloseTo((6 / 30) * 100, 5);
  });

  it("highlights the hovered segment in PiP and keeps the chapter tooltip", () => {
    renderPipSeekBar({ currentTime: 50, duration: 100, chapters });
    const rail = mockRailRect();

    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerId: 1 }); // 50s
    });

    expect(segments()[1]?.dataset["hovered"]).toBe("true");
    expect(segments()[0]?.dataset["hovered"]).toBeUndefined();
    expect(segments()[1]?.className).toContain("data-[hovered=true]:h-2.5");
    expect(segments()[1]?.className).not.toContain("scale-y");
    expect(screen.queryAllByTestId("chapter-segment-highlight")).toHaveLength(
      0,
    );
    // Segmented PiP rail: hovered piece thickens, root does not scale, thumb
    // keeps its 12px circle without counter-scale (and carries the ring).
    expect(rail.className.split(" ")).not.toContain("scale-y-[1.6667]");
    const thumb = screen.getByTestId("seek-thumb");
    expect(thumb.style.transform).toBe("");
    expect(thumb.className).toContain("ring-1");
    expect(thumb.className).toContain("ring-black/20");
    expect(screen.getByTestId("seek-tooltip").textContent).toBe(
      "0:50 - Part A",
    );

    act(() => {
      fireEvent.pointerLeave(rail, { pointerId: 1 });
    });
    expect(segments().every((s) => s.dataset["hovered"] === undefined)).toBe(
      true,
    );
  });

  it("renders no chapter segments and stays unchanged for no/one chapter or no chapters prop", () => {
    const one = renderPipSeekBar({
      currentTime: 0,
      duration: 100,
      chapters: chapters.slice(0, 1),
    });
    expect(segments()).toHaveLength(0);
    // One classified chapter keeps the legacy single band, no gaps.
    expect(screen.queryAllByTestId("chapter-marker")).toHaveLength(1);
    expect(screen.queryAllByTestId("chapter-marker")[0]?.style.width).toBe(
      "30%",
    );
    one.unmount();

    renderPipSeekBar({ currentTime: 0, duration: 100 });
    expect(segments()).toHaveLength(0);
    expect(screen.queryByTestId("skip-marker-layer")).toBeNull();
  });

  it("maps PiP buffer across a chapter boundary on the linear time axis [0,35] → 0..30s + 30..35s", () => {
    const railWidth = 1000;
    const resolvePx = (value: string): number => {
      const m = /^calc\((-?[\d.]+)%\s*([+-])\s*([\d.]+)px\)$/.exec(
        value.trim(),
      );
      if (m !== null) {
        return (
          (Number(m[1]) / 100) * railWidth +
          Number(m[3]) * (m[2] === "-" ? -1 : 1)
        );
      }
      return value.trim().endsWith("%")
        ? (Number.parseFloat(value) / 100) * railWidth
        : Number.parseFloat(value);
    };
    const boxOf = (segment: HTMLElement, child: HTMLElement) => {
      const containerLeft = resolvePx(segment.style.left);
      const containerWidth = resolvePx(segment.style.width);
      const span = segment.querySelector<HTMLElement>(
        '[data-chapter-span="true"]',
      );
      const spanLeft =
        span === null
          ? containerLeft
          : containerLeft + Number.parseFloat(span.style.left || "0");
      const spanWidth =
        span === null
          ? containerWidth
          : containerWidth -
            Number.parseFloat(span.style.left || "0") -
            Number.parseFloat(span.style.right || "0");
      const left =
        spanLeft +
        (Number.parseFloat(child.style.left || "0") / 100) * spanWidth;
      const width =
        (Number.parseFloat(child.style.width || "0") / 100) * spanWidth;
      return { left, right: left + width };
    };

    renderPipSeekBar({
      currentTime: 0,
      duration: 100,
      chapters,
      buffered: [{ start: 0, end: 35 }],
    });

    // Intro [0,30] is classified: its ahead-buffer is the 60%-opacity colour
    // region; Part A [30,70] is main: layer-1 gray buffer child.
    const bufferA = boxOf(segmentAt(0), colorRegion(0, "buffered"));
    const bufferB = boxOf(segmentAt(30), bufferOf(30)[0] as HTMLElement);
    expect(bufferA.left).toBeCloseTo(0, 6);
    expect(bufferA.right).toBeCloseTo(300, 6);
    expect(bufferB.left).toBeCloseTo(300, 6);
    expect(bufferB.right).toBeCloseTo(350, 6);
    expect((bufferB.right / railWidth) * 100).toBeCloseTo(35, 4);
    expect(colorRegion(70, "buffered").style.width).toBe("0%");
  });
});

describe("PipSeekBar disabled state", () => {
  it("keeps the rail non-interactive when disabled", () => {
    renderPipSeekBar({ duration: 100, disabled: true });
    const classes = screen.getByRole("slider").className.split(" ");

    expect(classes).toContain("cursor-default");
    expect(classes).not.toContain("cursor-pointer");
    expect(classes).not.toContain("hover:h-1.5");
  });

  it("never commits a seek when disabled", () => {
    const { onSeek } = renderPipSeekBar({
      duration: 100,
      disabled: true,
    });
    const rail = mockRailRect();

    act(() => {
      fireEvent.pointerDown(rail, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(onSeek).not.toHaveBeenCalled();
  });
});
