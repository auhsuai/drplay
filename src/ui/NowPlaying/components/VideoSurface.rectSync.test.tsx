// @vitest-environment jsdom
import {
  mediaQueries,
  setDevicePixelRatio,
  rectCalls,
  visibleCalls,
  flushFrame,
  transitionEvent,
  __state,
  __hoisted,
} from "./videoSurfaceTestUtils";
import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  finishVideoHostSlide,
  resetVideoHostSlideState,
  startVideoHostSlide,
  VIDEO_HOST_COMMANDS,
} from "../../../lib/videoHost";
import { VideoSurface } from "./VideoSurface";

beforeEach(() => {
  resetVideoHostSlideState();
});

describe("VideoSurface rect sync (CSS px -> physical px)", () => {
  it("first mount sends the exact physical rect: 800x450 @dpr 1.5 -> 1200x675 at (150,375)", () => {
    render(<VideoSurface active />);

    expect(rectCalls()).toEqual([{ x: 150, y: 375, w: 1200, h: 675 }]);
  });

  it("a zero-size rect is NEVER sent (minimized window / pre-layout read)", () => {
    __state.cssRect = { left: 0, top: 0, width: 0, height: 0 };
    const { unmount } = render(<VideoSurface active />);
    expect(rectCalls()).toEqual([]);

    // ... and it stays unsent when a later real resize arrives.
    __state.cssRect = { left: 10, top: 20, width: 640, height: 360 };
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    unmount();
  });

  it("a negative size is never sent either", () => {
    __state.cssRect = { left: 10, top: 20, width: -4, height: 360 };
    render(<VideoSurface active />);
    expect(rectCalls()).toEqual([]);
  });

  it("an UNCHANGED rect is not re-sent (window resize spam collapses to one invoke)", async () => {
    render(<VideoSurface active />);
    const afterMount = rectCalls().length;

    act(() => {
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
    });
    await flushFrame();

    expect(rectCalls()).toHaveLength(afterMount);
  });

  it("a window resize to a NEW size re-sends exactly once (maximize / restore)", async () => {
    render(<VideoSurface active />);
    __state.cssRect = { left: 100, top: 100, width: 1200, height: 675 };

    act(() => {
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
    });
    await flushFrame();

    expect(rectCalls()).toEqual([
      { x: 150, y: 375, w: 1200, h: 675 },
      { x: 150, y: 150, w: 1800, h: 1013 },
    ]);
  });

  it("the element resizing (ResizeObserver) re-sends", async () => {
    render(<VideoSurface active />);
    expect(__state.resizeObserverObserveCount).toBe(1);

    __state.cssRect = { left: 100, top: 250, width: 400, height: 225 };
    act(() => {
      __state.fireResizeObserver();
    });
    await flushFrame();

    expect(rectCalls()).toEqual([
      { x: 150, y: 375, w: 1200, h: 675 },
      { x: 150, y: 375, w: 600, h: 338 },
    ]);
  });

  it("a DPI change re-sends the SAME box with the NEW multiplier", async () => {
    render(<VideoSurface active />);
    expect(mediaQueries.map((q) => q.media)).toEqual(["(resolution: 1.5dppx)"]);

    setDevicePixelRatio(2);
    const armedQuery = mediaQueries[0];
    if (!armedQuery) throw new Error("no scale query armed on mount");
    act(() => {
      armedQuery.dispatch();
    });
    await flushFrame();

    expect(rectCalls()).toEqual([
      { x: 150, y: 375, w: 1200, h: 675 },
      { x: 200, y: 500, w: 1600, h: 900 },
    ]);
    // The scale query is re-armed against the resolved ratio, so a second DPI
    // step is still caught.
    expect(mediaQueries.map((q) => q.media)).toEqual([
      "(resolution: 1.5dppx)",
      "(resolution: 2dppx)",
    ]);
  });

  it("triggers coalesce into ONE rAF instead of one invoke each", async () => {
    render(<VideoSurface active />);
    __state.cssRect = { left: 0, top: 0, width: 640, height: 360 };

    act(() => {
      window.dispatchEvent(new Event("resize"));
      __state.fireResizeObserver();
      window.dispatchEvent(new Event("resize"));
    });
    expect(rectCalls()).toHaveLength(1);
    await flushFrame();
    expect(rectCalls()).toHaveLength(2);
  });

  // The overlay slides with `translate-y`: the box moves but its size never
  // changes, so none of the resize triggers fire. Before this, the native host
  // kept the pre-slide rect until some unrelated event (observed live: the host
  // sat 780px below the surface, still reporting the startup size).
  it("the overlay slide's `translate` transition re-sends while the box is moving", async () => {
    render(<VideoSurface active />);
    expect(rectCalls()).toHaveLength(1);

    act(() => {
      // Tailwind v4 emits translate-y-* as the CSS `translate` property, so
      // this is the event name the live app produces.
      window.dispatchEvent(transitionEvent("transitionrun", "translate"));
    });
    // The slide has moved the box 100px down; size is unchanged.
    __state.cssRect = { left: 100, top: 350, width: 800, height: 450 };
    await flushFrame();

    const calls = rectCalls();
    expect(calls[calls.length - 1]).toEqual({
      x: 150,
      y: 525,
      w: 1200,
      h: 675,
    });
  });

  it("the transform tracker stops on transitionend (bounded, no permanent rAF)", async () => {
    render(<VideoSurface active />);
    act(() => {
      window.dispatchEvent(transitionEvent("transitionrun", "translate"));
    });
    __state.cssRect = { left: 100, top: 350, width: 800, height: 450 };
    await flushFrame();
    expect(rectCalls()).toHaveLength(2);

    act(() => {
      window.dispatchEvent(transitionEvent("transitionend", "translate"));
    });
    // One frame ends the loop; the next is the settle read (deduped here: the
    // box has not moved since the last in-loop read).
    await flushFrame();
    await flushFrame();
    const settled = rectCalls().length;

    // The loop has stopped: further movement (with no transition running)
    // sends nothing until a real trigger arrives.
    __state.cssRect = { left: 100, top: 450, width: 800, height: 450 };
    await flushFrame();
    await flushFrame();
    expect(rectCalls()).toHaveLength(settled);
  });

  it("a NON-movement transition (opacity) does not arm the tracker", async () => {
    render(<VideoSurface active />);
    act(() => {
      window.dispatchEvent(transitionEvent("transitionrun", "opacity"));
    });
    __state.cssRect = { left: 100, top: 350, width: 800, height: 450 };
    await flushFrame();

    expect(rectCalls()).toHaveLength(1);
  });

  it("keeps transition listeners mounted while hidden and removes them on unmount", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const count = (spy: typeof addSpy, type: string): number =>
      spy.mock.calls.filter((call) => call[0] === type).length;

    const { rerender, unmount } = render(<VideoSurface active={false} />);
    expect(count(addSpy, "transitionrun")).toBe(1);
    expect(count(addSpy, "transitionend")).toBe(1);

    // Activating must not tear down and re-register (the open slide's
    // insertion-effect transitionrun would race a re-registration).
    rerender(<VideoSurface active />);
    expect(count(addSpy, "transitionrun")).toBe(1);
    expect(count(removeSpy, "transitionrun")).toBe(0);

    unmount();
    expect(count(removeSpy, "transitionrun")).toBe(1);
    expect(count(removeSpy, "transitionend")).toBe(1);
  });

  it("tracks the open slide when transitionrun fires before the active effect (insertion-effect order)", async () => {
    const { rerender } = render(<VideoSurface active={false} />);
    const afterMount = rectCalls().length;

    // Overlay useInsertionEffect dispatches transitionrun during the commit
    // that flips active to true, before VideoSurface's passive effect runs.
    act(() => {
      window.dispatchEvent(transitionEvent("transitionrun", "translate"));
    });
    rerender(<VideoSurface active />);

    __state.cssRect = { left: 100, top: 400, width: 800, height: 450 };
    await flushFrame();
    expect(rectCalls()[rectCalls().length - 1]).toEqual({
      x: 150,
      y: 600,
      w: 1200,
      h: 675,
    });

    // The loop keeps following the moving box frame by frame.
    __state.cssRect = { left: 100, top: 600, width: 800, height: 450 };
    await flushFrame();
    expect(rectCalls()[rectCalls().length - 1]).toEqual({
      x: 150,
      y: 900,
      w: 1200,
      h: 675,
    });
    expect(rectCalls().length).toBeGreaterThan(afterMount + 1);
  });

  it("unmount stops observing and cancels nothing already sent", () => {
    const { unmount } = render(<VideoSurface active />);
    const sent = rectCalls().length;
    unmount();
    __state.cssRect = { left: 0, top: 0, width: 640, height: 360 };
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(rectCalls()).toHaveLength(sent);
  });
});

