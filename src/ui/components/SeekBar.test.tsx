// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import type { AudioController } from "../../lib/AudioController";
import { SeekBar } from "./SeekBar";
import { useSkipSegmentsStore } from "../../store/skipSegmentsStore";
import en from "../../locales/en/translation.json";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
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
    getBuffered: vi.fn(),
    seek: vi.fn(),
    _handlers: {} as Record<string, Handler[]>,
    _emit(event: string, payload?: unknown) {
      for (const h of fakeController._handlers[event] ?? []) h(payload);
    },
  };
  return { fakeController };
});

function installFakeOn() {
  fakeController.on.mockImplementation(
    (event: string, handler: (payload: unknown) => void) => {
      (fakeController._handlers[event] ??= []).push(handler);
      return () => {
        fakeController._handlers[event] = (
          fakeController._handlers[event] ?? []
        ).filter((h) => h !== handler);
      };
    },
  );
}

function setBuffered(
  ranges: Array<[number, number]>,
  duration = 1000,
  currentTime = 10,
) {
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

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "track-1",
    title: "Song",
    artist: "Artist",
    streamUrl: "/drive-stream/track-1",
    ...overrides,
  };
}

interface RenderSeekBarOverrides {
  track?: Track | null;
  audio?: AudioController;
  active?: boolean;
  variant?: "default" | "top";
  showClocks?: boolean;
  clockClassName?: string;
}

function renderSeekBar(overrides: RenderSeekBarOverrides = {}) {
  return render(
    <SeekBar
      currentTrack={makeTrack()}
      audio={fakeController as unknown as AudioController}
      {...overrides}
    />,
  );
}

function mockBarRect() {
  const bar = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
  const rect = {
    left: 0,
    right: 200,
    top: 0,
    bottom: 10,
    width: 200,
    height: 10,
    x: 0,
    y: 0,
    toJSON: () => {},
  } as DOMRect;
  vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);
  return bar;
}

beforeEach(() => {
  fakeController.on.mockClear();
  fakeController.getDuration.mockClear();
  fakeController.getBuffered.mockClear();
  fakeController.seek.mockClear();
  captureErrorMock.mockClear();
  installFakeOn();
  fakeController.getDuration.mockReturnValue(0);
  setBuffered([]);
  fakeController._handlers = {};
});

afterEach(() => {
  cleanup();
  fakeController._handlers = {};
});

describe("SeekBar progress sync driven by AudioController events", () => {
  it("BUG regression: updates progress fill + time text when AudioController emits timeupdate", () => {
    renderSeekBar();

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });

    expect(screen.getByText("1:00")).toBeTruthy();
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");
  });

  it("BUG regression: syncs duration state from AudioController durationchange event", () => {
    renderSeekBar();

    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    expect(screen.getByText("4:00")).toBeTruthy();
  });

  it("seeds duration from AudioController.getDuration() on mount", () => {
    fakeController.getDuration.mockReturnValue(300);
    renderSeekBar();
    expect(screen.getByText("5:00")).toBeTruthy();
  });

  it("commits a drag via AudioController.seek (not a DOM audio element)", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    const bar = mockBarRect();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("BUG regression: drag uses fresh duration when durationchange arrives mid-drag (no seek-to-0 race)", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    const bar = mockBarRect();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });

    act(() => {
      fakeController._emit("durationchange", { duration: 480 });
    });

    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(240);
  });

  it("BUG regression: buffer bar renders audio.buffered segments when AudioController emits progress", () => {
    renderSeekBar();
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("0%");
    expect(seg.style.width).toBe("30%");
  });

  it("BUG regression: forward seek shows only the future buffered segment (pre-seek past range dropped)", () => {
    renderSeekBar();
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered(
      [
        [0, 30],
        [500, 510],
      ],
      1000,
      505,
    );
    // Move the UI playhead to the seek target (the seek's timeupdate precedes
    // the buffer redraw in the real flow) so the drop filters use the position
    // the fill shows, not the raw clock.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 505, duration: 1000 });
    });
    act(() => {
      fakeController._emit("progress");
    });

    // Pre-seek [0,30] ends before currentTime=505 -> dropped entirely; [500,510]
    // spans the playhead -> rendered with its head pulled back 2% (to 48.5%)
    // under the fill's round cap; the fill covers [0,505] above it, so only
    // [505,510] is visible.
    expect(buffer.childElementCount).toBe(1);
    expect((buffer.children[0] as HTMLElement).style.left).toBe("48.5%");
    expect((buffer.children[0] as HTMLElement).style.width).toBe("2.5%");
  });

  it("BUG regression: buffer bar clears when buffered data becomes empty", () => {
    renderSeekBar();
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });
    expect(buffer.childElementCount).toBe(1);

    setBuffered([], 1000, 10);
    act(() => {
      fakeController._emit("progress");
    });
    expect(buffer.childElementCount).toBe(0);
  });

  it("subscribes to progress events even when inactive (buffer populates before the view opens)", () => {
    renderSeekBar({ active: false });
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);
  });

  it("unsubscribes timeupdate, durationchange and progress handlers on unmount (no listener leak)", () => {
    const { unmount } = renderSeekBar();
    expect(fakeController._handlers["timeupdate"]).toHaveLength(1);
    expect(fakeController._handlers["durationchange"]).toHaveLength(1);
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);

    unmount();

    expect(fakeController._handlers["timeupdate"] ?? []).toHaveLength(0);
    expect(fakeController._handlers["durationchange"] ?? []).toHaveLength(0);
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(0);
  });

  it("does not subscribe to realtime timeupdate when inactive, but still subscribes progress", () => {
    renderSeekBar({ active: false });
    expect(fakeController._handlers["timeupdate"] ?? []).toHaveLength(0);
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);
  });

  it("BUG regression: drag commit (pointerup) redraws the buffer bar synchronously after seek (no empty-blink)", () => {
    renderSeekBar();
    const buffer = screen.getByTestId("buffer-fill");
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });
    expect(buffer.childElementCount).toBe(1);

    const bar = mockBarRect();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
    // Immediate redraw at seek time — the bar never flashes empty.
    expect(buffer.childElementCount).toBe(1);
  });

  it("BUG regression: removes window drag listeners when unmounting mid-drag (no leak, no stray seek)", () => {
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { unmount } = render(
      <SeekBar
        currentTrack={makeTrack()}
        audio={fakeController as unknown as AudioController}
      />,
    );
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const rect = {
      left: 0,
      right: 200,
      top: 0,
      bottom: 10,
      width: 200,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();

    removeSpy.mockClear();
    unmount();

    expect(removeSpy).toHaveBeenCalledWith("pointermove", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("pointerup", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith(
      "pointercancel",
      expect.any(Function),
    );

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();

    removeSpy.mockRestore();
  });
});

describe("SeekBar buffer bar", () => {
  it("BUG regression: buffer container is pinned full-width and transparent (segment children own the background)", () => {
    renderSeekBar();
    const buffer = screen.getByTestId("buffer-fill");

    expect(buffer.className).toMatch(/\b(inset-0|w-full)\b|\bright-0\b/);
    expect(buffer.className).not.toMatch(/\bbg-/);
  });

  it("BUG regression: emitting progress renders a visible segment child (bg-gray-400 / dark:bg-gray-500) inside the transparent container", () => {
    renderSeekBar();
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    const tokens = seg.className.split(" ");
    expect(tokens).toContain("bg-gray-400");
    expect(tokens).toContain("dark:bg-gray-500");
    expect(tokens).not.toContain("bg-gray-500");
    expect(tokens).not.toContain("dark:bg-gray-300");
    expect(seg.className).toContain("rounded-r-sm");
    expect(seg.className).not.toContain("rounded-l-full");
    expect(seg.className).not.toContain("rounded-full");
    expect(seg.style.left).toBe("0%");
    expect(seg.style.width).toBe("30%");
  });

  it("BUG regression: timeupdate re-renders the buffer bar from audio.buffered (progress race)", () => {
    renderSeekBar();
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 1000 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("0%");
    expect(seg.style.width).toBe("30%");
  });

  it("BUG regression: range starting at the timeupdate playhead renders fully (drop filters use the playhead, not the raw clock)", () => {
    renderSeekBar();
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered([[50, 100]], 100, 60);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("48%");
    expect(seg.style.width).toBe("52%");
  });

  it("unsubscribes the progress handler on unmount (no listener leak)", () => {
    const { unmount } = renderSeekBar();
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);

    unmount();

    expect(fakeController._handlers["progress"] ?? []).toHaveLength(0);
  });
});

