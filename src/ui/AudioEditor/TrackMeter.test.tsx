// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  METER_COLORS,
  METER_MARKS,
  METER_RED_ZONE_PERCENT,
  dbToMeterPercent,
} from "../../audioEditor/meterScale";
import { TrackMeter } from "./TrackMeter";

type FrameCallback = (timestamp: number) => void;

interface RafHarness {
  request: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  frame: (timestamp: number) => void;
  pending: () => number;
}

function installRaf(): RafHarness {
  let nextId = 1;
  const callbacks = new Map<number, FrameCallback>();
  const request = vi.fn((callback: FrameCallback) => {
    const id = nextId;
    nextId += 1;
    callbacks.set(id, callback);
    return id;
  });
  const cancel = vi.fn((id: number) => {
    callbacks.delete(id);
  });
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const frame = (timestamp: number): void => {
    const batch = [...callbacks.entries()];
    callbacks.clear();
    act(() => {
      for (const [, callback] of batch) callback(timestamp);
    });
  };
  return {
    request,
    cancel,
    frame,
    pending: () => callbacks.size,
  };
}

let raf: RafHarness;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fill(trackId: string): HTMLElement {
  return screen.getByTestId(`editor-meter-fill-${trackId}`);
}

function peak(trackId: string): HTMLElement {
  return screen.getByTestId(`editor-meter-peak-${trackId}`);
}

function meter(trackId: string): HTMLElement {
  return screen.getByTestId(`editor-meter-${trackId}`);
}