// ---------------------------------------------------------------------------
// The settled rect (F1 regression). The tracker that follows a `translate`
// transition stops as soon as `transitionend`/`transitioncancel` arrives OR the
// cap is spent — and stopping it used to mean the LAST rect it read was an
// intermediate one. Because the overlay slide moves the box without resizing
// it (no ResizeObserver, no window resize, no DPI change), nothing else ever
// corrects the host: it stayed parked at the mid-slide position, ~970px off the
// surface, while the UI kept rendering normally (observed live on fullscreen).
// Stopping must therefore also MEASURE once more, on the frame after.
// ---------------------------------------------------------------------------
describe("VideoSurface rounded hole matches the DComp physical rect exactly", () => {
  function holePx(name: string): number {
    return Number.parseFloat(
      document.documentElement.style.getPropertyValue(name),
    );
  }

  it.each([
    {
      dpr: 1,
      css: { left: 100.3, top: 250.4, width: 800.2, height: 450.4 },
      physical: { x: 100, y: 250, w: 800, h: 450 },
    },
    {
      dpr: 1.25,
      css: { left: 100.3, top: 250.4, width: 800.2, height: 450.4 },
      physical: { x: 125, y: 313, w: 1000, h: 563 },
    },
    {
      dpr: 1.5,
      css: { left: 100.3, top: 250.4, width: 800.2, height: 450.4 },
      physical: { x: 150, y: 376, w: 1200, h: 676 },
    },
  ])(
    "fractional CSS rect at dpr $dpr: hole edges == rounded physical rect / dpr",
    ({ dpr, css, physical }) => {
      setDevicePixelRatio(dpr);
      __state.cssRect = css;
      const mainRect = { left: 50, top: 100, width: 1000, height: 700 };
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        return (this.tagName === "MAIN"
          ? mainRect
          : __state.cssRect) as unknown as DOMRect;
      });

      render(
        <main>
          <VideoSurface active />
        </main>,
      );

      expect(rectCalls()).toEqual([physical]);
      const left = physical.x / dpr - mainRect.left;
      const top = physical.y / dpr - mainRect.top;
      expect(holePx("--drplay-hole-l")).toBeCloseTo(left, 6);
      expect(holePx("--drplay-hole-t")).toBeCloseTo(top, 6);
      expect(holePx("--drplay-hole-r")).toBeCloseTo(left + physical.w / dpr, 6);
      expect(holePx("--drplay-hole-b")).toBeCloseTo(top + physical.h / dpr, 6);
    },
  );

  it("native slide mode uses the main-relative rounded rect for BOTH hole and DComp", async () => {
    const { tauriMocks } = __hoisted();
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === VIDEO_HOST_COMMANDS.slideStart)
        return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    resetVideoHostSlideState();
    setDevicePixelRatio(1.5);
    __state.cssRect = { left: 100.3, top: 250.4, width: 800.2, height: 450.4 };
    const mainRect = { left: 0, top: 0, width: 1024, height: 768 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return (this.tagName === "MAIN"
          ? mainRect
          : __state.cssRect) as unknown as DOMRect;
      },
    );
    render(
      <main>
        <VideoSurface active />
      </main>,
    );
    expect(rectCalls()).toEqual([{ x: 150, y: 376, w: 1200, h: 676 }]);

    await act(async () => {
      const handle = startVideoHostSlide({
        direction: "open",
        fromDip: 600,
        toDip: 0,
        durationMs: 280,
        beginTimeEpochMs: 1_700_000_000_000,
      });
      await handle;
    });
    // Resting base rect unchanged -> deduped IPC, hole still exact.
    expect(rectCalls()).toEqual([{ x: 150, y: 376, w: 1200, h: 676 }]);
    expect(holePx("--drplay-hole-l")).toBeCloseTo(150 / 1.5, 6);
    expect(holePx("--drplay-hole-t")).toBeCloseTo(376 / 1.5, 6);
    expect(holePx("--drplay-hole-r")).toBeCloseTo((150 + 1200) / 1.5, 6);
    expect(holePx("--drplay-hole-b")).toBeCloseTo((376 + 676) / 1.5, 6);
    resetVideoHostSlideState();
  });
});

