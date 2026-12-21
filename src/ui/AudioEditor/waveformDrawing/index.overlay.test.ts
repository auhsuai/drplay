import { describe, expect, it } from "vitest";
import {
  GRIDLINE_STYLE,
} from "../../../audioEditor/theme";
import {
  drawClipLayer,
  drawPlayheadHandleLayer,
  drawPlayheadLayer,
  drawWaveformLayer,
  selectionPixelSpan,
} from "./index";
import {
  colorsView,
  colorEdl,
  styleFor,
  ALL_CLIP_BACKGROUNDS,
  ALL_WAVEFORM_INKS,
  SELECTION_ALPHA,
  RULER_BAND_ALPHA,
  drawWaveformWithSelection,
  isSelectionFill,
  gridOps,
  createRecordingContext,
} from "./testUtils";

describe("adaptive waveform gridlines", () => {
  it("draws faint major and minor gridlines above clip fills and behind waveform ink", () => {
    const { ctx, ops } = createRecordingContext();
    const view = { framesPerPixel: 48000 / 125, viewStartFrame: 0n };
    drawWaveformLayer({
      ctx,
      width: 810,
      height: 288,
      edl: colorEdl(),
      view,
      trackHeight: 96,
      lanesTop: 0,
      sources: {},
      caches: { peaks: new Map(), pcm: new Map() },
    });
    const majors = gridOps(ops, GRIDLINE_STYLE.majorAlpha);
    const minors = gridOps(ops, GRIDLINE_STYLE.minorAlpha);
    expect(majors.length).toBeGreaterThan(0);
    expect(minors.length).toBeGreaterThan(0);
    expect(majors.every((op) => op.w === 1 && op.h === 288 && op.y === 0)).toBe(
      true,
    );
    expect(minors.every((op) => op.w === 1 && op.h === 288 && op.y === 0)).toBe(
      true,
    );
    expect(majors.map((op) => op.x)).toContain(125);
    expect(minors.some((op) => op.x === 13)).toBe(true);
    expect(GRIDLINE_STYLE.majorAlpha).toBeLessThan(1);
    expect(GRIDLINE_STYLE.minorAlpha).toBeLessThan(GRIDLINE_STYLE.majorAlpha);

    const gridIndices = ops
      .map((op, index) => ({ op, index }))
      .filter(
        ({ op }) =>
          op.op === "fillRect" &&
          op.style === GRIDLINE_STYLE.color &&
          (Math.abs(op.alpha - GRIDLINE_STYLE.majorAlpha) < 1e-9 ||
            Math.abs(op.alpha - GRIDLINE_STYLE.minorAlpha) < 1e-9),
      )
      .map(({ index }) => index);
    const lastClipFill = ops.reduce(
      (last, op, index) =>
        op.op === "fill" && ALL_CLIP_BACKGROUNDS.has(op.style) ? index : last,
      -1,
    );
    expect(lastClipFill).toBeGreaterThan(-1);
    expect(Math.min(...gridIndices)).toBeGreaterThan(lastClipFill);
    const waveformBars = ops
      .map((op, index) => ({ op, index }))
      .filter(
        ({ op }) => op.op === "fillRect" && ALL_WAVEFORM_INKS.has(op.style),
      );
    expect(waveformBars.length).toBeGreaterThan(0);
    const lastGridIndex = Math.max(...gridIndices);
    for (const { index } of waveformBars) {
      expect(index).toBeGreaterThan(lastGridIndex);
    }
  });

  it("omits minor gridlines at default zoom where spacing is under 12px", () => {
    const { ctx, ops } = createRecordingContext();
    drawWaveformLayer({
      ctx,
      width: 810,
      height: 288,
      edl: colorEdl(),
      view: { framesPerPixel: 600, viewStartFrame: 0n }, // 80 px/s
      trackHeight: 96,
      lanesTop: 0,
      sources: {},
      caches: { peaks: new Map(), pcm: new Map() },
      selection: { startFrame: 36000n, endFrame: 108000n, trackIds: ["t1"] },
    });
    const majors = gridOps(ops, GRIDLINE_STYLE.majorAlpha);
    expect(majors.map((op) => op.x)).toEqual([
      0, 80, 160, 240, 320, 400, 480, 560, 640, 720, 800,
    ]);
    expect(gridOps(ops, GRIDLINE_STYLE.minorAlpha)).toHaveLength(0);
  });

  it("moves gridlines with horizontal scroll and clips to the viewport", () => {
    const { ctx, ops } = createRecordingContext();
    drawWaveformLayer({
      ctx,
      width: 500,
      height: 288,
      edl: colorEdl(),
      view: { framesPerPixel: 600, viewStartFrame: 120000n }, // 2.5s at 80 px/s
      trackHeight: 96,
      lanesTop: 0,
      sources: {},
      caches: { peaks: new Map(), pcm: new Map() },
    });
    const majors = gridOps(ops, GRIDLINE_STYLE.majorAlpha);
    expect(majors.map((op) => op.x)).toEqual([40, 120, 200, 280, 360, 440]);
    expect(majors.every((op) => op.x >= 0 && op.x < 500)).toBe(true);
  });

  it("does not draw gridlines in the playhead/snap overlay layer", () => {
    const { ctx, ops } = createRecordingContext();
    drawPlayheadLayer(
      ctx,
      900,
      300,
      { framesPerPixel: 600, viewStartFrame: 0n },
      86400n,
      120000n,
    );
    expect(
      ops.some(
        (op) =>
          Math.abs(op.alpha - GRIDLINE_STYLE.majorAlpha) < 1e-9 ||
          Math.abs(op.alpha - GRIDLINE_STYLE.minorAlpha) < 1e-9,
      ),
    ).toBe(false);
    expect(
      ops.filter((op) => op.op === "fillRect").map((op) => op.style),
    ).toEqual(["#fff200", "#ffffff"]);
  });
});

