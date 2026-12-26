// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioController } from "../../lib/AudioController";
import { SeekBar } from "./SeekBar";
import en from "../../locales/en/translation.json";
import {
  installFakeOn,
  setBuffered,
  makeTrack,
  mockBarRect,
  renderSeekBar,
} from "./SeekBar.testUtils";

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

beforeEach(() => {
  fakeController.on.mockClear();
  fakeController.getDuration.mockClear();
  fakeController.getCurrentTrackId.mockClear();
  fakeController.getBuffered.mockClear();
  fakeController.seek.mockClear();
  captureErrorMock.mockClear();
  installFakeOn(fakeController);
  fakeController.getDuration.mockReturnValue(0);
  fakeController.getCurrentTrackId.mockReturnValue("track-1");
  setBuffered(fakeController, []);
  fakeController._handlers = {};
});

afterEach(() => {
  cleanup();
  fakeController._handlers = {};
});

describe("SeekBar progress sync driven by AudioController events", () => {
  it("BUG regression: updates progress fill + time text when AudioController emits timeupdate", () => {
    renderSeekBar(fakeController);

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });

    expect(screen.getByText("1:00")).toBeTruthy();
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");
  });

  it("BUG regression: syncs duration state from AudioController durationchange event", () => {
    renderSeekBar(fakeController);

    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    expect(screen.getByText("4:00")).toBeTruthy();
  });

  it("seeds duration from AudioController.getDuration() on mount", () => {
    fakeController.getDuration.mockReturnValue(300);
    renderSeekBar(fakeController);
    expect(screen.getByText("5:00")).toBeTruthy();
  });

  it("commits a drag via AudioController.seek (not a DOM audio element)", () => {
    renderSeekBar(fakeController);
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
    renderSeekBar(fakeController);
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
    renderSeekBar(fakeController);
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered(fakeController, [[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("0%");
    expect(seg.style.width).toBe("30%");
  });

  it("BUG regression: forward seek shows only the future buffered segment (pre-seek past range dropped)", () => {
    renderSeekBar(fakeController);
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered(
      fakeController,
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
    // spans the playhead -> only [505,510] stays ahead of the playhead.
    expect(buffer.childElementCount).toBe(1);
    expect((buffer.children[0] as HTMLElement).style.left).toBe("50.5%");
    expect((buffer.children[0] as HTMLElement).style.width).toBe("0.5%");
  });

  it("BUG regression: buffer bar clears when buffered data becomes empty", () => {
    renderSeekBar(fakeController);
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered(fakeController, [[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });
    expect(buffer.childElementCount).toBe(1);

    setBuffered(fakeController, [], 1000, 10);
    act(() => {
      fakeController._emit("progress");
    });
    expect(buffer.childElementCount).toBe(0);
  });

  it("subscribes to progress events even when inactive (buffer populates before the view opens)", () => {
    renderSeekBar(fakeController, { active: false });
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);
  });

  it("unsubscribes timeupdate, durationchange and progress handlers on unmount (no listener leak)", () => {
    const { unmount } = renderSeekBar(fakeController);
    expect(fakeController._handlers["timeupdate"]).toHaveLength(1);
    expect(fakeController._handlers["durationchange"]).toHaveLength(1);
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);

    unmount();

    expect(fakeController._handlers["timeupdate"] ?? []).toHaveLength(0);
    expect(fakeController._handlers["durationchange"] ?? []).toHaveLength(0);
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(0);
  });

  it("does not subscribe to realtime timeupdate when inactive, but still subscribes progress", () => {
    renderSeekBar(fakeController, { active: false });
    expect(fakeController._handlers["timeupdate"] ?? []).toHaveLength(0);
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);
  });

  it("BUG regression: drag commit (pointerup) redraws the buffer bar synchronously after seek (no empty-blink)", () => {
    renderSeekBar(fakeController);
    const buffer = screen.getByTestId("buffer-fill");
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    setBuffered(fakeController, [[0, 300]]);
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

describe("SeekBar progress clamp (P2-02-1)", () => {
  it("BUG regression: an overrunning interpolated clock cannot push fill/thumb/aria value past 100", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 105, duration: 100 });
    });

    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    expect(screen.getByTestId("progress-fill").style.width).toBe("100%");
    expect(screen.getByTestId("seek-thumb").style.left).toBe("100%");
    expect(rail.getAttribute("aria-valuenow")).toBe("100");
  });
});