describe("VideoSurface transition tracker: the settled rect always wins", () => {
  /** Mirrors `TRANSITION_TRACK_CAP_MS` in VideoSurface.tsx — bump together. */
  const TRACK_CAP_MS = 1400;

  /** Mid-slide box: 250px BELOW its resting place, size unchanged. */
  const MID_SLIDE = { left: 100, top: 500, width: 800, height: 450 };
  /** Resting box (the mount rect): 100,250 @dpr 1.5 -> 150,375 1200x675. */
  const SETTLED = { left: 100, top: 250, width: 800, height: 450 };
  const SETTLED_PHYSICAL = { x: 150, y: 375, w: 1200, h: 675 };
  const MID_SLIDE_PHYSICAL = { x: 150, y: 750, w: 1200, h: 675 };

  // The tracker's budget is wall-clock, so the cap is spent with a controlled
  // clock instead of a real 1.4s wait per test. Restored by the outer
  // afterEach's restoreAllMocks.
  let clock = 0;
  beforeEach(() => {
    clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
  });

  function fire(type: string): void {
    act(() => {
      window.dispatchEvent(transitionEvent(type, "translate"));
    });
  }

  function lastRect(): Record<string, unknown> | undefined {
    const calls = rectCalls();
    return calls[calls.length - 1];
  }

  // T1 — the live bug, reproduced deterministically: the tracker runs out of
  // budget while the slide is still going and the end event never arrives, so
  // the box settles with no frame in flight to notice it.
  it("T1: cap expires mid-slide and no transitionend arrives — the SETTLED rect is still sent", async () => {
    render(<VideoSurface active />);
    expect(rectCalls()).toEqual([SETTLED_PHYSICAL]);

    fire("transitionrun");
    __state.cssRect = MID_SLIDE;
    await flushFrame();
    expect(rectCalls()).toHaveLength(2);
    expect(lastRect()).toEqual(MID_SLIDE_PHYSICAL);

    // The budget runs out mid-slide: the next frame is the last in-loop read,
    // and it can only see the intermediate position.
    clock = TRACK_CAP_MS + 1;
    await flushFrame();
    expect(lastRect()).toEqual(MID_SLIDE_PHYSICAL);

    // The overlay lands, then the frame after the loop stops reads again.
    __state.cssRect = SETTLED;
    await flushFrame();

    expect(lastRect()).toEqual(SETTLED_PHYSICAL);
  });

  // T2 — same failure through the other stop path: the end event arrives with
  // NO frame in flight (the loop already spent its cap), so setting the deadline
  // alone arms nothing.
  it("T2: transitionend with no frame in flight still sends the settled rect", async () => {
    render(<VideoSurface active />);
    fire("transitionrun");
    __state.cssRect = MID_SLIDE;
    clock = TRACK_CAP_MS + 1;
    await flushFrame();
    await flushFrame();
    expect(rectCalls()).toHaveLength(2);
    expect(lastRect()).toEqual(MID_SLIDE_PHYSICAL);

    __state.cssRect = SETTLED;
    fire("transitionend");
    await flushFrame();

    expect(lastRect()).toEqual(SETTLED_PHYSICAL);
  });

  // T3 — the extra measure is free: an unmoved box must not cost an IPC.
  it("T3: an unchanged settled rect sends NOTHING extra (dedupe holds)", async () => {
    render(<VideoSurface active />);
    fire("transitionrun");
    __state.cssRect = MID_SLIDE;
    await flushFrame();
    expect(rectCalls()).toHaveLength(2);

    clock = TRACK_CAP_MS + 1;
    await flushFrame();
    await flushFrame();
    expect(rectCalls()).toHaveLength(2);

    fire("transitionend");
    await flushFrame();

    expect(rectCalls()).toHaveLength(2);
  });

  // T4 — the extra measure is a single frame, never a poll: once the settle
  // read has run, no frame is in flight, so neither elapsed time nor movement
  // can produce traffic on its own.
  it("T4: bounded — after the settle read no frame is in flight, ever", async () => {
    render(<VideoSurface active />);
    fire("transitionrun");
    __state.cssRect = MID_SLIDE;
    clock = TRACK_CAP_MS + 1;
    await flushFrame();
    await flushFrame();
    const settled = rectCalls().length;
    expect(settled).toBe(2);

    // Elapsed time and a moved box, with no trigger and no transition running.
    clock = TRACK_CAP_MS * 10;
    __state.cssRect = { left: 100, top: 700, width: 800, height: 450 };
    for (let frame = 0; frame < 20; frame += 1) {
      await flushFrame();
    }

    expect(rectCalls()).toHaveLength(settled);
  });

  // T5 — the settle read goes through the SAME sendRect, so the old guarantees
  // (collapsed rect dropped, a later real rect still sent) survive it.
  it("T5: the settle read drops a collapsed rect and still recovers on a real one", async () => {
    render(<VideoSurface active />);
    fire("transitionrun");
    __state.cssRect = MID_SLIDE;
    clock = TRACK_CAP_MS + 1;
    await flushFrame();
    await flushFrame();
    expect(rectCalls()).toHaveLength(2);

    // Window minimized mid-slide: a zero-size box is not a window.
    __state.cssRect = { left: 0, top: 0, width: 0, height: 0 };
    fire("transitionend");
    await flushFrame();
    expect(rectCalls()).toHaveLength(2);

    // Restored: the ordinary trigger still sends.
    __state.cssRect = SETTLED;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    await flushFrame();
    expect(lastRect()).toEqual(SETTLED_PHYSICAL);
  });
});

