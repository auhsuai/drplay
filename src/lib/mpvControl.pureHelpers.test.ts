import { describe, expect, it } from "vitest";
import {
  aspectCycleValue,
  cropRectFor,
  deinterlaceCycle,
  nextTrackId,
  speedStep,
} from "./mpvControl";
import { audioTrack } from "./mpvControl.testUtils";

describe("mpvControl — pure helpers", () => {
  it("nextTrackId wraps around, no-ops for <=1 track, and handles missing/current null", () => {
    const tracks = [
      audioTrack({ id: 1 }),
      audioTrack({ id: 2 }),
      audioTrack({ id: 3 }),
    ];
    expect(nextTrackId(tracks, 3, 1)).toBe(1);
    expect(nextTrackId(tracks, 3, -1)).toBe(2);
    expect(nextTrackId(tracks, 1, -1)).toBe(3);
    expect(nextTrackId(tracks, null, 1)).toBe(1);
    expect(nextTrackId(tracks, null, -1)).toBe(3);
    expect(nextTrackId(tracks, 99, 1)).toBe(1);
    expect(nextTrackId(tracks, 99, -1)).toBe(3);
    expect(nextTrackId([audioTrack({ id: 1 })], 1, 1)).toBeNull();
    expect(nextTrackId([], null, 1)).toBeNull();
  });

  it("aspectCycleValue cycles the fixed preset ring and tolerates mpv rounding", () => {
    expect(aspectCycleValue(-2)).toBeCloseTo(16 / 9);
    expect(aspectCycleValue(16 / 9)).toBeCloseTo(4 / 3);
    expect(aspectCycleValue(1.7777778)).toBeCloseTo(4 / 3);
    expect(aspectCycleValue(4 / 3)).toBeCloseTo(21 / 9);
    expect(aspectCycleValue(21 / 9)).toBe(1);
    expect(aspectCycleValue(1)).toBe(-2);
    expect(aspectCycleValue(1.85)).toBe(-2);
  });

  it("deinterlaceCycle walks no -> auto -> yes -> no", () => {
    expect(deinterlaceCycle("no")).toBe("auto");
    expect(deinterlaceCycle("auto")).toBe("yes");
    expect(deinterlaceCycle("yes")).toBe("no");
    expect(deinterlaceCycle("garbage")).toBe("no");
  });

  it("cropRectFor centers the crop and returns the full rect when ratio matches", () => {
    expect(cropRectFor(1920, 1080, 16 / 9)).toBe("1920x1080+0+0");
    expect(cropRectFor(1920, 1080, 4 / 3)).toBe("1440x1080+240+0");
    expect(cropRectFor(1000, 2000, 1)).toBe("1000x1000+0+500");
  });

  it("speedStep walks the preset ladder and clamps at both ends", () => {
    expect(speedStep(1, 1)).toBe(1.25);
    expect(speedStep(1, -1)).toBe(0.75);
    expect(speedStep(0.75, -1)).toBe(0.5);
    expect(speedStep(0.5, -1)).toBe(0.5);
    expect(speedStep(2, 1)).toBe(2);
    expect(speedStep(0.9, 1)).toBe(1.25);
  });
});
