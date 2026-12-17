import { describe, expect, it } from "vitest";
import {
  GRID_MINOR_SUBDIVISIONS,
  MIN_GRID_SPACING_PX,
  PEAK_LEVELS,
  bucketsForPixel,
  choosePeakLevel,
  formatRulerLabel,
  rulerStepSeconds,
  rulerTickFrames,
  sampleDotStyle,
  sourceFrameForTimelineFrame,
  timelineGridTicks,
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

describe("shared ruler and adaptive grid ticks", () => {
  const sr = 48000;

  it("uses a 12px minimum grid spacing and 10 minor subdivisions", () => {
    expect(MIN_GRID_SPACING_PX).toBe(12);
    expect(GRID_MINOR_SUBDIVISIONS).toBe(10);
  });

  it("keeps major gridlines on the exact rounded pixels/frames of ruler ticks", () => {
    const flatView: FrameTimelineView = {
      framesPerPixel: 600,
      viewStartFrame: 0n,
    }; // 80 px/s
    const step = rulerStepSeconds(80);
    expect(step).toBe(1);
    const ruler = rulerTickFrames(flatView, sr, step, -120, 2400);
    expect(ruler.slice(0, 5).map((tick) => tick.seconds)).toEqual([
      0, 1, 2, 3, 4,
    ]);
    expect(ruler.slice(0, 5).map((tick) => tick.x)).toEqual([
      0, 80, 160, 240, 320,
    ]);
    for (const tick of ruler) {
      expect(tick.x).toBe(Math.round(frameToPixelInView(tick.frame, flatView)));
    }
    const grid = timelineGridTicks(flatView, sr, 810);
    const visibleRuler = ruler.filter((tick) => tick.x >= 0 && tick.x < 810);
    const majors = grid.filter((tick) => tick.kind === "major");
    expect(majors.map((tick) => tick.frame)).toEqual(
      visibleRuler.map((tick) => tick.frame),
    );
    expect(majors.map((tick) => tick.x)).toEqual(
      visibleRuler.map((tick) => tick.x),
    );
    expect(grid.every((tick) => tick.x >= 0 && tick.x < 810)).toBe(true);
  });

  it("drops minor gridlines when spacing falls below 12px and keeps them when readable", () => {
    const denseView: FrameTimelineView = {
      framesPerPixel: 600,
      viewStartFrame: 0n,
    }; // 80 px/s: minor 0.1s = 8px < 12
    expect(
      timelineGridTicks(denseView, sr, 810).some(
        (tick) => tick.kind === "minor",
      ),
    ).toBe(false);

    const readableView: FrameTimelineView = {
      framesPerPixel: 48000 / 125,
      viewStartFrame: 0n,
    }; // 125 px/s: minor 0.1s = 12.5px >= 12
    const grid = timelineGridTicks(readableView, sr, 810);
    const minors = grid.filter((tick) => tick.kind === "minor");
    const majors = grid.filter((tick) => tick.kind === "major");
    expect(minors.length).toBeGreaterThan(0);
    expect(majors.map((tick) => tick.x)).toEqual([
      0, 125, 250, 375, 500, 625, 750,
    ]);
    expect(minors.some((tick) => tick.x === 13)).toBe(true);
    const sorted = [...grid].sort((a, b) => a.x - b.x);
    for (let i = 1; i < sorted.length; i++) {
      expect(
        (sorted[i]?.x ?? 0) - (sorted[i - 1]?.x ?? 0),
      ).toBeGreaterThanOrEqual(MIN_GRID_SPACING_PX);
    }
  });

  it("keeps minors at the 12px boundary at deep zoom and updates with scroll without leaking", () => {
    const zoomed: FrameTimelineView = {
      framesPerPixel: 48000 / 240,
      viewStartFrame: 0n,
    }; // 240 px/s: major 0.5s = 120px, minor 0.05s = 12px
    const step = rulerStepSeconds(240);
    expect(step).toBe(0.5);
    const ruler = rulerTickFrames(zoomed, sr, step, -120, 2400);
    const grid = timelineGridTicks(zoomed, sr, 500);
    const visible = ruler.filter((tick) => tick.x >= 0 && tick.x < 500);
    expect(
      grid.filter((tick) => tick.kind === "major").map((tick) => tick.x),
    ).toEqual(visible.map((tick) => tick.x));
    expect(grid.some((tick) => tick.kind === "minor")).toBe(true);
    expect(grid.every((tick) => tick.x >= 0 && tick.x < 500)).toBe(true);

    const scrolled: FrameTimelineView = {
      framesPerPixel: 600,
      viewStartFrame: 2n * 60n * 48000n + 24000n, // 2.5s
    };
    const scrollStep = rulerStepSeconds(80);
    const scrollRuler = rulerTickFrames(scrolled, sr, scrollStep, -120, 2400);
    const scrollGrid = timelineGridTicks(scrolled, sr, 500);
    const visibleScroll = scrollRuler.filter(
      (tick) => tick.x >= 0 && tick.x < 500,
    );
    expect(
      scrollGrid.filter((tick) => tick.kind === "major").map((tick) => tick.x),
    ).toEqual(visibleScroll.map((tick) => tick.x));
    expect(
      scrollGrid.filter((tick) => tick.kind === "major").map((tick) => tick.x),
    ).toEqual([40, 120, 200, 280, 360, 440]);
    expect(scrollGrid.every((tick) => tick.x >= 0 && tick.x < 500)).toBe(true);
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
