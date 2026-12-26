// @vitest-environment jsdom
import { makeTrack, renderPlayer, __hoisted } from "./playerBarTestUtils";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
const { fakeController } = __hoisted();

describe("PlayerBar fill rounding at the buffer seam", () => {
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fill keeps the pill contour via the rounded clipper, with a flat right seam at mid-track widths (no dark cap corners)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.style.width).toBe("50%");
    // A rounded right cap mid-track exposed the dark rail base in the corner
    // pockets between the cap and the buffer/base ahead (black tip). The fill
    // keeps the left pill cap and is clipped by the rail's overflow-hidden
    // rounded-full clipper, so the right seam is flush and the 100% end still
    // shows the full pill contour via clipping.
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-full");
    expect(fill.className).not.toContain("rounded-r-xs");

    const clipper = fill.parentElement as HTMLElement;
    expect(clipper.className).toContain("overflow-hidden");
    expect(clipper.className).toContain("rounded-full");
  });

  it("fill clipped by the rounded clipper stays a full pill at the rail end (100%)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 100, duration: 100 });
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.style.width).toBe("100%");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    const clipper = fill.parentElement as HTMLElement;
    expect(clipper.className).toContain("overflow-hidden");
    expect(clipper.className).toContain("rounded-full");
  });

  it("dragging the fill keeps the flat seam + clipped pill contour (drag path)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: BAR_WIDTH, pointerId: 1 });
    });
    const fill = screen.getByTestId("progress-fill");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-full");
    expect(fill.className).not.toContain("rounded-r-xs");

    act(() => {
      fireEvent.pointerUp(window, { clientX: BAR_WIDTH, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
  });

  it("restored session near 100% keeps the clipped pill contour (restore path)", () => {
    renderPlayer({
      currentTrack: makeTrack({ restoreTime: 99.95, restoreDuration: 100 }),
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-full");
    expect(fill.className).not.toContain("rounded-r-xs");
  });
});
