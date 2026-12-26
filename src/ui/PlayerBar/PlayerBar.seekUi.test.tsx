// @vitest-environment jsdom
import {
  makeTrack,
  renderPlayer,
  contentRow,
  __hoisted,
} from "./playerBarTestUtils";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";
const { fakeController } = __hoisted();

describe("PlayerBar seekbar hover preview (tooltip + buffer preview + thumb idle)", () => {
  const BAR_WIDTH = 200;

  function mockBarRect() {
    const bar = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const rect = {
      left: 0,
      right: BAR_WIDTH,
      top: 0,
      bottom: 10,
      width: BAR_WIDTH,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);
    return bar;
  }

  function hoverAt(bar: HTMLElement, clientX: number) {
    // Separate acts: React commits the pointerenter state (tooltip mounts)
    // before the first pointermove reads it — same ordering as real events.
    act(() => {
      fireEvent.pointerEnter(bar, { pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(bar, { clientX, pointerId: 1 });
    });
  }

  beforeEach(() => {
    fakeController.seek.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows a tooltip with the duration at the hovered position and follows pointer moves", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();

    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
    hoverAt(bar, 50); // 25% of 240s = 1:00
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("1:00");

    act(() => {
      fireEvent.pointerMove(bar, { clientX: 100, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("2:00");
  });

  it("does not show the tooltip while the duration is 0 (metadata not loaded)", () => {
    renderPlayer();
    const bar = mockBarRect();
    hoverAt(bar, 100);
    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
  });

  it("clamps the tooltip to the VIEWPORT so it can never be cut off at a window edge", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();
    // Half the tooltip's fallback width — the centred box overhangs its anchor
    // by this much on each side, so the anchor may never come closer than this
    // to either window edge.
    const halfWidth = 22;

    hoverAt(bar, 0); // raw anchor at the far-left edge -> clamped inward
    const tooltip = screen.getByTestId("seek-tooltip");
    expect(Number.parseFloat(tooltip.style.left)).toBeGreaterThanOrEqual(
      halfWidth,
    );
    expect(tooltip.textContent).toBe("0:00");

    act(() => {
      fireEvent.pointerMove(bar, { clientX: BAR_WIDTH, pointerId: 1 });
    });
    // The guarantee is now the WINDOW's edges, not the bar's: a bar that spans
    // the window has its 100% anchor exactly on the window edge, so the label
    // is allowed to sit at the bar's end as long as it stays on screen.
    expect(Number.parseFloat(tooltip.style.left)).toBeLessThanOrEqual(
      window.innerWidth - halfWidth,
    );
    expect(tooltip.textContent).toBe("4:00");
  });

  it("hides tooltip and buffer preview and returns the thumb to idle on pointerleave", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();
    hoverAt(bar, 150);

    expect(screen.getByTestId("seek-tooltip")).toBeTruthy();
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-100");

    act(() => {
      fireEvent.pointerLeave(bar, { pointerId: 1 });
    });

    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
    expect(screen.queryByTestId("buffer-preview")).toBeNull();
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-0");
  });

  it("keeps the thumb hidden while idle and shows it on hover", () => {
    renderPlayer();
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-0");

    // Slice A: the thumb only shows for a seekable track (duration > 0).
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(bar, { pointerId: 1 });
    });

    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-100");
  });

  it("shows the thumb immediately on pointerdown even without hover", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });

    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-100");

    // Complete the drag so the window listeners are removed (no leak into
    // later tests in this file).
    act(() => {
      fireEvent.pointerUp(window, { clientX: 50, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
  });

  it("keeps the thumb visible while dragging and the tooltip does not break the drag", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerEnter(bar, { pointerId: 1 });
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-100");

    act(() => {
      fireEvent.pointerMove(bar, { clientX: 100, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-tooltip").className).toContain(
      "pointer-events-none",
    );

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("shows the buffer preview from the UI playhead to the hovered position when hovering ahead", () => {
    renderPlayer();
    // The playhead the preview must start at is the LAST timeupdate value —
    // the same one the blue fill is showing. The raw media clock
    // (getCurrentTime) may be up to ~200ms ahead of it while playing, so the
    // test feeds the playhead through the same channel as the fill.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // Starts exactly at the UI playhead (10%) — never behind it.
    expect(preview.style.left).toBe("10%");
    expect(preview.style.width).toBe("65%");
  });

  it("does not show the buffer preview when hovering before the playhead", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 50); // 25% < playhead 50%

    expect(screen.getByTestId("buffer-preview").style.width).toBe("0%");
  });

  it("starts the preview at the last UI playhead when paused (no timeupdate drift)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 30, duration: 100 });
    });
    // No further timeupdate (paused) — the preview must keep using the last
    // emitted playhead instead of drifting to the raw media clock.
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // Preview starts at the 30% playhead.
    expect(preview.style.left).toBe("30%");
    expect(preview.style.width).toBe("45%");
  });

  it("starts the preview at the drag position after a seek drag", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 200 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 100, pointerId: 1 }); // 50%
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // Preview starts at the 50% drag position.
    expect(preview.style.left).toBe("50%");
    expect(preview.style.width).toBe("25%");
  });

  it("starts the preview at the restored playhead when no timeupdate has fired", () => {
    renderPlayer({
      currentTrack: makeTrack({ restoreTime: 40, restoreDuration: 100 }),
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // Preview starts at the 40% restored playhead.
    expect(preview.style.left).toBe("40%");
    expect(preview.style.width).toBe("35%");
  });

  it("buffer preview keeps the original HEAD rounded-r-sm tail with a flat left head at the playhead", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // Original HEAD buffer preview token: flat left at the playhead,
    // rounded-r-sm tail.
    expect(preview.className).toContain("rounded-r-sm");
    expect(preview.className).not.toContain("rounded-r-full");
    expect(preview.className).not.toContain("rounded-l-full");
    expect(preview.className).not.toContain("rounded-full");
  });

  it("BUG regression: buffer preview sits inside the pill's overflow-hidden clip container", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // The clip cuts the preview to the rail's rounded contour (the rail is the
    // shared 6px pill). It must NOT wrap the thumb: the thumb pokes out of the
    // track (translate-x-1/2) and would be cut by the clip.
    const clip = preview.parentElement as HTMLElement;
    expect(clip.className).toContain("overflow-hidden");
    expect(clip.className).toContain("rounded-full");
    expect(clip.contains(screen.getByTestId("seek-thumb"))).toBe(false);
  });

  it("SPEC: preview starts exactly at the playhead — no negative-head pad behind it", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 40, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    expect(preview.style.left).toBe("40%");
    expect(preview.style.width).toBe("35%");
  });

  it("SPEC: preview near the rail start still starts exactly at the playhead (no pad clamp)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 1, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    expect(preview.style.left).toBe("1%");
    expect(preview.style.width).toBe("74%");
  });
});

