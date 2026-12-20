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

  it("BUG regression: fill is the shared full-pill (rounded-full, no per-side radius) at mid-track widths", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.style.width).toBe("50%");
    // The rail is the 6px pill everywhere, so the fill is rounded ONLY as one
    // full-pill radius — never a 2px right corner, and never a conditional
    // toggle when the fill reaches the rail end.
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    expect(fill.className).not.toContain("rounded-r-full");
  });

  it("BUG regression: fill stays a full pill at the rail end (100%)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 100, duration: 100 });
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.style.width).toBe("100%");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    expect(fill.className).not.toContain("rounded-r-full");
  });

  it("BUG regression: dragging the fill keeps the full-pill contour (drag path)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: BAR_WIDTH, pointerId: 1 });
    });
    expect(screen.getByTestId("progress-fill").className).toContain(
      "rounded-full",
    );
    expect(screen.getByTestId("progress-fill").className).not.toContain(
      "rounded-r-xs",
    );

    act(() => {
      fireEvent.pointerUp(window, { clientX: BAR_WIDTH, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
  });

  it("BUG regression: restored session near 100% keeps the full-pill contour (restore path)", () => {
    renderPlayer({
      currentTrack: makeTrack({ restoreTime: 99.95, restoreDuration: 100 }),
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    expect(fill.className).not.toContain("rounded-r-full");
  });
});