describe("SeekBar a11y slider", () => {
  it('exposes the rail as role="slider" with a bounded ARIA value range and Tab focusability', () => {
    renderSeekBar();
    const bar = screen.getByRole("slider");
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
    expect(bar.tabIndex).toBe(0);
  });

  it("gives the slider an accessible name", () => {
    renderSeekBar();
    expect(screen.getByRole("slider").getAttribute("aria-label")).toBe(
      "Playback progress",
    );
  });

  it("syncs aria-valuenow to the seek position when a drag is committed", () => {
    vi.useFakeTimers();
    try {
      renderSeekBar();
      act(() => {
        fakeController._emit("durationchange", { duration: 240 });
      });

      const bar = screen.getByRole("slider");
      const rect = {
        left: 0,
        right: 200,
        top: 0,
        bottom: 10,
        width: 200,
        height: 10,
        x: 0,
        y: 0,
        toJSON: () => {},
      } as DOMRect;
      vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);

      act(() => {
        fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
      });
      act(() => {
        fireEvent.pointerUp(window, { clientX: 50, pointerId: 1 });
      });
      // The drag release delay (150ms) commits isDragging before the mirror
      // re-renders — flush it so the fill width lands in aria-valuenow.
      act(() => {
        vi.advanceTimersByTime(150);
      });

      expect(bar.getAttribute("aria-valuenow")).toBe("25");
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncs aria-valuetext with the formatted playhead time at the same fill write-point", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 65, duration: 240 });
    });

    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    expect(rail.getAttribute("role")).toBe("slider");
    expect(rail.getAttribute("aria-valuetext")).toBe("1:05");
  });
});

describe("SeekBar progress clamp (P2-02-1)", () => {
  it("BUG regression: an overrunning interpolated clock cannot push fill/thumb/aria value past 100", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 105, duration: 100 });
    });

    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    expect(screen.getByTestId("progress-fill").style.width).toBe("100%");
    expect(screen.getByTestId("seek-thumb").style.left).toBe("100%");
    expect(rail.getAttribute("aria-valuenow")).toBe("100");
  });
});