describe("TransportControls accessible names (P2-01-7 + P2-12-1 parity)", () => {
  it("labels the four icon-only transport buttons when idle", () => {
    renderPlayer({ isPlaying: false });

    expect(screen.getByRole("button", { name: en.player.prev })).toBeTruthy();
    expect(screen.getByRole("button", { name: en.player.next })).toBeTruthy();
    expect(screen.getByRole("button", { name: en.player.play })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.player.play_mode }),
    ).toBeTruthy();
  });

  it("swaps the play button name to Pause while playing", () => {
    renderPlayer({ isPlaying: true });

    expect(screen.queryByRole("button", { name: en.player.play })).toBeNull();
    expect(screen.getByRole("button", { name: en.player.pause })).toBeTruthy();
  });
});

describe("PlayerBar audio seek rail (top-edge variant)", () => {
  /** The SeekBar root: elapsed → rail → total wrapper. */
  function seekWrapper(root: HTMLElement): HTMLElement {
    const elapsed = screen.getByTestId("seek-elapsed");
    const wrapper = elapsed.parentElement as HTMLElement;
    expect(root.contains(wrapper)).toBe(true);
    return wrapper;
  }

  it("T7: the audio rail is the shared top-edge variant pinned to the bar top, with its own labels hidden", () => {
    const { container } = renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });

    const root = container.firstElementChild as HTMLElement;
    const wrapper = seekWrapper(root);
    const wrapperClasses = wrapper.className.split(" ");
    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const railClasses = rail.className.split(" ");

    // No legacy in-flow seek row: the rail is out of flow and pinned to the
    // top edge of the positioned bar root (same pattern as VideoPlayerBar).
    expect(screen.queryByTestId("playerbar-seek-row")).toBeNull();
    expect(wrapper.parentElement).toBe(root);
    expect(root.className.split(" ")).toContain("relative");
    // Neither the bar root nor the rail wrapper clips the 12px thumb whose
    // centered geometry spans 3px above the bar's top edge (A1).
    expect(root.className.split(" ")).not.toContain("overflow-hidden");
    expect(wrapperClasses).not.toContain("overflow-hidden");
    expect(wrapperClasses).toContain("absolute");
    expect(wrapperClasses).toContain("inset-x-0");
    expect(wrapperClasses).toContain("top-0");
    expect(wrapperClasses).toContain("items-start");
    expect(wrapperClasses).not.toContain("items-center");

    // Shared rail look; the "top" variant changes only the hit-area direction
    // (downward only, so it cannot steal clicks from the content above).
    expect(railClasses).toContain("h-1.5");
    expect(railClasses).toContain("rounded-full");
    expect(railClasses).toContain("before:top-0");
    expect(railClasses).toContain("before:h-3");
    expect(railClasses).not.toContain("before:-inset-y-[9px]");

    // showClocks={false}: both nodes stay mounted (SeekBar writes elapsed
    // DOM-direct during drag), but neither label paints at the rail ends.
    for (const id of ["seek-elapsed", "seek-total"] as const) {
      const label = screen.getByTestId(id);
      expect(label.className.split(" ")).toContain("hidden");
      expect(wrapper.contains(label)).toBe(true);
    }
    expect(screen.getByTestId("seek-elapsed").textContent).toBe("0:00");
    expect(screen.getByTestId("seek-total").textContent).toBe("4:00");
  });

  it("T7c: the bar keeps its 98px height and the content row fills it without the old seek row", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const row = contentRow(root);
    const rootClasses = root.className.split(" ");

    expect(rootClasses).toContain("h-[98px]");
    expect(rootClasses).not.toContain("h-20");
    expect(rootClasses).toContain("flex-col");
    expect(rootClasses).toContain("relative");
    expect(rootClasses).not.toContain("justify-center");
    expect(row.className.split(" ")).toContain("flex-1");
    expect(row.className.split(" ")).not.toContain("pt-1.5");
    expect(root.querySelector('[data-testid="playerbar-seek-row"]')).toBeNull();
    expect(
      Array.from(root.querySelectorAll<HTMLElement>("*")).some((el) =>
        el.className.split(" ").includes("pt-1.5"),
      ),
    ).toBe(false);
  });

  it("T7b: the rail is not inside the content row or the transport; the content row precedes it in the DOM", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const row = contentRow(root);
    const wrapper = seekWrapper(root);
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;

    expect(row.contains(wrapper)).toBe(false);
    expect(transport.contains(wrapper)).toBe(false);
    expect(transport.contains(screen.getByTestId("seek-elapsed"))).toBe(false);
    expect(transport.contains(screen.getByTestId("seek-total"))).toBe(false);
    expect(transport.contains(screen.getByRole("slider"))).toBe(false);
    expect(
      row.compareDocumentPosition(wrapper) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(root.children[0]).toBe(row);
  });
});