describe("VideoSurface native slide settle re-publish", () => {
  it("finish forces ONE identical rect+hole re-publish on the settle frame, then dedupe resumes", async () => {
    const { tauriMocks } = __hoisted();
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === VIDEO_HOST_COMMANDS.slideStart)
        return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    resetVideoHostSlideState();
    const mainRect = { left: 0, top: 0, width: 1024, height: 768 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return (this.tagName === "MAIN"
          ? mainRect
          : __state.cssRect) as unknown as DOMRect;
      },
    );
    render(
      <main>
        <VideoSurface active />
      </main>,
    );
    expect(rectCalls()).toEqual([{ x: 150, y: 375, w: 1200, h: 675 }]);

    await act(async () => {
      const handle = startVideoHostSlide({
        direction: "open",
        fromDip: 600,
        toDip: 0,
        durationMs: 280,
        beginTimeEpochMs: 1_700_000_000_000,
      });
      await handle;
    });
    act(() => {
      window.dispatchEvent(transitionEvent("transitionrun", "translate"));
    });
    expect(rectCalls()).toHaveLength(1);

    act(() => {
      finishVideoHostSlide(0, true);
      window.dispatchEvent(transitionEvent("transitionend", "translate"));
    });
    await flushFrame();

    // The settle frame bypasses the physical-rect dedupe exactly once so the
    // base rect + hole + snapped slide_parent converge on the same frame.
    expect(rectCalls()).toEqual([
      { x: 150, y: 375, w: 1200, h: 675 },
      { x: 150, y: 375, w: 1200, h: 675 },
    ]);
    expect(
      document.documentElement.style.getPropertyValue("--drplay-hole-t"),
    ).toBe("250px");

    // Non-slide dedupe still holds after the forced frame.
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    await flushFrame();
    expect(rectCalls()).toHaveLength(2);
    resetVideoHostSlideState();
  });

  it("windowed/fallback finish (handled=false) does NOT force a duplicate rect send", async () => {
    const { tauriMocks } = __hoisted();
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === VIDEO_HOST_COMMANDS.slideStart)
        return Promise.resolve(false);
      return Promise.resolve(undefined);
    });
    resetVideoHostSlideState();
    const mainRect = { left: 0, top: 0, width: 1024, height: 768 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return (this.tagName === "MAIN"
          ? mainRect
          : __state.cssRect) as unknown as DOMRect;
      },
    );
    render(
      <main>
        <VideoSurface active />
      </main>,
    );
    await act(async () => {
      const handle = startVideoHostSlide({
        direction: "open",
        fromDip: 600,
        toDip: 0,
        durationMs: 280,
        beginTimeEpochMs: 1_700_000_000_000,
      });
      await handle;
    });
    act(() => {
      window.dispatchEvent(transitionEvent("transitionrun", "translate"));
    });
    await flushFrame();
    const beforeFinish = rectCalls().length;
    act(() => {
      finishVideoHostSlide(0, false);
      window.dispatchEvent(transitionEvent("transitionend", "translate"));
    });
    await flushFrame();
    expect(rectCalls()).toHaveLength(beforeFinish);
    resetVideoHostSlideState();
  });
});