describe("SeekBar rail hit area + degenerate geometry", () => {
  it("BUG regression: a zero-width rail is inert — no degenerate draw, no seek on release", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const rect = {
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(rect);

    act(() => {
      fireEvent.pointerDown(rail, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(window, { clientX: 150, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });

    expect(fakeController.seek).not.toHaveBeenCalled();
    expect(screen.getByTestId("progress-fill").style.width).toBe("0%");
  });

  it("keeps the 6px pill and only widens the HIT AREA (~22px) via a rail pseudo-element", () => {
    renderSeekBar();
    const rail = screen.getByRole("slider");
    // One rail design everywhere: a 6px rounded track that never resizes under
    // the pointer. The hit area is independent of it and stays roomy on both
    // sides of an in-flow rail.
    expect(rail.className.split(" ")).toContain("h-1.5");
    expect(rail.className).toContain("rounded-full");
    expect(rail.className).not.toContain("hover:h-1.5");
    expect(rail.className).not.toContain("transition-[height]");
    expect(rail.className).toContain("before:content-['']");
    expect(rail.className).toContain("before:-inset-y-[9px]");
  });
});

describe("SeekBar fill contour at the buffer seam", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The rail is the 6px rounded pill on every variant, so the fill is rounded
  // too — but ONLY as one full-pill radius (`rounded-full`), never as a
  // per-side radius that would draw a visible step at the fill head once the
  // clipper has cut it.
  it("BUG regression: the fill head carries no per-side radius at mid-track width", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 100 });
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });
    act(() => {
      fakeController._emit("durationchange", { duration: 101 });
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.style.width).toBe("50%");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    expect(fill.className).not.toContain("rounded-r-full");
  });

  it("BUG regression: no per-side radius at the rail end (100%) either", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 100 });
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 100, duration: 100 });
    });
    act(() => {
      fakeController._emit("durationchange", { duration: 101 });
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.style.width).toBe("100%");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    expect(fill.className).not.toContain("rounded-r-full");
  });

  it("BUG regression: dragging the fill keeps the same full-pill contour (drag path)", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 200, pointerId: 1 });
    });
    expect(screen.getByTestId("progress-fill").className).toContain(
      "rounded-full",
    );
    expect(screen.getByTestId("progress-fill").className).not.toContain(
      "rounded-r-xs",
    );

    act(() => {
      fireEvent.pointerUp(window, { clientX: 200, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
  });
});

describe("SeekBar active gating (NowPlaying closed view)", () => {
  it("BUG regression: emitting timeupdate while inactive does not move the fill", () => {
    renderSeekBar({ active: false });
    expect(screen.getByTestId("progress-fill").style.width).toBe("0%");

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });

    expect(screen.getByTestId("progress-fill").style.width).toBe("0%");
  });

  it("re-subscribes timeupdate when active flips back to true and moves the fill", () => {
    const { rerender } = renderSeekBar({ active: false });
    expect(fakeController._handlers["timeupdate"] ?? []).toHaveLength(0);

    rerender(
      <SeekBar
        currentTrack={makeTrack()}
        audio={fakeController as unknown as AudioController}
        active={true}
      />,
    );
    expect(fakeController._handlers["timeupdate"] ?? []).toHaveLength(1);

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");
  });
});

describe("SeekBar interleaved layout (time spans on both sides of the bar)", () => {
  it("renders start time before the bar and end time after the bar (no both-times-on-one-side regression)", () => {
    const { container } = renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    const bar = screen.getByRole("slider");
    // The bar's siblings within the flex row are the two time spans — the
    // start clock on the left, the end duration on the right. This asserts
    // DOM ORDER, which text queries can't: the split regression stacked both
    // spans before the bar and no old test caught it.
    expect(bar.previousElementSibling?.tagName).toBe("SPAN");
    expect(bar.nextElementSibling?.tagName).toBe("SPAN");
    expect(bar.nextElementSibling?.textContent).toBe("4:00");
    expect(container.firstElementChild?.firstElementChild?.tagName).toBe(
      "SPAN",
    );
    expect(container.firstElementChild?.lastElementChild?.tagName).toBe("SPAN");
  });
});

describe("SeekBar progress fill clipper + rail-anchored thumb (needle fix v2)", () => {
  it("BUG regression: the fill width stays the TRUE percent at tiny progress (no min-width notch) and the thumb `left` matches it", () => {
    renderSeekBar();
    // 30s into a 2h track = 0.41666...% — the fill must keep this true
    // width. The rail's overflow-hidden rounded-full clipper rounds any
    // width to the track contour, so the old 6px min-width clamp (which
    // jumped the fill 0→6px as soon as progress > 0, reading as "a notch
    // sitting there while seeking") is gone — minWidth must never be set.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 30, duration: 7200 });
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.style.width).toContain("0.4166");
    expect(fill.style.minWidth).toBe("");
    const thumb = screen.getByTestId("seek-thumb");
    expect(thumb.style.left).toContain("0.4166");
  });

  it("BUG regression: currentTime 0 writes the thumb at left 0% (same write-point as the fill)", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 30, duration: 7200 });
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 7200 });
    });

    const thumb = screen.getByTestId("seek-thumb");
    expect(thumb.style.left).toBe("0%");
  });

  it("BUG regression: the fill is wrapped by an overflow-hidden clipper at any width (iifx/SO pattern)", () => {
    renderSeekBar();

    const clip = screen.getByTestId("progress-fill")
      .parentElement as HTMLElement;
    expect(clip.className).toContain("overflow-hidden");
  });

  it("BUG regression: the thumb is NOT inside the clipper — a direct child of the rail so the 0%/100% half-overhang is never cut", () => {
    renderSeekBar();

    const thumb = screen.getByTestId("seek-thumb");
    const rail = screen.getByRole("slider");
    expect(thumb.parentElement).toBe(rail);
  });

  it("desktop idle keeps the thumb hidden and scaled down (opacity-0 + scale-75, never scale-100)", () => {
    renderSeekBar();
    const thumb = screen.getByTestId("seek-thumb");
    expect(thumb.className).toContain("opacity-0");
    expect(thumb.className).not.toContain("opacity-100");
    expect(thumb.className).toContain("scale-75");
    expect(thumb.className).not.toContain("scale-100");
  });

  it("desktop hover reveals the thumb (opacity-100 + scale-100)", () => {
    renderSeekBar();
    // Slice A: the thumb only shows for a seekable track (duration > 0).
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;

    act(() => {
      fireEvent.pointerEnter(rail, { pointerId: 1 });
    });

    const thumb = screen.getByTestId("seek-thumb");
    expect(thumb.className).toContain("opacity-100");
    expect(thumb.className).toContain("scale-100");
  });
});

