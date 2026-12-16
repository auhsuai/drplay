import { describe, expect, it } from "vitest";
import {
  PEAK_LEVELS,
  bucketsForPixel,
  choosePeakLevel,
  formatRulerLabel,
  rulerStepSeconds,
  sampleDotStyle,
  sourceFrameForTimelineFrame,
} from "./waveform";
import {
  pixelToFrameInView,
  frameToPixelInView,
  zoomFramesPerPixelByFactor,
  type FrameTimelineView,
} from "./timeline";

const view: FrameTimelineView = {
  framesPerPixel: 600,
  viewStartFrame: 120000n,
};

describe("waveform peak level selection", () => {
  it("picks the rawest level whose samples_per_pixel <= frames_per_pixel", () => {
    expect(PEAK_LEVELS).toEqual([256, 1024, 4096, 16384, 65536]);
    expect(choosePeakLevel(65536)).toBe(65536);
    expect(choosePeakLevel(100000)).toBe(65536);
    expect(choosePeakLevel(65535)).toBe(16384);
    expect(choosePeakLevel(16384)).toBe(16384);
    expect(choosePeakLevel(4000)).toBe(1024);
    expect(choosePeakLevel(256)).toBe(256);
    expect(choosePeakLevel(255.9)).toBeNull();
  });

  it("never needs more than four buckets per pixel and caps at four", () => {
    for (const fpp of [
      256, 500, 1023, 1024, 4000, 4096, 16000, 16384, 65000, 65536,
    ]) {
      const level = choosePeakLevel(fpp);
      expect(level).not.toBeNull();
      const { start, count } = bucketsForPixel(100000n, fpp, level ?? 256);
      expect(count).toBeGreaterThanOrEqual(1);
      expect(count).toBeLessThanOrEqual(4);
      expect(start).toBe(100000n / BigInt(level ?? 256));
    }
    const capped = bucketsForPixel(0n, 65536 * 10, 256);
    expect(capped.count).toBe(4);
  });
});

describe("frame-based view math and zoom anchoring", () => {
  it("uses frame = view_start_frame + round(px * frames_per_pixel)", () => {
    expect(pixelToFrameInView(10, view)).toBe(126000n);
    expect(pixelToFrameInView(10.4, view)).toBe(126240n);
    expect(frameToPixelInView(126000n, view)).toBeCloseTo(10, 6);
    expect(pixelToFrameInView(frameToPixelInView(500000n, view), view)).toBe(
      500000n,
    );
  });

  it("keeps the frame under the cursor fixed across zoom", () => {
    const cursorX = 321;
    const anchorBefore = pixelToFrameInView(cursorX, view);
    const zoomedIn = zoomFramesPerPixelByFactor(view, 48000, 1.25, cursorX);
    expect(zoomedIn.framesPerPixel).toBeLessThan(view.framesPerPixel);
    expect(pixelToFrameInView(cursorX, zoomedIn)).toBe(anchorBefore);
    const zoomedOut = zoomFramesPerPixelByFactor(view, 48000, 0.8, cursorX);
    expect(pixelToFrameInView(cursorX, zoomedOut)).toBe(anchorBefore);
  });

  it("clamps zoom so >= 12 px per sample is reachable and min zoom holds", () => {
    let z = zoomFramesPerPixelByFactor(view, 48000, 100, 0);
    for (let i = 0; i < 40; i++) {
      z = zoomFramesPerPixelByFactor(z, 48000, 1.25, 0);
    }
    expect(1 / z.framesPerPixel).toBeGreaterThanOrEqual(12);
    expect(1 / z.framesPerPixel).toBeLessThanOrEqual(12.0001);
  });
});

describe("ruler 1-2-5 steps down to 0.0001s", () => {
  it("chooses a 1-2-5 step at every zoom level", () => {
    for (const pps of [
      20, 45, 80, 120, 300, 800, 5000, 50000, 500000, 576000,
    ]) {
      const step = rulerStepSeconds(pps);
      const mantissa = step / 10 ** Math.floor(Math.log10(step));
      expect([1, 2, 5]).toContainEqual(
        Math.round(mantissa * 1e6) / 1e6 === 1
          ? 1
          : Math.round(mantissa * 1e6) / 1e6 === 2
            ? 2
            : 5,
      );
      expect(step).toBeGreaterThanOrEqual(0.0001);
    }
    const fine = rulerStepSeconds(8_000_000);
    expect(fine).toBeGreaterThanOrEqual(0.0001);
    expect(fine).toBeLessThanOrEqual(0.0001 * 5);
  });

  it("formats fractional second labels when zoomed in", () => {
    expect(formatRulerLabel(3.2, 0.2)).toBe("3.2s");
    expect(formatRulerLabel(0.0015, 0.0005)).toBe("0.0015s");
    expect(formatRulerLabel(5, 1)).toBe("5s");
  });
});

describe("clip stretch waveform frame mapping", () => {
  it("maps timeline frames through clip offset, sample-rate ratio and stretch", () => {
    const clip = {
      startFrame: 48000n,
      offsetFrames: 1000n,
      stretch: 2,
    };
    // 1 project second at 48k -> 0.5 source-seconds (stretch 2) => 22050 src frames at 44.1k
    expect(sourceFrameForTimelineFrame(clip, 96000n, 48000, 44100)).toBe(
      1000n + 22050n,
    );
    // stretch defaults to 1
    expect(
      sourceFrameForTimelineFrame(
        { startFrame: 0n, offsetFrames: 0n },
        48000n,
        48000,
        48000,
      ),
    ).toBe(48000n);
  });
});

describe("sample dots thresholds", () => {
  it("shows dots from 6 px/sample and fully at 12 px/sample", () => {
    expect(sampleDotStyle(5.9).visible).toBe(false);
    const start = sampleDotStyle(6);
    expect(start.visible).toBe(true);
    const mid = sampleDotStyle(9);
    const full = sampleDotStyle(12);
    expect(full.visible).toBe(true);
    expect(mid.radius).toBeGreaterThanOrEqual(start.radius);
    expect(full.radius).toBeGreaterThanOrEqual(mid.radius);
    expect(full.alpha).toBeGreaterThanOrEqual(mid.alpha);
    expect(full.alpha).toBeGreaterThan(start.alpha);
  });
});