describe("VideoSurface visibility", () => {
  it("unmount hides the native host exactly once (an audio track swaps the surface out)", () => {
    const { unmount } = render(<VideoSurface active />);
    expect(visibleCalls()).toEqual([true]);

    unmount();

    expect(visibleCalls()).toEqual([true, false]);
  });

  it("active -> host shown; inactive -> host hidden", () => {
    const { rerender } = render(<VideoSurface active />);
    expect(visibleCalls()).toEqual([true]);

    rerender(<VideoSurface active={false} />);
    expect(visibleCalls()).toEqual([true, false]);
  });

  it("video -> video (same active value) sends NOTHING: no flicker, no re-show", () => {
    const { rerender } = render(<VideoSurface active />);
    rerender(<VideoSurface active />);
    expect(visibleCalls()).toEqual([true]);
  });
});

describe("VideoSurface markup contract", () => {
  it("is a plain measuring box, never a <video> element", () => {
    const { container } = render(<VideoSurface active />);
    expect(container.querySelector("video")).toBeNull();
    expect(
      container.querySelector("[data-testid='video-surface']"),
    ).not.toBeNull();
  });

  it("reuses the cover-art design language with a 16:9 box", () => {
    const { container } = render(<VideoSurface active />);
    const box = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    if (!box) throw new Error("surface not rendered");
    const className = box.className;
    // Same ladder, same rounding, same shadow, same overflow clip.
    expect(className).toContain("w-[min(16rem,60vh)]");
    expect(className).toContain("md:w-[min(20rem,60vh)]");
    expect(className).toContain("lg:w-[min(480px,60vh)]");
    expect(className).toContain("xl:w-[min(560px,60vh)]");
    expect(className).toContain("rounded-2xl");
    expect(className).toContain("overflow-hidden");
    expect(className).toContain("shadow-[0_12px_30px_rgba(0,0,0,0.15)]");
    expect(className).toContain("dark:shadow-[0_20px_40px_rgba(0,0,0,0.4)]");
    // Video aspect, and NOT the square cover-art aspect.
    expect(className).toContain("aspect-video");
    expect(className).not.toContain("aspect-square");
  });
});