describe("SeekBar drag pointer ownership (S1 multi-touch)", () => {
  it("BUG regression (S1): a second finger landing mid-drag is ignored — its move/up must not seek and the owning finger stays in control", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    // Second finger lands while finger 1 is dragging: registering a second
    // parallel listener set is the bug — it must be ignored wholesale.
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 150, pointerId: 2 });
    });
    act(() => {
      fireEvent.pointerMove(window, { clientX: 170, pointerId: 2 });
    });
    // Finger 2 lifts first: no seek may be committed from a foreign pointer.
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 2 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    // The owning finger keeps full control of the drag.
    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("BUG regression (S1): unmount mid multi-touch drag removes the active pointer's listeners too (no leaked stray seek)", () => {
    const { unmount } = renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 150, pointerId: 2 });
    });
    unmount();

    // The still-registered owner set (finger 1) must have been removed with
    // the unmount, not orphaned by the overwritten cleanup refs.
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 2 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
  });

  it("BUG regression (S1): pointercancel from a foreign pointer is ignored — only the owning pointer reaches commit", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      // No fireEvent.pointercancel helper exists — dispatch the native event
      // straight onto window where the drag listeners live.
      window.dispatchEvent(
        new PointerEvent("pointercancel", { clientX: 150, pointerId: 2 }),
      );
    });
    expect(fakeController.seek).not.toHaveBeenCalled();

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("BUG regression (S2): a rejected native seek is caught and logged, and the UI snaps back to the engine's real position", async () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    fakeController.getCurrentTime.mockReturnValueOnce(60);
    fakeController.seek.mockRejectedValueOnce(new Error("seek_to failed"));
    const bar = mockBarRect();

    // Commit a drag whose target (clamped to 240s) the native engine rejects.
    await act(async () => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
      fireEvent.pointerUp(window, { clientX: 240, pointerId: 1 });
      // Flush the rejection microtask chain inside act so the recovery
      // (restore + log) lands before the assertions below.
      await Promise.resolve();
    });

    // No unhandled rejection: the failure is logged warn-level with context.
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "SeekBar" }),
    );
    // Fill/clock restored to the engine's real position (60s of 240s) instead
    // of staying stranded at the failed seek target.
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");
    expect(screen.getByText("1:00")).toBeTruthy();
  });
});

