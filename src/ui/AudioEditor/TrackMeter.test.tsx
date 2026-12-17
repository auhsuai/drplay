// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  METER_COLORS,
  METER_MARKS,
  METER_RED_ZONE_PERCENT,
  dbToMeterPercent,
} from "../../audioEditor/meterScale";
import { TrackMeter } from "./TrackMeter";

afterEach(() => {
  cleanup();
});

function fill(trackId: string): HTMLElement {
  return screen.getByTestId(`editor-meter-fill-${trackId}`);
}

describe("TrackMeter", () => {
  it("renders a rail, red zone and all dBFS marks with formula positions", () => {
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
  });

  it("sets fill height from dB level and turns red at -3 dBFS or above", () => {
    const { rerender } = render(<TrackMeter trackId="t2" levelDb={0} />);
    expect(parseFloat(fill("t2").style.height)).toBeCloseTo(100, 4);
    expect(fill("t2")).toHaveStyle({ backgroundColor: METER_COLORS.fillRed });
    expect(
      screen.getByRole("meter", { name: "Level meter t2" }),
    ).toHaveAttribute("aria-valuenow", "0");

    rerender(<TrackMeter trackId="t2" levelDb={-12} />);
    expect(parseFloat(fill("t2").style.height)).toBeCloseTo(
      dbToMeterPercent(-12),
      4,
    );
    expect(fill("t2")).toHaveStyle({ backgroundColor: METER_COLORS.fill });
    expect(
      screen.getByRole("meter", { name: "Level meter t2" }),
    ).toHaveAttribute("aria-valuenow", "-12");

    rerender(<TrackMeter trackId="t2" levelDb={-3} />);
    expect(fill("t2")).toHaveStyle({ backgroundColor: METER_COLORS.fillRed });
  });

  it("drops the fill to the bottom for silence, -infinity and invalid levels", () => {
    const { rerender } = render(
      <TrackMeter trackId="t3" levelDb={-Infinity} />,
    );
    expect(fill("t3").style.height).toBe("0%");

    rerender(<TrackMeter trackId="t3" levelDb={Number.NaN} />);
    expect(fill("t3").style.height).toBe("0%");

    rerender(<TrackMeter trackId="t3" levelDb={4} />);
    expect(fill("t3").style.height).toBe("100%");
  });
});
