import { describe, expect, it } from "vitest";
import type { Edl } from "../../../audioEditor/edl";
import { AUDIO_EDITOR_COLORS, getTrackLevelStyle } from "../../../audioEditor/theme";
import { TRACK_COLOR_PALETTE } from "../../../audioEditor/trackColors";
import {
  drawClipLayer,
  STRETCH_BADGE_FONT,
  stretchBadgeBoundsForClip,
} from "./index";
import { type DrawOp, createRecordingContext, makeClip, singleTrackEdl } from "./testUtils";

describe("stretch badge bounds (characterization)", () => {
  const view = { framesPerPixel: 100, viewStartFrame: 0n };
  const measure = (text: string): number => text.length * 6;

  it("returns null for unstretched clips and encodes percent plus quality warning", () => {
    expect(
      stretchBadgeBoundsForClip(makeClip(), view, 0, 96, 0, measure),
    ).toBeNull();
    expect(
      stretchBadgeBoundsForClip(
        makeClip({ stretch: 1 }),
        view,
        0,
        96,
        0,
        measure,
      ),
    ).toBeNull();

    expect(
      stretchBadgeBoundsForClip(
        makeClip({ stretch: 2 }),
        view,
        0,
        96,
        0,
        measure,
      ),
    ).toEqual({ left: 70, top: 9, width: 26, height: 12, text: "50%" });
    expect(
      stretchBadgeBoundsForClip(
        makeClip({ stretch: 0.5 }),
        view,
        0,
        96,
        0,
        measure,
      ),
    ).toEqual({ left: 64, top: 9, width: 32, height: 12, text: "200%" });
    expect(
      stretchBadgeBoundsForClip(
        makeClip({ stretch: 4 }),
        view,
        0,
        96,
        0,
        measure,
      ),
    ).toEqual({ left: 58, top: 9, width: 38, height: 12, text: "25% !" });
    expect(
      stretchBadgeBoundsForClip(
        makeClip({ stretch: 0.25 }),
        view,
        0,
        96,
        0,
        measure,
      ),
    ).toEqual({ left: 52, top: 9, width: 44, height: 12, text: "400% !" });
  });

  it("places the badge inside the clip lane for lower tracks and non-zero lanesTop", () => {
    expect(
      stretchBadgeBoundsForClip(
        makeClip({ stretch: 2 }),
        view,
        1,
        96,
        10,
        measure,
      ),
    ).toEqual({ left: 70, top: 115, width: 26, height: 12, text: "50%" });
  });
});

describe("clip layer badges and selected handles (characterization)", () => {
  const view = { framesPerPixel: 100, viewStartFrame: 0n };

  function drawClips(edl: Edl): DrawOp[] {
    const { ctx, ops } = createRecordingContext();
    drawClipLayer({
      ctx,
      width: 300,
      height: 96,
      edl,
      view,
      trackHeight: 96,
      lanesTop: 0,
      selection: null,
    });
    return ops;
  }

  it("draws a normal stretch badge with text, panel fill and focus border", () => {
    const edl = singleTrackEdl({ stretch: 2 });
    const ops = drawClips(edl);
    const badgeText = ops.find(
      (op) => op.op === "fillText" && op.text === "50%",
    );
    expect(badgeText).toMatchObject({
      style: AUDIO_EDITOR_COLORS.textPrimary,
      alpha: 1,
      font: STRETCH_BADGE_FONT,
      x: 74,
      y: 15.5,
    });
    const panelFill = ops.find(
      (op) =>
        op.op === "fill" &&
        op.style === AUDIO_EDITOR_COLORS.panelBackground &&
        Math.abs(op.x - 70) < 1e-9,
    );
    expect(panelFill).toMatchObject({
      style: AUDIO_EDITOR_COLORS.panelBackground,
      alpha: 1,
    });
    expect(panelFill?.x).toBeCloseTo(70);
    expect(panelFill?.y).toBeCloseTo(9);
    expect(panelFill?.w).toBeCloseTo(26);
    expect(panelFill?.h).toBeCloseTo(12);
    const badgeStroke = ops.find(
      (op) =>
        op.op === "stroke" &&
        op.style === AUDIO_EDITOR_COLORS.focusBorder &&
        Math.abs(op.y - 9) < 1e-9,
    );
    expect(badgeStroke).toBeDefined();
    expect(badgeStroke?.w).toBeCloseTo(26);
    expect(badgeStroke?.h).toBeCloseTo(12);
  });

  it("uses the snap-guide stroke and warning suffix for out-of-range stretch", () => {
    const ops = drawClips(singleTrackEdl({ stretch: 4 }));
    const badgeText = ops.find(
      (op) => op.op === "fillText" && op.text === "25% !",
    );
    expect(badgeText).toMatchObject({
      font: STRETCH_BADGE_FONT,
      x: 62,
      y: 15.5,
    });
    const badgeStroke = ops.find(
      (op) => op.op === "stroke" && Math.abs(op.y - 9) < 1e-9 && op.h <= 12.001,
    );
    expect(badgeStroke?.style).toBe(AUDIO_EDITOR_COLORS.snapGuide);
  });

  it("draws four focus-filled handles and four clock glyph strokes for selected clips only", () => {
    const style = getTrackLevelStyle(TRACK_COLOR_PALETTE[0], "selected");
    const selectedOps = drawClips({
      ...singleTrackEdl(),
      selectedClipIds: ["a"],
    });
    const handleFills = selectedOps.filter(
      (op) => op.op === "fill" && op.style === AUDIO_EDITOR_COLORS.focusBorder,
    );
    expect(handleFills).toHaveLength(4);
    expect(handleFills.map((op) => [op.x, op.y, op.w, op.h, op.alpha])).toEqual(
      [
        [0, 6, 10, 8, style.panelContentOpacity],
        [90, 6, 10, 8, style.panelContentOpacity],
        [0, 78, 16, 12, style.panelContentOpacity],
        [84, 78, 16, 12, style.panelContentOpacity],
      ],
    );
    const glyphStrokes = selectedOps.filter(
      (op) =>
        op.op === "stroke" &&
        op.style === AUDIO_EDITOR_COLORS.waveformBackground,
    );
    expect(glyphStrokes).toHaveLength(4);

    const unselectedOps = drawClips(singleTrackEdl());
    expect(
      unselectedOps.filter(
        (op) =>
          op.op === "fill" && op.style === AUDIO_EDITOR_COLORS.focusBorder,
      ),
    ).toHaveLength(0);
  });
});