describe("SeekBar drag failsafe (lost capture / blur / hard timeout)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    fakeController._handlers = {};
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function startDrag(): HTMLElement {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    return bar;
  }

  it("lostpointercapture mid-drag clears the drag guard immediately (bar unfreezes, stray pointerup cannot seek)", () => {
    const bar = startDrag();

    // Drag is live: a timeupdate must NOT move the fill (guard active).
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    // The browser dropped the capture without a pointerup (element removed,
    // pointer died). Idempotent: fire twice.
    act(() => {
      fireEvent.lostPointerCapture(bar, { pointerId: 1 });
      fireEvent.lostPointerCapture(bar, { pointerId: 1 });
    });

    // Guard cleared: the next timeupdate reaches the fill again.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 120, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("50%");

    // The orphaned pointerup must not commit a seek (listeners torn down).
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
  });

  it("window blur mid-drag clears the drag guard immediately", () => {
    startDrag();

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
  });

  it("hard timeout: 2s after the last move the drag auto-clears (un-frozen bar, no stray seek)", () => {
    startDrag();

    // 1.5s after pointerdown: still dragging — guard must hold.
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    // A move re-arms the hard timeout...
    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("50%");

    // ...so only 2s past the LAST move clears it.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 90, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("37.5%");

    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
  });

  it("normal commit is untouched: pointerup seeks, the 150ms release window holds, a trailing lostpointercapture is a no-op", () => {
    const bar = startDrag();

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);

    // Browser fires lostpointercapture right after the implicit release —
    // it must not disturb the delayed clear.
    act(() => {
      fireEvent.lostPointerCapture(bar, { pointerId: 1 });
    });

    // Within the 150ms window stale timeupdates are still ignored...
    act(() => {
      vi.advanceTimersByTime(149);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 180, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("50%");

    // ...then the guard drops and the fill tracks the engine again.
    act(() => {
      vi.advanceTimersByTime(1);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 180, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("75%");
  });
});

describe("SeekBar hover tooltip edge-stop race", () => {
  it("BUG regression: tooltip shows the correct time when pointerenter + pointermove land in the same commit (no '0:00' stuck)", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    // Raw dispatches inside ONE act: React cannot commit the tooltip mount
    // between them, so the move runs while tooltipRef is still null — the
    // exact edge-stop sequence from the bug report. (fireEvent wraps each
    // dispatch in its own act flush, which would commit between the two and
    // hide the race. The enter side uses pointerover because React
    // synthesizes onPointerEnter from pointerover/pointerout — a raw
    // pointerenter never reaches the React handler.)
    act(() => {
      bar.dispatchEvent(
        new PointerEvent("pointerover", {
          bubbles: true,
          clientX: 100,
          pointerId: 1,
        }),
      );
      bar.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: 100,
          pointerId: 1,
        }),
      );
    });

    // 100px of 200px = 50% of 240s = 2:00 — not the "0:00" placeholder.
    const tooltip = screen.getByTestId("seek-tooltip");
    expect(tooltip.textContent).toBe("2:00");
    expect(tooltip.style.left).toBe("100px");
  });

  it("BUG regression: tooltip shows the correct time on pointerenter alone (cursor stops without any move)", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerEnter(bar, { clientX: 10, pointerId: 1 });
    });

    // 10px of 200px = 5% of 240s = 0:12, left clamped to half the tooltip
    // width (22px fallback) so the edge stays inside the rail.
    const tooltip = screen.getByTestId("seek-tooltip");
    expect(tooltip.textContent).toBe("0:12");
    expect(tooltip.style.left).toBe("22px");
  });

  it("hover moves after commit keep updating the tooltip (pre-existing behavior)", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerEnter(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(bar, { clientX: 100, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("2:00");
    act(() => {
      fireEvent.pointerMove(bar, { clientX: 150, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("3:00");
  });

  it("hover with duration=0 renders no tooltip and does not crash (same root cause variant)", () => {
    renderSeekBar();
    const bar = mockBarRect();

    // pointerover: React synthesizes onPointerEnter from it (see above).
    act(() => {
      bar.dispatchEvent(
        new PointerEvent("pointerover", {
          bubbles: true,
          clientX: 100,
          pointerId: 1,
        }),
      );
      bar.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: 100,
          pointerId: 1,
        }),
      );
    });

    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
  });
});

describe("BUG regression: fill survives currentTrack reference change while playing/paused", () => {
  it("keeps the fill at 25% when currentTrack object reference changes (same id, metadata defer) without a new timeupdate", () => {
    const { rerender } = render(
      <SeekBar
        currentTrack={makeTrack({ id: "track-A" })}
        audio={fakeController as unknown as AudioController}
      />,
    );

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 25, duration: 100 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    // usePlayer.ts:334 defers metadata (restoreDuration) via setCurrentTrack,
    // producing a NEW object with the SAME id while the track keeps
    // playing/paused. The sync effect must NOT re-run on this reference swap.
    rerender(
      <SeekBar
        currentTrack={makeTrack({ id: "track-A", restoreDuration: 100 })}
        audio={fakeController as unknown as AudioController}
      />,
    );

    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");
  });

  it("keeps the fill correct after a reference change AND a further timeupdate (resume playing)", () => {
    const { rerender } = render(
      <SeekBar
        currentTrack={makeTrack({ id: "track-A" })}
        audio={fakeController as unknown as AudioController}
      />,
    );

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 25, duration: 100 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    rerender(
      <SeekBar
        currentTrack={makeTrack({ id: "track-A", restoreDuration: 100 })}
        audio={fakeController as unknown as AudioController}
      />,
    );

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 30, duration: 100 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("30%");
  });

  it("resets the fill to the new track's restoreTime/restoreDuration on a REAL track id change", () => {
    const { rerender } = render(
      <SeekBar
        currentTrack={makeTrack({ id: "track-A" })}
        audio={fakeController as unknown as AudioController}
      />,
    );

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 25, duration: 100 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    // A genuine track switch: different id plus restored session values.
    rerender(
      <SeekBar
        currentTrack={makeTrack({
          id: "track-B",
          restoreTime: 50,
          restoreDuration: 100,
        })}
        audio={fakeController as unknown as AudioController}
      />,
    );

    expect(screen.getByTestId("progress-fill").style.width).toBe("50%");
  });
});

describe('SeekBar variant "top" (PlayerBar rail)', () => {
  it("T1: shows both clocks in the `top` variant too — one read-out line everywhere", () => {
    const { container } = renderSeekBar({ variant: "top" });
    const rail = screen.getByRole("slider");
    const startClock = rail.previousElementSibling as HTMLElement;
    const endClock = rail.nextElementSibling as HTMLElement;

    expect(startClock.tagName).toBe("SPAN");
    expect(endClock.tagName).toBe("SPAN");
    // Both clocks stay mounted (3 children) — the elapsed node is written
    // DOM-direct on the timeupdate/drag paths, so it must always exist, and
    // no variant may hide it: the labels are the bar's own line now.
    expect(container.firstElementChild?.children).toHaveLength(3);
    expect(startClock.className.split(" ")).not.toContain("hidden");
    expect(endClock.className.split(" ")).not.toContain("hidden");
  });

  it("T1b: default variant keeps both clocks visible too (no hidden class)", () => {
    renderSeekBar();
    const rail = screen.getByRole("slider");
    expect(
      (rail.previousElementSibling as HTMLElement).className,
    ).not.toContain("hidden");
    expect((rail.nextElementSibling as HTMLElement).className).not.toContain(
      "hidden",
    );
  });

  it("T2: the `top` row pins itself to the caller's top edge (absolute inset-x-0 top-0)", () => {
    const { container } = renderSeekBar({ variant: "top" });
    const root = container.firstElementChild as HTMLElement;
    const classes = root.className.split(" ");

    expect(classes).toContain("w-full");
    expect(classes).toContain("flex");
    // "Pinned to the bar's top edge" is a POSITION, not a padding trick: the
    // row takes no flow height, so the bar's own content row keeps the full
    // bar height, and the rail's top edge is the bar's top edge.
    expect(classes).toContain("absolute");
    expect(classes).toContain("inset-x-0");
    expect(classes).toContain("top-0");
  });

  it("T2b: the `top` row aligns to its TOP edge, so the rail sits on the bar edge with a 0px gap", () => {
    const { container } = renderSeekBar({ variant: "top" });
    const classes = (
      container.firstElementChild as HTMLElement
    ).className.split(" ");

    // Centring the 6px pill inside a 16px label row is what left ~5px of bare
    // bar above it (the reported gap). Top alignment puts all three children
    // (elapsed, rail, total) at y=0 of the row, and the row is at y=0 of the
    // bar, so the rail's top edge IS the bar's top edge.
    expect(classes).toContain("items-start");
    expect(classes).not.toContain("items-center");
    // The zero gap is bought by ALIGNMENT, never by padding/margin/transform
    // compensation: any of those would re-introduce a hidden offset.
    for (const cls of classes) {
      expect(cls.startsWith("mt-")).toBe(false);
      expect(cls.startsWith("-mt-")).toBe(false);
      expect(cls.startsWith("pt-")).toBe(false);
      expect(cls.startsWith("-translate-y")).toBe(false);
    }
  });

  it("T2c: the in-flow variant stays in flow and centred (rail level with its labels)", () => {
    const { container } = renderSeekBar();
    const classes = (
      container.firstElementChild as HTMLElement
    ).className.split(" ");

    expect(classes).toContain("items-center");
    expect(classes).not.toContain("items-start");
    expect(classes).not.toContain("absolute");
  });

  it("T3: the `top` variant differs ONLY in hit area — same pill rail, downward-only pad", () => {
    renderSeekBar({ variant: "top" });
    const rail = screen.getByRole("slider");
    const classes = rail.className.split(" ");

    expect(classes).toContain("h-1.5");
    expect(classes).toContain("rounded-full");
    expect(classes).toContain("before:top-0");
    expect(classes).toContain("before:h-3");
    // No hover growth and no height transition anywhere in the app.
    expect(classes).not.toContain("hover:h-1.5");
    expect(classes).not.toContain("transition-[height]");
    expect(classes).not.toContain("-inset-y-[9px]");
  });

  it("T4: hover still shows the timestamp tooltip at the pointer position", () => {
    renderSeekBar({ variant: "top" });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerEnter(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(bar, { clientX: 100, pointerId: 1 });
    });

    const tooltip = screen.getByTestId("seek-tooltip");
    expect(tooltip.textContent).toBe("2:00");
    expect(tooltip.style.left).toBe("100px");
  });

  it("T5: drag-to-seek on the top rail commits the same seek", () => {
    renderSeekBar({ variant: "top" });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("T6: the buffer clipper and thumb stay direct children of the rail (structure contract)", () => {
    renderSeekBar({ variant: "top" });
    const rail = screen.getByRole("slider");
    const bufferFill = screen.getByTestId("buffer-fill");

    expect(bufferFill.parentElement).toBe(rail);
    expect(screen.getByTestId("seek-thumb").parentElement).toBe(rail);
  });
});

describe("SeekBar no-track guards (slice A: hover without a loaded track)", () => {
  it("T-A1: hover with no duration keeps the thumb hidden, cursor default and no hover grow (both variants)", () => {
    for (const variant of ["default", "top"] as const) {
      const { unmount } = renderSeekBar({ variant });
      const rail = screen.getByTestId("buffer-fill")
        .parentElement as HTMLElement;

      act(() => {
        fireEvent.pointerEnter(rail, { pointerId: 1 });
      });

      const thumb = screen.getByTestId("seek-thumb");
      expect(thumb.className).not.toContain("opacity-100");
      expect(thumb.className).toContain("opacity-0");

      const classes = rail.className.split(" ");
      expect(classes).toContain("cursor-default");
      expect(classes).not.toContain("cursor-pointer");
      expect(classes).not.toContain("hover:h-1.5");
      unmount();
    }
  });

  it("T-A2: with duration, hover reveals the thumb and keeps the rail interactive (both variants)", () => {
    for (const variant of ["default", "top"] as const) {
      const { unmount } = renderSeekBar({ variant });
      act(() => {
        fakeController._emit("durationchange", { duration: 240 });
      });
      const rail = screen.getByTestId("buffer-fill")
        .parentElement as HTMLElement;

      act(() => {
        fireEvent.pointerEnter(rail, { pointerId: 1 });
      });

      const thumb = screen.getByTestId("seek-thumb");
      expect(thumb.className).toContain("opacity-100");
      expect(thumb.className).toContain("scale-100");

      const classes = rail.className.split(" ");
      expect(classes).toContain("cursor-pointer");
      expect(classes).not.toContain("cursor-default");
      // Both variants share the rail design, and neither grows on hover.
      expect(classes).not.toContain("hover:h-1.5");
      unmount();
    }
  });

  it("T-A3: both variants keep the row edge-to-edge — no px-1.5 inset (slice A inset rejected)", () => {
    // Slice A2 reverses the slice A `px-1.5` padding: the user requires the
    // rail to touch both content-area edges, so the thumb overhang is solved
    // by clamping the thumb position (T-C1) instead of insetting the track.
    const top = renderSeekBar({ variant: "top" });
    const topClasses = (
      top.container.firstElementChild as HTMLElement
    ).className.split(" ");
    expect(topClasses).toContain("inset-x-0");
    expect(topClasses).not.toContain("px-1.5");
    top.unmount();

    const fallback = renderSeekBar();
    expect(
      (fallback.container.firstElementChild as HTMLElement).className.split(
        " ",
      ),
    ).not.toContain("px-1.5");
  });
});

describe("SeekBar thumb clamp inside the edge-to-edge rail (slice A2)", () => {
  it("T-C1: with a laid-out rail the thumb center is clamped to [halfThumb, width - halfThumb] in px (both variants)", () => {
    for (const variant of ["default", "top"] as const) {
      const { unmount } = renderSeekBar({ variant });
      const rail = screen.getByTestId("buffer-fill")
        .parentElement as HTMLElement;
      // jsdom performs no layout (clientWidth is always 0): pin the rail
      // width so setFillWidth takes the absolute-px clamp path. 200px rail,
      // 12px thumb → the center is clamped to [6, 194].
      Object.defineProperty(rail, "clientWidth", {
        value: 200,
        configurable: true,
      });

      // duration 240s → currentTime maps 1:1 onto the percent.
      const cases: Array<[number, string]> = [
        [0, "6px"], // 0%: center 0 would overhang → clamp low
        [60, "50px"], // 25%: center 50, inside the clamp
        [120, "100px"], // 50%: center 100, inside the clamp
        [237.6, "194px"], // 99%: center ~198 → clamp high
        [240, "194px"], // 100%: center 200 → clamp high
      ];
      for (const [currentTime, expectedLeft] of cases) {
        act(() => {
          fakeController._emit("timeupdate", {
            currentTime,
            duration: 240,
          });
        });
        expect(screen.getByTestId("seek-thumb").style.left).toBe(expectedLeft);
      }
      unmount();
    }
  });

  it("T-C2: without layout (clientWidth 0) the thumb keeps the % fallback", () => {
    renderSeekBar({ variant: "top" });
    // No clientWidth mock: jsdom reports 0, so the rail has no measurable
    // width and the legacy `${p}%` string must be written unchanged.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 120, duration: 240 });
    });

    expect(screen.getByTestId("seek-thumb").style.left).toBe("50%");
  });
});

