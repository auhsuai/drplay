import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROJECT_SAMPLE_RATE,
  MAX_PIXELS_PER_SECOND,
  MIN_PIXELS_PER_SECOND,
  clampPixelsPerSecond,
  frameToPixel,
  framesToSeconds,
  pixelToFrame,
  secondsToFrames,
} from "./timeline";

const view = {
  sampleRate: DEFAULT_PROJECT_SAMPLE_RATE,
  pixelsPerSecond: 100,
  scrollX: 50,
};

describe("timeline frame math", () => {
  it("converts seconds to integer 64-bit frames and back", () => {
    const frame = secondsToFrames(1.5, DEFAULT_PROJECT_SAMPLE_RATE);
    expect(typeof frame).toBe("bigint");
    expect(frame).toBe(72000n);
    expect(framesToSeconds(frame, DEFAULT_PROJECT_SAMPLE_RATE)).toBe(1.5);
  });

  it("handles frames beyond 32-bit range without wrapping", () => {
    const frame = 2n ** 40n;
    expect(frameToPixel(frame, { ...view, pixelsPerSecond: 10 })).toBeCloseTo(
      (Number(frame) / 48000) * 10 - 50,
      3,
    );
    expect(pixelToFrame(frameToPixel(frame, view), view)).toBe(frame);
  });

  it("centralizes frame->pixel with zoom and scroll", () => {
    expect(frameToPixel(48000n, view)).toBe(50);
    expect(frameToPixel(0n, view)).toBe(-50);
  });

  it("pixel->frame rounds and clamps at zero", () => {
    expect(pixelToFrame(50, view)).toBe(48000n);
    expect(pixelToFrame(-1000, view)).toBe(0n);
  });

  it("clamps zoom to the allowed range", () => {
    expect(clampPixelsPerSecond(1)).toBe(MIN_PIXELS_PER_SECOND);
    expect(clampPixelsPerSecond(1e9)).toBe(MAX_PIXELS_PER_SECOND);
    expect(clampPixelsPerSecond(120)).toBe(120);
  });
});