describe("time selection overlay and ruler band (white)", () => {
  const phView = { framesPerPixel: 600, viewStartFrame: 0n };

  it("paints the white selection overlay above clip bodies and below waveform ink", () => {
    const ops = drawWaveformWithSelection({
      startFrame: 50000n,
      endFrame: 150000n,
      trackIds: ["t1"],
    });
    const overlayIndex = ops.findIndex((op) =>
      isSelectionFill(op, SELECTION_ALPHA),
    );
    expect(overlayIndex).toBeGreaterThan(-1);
    expect(ops[overlayIndex]).toMatchObject({
      style: "#ffffff",
      alpha: SELECTION_ALPHA,
      x: 50,
      y: 0,
      w: 100,
      h: 96,
    });
    const lastClipFill = ops.reduce(
      (last, op, index) =>
        op.op === "fill" && ALL_CLIP_BACKGROUNDS.has(op.style) ? index : last,
      -1,
    );
    expect(lastClipFill).toBeGreaterThan(-1);
    expect(lastClipFill).toBeLessThan(overlayIndex);
    const waveformBars = ops
      .map((op, index) => ({ op, index }))
      .filter(
        ({ op }) => op.op === "fillRect" && ALL_WAVEFORM_INKS.has(op.style),
      );
    expect(waveformBars.length).toBeGreaterThan(0);
    for (const { index } of waveformBars) {
      expect(index).toBeGreaterThan(overlayIndex);
    }
    expect(
      ops.some(
        (op) =>
          op.op === "fillRect" &&
          op.style === styleFor(0, "selected").waveform &&
          op.alpha === 1,
      ),
    ).toBe(true);
  });

  it("renders no overlay when selection is null, empty, or invalid", () => {
    for (const selection of [
      null,
      { startFrame: 120000n, endFrame: 120000n, trackIds: ["t1"] },
    ]) {
      const ops = drawWaveformWithSelection(selection);
      expect(ops.some((op) => isSelectionFill(op, SELECTION_ALPHA))).toBe(
        false,
      );
    }
  });

  it("merges contiguous selected tracks into one continuous overlay including muted tracks", () => {
    const allTracks = drawWaveformWithSelection({
      startFrame: 50000n,
      endFrame: 150000n,
      trackIds: ["t1", "t2", "t3"],
    });
    const allOverlays = allTracks.filter((op) =>
      isSelectionFill(op, SELECTION_ALPHA),
    );
    expect(allOverlays).toHaveLength(1);
    expect(allOverlays[0]).toMatchObject({
      style: "#ffffff",
      x: 50,
      y: 0,
      w: 100,
      h: 288,
      alpha: SELECTION_ALPHA,
    });
    const mutedBars = allTracks
      .map((op, index) => ({ op, index }))
      .filter(
        ({ op }) =>
          op.op === "fillRect" &&
          op.style === "#000000" &&
          op.y >= 192 &&
          op.y < 288 &&
          op.w < 20,
      );
    expect(mutedBars.length).toBeGreaterThan(0);
    const overlayIndex = allTracks.findIndex((op) =>
      isSelectionFill(op, SELECTION_ALPHA),
    );
    for (const { op, index } of mutedBars) {
      expect(op.alpha).toBe(1);
      expect(index).toBeGreaterThan(overlayIndex);
    }

    const twoTracks = drawWaveformWithSelection({
      startFrame: 50000n,
      endFrame: 150000n,
      trackIds: ["t1", "t2"],
    });
    const twoOverlays = twoTracks.filter((op) =>
      isSelectionFill(op, SELECTION_ALPHA),
    );
    expect(twoOverlays).toHaveLength(1);
    expect(twoOverlays[0]).toMatchObject({ x: 50, y: 0, w: 100, h: 192 });
  });

  it("maps selection frames to crisp shared pixel spans at any zoom and clamps to canvas width", () => {
    expect(
      selectionPixelSpan(
        { startFrame: 36000n, endFrame: 108000n },
        { framesPerPixel: 600, viewStartFrame: 0n },
        900,
      ),
    ).toEqual({ left: 60, right: 180 });
    expect(
      selectionPixelSpan(
        { startFrame: 36000n, endFrame: 108000n },
        { framesPerPixel: 600, viewStartFrame: 0n },
        100,
      ),
    ).toEqual({ left: 60, right: 100 });
    expect(
      selectionPixelSpan(
        { startFrame: 12345n, endFrame: 23456n },
        { framesPerPixel: 100, viewStartFrame: 1000n },
        900,
      ),
    ).toEqual({ left: 113, right: 225 });
    expect(
      selectionPixelSpan(
        { startFrame: 100n, endFrame: 200n },
        { framesPerPixel: 0.25, viewStartFrame: 0n },
        900,
      ),
    ).toEqual({ left: 400, right: 800 });
    expect(
      selectionPixelSpan(
        { startFrame: 0n, endFrame: 5000n },
        { framesPerPixel: 100, viewStartFrame: 10000n },
        900,
      ),
    ).toBeNull();
    expect(
      selectionPixelSpan(
        { startFrame: 100000n, endFrame: 120000n },
        { framesPerPixel: 100, viewStartFrame: 10000n },
        900,
      ),
    ).toBeNull();
    expect(
      selectionPixelSpan(
        { startFrame: 200n, endFrame: 100n },
        { framesPerPixel: 100, viewStartFrame: 0n },
        900,
      ),
    ).toBeNull();
    expect(
      selectionPixelSpan(
        null,
        { framesPerPixel: 100, viewStartFrame: 0n },
        900,
      ),
    ).toBeNull();
  });

  it("draws crisp integer selection edges on the clip layer without covering the waveform", () => {
    const { ctx, ops } = createRecordingContext();
    drawClipLayer({
      ctx,
      width: 900,
      height: 288,
      edl: colorEdl(),
      view: colorsView,
      trackHeight: 96,
      lanesTop: 0,
      selection: { startFrame: 50000n, endFrame: 150000n, trackIds: ["t1"] },
    });
    expect(ops.some((op) => isSelectionFill(op, SELECTION_ALPHA))).toBe(false);
    const edges = ops.filter(
      (op) =>
        op.op === "fillRect" &&
        op.style === "#ffffff" &&
        op.alpha === 1 &&
        op.w === 1,
    );
    expect(edges.map((op) => op.x)).toEqual([50, 149]);
    expect(edges.every((op) => op.y === 0 && op.h === 96)).toBe(true);
    expect(
      ops.some((op) => op.op === "fillRect" && op.style === "#7eb1ff"),
    ).toBe(false);

    const cleared = createRecordingContext();
    drawClipLayer({
      ctx: cleared.ctx,
      width: 900,
      height: 288,
      edl: colorEdl(),
      view: colorsView,
      trackHeight: 96,
      lanesTop: 0,
      selection: null,
    });
    expect(
      cleared.ops.some(
        (op) =>
          op.op === "fillRect" &&
          op.style === "#ffffff" &&
          op.alpha === 1 &&
          op.w === 1,
      ),
    ).toBe(false);
  });

  it("draws the ruler band at the shared pixel span under the white playhead handle and updates with preview spans", () => {
    const { ctx, ops } = createRecordingContext();
    drawPlayheadHandleLayer(ctx, 900, 28, phView, 86400n, {
      startFrame: 36000n,
      endFrame: 108000n,
      trackIds: ["271_dub"],
    });
    const bandIndex = ops.findIndex((op) =>
      isSelectionFill(op, RULER_BAND_ALPHA),
    );
    expect(bandIndex).toBeGreaterThan(-1);
    expect(ops[bandIndex]).toMatchObject({
      style: "#ffffff",
      x: 60,
      y: 14,
      w: 120,
      h: 14,
      alpha: RULER_BAND_ALPHA,
    });
    const handleIndex = ops.findIndex(
      (op) => op.op === "fill" && op.style === "#ffffff",
    );
    expect(handleIndex).toBeGreaterThan(bandIndex);
    expect(ops[handleIndex]?.alpha).toBe(1);

    const resized = createRecordingContext();
    drawPlayheadHandleLayer(resized.ctx, 900, 28, phView, 86400n, {
      startFrame: 60000n,
      endFrame: 120000n,
      trackIds: ["271_dub"],
    });
    const resizedBand = resized.ops.find((op) =>
      isSelectionFill(op, RULER_BAND_ALPHA),
    );
    expect(resizedBand).toMatchObject({ x: 100, y: 14, w: 100, h: 14 });

    const none = createRecordingContext();
    drawPlayheadHandleLayer(none.ctx, 900, 28, phView, 86400n, null);
    expect(none.ops.some((op) => isSelectionFill(op, RULER_BAND_ALPHA))).toBe(
      false,
    );
    const invalid = createRecordingContext();
    drawPlayheadHandleLayer(invalid.ctx, 900, 28, phView, 86400n, {
      startFrame: 120000n,
      endFrame: 120000n,
    });
    expect(
      invalid.ops.some((op) => isSelectionFill(op, RULER_BAND_ALPHA)),
    ).toBe(false);
  });

  it("draws the white ruler band at the exact same pixel span as the waveform overlay", () => {
    const selection = {
      startFrame: 36000n,
      endFrame: 108000n,
      trackIds: ["t1", "t2", "t3"],
    };
    const overlayOps = drawWaveformWithSelection(selection, phView);
    const overlay = overlayOps.find((op) =>
      isSelectionFill(op, SELECTION_ALPHA),
    );
    expect(overlay).toMatchObject({
      style: "#ffffff",
      x: 60,
      w: 120,
      alpha: SELECTION_ALPHA,
    });
    const { ctx, ops: rulerOps } = createRecordingContext();
    drawPlayheadHandleLayer(ctx, 900, 28, phView, 86400n, selection);
    const band = rulerOps.find((op) => isSelectionFill(op, RULER_BAND_ALPHA));
    expect(band).toMatchObject({
      style: "#ffffff",
      x: overlay?.x,
      w: overlay?.w,
      y: 14,
      h: 14,
      alpha: RULER_BAND_ALPHA,
    });
  });
});