describe("TrackMeter", () => {
  it("renders a rail, red zone and all dBFS marks with formula positions", () => {
    raf = installRaf();
    render(<TrackMeter trackId="t1" levelDb={-60} />);

    expect(screen.getByTestId("editor-meter-t1")).toBeInTheDocument();
    expect(screen.getByTestId("editor-meter-rail-t1")).toBeInTheDocument();
    const red = screen.getByTestId("editor-meter-redzone-t1");
    expect(parseFloat(red.style.height)).toBeCloseTo(
      100 - METER_RED_ZONE_PERCENT,
      4,
    );
    expect(red.style.top).toBe("0%");

    for (const mark of METER_MARKS) {
      const el = screen.getByTestId(`editor-meter-mark-t1-${String(mark.db)}`);
      expect(el).toHaveTextContent(mark.label);
      expect(parseFloat(el.style.bottom)).toBeCloseTo(mark.percent, 4);
      expect(el.style.fontSize).toBe("9px");
    }
    expect(fill("t1").style.height).toBe("0%");
    expect(peak("t1")).toBeInTheDocument();
    act(() => {
      raf.frame(0);
    });
    expect(fill("t1").style.height).toBe("0%");
  });

  it("attacks instantly and turns red at -3 dBFS or above", () => {
    raf = installRaf();
    const { rerender } = render(<TrackMeter trackId="t2" levelDb={-60} />);
    act(() => {
      raf.frame(0);
    });
    expect(fill("t2").style.height).toBe("0%");

    // High raw level: fill jumps immediately on that frame, no smoothing.
    rerender(<TrackMeter trackId="t2" levelDb={0} />);
    act(() => {
      raf.frame(16);
    });
    expect(parseFloat(fill("t2").style.height)).toBeCloseTo(100, 4);
    expect(fill("t2")).toHaveStyle({ backgroundColor: METER_COLORS.fillRed });
    expect(meter("t2")).toHaveAttribute("aria-valuenow", "0");
    expect(meter("t2")).toHaveAttribute("data-level-db", "0");
    // Peak marker sits at the held 0 dBFS peak and is red. Its lane is inset
    // by the 2px line height, so bottom 100% lands on the top 2px inside the
    // overflow-hidden rail instead of being clipped above it.
    expect(parseFloat(peak("t2").style.bottom)).toBeCloseTo(100, 4);
    expect(parseFloat(peak("t2").style.height)).toBe(2);
    const peakLane = peak("t2").parentElement;
    expect(peakLane).not.toBeNull();
    expect(peakLane?.style.height).toBe("calc(100% - 2px)");
    expect(peakLane?.style.bottom).toBe("0px");
    expect(screen.getByTestId("editor-meter-rail-t2")).toHaveClass(
      "overflow-hidden",
    );
    expect(peak("t2")).toHaveStyle({ backgroundColor: METER_COLORS.peakRed });
    expect(peak("t2")).toHaveAttribute("data-peak-db", "0");

    // Raw drops to -12: released gradually, not snapped.
    rerender(<TrackMeter trackId="t2" levelDb={-12} />);
    act(() => {
      raf.frame(116);
    });
    const afterOneFrame = parseFloat(
      meter("t2").getAttribute("data-level-db") ?? "0",
    );
    expect(afterOneFrame).toBeLessThan(0);
    expect(afterOneFrame).toBeGreaterThan(-12);
    // -1.18 dBFS is still inside the red zone.
    expect(fill("t2")).toHaveStyle({ backgroundColor: METER_COLORS.fillRed });

    // After enough time the fill settles on -12 with matching percentage.
    for (let i = 2; i <= 30; i += 1) {
      act(() => {
        raf.frame(100 + i * 100);
      });
    }
    expect(parseFloat(fill("t2").style.height)).toBeCloseTo(
      dbToMeterPercent(-12),
      3,
    );
    expect(fill("t2")).toHaveStyle({ backgroundColor: METER_COLORS.fill });
    expect(meter("t2")).toHaveAttribute("aria-valuenow", "-12");
  });

  it("releases 20 dB in 1.7 s and holds the peak marker for 2 s", () => {
    raf = installRaf();
    const { rerender } = render(<TrackMeter trackId="t4" levelDb={0} />);
    // First frame attacks to 0 dBFS and starts the 2 s hold.
    act(() => {
      raf.frame(1000);
    });
    expect(parseFloat(fill("t4").style.height)).toBeCloseTo(100, 4);
    expect(parseFloat(peak("t4").style.bottom)).toBeCloseTo(100, 4);

    rerender(<TrackMeter trackId="t4" levelDb={-60} />);
    // 17 frames * 100 ms = 1.7 s -> level -20 dBFS, peak still held.
    for (let i = 1; i <= 17; i += 1) {
      act(() => {
        raf.frame(1000 + i * 100);
      });
    }
    expect(
      parseFloat(meter("t4").getAttribute("data-level-db") ?? "0"),
    ).toBeCloseTo(-20, 3);
    expect(parseFloat(fill("t4").style.height)).toBeCloseTo(
      dbToMeterPercent(-20),
      3,
    );
    expect(parseFloat(peak("t4").style.bottom)).toBeCloseTo(100, 4);
    expect(peak("t4")).toHaveStyle({ backgroundColor: METER_COLORS.peakRed });

    // At 2.0 s the hold expires; 300 ms later the peak has started decaying.
    for (let i = 18; i <= 23; i += 1) {
      act(() => {
        raf.frame(1000 + i * 100);
      });
    }
    const heldPeakDb = parseFloat(
      peak("t4").getAttribute("data-peak-db") ?? "-60",
    );
    expect(heldPeakDb).toBeCloseTo(-3.529, 2);
    expect(parseFloat(peak("t4").style.bottom)).toBeCloseTo(
      dbToMeterPercent(heldPeakDb),
      3,
    );
    expect(peak("t4")).toHaveStyle({ backgroundColor: METER_COLORS.peak });

    // Keep running until everything settles at the floor.
    for (let i = 24; i <= 120; i += 1) {
      act(() => {
        raf.frame(1000 + i * 100);
      });
    }
    expect(fill("t4").style.height).toBe("0%");
    expect(parseFloat(peak("t4").style.bottom)).toBe(0);
    expect(peak("t4")).toHaveStyle({ backgroundColor: METER_COLORS.peak });
    expect(peak("t4").style.opacity).toBe("0");
  });

  it("drops the fill to the bottom for silence, -infinity and invalid levels", () => {
    raf = installRaf();
    const { rerender } = render(
      <TrackMeter trackId="t3" levelDb={-Infinity} />,
    );
    act(() => {
      raf.frame(0);
    });
    expect(fill("t3").style.height).toBe("0%");

    rerender(<TrackMeter trackId="t3" levelDb={Number.NaN} />);
    act(() => {
      raf.frame(16);
    });
    expect(fill("t3").style.height).toBe("0%");

    rerender(<TrackMeter trackId="t3" levelDb={4} />);
    act(() => {
      raf.frame(32);
    });
    expect(fill("t3").style.height).toBe("100%");
  });

  it("resets to the floor when switched to a different track and cancels rAF on unmount", () => {
    raf = installRaf();
    const { rerender, unmount } = render(
      <TrackMeter trackId="t5" levelDb={0} />,
    );
    act(() => {
      raf.frame(0);
    });
    expect(fill("t5").style.height).toBe("100%");
    expect(raf.pending()).toBe(1);

    rerender(<TrackMeter trackId="t6" levelDb={-60} />);
    act(() => {
      raf.frame(16);
    });
    expect(fill("t6").style.height).toBe("0%");
    expect(parseFloat(peak("t6").style.bottom)).toBe(0);

    expect(raf.request).toHaveBeenCalled();
    unmount();
    expect(raf.cancel).toHaveBeenCalledTimes(1);
    expect(raf.pending()).toBe(0);
  });
});