describe("SeekBar rail design is identical on every variant", () => {
  /** The tokens that make up the BAR itself — not the layout around it. */
  function railDesign(): string[] {
    const rail = screen.getByRole("slider");
    return rail.className
      .split(" ")
      .filter((c) =>
        [
          "h-1",
          "h-1.5",
          "hover:h-1.5",
          "transition-[height]",
          "bg-gray-300",
          "dark:bg-[#2A2A2A]",
          "rounded-full",
        ].includes(c),
      );
  }

  it("the full-screen bar and the PlayerBar bar are the same design", () => {
    const { unmount } = renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const fullScreen = railDesign();
    unmount();

    const top = renderSeekBar({ variant: "top" });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    expect(railDesign()).toEqual(fullScreen);
    top.unmount();
  });

  it("only the hit-area direction still differs — the rail look never does", () => {
    const { unmount } = renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const fullScreen = screen.getByRole("slider").className.split(" ");
    unmount();

    renderSeekBar({ variant: "top" });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const topClasses = screen.getByRole("slider").className.split(" ");

    // A rail pinned to the bar's top edge must not steal clicks from above.
    expect(fullScreen).toContain("before:-inset-y-[9px]");
    expect(topClasses).toContain("before:top-0");
    expect(topClasses).toContain("before:h-3");
    expect(topClasses).not.toContain("before:-inset-y-[9px]");
    // ...and both draw the identical 6px pill.
    for (const design of [fullScreen, topClasses]) {
      expect(design).toContain("h-1.5");
      expect(design).toContain("rounded-full");
      expect(design).not.toContain("h-1");
      expect(design).not.toContain("hover:h-1.5");
      expect(design).not.toContain("transition-[height]");
    }
  });

  it("the full-screen bar still shows both clocks — only the bar changed", () => {
    renderSeekBar();
    const rail = screen.getByRole("slider");

    // Layout is untouched by the unification.
    expect(
      (rail.previousElementSibling as HTMLElement).className,
    ).not.toContain("hidden");
    expect((rail.nextElementSibling as HTMLElement).className).not.toContain(
      "hidden",
    );
    expect(rail.className.split(" ")).toContain("h-1.5");
  });
});

