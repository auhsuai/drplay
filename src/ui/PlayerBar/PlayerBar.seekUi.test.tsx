// @vitest-environment jsdom
import { makeTrack, renderPlayer, contentRow, __hoisted } from "./playerBarTestUtils";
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
    // left includes the 2% negative-head pad (10-2 = 8 → clamp n/a here);
    // the padded strip hides under the fill drawn on top.
    expect(preview.style.left).toBe("8%");
    expect(preview.style.width).toBe("67%");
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
    // 30% playhead with the 2% negative-head pad → head at 28%.
    expect(preview.style.left).toBe("28%");
    expect(preview.style.width).toBe("47%");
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
    // 50% drag position with the 2% negative-head pad → head at 48%.
    expect(preview.style.left).toBe("48%");
    expect(preview.style.width).toBe("27%");
  });

  it("starts the preview at the restored playhead when no timeupdate has fired", () => {
    renderPlayer({
      currentTrack: makeTrack({ restoreTime: 40, restoreDuration: 100 }),
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // 40% restored playhead with the 2% negative-head pad → head at 38%.
    expect(preview.style.left).toBe("38%");
    expect(preview.style.width).toBe("37%");
  });

  it("BUG regression: buffer preview keeps only a small right corner (rounded-r-sm) so it reads as a continuous buffer run, not a round dot", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // The preview tail matches the buffered segment's small right corner
    // (rounded-r-sm); the flat left edge joins the fill's convex cap at the
    // playhead — no round cap on the preview side of the seam.
    expect(preview.className).toContain("rounded-r-sm");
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

  it("BUG regression: preview head is padded 2% before the playhead (negative head, synced with bufferedRange)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 40, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // Flat head pulled back 2% (clamped >= 0) so it tucks UNDER the fill's
    // round cap — same negative-head design as the buffered segments; the
    // fill drawn on top covers the padded strip.
    expect(preview.style.left).toBe("38%");
    expect(preview.style.width).toBe("37%");
  });

  it("BUG regression: preview head pad clamps to 0 when the playhead is within 2% of the rail start", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 1, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // Clamped to the rail start: the clipper's rounded-full contour rounds
    // the flat head instead (segments behave identically from 0).
    expect(preview.style.left).toBe("0%");
    expect(preview.style.width).toBe("75%");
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


describe("PlayerBar seek row (in-flow read-out line above the content row)", () => {
  /** The bar's row 1: the wrapper that owns the seek row's top pad. */
  function seekRow(root: HTMLElement): HTMLElement {
    const row = root.querySelector<HTMLElement>(
      '[data-testid="playerbar-seek-row"]',
    );
    if (row === null) {
      throw new Error("PlayerBar seek row not found");
    }
    return row;
  }

  it("T7: the seek row is IN FLOW with a top pad, and the rail stays the shared pill", () => {
    const { container } = renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });

    const root = container.firstElementChild as HTMLElement;
    const row = seekRow(root);
    const rowClasses = row.className.split(" ");
    const rootClasses = root.className.split(" ");
    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const railClasses = rail.className.split(" ");

    // Row 1 is the bar's own read-out line, but it is a FLOW child now: the
    // bar reserves the height and the line gets its own top pad. The old
    // `absolute inset-x-0 top-0` pin (which overlapped the content above the
    // bar) is exactly what this design replaced.
    expect(row.contains(rail)).toBe(true);
    expect(rootClasses).toContain("flex-col");
    expect(rowClasses).toContain("pt-1.5");
    expect(rowClasses).toContain("shrink-0");
    for (const pinned of [
      "absolute",
      "inset-x-0",
      "top-0",
      "left-0",
      "right-0",
    ]) {
      expect(rowClasses).not.toContain(pinned);
    }

    // The rail itself is untouched: the shared 6px pill, no hover growth.
    expect(railClasses).toContain("h-1.5");
    expect(railClasses).toContain("rounded-full");
    expect(railClasses).not.toContain("hover:h-1.5");
    expect(railClasses).not.toContain("transition-[height]");

    // The rail is in flow, so it keeps the roomy two-sided hit area; the
    // downward-only pad belongs to VideoPlayerBar's `variant="top"` rail,
    // which sits on an edge.
    expect(railClasses).toContain("before:-inset-y-[9px]");
    expect(railClasses).not.toContain("before:top-0");

    // Elapsed — rail — total on ONE vertical axis: the labels are centred
    // against the rail (the previous design top-aligned them against an edge).
    const innerRow = rail.parentElement as HTMLElement;
    const innerClasses = innerRow.className.split(" ");
    expect(innerClasses).toContain("items-center");
    expect(innerClasses).not.toContain("items-start");
    expect(innerClasses).not.toContain("absolute");
    expect(innerClasses).toContain("gap-3");
    expect(innerRow.firstElementChild).toBe(screen.getByTestId("seek-elapsed"));
    expect(innerRow.lastElementChild).toBe(screen.getByTestId("seek-total"));

    // Both labels are visible and carry the bar's own read-out paint: white in
    // the dark theme, gray in the light one (the bar's surface is WHITE there,
    // so a white label would vanish).
    for (const id of ["seek-elapsed", "seek-total"] as const) {
      const classes = screen.getByTestId(id).className.split(" ");
      expect(classes).not.toContain("hidden");
      expect(classes).toContain("text-gray-500");
      expect(classes).toContain("dark:text-white");
      expect(classes).toContain("leading-none");
    }
  });

  it("T7c: the taller bar pays for the seek row, so the content row keeps its 79px", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const row = contentRow(root);
    const rootClasses = root.className.split(" ");

    // Height arithmetic (no top border on the root):
    //   h-[98px] = 18px seek row + 80px content row
    //   18px seek row = pt-1.5 (6px) + the labels' `leading-none` line (12px)
    // With the 1px top border removed, the content row grows from 79px to
    // 80px while the bar's total height stays 98px.
    expect(rootClasses).toContain("h-[98px]");
    expect(rootClasses).not.toContain("h-20");
    expect(rootClasses).toContain("flex-col");
    // The old `relative` stays: it is not load-bearing for the seek row any
    // more, but descendants (and the inline error surface) may rely on the
    // bar being a positioned ancestor.
    expect(rootClasses).toContain("relative");
    expect(rootClasses).not.toContain("justify-center");
    expect(row.className.split(" ")).toContain("flex-1");
    // The seek row is the row that carries the extra height, never the
    // content row.
    expect(seekRow(root).className.split(" ")).toContain("pt-1.5");
  });

  it("T7b: the seek row precedes the transport row in the DOM, and neither label lives in TransportControls", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const row = contentRow(root);
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;

    // Order matters: the seekbar row is the bar's FIRST line, the transport
    // row comes after it (the rejected d1f499cc pushed the labels below).
    expect(root.children[0]).toBe(seekRow(root));
    expect(root.children[1]).toBe(row);
    expect(seekRow(root).contains(screen.getByTestId("seek-elapsed"))).toBe(
      true,
    );
    expect(row.contains(transport)).toBe(true);

    // The read-out is the bar's own line, NOT a child of the transport group.
    expect(transport.contains(screen.getByTestId("seek-elapsed"))).toBe(false);
    expect(transport.contains(screen.getByTestId("seek-total"))).toBe(false);
    expect(transport.contains(screen.getByRole("slider"))).toBe(false);
  });
});
