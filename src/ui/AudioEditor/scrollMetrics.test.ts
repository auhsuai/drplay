import { describe, expect, it } from "vitest";
import type { FrameTimelineView } from "../../audioEditor/timeline";
import {
  clampViewStartFrame,
  computeEditorScrollMetrics,
  maxViewStartFrame,
  scrollViewByPixels,
  scrollViewToRatio,
  scrollViewToScrollX,
} from "./scrollMetrics";

function view(viewStartFrame: bigint, framesPerPixel = 600): FrameTimelineView {
  return { framesPerPixel, viewStartFrame };
}

describe("computeEditorScrollMetrics", () => {
  it("derives thumb size from viewport/content and thumb position from scroll offset", () => {
    const metrics = computeEditorScrollMetrics(
      view(60000n),
      576000n, // 12s at 48kHz -> 960px at 600 fpp
      400,
    );
    expect(metrics.contentWidth).toBeCloseTo(960);
    expect(metrics.maxScroll).toBeCloseTo(560);
    expect(metrics.scrollX).toBeCloseTo(100);
    expect(metrics.thumbWidthPct).toBeCloseTo((400 / 960) * 100);
    expect(metrics.thumbLeftPct).toBeCloseTo(
      (100 / 560) * (100 - (400 / 960) * 100),
    );
    expect(metrics.maxStartFrame).toBe(336000n);
  });

  it("clamps scroll offset at both bounds", () => {
    const atStart = computeEditorScrollMetrics(view(-120000n), 576000n, 400);
    expect(atStart.scrollX).toBe(0);
    expect(atStart.thumbLeftPct).toBe(0);

    const pastEnd = computeEditorScrollMetrics(view(900000n), 576000n, 400);
    expect(pastEnd.scrollX).toBeCloseTo(560);
    expect(pastEnd.thumbLeftPct).toBeCloseTo(
      pastEnd.thumbWidthPct === 100 ? 0 : 100 - pastEnd.thumbWidthPct,
    );
  });

  it("shows a full-width thumb and no scroll range when content fits the viewport", () => {
    const metrics = computeEditorScrollMetrics(view(0n), 240000n, 400);
    // 240000 / 600 = 400px content exactly equals viewport
    expect(metrics.contentWidth).toBeCloseTo(400);
    expect(metrics.maxScroll).toBe(0);
    expect(metrics.scrollX).toBe(0);
    expect(metrics.thumbWidthPct).toBe(100);
    expect(metrics.thumbLeftPct).toBe(0);
    expect(metrics.maxStartFrame).toBe(0n);
  });

  it("reflects zoom changes in thumb size and clamped position", () => {
    // Zoom in: fpp 600 -> 480 makes content 1200px wide at 400px viewport.
    const zoomed = computeEditorScrollMetrics(view(0n, 480), 576000n, 400);
    expect(zoomed.contentWidth).toBeCloseTo(1200);
    expect(zoomed.maxScroll).toBeCloseTo(800);
    expect(zoomed.thumbWidthPct).toBeCloseTo((400 / 1200) * 100);

    // Zoom out: fpp 600 -> 1200 makes content 480px -> thumb fills the track.
    const zoomedOut = computeEditorScrollMetrics(view(0n, 1200), 576000n, 400);
    expect(zoomedOut.maxScroll).toBeCloseTo(80);
    expect(zoomedOut.thumbWidthPct).toBeCloseTo((400 / 480) * 100);

    // Content smaller than viewport at max zoom-out.
    const tiny = computeEditorScrollMetrics(view(0n, 4800), 576000n, 400);
    expect(tiny.maxScroll).toBe(0);
    expect(tiny.thumbWidthPct).toBe(100);
  });

  it("reflects viewport resize in thumb size/position", () => {
    const narrow = computeEditorScrollMetrics(view(120000n), 576000n, 300);
    const wide = computeEditorScrollMetrics(view(120000n), 576000n, 600);
    expect(wide.thumbWidthPct).toBeGreaterThan(narrow.thumbWidthPct);
    expect(narrow.maxScroll).toBeGreaterThan(wide.maxScroll);
  });
});

describe("scroll view helpers", () => {
  it("clamps view start frames to [0, maxViewStartFrame]", () => {
    expect(maxViewStartFrame(576000n, 400, 600)).toBe(336000n);
    expect(clampViewStartFrame(-100n, 576000n, 400, 600)).toBe(0n);
    expect(clampViewStartFrame(1000000n, 576000n, 400, 600)).toBe(336000n);
    expect(clampViewStartFrame(120000n, 576000n, 400, 600)).toBe(120000n);
  });

  it("scrolls by pixels and clamps negative/overshoot deltas", () => {
    const start = view(0n);
    expect(scrollViewByPixels(start, 576000n, 400, -50).viewStartFrame).toBe(
      0n,
    );
    expect(scrollViewByPixels(start, 576000n, 400, 100).viewStartFrame).toBe(
      60000n,
    );
    expect(scrollViewByPixels(start, 576000n, 400, 5000).viewStartFrame).toBe(
      336000n,
    );
    expect(
      scrollViewByPixels(view(336000n), 576000n, 400, 100).viewStartFrame,
    ).toBe(336000n);
  });

  it("maps scrollX pixels and ratio to clamped view starts", () => {
    const start = view(0n);
    expect(scrollViewToScrollX(start, 576000n, 400, 120).viewStartFrame).toBe(
      72000n,
    );
    expect(scrollViewToScrollX(start, 576000n, 400, -20).viewStartFrame).toBe(
      0n,
    );
    expect(scrollViewToScrollX(start, 576000n, 400, 9999).viewStartFrame).toBe(
      336000n,
    );

    expect(scrollViewToRatio(start, 576000n, 400, 0.5).viewStartFrame).toBe(
      168000n,
    );
    expect(scrollViewToRatio(start, 576000n, 400, -1).viewStartFrame).toBe(0n);
    expect(scrollViewToRatio(start, 576000n, 400, 2).viewStartFrame).toBe(
      336000n,
    );
  });
});