describe("SeekBar pill contour on every variant (unified rail design)", () => {
  function renderWithHover(variant: "default" | "top") {
    renderSeekBar({ variant });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    act(() => {
      fireEvent.pointerEnter(rail, { pointerId: 1 });
    });
    const fill = screen.getByTestId("progress-fill");
    return {
      rail,
      bufferClip: screen.getByTestId("buffer-fill"),
      fill,
      fillClip: fill.parentElement as HTMLElement,
      previewClip: screen.getByTestId("buffer-preview")
        .parentElement as HTMLElement,
    };
  }

  it("top variant: rail, buffer clip, fill and both clippers are the same rounded pill", () => {
    const { rail, bufferClip, fill, fillClip, previewClip } =
      renderWithHover("top");

    for (const el of [rail, bufferClip, fill, fillClip, previewClip]) {
      expect(el.className).toContain("rounded-full");
    }
    expect(rail.className.split(" ")).toContain("h-1.5");
    // The pills must still cut their children to the rail contour.
    expect(fillClip.className).toContain("overflow-hidden");
    expect(previewClip.className).toContain("overflow-hidden");
  });

  it("default variant draws exactly the same pill — the rail look is shared", () => {
    const { rail, bufferClip, fill, fillClip, previewClip } =
      renderWithHover("default");

    for (const el of [rail, bufferClip, fill, fillClip, previewClip]) {
      expect(el.className).toContain("rounded-full");
    }
    expect(rail.className.split(" ")).toContain("h-1.5");
    expect(rail.className).not.toContain("hover:h-1.5");
  });

  it("skip-segment bands get the rail's pill contour (full trailing radius + rounded-full marker clip) and the buffer paints above them", () => {
    useSkipSegmentsStore.setState({
      segments: [
        {
          id: "seg-1",
          scope: { kind: "file", trackId: "track-1" },
          start: 0,
          end: 120,
          category: "intro",
          enabled: true,
          createdAt: 0,
          updatedAt: 0,
          source: "file",
        },
      ],
      activePrompt: null,
      hasRealPlayback: true,
    });
    try {
      renderSeekBar();
      act(() => {
        fakeController._emit("durationchange", { duration: 240 });
      });
      const layer = screen.getByTestId("skip-marker-layer");
      const bands = screen.getAllByTestId("skip-marker");
      expect(layer.className).toContain("overflow-hidden");
      expect(layer.className).toContain("rounded-full");
      // The flat head is kept so the fill's convex cap meets it flush at the
      // seam; the trailing corners use the SAME full radius as the rail pill.
      expect(bands[0]?.className).toContain("rounded-r-full");
      expect(bands[0]?.className).not.toContain("rounded-r-sm");
      expect(bands[0]?.className).not.toContain("rounded-l-full");
      const buffer = screen.getByTestId("buffer-fill");
      expect(layer.compareDocumentPosition(buffer)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    } finally {
      useSkipSegmentsStore.setState({ segments: [], activePrompt: null });
    }
  });
});

describe("SeekBar time labels at both edges (stable width)", () => {
  /** Every label the bar paints, left-to-right. */
  function labels() {
    return {
      elapsed: screen.getByTestId("seek-elapsed"),
      total: screen.getByTestId("seek-total"),
      rail: screen.getByRole("slider"),
    };
  }

  it("mounts BOTH labels on both variants, elapsed at the left edge and total at the right", () => {
    for (const variant of ["default", "top"] as const) {
      const { unmount } = renderSeekBar({ variant });
      const { elapsed, total, rail } = labels();

      expect(elapsed.textContent).toBe("0:00");
      expect(total.textContent).toBe("0:00");
      // DOM ORDER is the layout contract: label → rail → label.
      expect(rail.previousElementSibling).toBe(elapsed);
      expect(rail.nextElementSibling).toBe(total);
      expect(elapsed.className).toContain("text-left");
      expect(elapsed.className).not.toContain("text-right");
      expect(total.className).toContain("text-right");
      expect(total.className).not.toContain("text-left");
      // No variant hides a label — the elapsed node is written DOM-direct.
      expect(elapsed.className.split(" ")).not.toContain("hidden");
      expect(total.className.split(" ")).not.toContain("hidden");
      unmount();
    }
  });

  it("sizes BOTH labels from the formatted total (10:00 → max(52px, 5ch))", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 600 });
    });
    const { elapsed, total } = labels();

    expect(total.textContent).toBe("10:00");
    expect(elapsed.style.minWidth).toBe("max(52px, 5ch)");
    expect(total.style.minWidth).toBe("max(52px, 5ch)");
  });

  it("does NOT resize either label when the total ticks 9:59 → 10:00", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 599 });
    });
    const before = [
      labels().elapsed.style.minWidth,
      labels().total.style.minWidth,
    ];
    expect(labels().total.textContent).toBe("9:59");

    act(() => {
      fakeController._emit("durationchange", { duration: 600 });
    });

    expect(labels().total.textContent).toBe("10:00");
    expect([
      labels().elapsed.style.minWidth,
      labels().total.style.minWidth,
    ]).toEqual(before);
  });

  it("widens both labels when the track gains an hour (1:02:03 → 7ch)", () => {
    renderSeekBar();
    act(() => {
      fakeController._emit("durationchange", { duration: 3723 });
    });
    const { elapsed, total } = labels();

    expect(total.textContent).toBe("1:02:03");
    expect(elapsed.style.minWidth).toBe("max(52px, 7ch)");
    expect(total.style.minWidth).toBe("max(52px, 7ch)");
  });
});

