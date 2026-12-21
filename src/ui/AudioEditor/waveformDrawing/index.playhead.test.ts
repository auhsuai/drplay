import { describe, expect, it } from "vitest";
import { frameToPixelInView } from "../../../audioEditor/timeline";
import {
  PLAYHEAD_HANDLE_HEIGHT,
  PLAYHEAD_HANDLE_WIDTH,
  drawPlayheadHandleLayer,
  drawPlayheadLayer,
  hitTestPlayheadHandle,
  playheadHandleGeometry,
} from "./index";
import {
  createRecordingContext,
} from "./testUtils";

describe("playhead handle geometry and drawing", () => {
  const rulerHeight = 28;
  const phView = { framesPerPixel: 600, viewStartFrame: 0n };

  it("places the shield tip on the rounded frame pixel and is larger than the old 8x6 triangle", () => {
    const frame = 86400n; // 144px at 600 frames/px
    const geometry = playheadHandleGeometry(frame, phView, rulerHeight);
    expect(geometry.lineX).toBe(144);
    expect(geometry.centerX).toBe(144.5);
    expect(geometry.left).toBeCloseTo(144.5 - PLAYHEAD_HANDLE_WIDTH / 2);
    expect(geometry.right).toBeCloseTo(144.5 + PLAYHEAD_HANDLE_WIDTH / 2);
    expect(geometry.top).toBeGreaterThanOrEqual(0);
    expect(geometry.bottom).toBeCloseTo(rulerHeight - 0.5);
    expect(PLAYHEAD_HANDLE_WIDTH).toBeGreaterThanOrEqual(14);
    expect(PLAYHEAD_HANDLE_HEIGHT).toBeGreaterThanOrEqual(16);
    expect(PLAYHEAD_HANDLE_WIDTH).toBeGreaterThan(8);
    expect(PLAYHEAD_HANDLE_HEIGHT).toBeGreaterThan(6);

    const fractional = 123456n; // 205.76px -> rounds to 206 like the line
    const rounded = playheadHandleGeometry(fractional, phView, rulerHeight);
    expect(rounded.lineX).toBe(206);
    expect(rounded.lineX).toBe(
      Math.round(frameToPixelInView(fractional, phView)),
    );
  });

  it("hit-tests the handle area plus padding, not the rest of the ruler", () => {
    const frame = 86400n;
    const geometry = playheadHandleGeometry(frame, phView, rulerHeight);
    expect(
      hitTestPlayheadHandle(
        geometry.centerX,
        geometry.top + 4,
        frame,
        phView,
        rulerHeight,
      ),
    ).toBe(true);
    expect(
      hitTestPlayheadHandle(
        geometry.left - 3,
        geometry.top + 4,
        frame,
        phView,
        rulerHeight,
      ),
    ).toBe(true);
    expect(
      hitTestPlayheadHandle(
        geometry.left - 12,
        geometry.top + 4,
        frame,
        phView,
        rulerHeight,
      ),
    ).toBe(false);
    expect(
      hitTestPlayheadHandle(
        geometry.right + 12,
        geometry.top + 4,
        frame,
        phView,
        rulerHeight,
      ),
    ).toBe(false);
    expect(
      hitTestPlayheadHandle(
        geometry.centerX,
        geometry.top - 12,
        frame,
        phView,
        rulerHeight,
      ),
    ).toBe(false);
    expect(hitTestPlayheadHandle(300, 20, frame, phView, rulerHeight)).toBe(
      false,
    );
  });

  it("draws a white rounded shield with the tip centered on the playhead line", () => {
    const { ctx, ops } = createRecordingContext();
    const frame = 86400n;
    drawPlayheadHandleLayer(ctx, 900, rulerHeight, phView, frame);
    const geometry = playheadHandleGeometry(frame, phView, rulerHeight);
    const fill = ops.find((op) => op.op === "fill");
    expect(fill).toBeDefined();
    expect(fill?.style).toBe("#ffffff");
    expect(fill?.alpha).toBe(1);
    expect(fill?.x).toBeCloseTo(geometry.left);
    expect(fill?.y).toBeCloseTo(geometry.top);
    expect(fill?.w).toBeCloseTo(geometry.right - geometry.left);
    expect(fill?.h).toBeCloseTo(geometry.bottom - geometry.top);

    const path = fill?.path ?? [];
    // Rounded top corners are quadratic curves near the top edge.
    const curves = path.filter((point) => point.cmd === "Q");
    expect(curves).toHaveLength(2);
    expect(curves[0]?.y).toBeCloseTo(geometry.top + 3);
    expect(curves[1]?.y).toBeCloseTo(geometry.top);
    // Bottom tapers to a single sharp point at centerX.
    const maxY = Math.max(...path.map((point) => point.y));
    expect(maxY).toBeCloseTo(geometry.bottom);
    const tipPoints = path.filter(
      (point) =>
        Math.abs(point.y - geometry.bottom) < 1e-6 && point.cmd === "L",
    );
    expect(tipPoints).toHaveLength(1);
    expect(tipPoints[0]?.x).toBeCloseTo(geometry.centerX);
    // Straight body sides end at a shoulder above the tip (shield taper).
    const shoulder = path.find(
      (point) =>
        point.cmd === "L" &&
        Math.abs(point.x - geometry.right) < 1e-6 &&
        point.y > geometry.top + 3 &&
        point.y < geometry.bottom,
    );
    expect(shoulder).toBeDefined();
    expect(shoulder?.y).toBeLessThan(geometry.bottom);
  });

  it("draws a thin white line from the track canvas top aligned with the handle center, keeping the yellow snap guide", () => {
    const { ctx, ops } = createRecordingContext();
    const frame = 86400n;
    drawPlayheadLayer(ctx, 900, 300, phView, frame, 120000n);
    const rects = ops.filter((op) => op.op === "fillRect");
    const snap = rects.find((op) => op.style === "#fff200");
    expect(snap).toBeDefined();
    expect(snap).toMatchObject({ y: 0, w: 1, h: 300 });
    const line = rects.find((op) => op.style === "#ffffff");
    expect(line).toBeDefined();
    const geometry = playheadHandleGeometry(frame, phView, rulerHeight);
    expect(line).toMatchObject({
      x: geometry.lineX,
      y: 0,
      w: 1,
      h: 300,
      alpha: 1,
    });
    expect((line?.x ?? 0) + (line?.w ?? 0) / 2).toBeCloseTo(geometry.centerX);
  });
});
