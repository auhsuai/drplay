// @vitest-environment jsdom
import {
  rectCalls,
  visibleCalls,
  flushFrame,
  transitionEvent,
  __hoisted,
  __state,
} from "./videoSurfaceTestUtils";
import { StrictMode, useLayoutEffect } from "react";
import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VideoSurface } from "./VideoSurface";
const { tauriMocks } = __hoisted();

// ---------------------------------------------------------------------------
// Loading affordance (F2). The placeholder used to spin an eternal LoaderCircle
// whether or not anything was loading: with the native host hidden (overlay
// closed / error / an audio track) the user was left watching a spinner that
// meant nothing. The affordance is now driven by what is actually true.
// ---------------------------------------------------------------------------
describe("VideoSurface loading affordance", () => {
  function surface(): HTMLElement {
    const box = document.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    if (!box) throw new Error("surface not rendered");
    return box;
  }

  function spinner(): SVGSVGElement | null {
    return surface().querySelector<SVGSVGElement>("svg.lucide-loader-circle");
  }

  it("PAUSED video shows NO spinner (a paused player is not loading)", () => {
    render(<VideoSurface active isPlaying={false} />);

    expect(spinner()).toBeNull();
  });

  it("ERRORED video shows NO spinner (a failed player is not loading)", () => {
    render(<VideoSurface active hasError />);

    expect(spinner()).toBeNull();
  });

  it("ENDED video shows NO spinner (the track is over, nothing is loading)", () => {
    render(<VideoSurface active isEnded />);

    expect(spinner()).toBeNull();
  });

  it("still spins while mpv is genuinely buffering a playing track", () => {
    render(<VideoSurface active isPlaying isBuffering />);

    expect(spinner()).not.toBeNull();
    // Same spinner size/colour as before — only the CONDITION changed.
    expect(spinner()?.getAttribute("class")).toContain("w-10");
    expect(spinner()?.getAttribute("class")).toContain("text-brand-text");
    expect(spinner()?.getAttribute("class")).toContain("animate-spin");
  });

  it("spins during the pre-load intent window (isDownloading) even when not yet playing", () => {
    render(<VideoSurface active isDownloading />);

    expect(spinner()).not.toBeNull();
  });

  // UPDATED CONTRACT (U1 + engine pause/stall fix): this test used to assert
  // that a buffering track WITHOUT isPlaying does NOT spin. The component now
  // follows the ENGINE's signal — the single source of truth for "the engine
  // is waiting" — so the expectation is inverted: isBuffering means spinner.
  // The invariant the old test protected ("a user pause is never reported as
  // buffering") is now enforced where it belongs, in the ENGINE
  // (src/lib/mpvAudio.pauseStall.test.ts): the engine suppresses a
  // `paused-for-cache` push that arrives while the user paused, so the
  // (isBuffering=true, isPlaying=false) combination cannot come from a
  // deliberate pause. A paused track (the engine settled its buffering) is
  // covered by the test right below.
  it("the engine's buffering signal alone spins (the engine is the only truth)", () => {
    render(<VideoSurface active isPlaying={false} isBuffering />);

    expect(spinner()).not.toBeNull();
  });

  it("a PAUSED track shows NO spinner (the engine settled its buffering on the pause)", () => {
    render(<VideoSurface active isPlaying={false} isBuffering={false} />);

    expect(spinner()).toBeNull();
  });

  it("a playing video with NO frame yet keeps the spinner (the pre-frame window)", () => {
    // The load intent is over (isDownloading false) but this load has
    // presented no frame yet: without the spinner the user stares at an empty
    // (transparent) video rect with no sign that anything is happening.
    render(
      <VideoSurface
        active
        isPlaying
        isDownloading={false}
        hasFirstFrame={false}
      />,
    );

    expect(spinner()).not.toBeNull();
  });

  it("the spinner goes away once the first frame of this load is presented", () => {
    const { rerender } = render(
      <VideoSurface
        active
        isPlaying
        isDownloading={false}
        hasFirstFrame={false}
      />,
    );
    expect(spinner()).not.toBeNull();

    rerender(
      <VideoSurface active isPlaying isDownloading={false} hasFirstFrame />,
    );
    expect(spinner()).toBeNull();
  });

  it("a confirmed stall AFTER the first frame spins again, and the engine's settle hides it", () => {
    const { rerender } = render(
      <VideoSurface active isPlaying isDownloading={false} hasFirstFrame />,
    );
    expect(spinner()).toBeNull();

    // mpv reports paused-for-cache: the engine's spinner is up again.
    rerender(
      <VideoSurface
        active
        isPlaying
        isDownloading={false}
        hasFirstFrame
        isBuffering
      />,
    );
    expect(spinner()).not.toBeNull();

    // The stall ended: the engine settled it — no more spinner.
    rerender(
      <VideoSurface
        active
        isPlaying
        isDownloading={false}
        hasFirstFrame
        isBuffering={false}
      />,
    );
    expect(spinner()).toBeNull();
  });

  it("an errored or ended surface never spins, whatever the engine says", () => {
    const { rerender } = render(
      <VideoSurface active isPlaying isBuffering isDownloading />,
    );
    expect(spinner()).not.toBeNull();

    rerender(
      <VideoSurface active isPlaying isBuffering isDownloading hasError />,
    );
    expect(spinner()).toBeNull();

    rerender(
      <VideoSurface
        active
        isPlaying
        isBuffering
        isDownloading
        hasError={false}
        isEnded
      />,
    );
    expect(spinner()).toBeNull();
  });

  it("the sr-only loading label exists only while loading", () => {
    const { rerender } = render(<VideoSurface active isPlaying={false} />);
    expect(surface().querySelector("[role='status']")).toBeNull();

    rerender(<VideoSurface active isPlaying isBuffering />);
    expect(surface().querySelector("[role='status']")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Fullscreen (TASK 1). Fullscreen is a REFINEMENT of the Now Playing overlay:
// the same surface, the same controls, only bigger. It must swap the sizing
// ladder, never mount a second surface or drop the controls.
// ---------------------------------------------------------------------------
describe("VideoSurface fullscreen sizing", () => {
  function classes(props: { fullscreen: boolean }): string {
    const { container } = render(<VideoSurface active {...props} />);
    const box = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    if (!box) throw new Error("surface not rendered");
    return box.className;
  }

  it("fullscreen drops the min(560px,60vh) cap so the video fills the space", () => {
    const fs = classes({ fullscreen: true });

    expect(fs).toContain("w-full");
    expect(fs).not.toContain("xl:w-[min(560px,60vh)]");
    expect(fs).not.toContain("lg:w-[min(480px,60vh)]");
    // ... and it may never grow past the space the wrapper actually has:
    // without this the 16:9 box is 1026px tall in a 1057px window, pushing
    // the top off-screen and the controls below the fold (measured live).
    expect(fs).toContain("max-h-full");
  });

  it("leaving fullscreen restores the capped ladder exactly", () => {
    expect(classes({ fullscreen: false })).toContain("xl:w-[min(560px,60vh)]");
  });

  it("toggling fullscreen keeps the same measuring box (no remount, no second surface)", () => {
    const { container, rerender } = render(<VideoSurface active fullscreen />);
    const before = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    if (!before) throw new Error("surface not rendered");
    const invokeCallsAfterFirst = tauriMocks.invoke.mock.calls.length;

    rerender(<VideoSurface active fullscreen={false} />);

    const after = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    expect(after).toBe(before);
    expect(
      container.querySelectorAll("[data-testid='video-surface']"),
    ).toHaveLength(1);
    // Only the rect re-sync may fire — never a hide/show pair.
    expect(visibleCalls()).toEqual([true]);
    expect(tauriMocks.invoke.mock.calls.length).toBeGreaterThanOrEqual(
      invokeCallsAfterFirst,
    );
  });

  it("the 16:9 aspect and the design language survive fullscreen", () => {
    const fs = classes({ fullscreen: true });

    expect(fs).toContain("aspect-video");
    expect(fs).toContain("rounded-2xl");
    expect(fs).toContain("overflow-hidden");
  });
});

// ---------------------------------------------------------------------------
// Fill mode (D3). Inside the media-player layout the surface is the flexible
// row's only child: it fills the box the parent already owns instead of the
// fixed 16:9 ladder, so the video takes the window it has (spec §16/§34).
// fill=false (the default) must keep the old classes for every other caller.
// ---------------------------------------------------------------------------
describe("VideoSurface fill mode (media-player layout)", () => {
  function classes(props: { fill?: boolean; fullscreen?: boolean }): string {
    const { container } = render(<VideoSurface active {...props} />);
    const box = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    if (!box) throw new Error("surface not rendered");
    return box.className;
  }

  it("fill=true stretches to the parent box: no aspect-video, no width ladder", () => {
    const cls = classes({ fill: true });

    expect(cls).toContain("w-full");
    expect(cls).toContain("h-full");
    expect(cls).not.toContain("aspect-video");
    expect(cls).not.toContain("w-[min(16rem,60vh)]");
    expect(cls).not.toContain("xl:w-[min(560px,60vh)]");
    // Square corners in fill mode: windowed and fullscreen alike.
    expect(cls).toContain("rounded-none");
    expect(cls).not.toContain("rounded-xl");
    expect(cls).toContain("overflow-hidden");
  });

  it("fill + fullscreen goes edge-to-edge (rounded-none), still without the 16:9 box", () => {
    const cls = classes({ fill: true, fullscreen: true });

    expect(cls).toContain("w-full");
    expect(cls).toContain("h-full");
    expect(cls).toContain("rounded-none");
    expect(cls).not.toContain("rounded-xl");
    expect(cls).not.toContain("aspect-video");
    expect(cls).toContain("overflow-hidden");
  });

  it("fill=false keeps the default (old) ladder exactly", () => {
    const cls = classes({});

    expect(cls).toContain("aspect-video");
    expect(cls).toContain("xl:w-[min(560px,60vh)]");
    expect(cls).toContain("rounded-2xl");
  });
});

// ---------------------------------------------------------------------------
// S4 (libmpv composition plumbing): while the native host is visible the
// webview page must be transparent over the video rect, because the DComp
// video visual composites BELOW the webview (VIDEO-RENDER-ARCHITECTURE-ADR).
// VideoSurface owns that switch: it toggles the root marker class the global
// CSS keys on (html/body/app-root/overlay drop their paint), and publishes the
// host rect as CSS-px custom properties (relative to <main>, the coordinate
// box the player background layer clips its hole in).
// ---------------------------------------------------------------------------
describe("S4 host transparency plumbing", () => {
  const HOST_CLASS = "drplay-host-visible";
  const MAIN_ORIGIN = { left: 50, top: 100, width: 1000, height: 700 };

  /** Different origin for <main> so the relative hole is not trivially 0. */
  function stubRectsWithMainOrigin(): void {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return (this.tagName === "MAIN"
          ? MAIN_ORIGIN
          : __state.cssRect) as unknown as DOMRect;
      },
    );
  }

  function holeStyle(): CSSStyleDeclaration {
    return document.documentElement.style;
  }

  it("active toggles the root marker class; inactive removes it", () => {
    const { rerender } = render(<VideoSurface active />);
    expect(document.documentElement.classList.contains(HOST_CLASS)).toBe(true);

    rerender(<VideoSurface active={false} />);
    expect(document.documentElement.classList.contains(HOST_CLASS)).toBe(false);

    rerender(<VideoSurface active />);
    expect(document.documentElement.classList.contains(HOST_CLASS)).toBe(true);
  });

  it("unmount removes the marker class (an audio track swaps the surface out)", () => {
    const { unmount } = render(<VideoSurface active />);
    expect(document.documentElement.classList.contains(HOST_CLASS)).toBe(true);

    unmount();

    expect(document.documentElement.classList.contains(HOST_CLASS)).toBe(false);
  });

  it("applies the host marker in a layout effect BEFORE the first paint, and survives StrictMode", () => {
    let seenInSiblingLayoutEffect: boolean | null = null;
    function LayoutProbe() {
      useLayoutEffect(() => {
        seenInSiblingLayoutEffect =
          document.documentElement.classList.contains(HOST_CLASS);
      }, []);
      return null;
    }
    const first = render(
      <>
        <VideoSurface active />
        <LayoutProbe />
      </>,
    );
    expect(seenInSiblingLayoutEffect).toBe(true);
    expect(document.documentElement.classList.contains(HOST_CLASS)).toBe(true);
    first.unmount();
    expect(document.documentElement.classList.contains(HOST_CLASS)).toBe(false);

    const strict = render(
      <StrictMode>
        <VideoSurface active />
      </StrictMode>,
    );
    expect(document.documentElement.classList.contains(HOST_CLASS)).toBe(true);
    strict.unmount();
    expect(document.documentElement.classList.contains(HOST_CLASS)).toBe(false);
  });

  it("publishes the stage hole rect as CSS px relative to <main> only (no backdrop vars)", () => {
    stubRectsWithMainOrigin();
    render(
      <main>
        <VideoSurface active />
      </main>,
    );

    // cssRect 100,250 800x450 (CSS px) - main origin 50,100:
    expect(holeStyle().getPropertyValue("--drplay-hole-l")).toBe("50px");
    expect(holeStyle().getPropertyValue("--drplay-hole-t")).toBe("150px");
    expect(holeStyle().getPropertyValue("--drplay-hole-r")).toBe("850px");
    expect(holeStyle().getPropertyValue("--drplay-hole-b")).toBe("600px");
    // S4: the fixed backdrop DOM (and its viewport-relative hole) is gone;
    // the uncovered area is the native theme window background.
    for (const name of [
      "--drplay-backdrop-hole-l",
      "--drplay-backdrop-hole-t",
      "--drplay-backdrop-hole-r",
      "--drplay-backdrop-hole-b",
    ]) {
      expect(holeStyle().getPropertyValue(name)).toBe("");
    }
  });

  it("a zero-size rect publishes a zero-area stage hole (no hole)", () => {
    stubRectsWithMainOrigin();
    __state.cssRect = { left: 0, top: 0, width: 0, height: 0 };
    render(
      <main>
        <VideoSurface active />
      </main>,
    );

    for (const name of [
      "--drplay-hole-l",
      "--drplay-hole-t",
      "--drplay-hole-r",
      "--drplay-hole-b",
    ]) {
      expect(holeStyle().getPropertyValue(name)).toBe("0px");
    }
  });

  it("unmount clears the stage hole rects (no stale hole after the surface)", () => {
    stubRectsWithMainOrigin();
    const { unmount } = render(
      <main>
        <VideoSurface active />
      </main>,
    );
    expect(holeStyle().getPropertyValue("--drplay-hole-l")).toBe("50px");

    unmount();

    expect(holeStyle().getPropertyValue("--drplay-hole-l")).toBe("");
    expect(holeStyle().getPropertyValue("--drplay-backdrop-hole-l")).toBe("");
  });

  it("a moved box re-publishes the hole on the next frame read", async () => {
    stubRectsWithMainOrigin();
    render(
      <main>
        <VideoSurface active />
      </main>,
    );

    __state.cssRect = { left: 200, top: 300, width: 640, height: 360 };
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    await flushFrame();

    expect(holeStyle().getPropertyValue("--drplay-hole-l")).toBe("150px");
    expect(holeStyle().getPropertyValue("--drplay-hole-t")).toBe("200px");
    expect(holeStyle().getPropertyValue("--drplay-hole-r")).toBe("790px");
    expect(holeStyle().getPropertyValue("--drplay-hole-b")).toBe("560px");
  });

  it("keeps the placeholder gradient only while the host is hidden", () => {
    const { container, rerender } = render(<VideoSurface active={false} />);
    const box = (): HTMLElement | null =>
      container.querySelector<HTMLElement>("[data-testid='video-surface']");

    expect(box()?.className).toContain("bg-gradient-to-br");

    rerender(<VideoSurface active />);
    // While the host is up the box must not paint: the DComp visual shows
    // through its pixels.
    expect(box()?.className).not.toContain("bg-gradient-to-br");
  });
});

// ---------------------------------------------------------------------------
// Visual polish. Two things the surface has to get right around the host:
//
//  * NO FRAME YET => the box over the video rect is solid opaque black. The DComp
//    visual composites BELOW the webview, so painting there is legal and is the
//    only thing that can hide the transparent page behind an empty video rect.
//  * the per-frame rect tracker follows the overlay's slide ONLY while the host
//    is visible. While it is hidden nothing is presented, so a per-frame
//    measure (two forced layout reads + an IPC) is pure waste — and it is
//    exactly the work the collapse transition would otherwise pay for.
// ---------------------------------------------------------------------------
describe("VideoSurface black backdrop and transition gating", () => {
  function box(container: HTMLElement): HTMLElement {
    const el = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    if (!el) throw new Error("surface not rendered");
    return el;
  }

  it("host visible + no frame => solid black; first frame => the box paints nothing", () => {
    const { container, rerender } = render(
      <VideoSurface active hasFirstFrame={false} />,
    );
    expect(box(container).className).toContain("bg-black");

    rerender(<VideoSurface active hasFirstFrame />);
    expect(box(container).className).not.toContain("bg-black");
    expect(box(container).className).not.toContain("bg-gradient-to-br");
  });

  it("a hidden host keeps the placeholder gradient even without a frame", () => {
    const { container } = render(
      <VideoSurface active={false} hasFirstFrame={false} />,
    );
    expect(box(container).className).toContain("bg-gradient-to-br");
    expect(box(container).className).not.toContain("bg-black");
  });

  it("a hidden host AFTER a frame was presented paints nothing — no placeholder tint over a playing video", () => {
    // The overlay is closed / inactive; the close slide itself keeps the host
    // active, so this is the final hidden state. The surface still has a
    // presented frame; painting the blue/green placeholder gradient over the
    // video rect would show a coloured rectangle instead of the player
    // background.
    const { container } = render(<VideoSurface active={false} hasFirstFrame />);
    expect(box(container).className).not.toContain("bg-gradient-to-br");
    expect(box(container).className).not.toContain("bg-black");
  });

  it("the slide tracker does NO per-frame work while the host is hidden", async () => {
    render(<VideoSurface active={false} />);
    const afterMount = rectCalls().length;

    act(() => {
      window.dispatchEvent(transitionEvent("transitionrun", "translate"));
    });
    __state.cssRect = { left: 100, top: 700, width: 800, height: 450 };
    await flushFrame();
    await flushFrame();

    expect(rectCalls()).toHaveLength(afterMount);
  });

  it("re-activating the host sends the current rect once (it may have moved while hidden)", () => {
    const { rerender } = render(<VideoSurface active={false} />);
    const afterMount = rectCalls().length;
    __state.cssRect = { left: 100, top: 700, width: 800, height: 450 };

    rerender(<VideoSurface active />);

    expect(rectCalls()).toHaveLength(afterMount + 1);
    expect(rectCalls()[rectCalls().length - 1]).toEqual({
      x: 150,
      y: 1050,
      w: 1200,
      h: 675,
    });
  });

  it("the tracker still follows the slide while the host IS visible (correctness kept)", async () => {
    render(<VideoSurface active />);
    expect(rectCalls()).toHaveLength(1);

    act(() => {
      window.dispatchEvent(transitionEvent("transitionrun", "translate"));
    });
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
});