describe("SeekBar showClocks gate (a bar that already owns the read-out)", () => {
  it("hides BOTH labels but keeps the nodes mounted (refs are written DOM-direct)", () => {
    renderSeekBar({ showClocks: false });
    const elapsed = screen.getByTestId("seek-elapsed");
    const total = screen.getByTestId("seek-total");
    const rail = screen.getByRole("slider");

    // Same DOM places as when visible — only the paint is cut.
    expect(rail.previousElementSibling).toBe(elapsed);
    expect(rail.nextElementSibling).toBe(total);
    expect(elapsed.className.split(" ")).toContain("hidden");
    expect(total.className.split(" ")).toContain("hidden");
    // The reserved width travels with the node, hidden or not.
    expect(elapsed.style.minWidth).toBe("max(52px, 5ch)");
    expect(total.style.minWidth).toBe("max(52px, 5ch)");
  });

  it("still receives the timeupdate writes while hidden (the ref node exists)", () => {
    renderSeekBar({ showClocks: false });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 65, duration: 240 });
    });

    expect(screen.getByTestId("seek-elapsed").textContent).toBe("1:05");
  });

  it("shows both labels by default (every bar that has no read-out of its own)", () => {
    renderSeekBar();
    expect(
      screen.getByTestId("seek-elapsed").className.split(" "),
    ).not.toContain("hidden");
    expect(screen.getByTestId("seek-total").className.split(" ")).not.toContain(
      "hidden",
    );
  });
});

describe("SeekBar clockClassName opt-in (caller-owned read-out paint)", () => {
  it("applies the caller's class to BOTH labels", () => {
    renderSeekBar({ clockClassName: "leading-none dark:text-white" });
    for (const testId of ["seek-elapsed", "seek-total"] as const) {
      const classes = screen.getByTestId(testId).className.split(" ");
      expect(classes).toContain("dark:text-white");
      expect(classes).toContain("leading-none");
      // The shared base typography is still there — the opt-in ADDS a class,
      // it does not replace the read-out style.
      expect(classes).toContain("text-gray-500");
    }
  });

  it("does not change the default label paint when no class is passed", () => {
    renderSeekBar();
    for (const testId of ["seek-elapsed", "seek-total"] as const) {
      const classes = screen.getByTestId(testId).className.split(" ");
      expect(classes).not.toContain("dark:text-white");
      expect(classes).not.toContain("leading-none");
      expect(classes).toContain("text-gray-500");
    }
  });
});