describe("SeekBar fill contour at the buffer seam", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The rail is the 6px rounded pill on every variant. The fill keeps its left
  // pill cap and is clipped by the rail's overflow-hidden rounded-full clipper;
  // its right edge is FLAT so it meets the buffer/base ahead flush — a rounded
  // right cap mid-track exposed dark rail-base corners at the tip (black notch).
  it("BUG regression: fill right seam is flat at mid-track width (clipper supplies the pill contour)", () => {
    renderSeekBar(fakeController);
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
    expect(fill.className).not.toContain("rounded-l-full");
    expect(fill.parentElement?.className).toContain("overflow-hidden");
    expect(fill.parentElement?.className).toContain("rounded-full");
  });

  it("BUG regression: clipped pill contour at the rail end (100%) with a flat seam class", () => {
    renderSeekBar(fakeController);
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
    expect(fill.className).not.toContain("rounded-l-full");
    expect(fill.parentElement?.className).toContain("overflow-hidden");
    expect(fill.parentElement?.className).toContain("rounded-full");
  });

  it("BUG regression: dragging the fill keeps the flat seam + clipped pill contour (drag path)", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 200, pointerId: 1 });
    });
    const fill = screen.getByTestId("progress-fill");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    expect(fill.className).not.toContain("rounded-l-full");

    act(() => {
      fireEvent.pointerUp(window, { clientX: 200, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
  });
});

describe("SeekBar progress fill clipper + rail-anchored thumb (needle fix v2)", () => {
  it("BUG regression: the fill width stays the TRUE percent at tiny progress (no min-width notch) and the thumb `left` matches it", () => {
    renderSeekBar(fakeController);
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
    renderSeekBar(fakeController);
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
    renderSeekBar(fakeController);

    const clip = screen.getByTestId("progress-fill")
      .parentElement as HTMLElement;
    expect(clip.className).toContain("overflow-hidden");
  });

  it("BUG regression: the thumb is NOT inside the clipper — a direct child of the rail so the 0%/100% half-overhang is never cut", () => {
    renderSeekBar(fakeController);

    const thumb = screen.getByTestId("seek-thumb");
    const rail = screen.getByRole("slider");
    expect(thumb.parentElement).toBe(rail);
  });

  it("desktop idle keeps the thumb hidden and scaled down (opacity-0 + scale-75, never scale-100)", () => {
    renderSeekBar(fakeController);
    const thumb = screen.getByTestId("seek-thumb");
    expect(thumb.className).toContain("opacity-0");
    expect(thumb.className).not.toContain("opacity-100");
    expect(thumb.className).toContain("scale-75");
    expect(thumb.className).not.toContain("scale-100");
  });

  it("desktop hover reveals the thumb (opacity-100 + scale-100)", () => {
    renderSeekBar(fakeController);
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

describe("SeekBar duration fallback + track reset", () => {
  it("unknown duration (0) does not overwrite the restoreDuration fallback", () => {
    render(
      <SeekBar
        currentTrack={makeTrack({ restoreDuration: 200 })}
        audio={fakeController as unknown as AudioController}
      />,
    );
    expect(screen.getByTestId("seek-total").textContent).toBe("3:20");

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 0 });
    });
    expect(screen.getByTestId("seek-total").textContent).toBe("3:20");

    act(() => {
      fakeController._emit("durationchange", { duration: 0 });
    });
    expect(screen.getByTestId("seek-total").textContent).toBe("3:20");
  });

  it("resets the previous track's duration when switching A -> B", () => {
    const { rerender } = render(
      <SeekBar
        currentTrack={makeTrack({ id: "track-A" })}
        audio={fakeController as unknown as AudioController}
      />,
    );
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 25, duration: 100 });
    });
    expect(screen.getByTestId("seek-total").textContent).toBe("1:40");
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    rerender(
      <SeekBar
        currentTrack={makeTrack({ id: "track-B" })}
        audio={fakeController as unknown as AudioController}
      />,
    );

    expect(screen.getByTestId("seek-total").textContent).toBe("0:00");
    expect(screen.getByTestId("progress-fill").style.width).toBe("0%");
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
