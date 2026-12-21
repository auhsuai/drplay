import { describe, expect, it } from "vitest";
import type { Edl } from "../../../audioEditor/edl";
import {
  getTrackLevelStyle,
} from "../../../audioEditor/theme";
import { TRACK_COLOR_PALETTE } from "../../../audioEditor/trackColors";
import {
  drawClipLayer,
} from "./index";
import {
  colorsView,
  colorEdl,
  drawWave,
  expectClipColors,
  styleFor,
  clipColors,
  createRecordingContext,
  type DrawOp,
} from "./testUtils";

describe("per-track clip/header/waveform colors", () => {
  it("paints each track clip, header, label and waveform with its own hue instead of shared lavender", () => {
    const ops = drawWave(colorEdl());
    const laneBgs = ops.filter(
      (op) => op.op === "fillRect" && op.w === 900 && op.h === 96,
    );
    expect(laneBgs.map((op) => op.style)).toEqual([
      "#33383d",
      "#262b30",
      "#191f24",
    ]);
    expectClipColors(ops, 0, 0, {
      background: "#fea199",
      waveform: "#000000",
      alpha: 1,
    });
    expectClipColors(ops, 0, 96, {
      background: "#d47c38",
      waveform: "#000000",
      alpha: 1,
    });
    expectClipColors(ops, 0, 192, {
      background: "#817c6a",
      waveform: "#000000",
      alpha: 1,
    });
    expect(
      ops.some((op) => ["#adabfc", "#6c6cb0", "#5f5d9e"].includes(op.style)),
    ).toBe(false);

    const { ctx, ops: clipOps } = createRecordingContext();
    drawClipLayer({
      ctx,
      width: 900,
      height: 288,
      edl: colorEdl(),
      view: colorsView,
      trackHeight: 96,
      lanesTop: 0,
      selection: null,
    });
    const headers = clipOps.filter(
      (op) => op.op === "fillRect" && Math.abs(op.h - 18) < 0.01,
    );
    const headerAt = (left: number, laneTop: number): DrawOp | undefined =>
      headers.find(
        (op) =>
          Math.abs(op.x - left) < 0.01 && Math.abs(op.y - (laneTop + 6)) < 0.01,
      );
    expect(headerAt(0, 0)).toMatchObject({ style: "#f25c58", alpha: 1 });
    expect(headerAt(0, 96)).toMatchObject({ style: "#93592e", alpha: 1 });
    expect(headerAt(0, 192)).toMatchObject({ style: "#54503f", alpha: 1 });
    const labels = clipOps.filter((op) => op.op === "fillText");
    expect(labels.map((op) => [op.text, op.style, op.alpha])).toEqual([
      ["a", "#000000", 1],
      ["b", "#000000", 1],
      ["c", "#f0f5fa", 1],
      ["d", "#f0f5fa", 1],
    ]);
  });
});

describe("clip source color rendering", () => {
  it("renders a red-source clip on an orange track with red clip style, neutral lane and black waveform", () => {
    const crossEdl: Edl = {
      sampleRate: 48000,
      selectedTrackId: "t1",
      selectedClipIds: ["moved-red"],
      tracks: [
        {
          id: "t1",
          name: "t1",
          volumeDb: 0,
          muted: false,
          solo: false,
          color: TRACK_COLOR_PALETTE[0],
        },
        {
          id: "t2",
          name: "t2",
          volumeDb: 0,
          muted: false,
          solo: false,
          color: TRACK_COLOR_PALETTE[1],
        },
      ],
      clips: [
        {
          id: "moved-red",
          name: "moved-red",
          sourceName: "red.wav",
          trackId: "t2",
          color: TRACK_COLOR_PALETTE[0],
          startFrame: 0n,
          durationFrames: 200000n,
          offsetFrames: 0n,
        },
        {
          id: "native-orange",
          name: "native-orange",
          sourceName: "orange.wav",
          trackId: "t2",
          color: TRACK_COLOR_PALETTE[1],
          startFrame: 250000n,
          durationFrames: 200000n,
          offsetFrames: 0n,
        },
      ],
    };
    const ops = drawWave(crossEdl);
    const laneBgs = ops.filter(
      (op) => op.op === "fillRect" && op.w === 900 && op.h === 96,
    );
    expect(laneBgs.map((op) => op.style)).toEqual([
      styleFor(0, "selected").laneBackground,
      styleFor(1, "normal").laneBackground,
    ]);
    // Clip body + waveform follow clip.color (red source), not track.color.
    expectClipColors(ops, 0, 96, clipColors("selected", 0));
    expectClipColors(ops, 250, 96, clipColors("normal", 1));

    const { ctx, ops: clipOps } = createRecordingContext();
    drawClipLayer({
      ctx,
      width: 900,
      height: 288,
      edl: crossEdl,
      view: colorsView,
      trackHeight: 96,
      lanesTop: 0,
      selection: null,
    });
    const headers = clipOps.filter(
      (op) => op.op === "fillRect" && Math.abs(op.h - 18) < 0.01,
    );
    const headerAt = (left: number, laneTop: number): DrawOp | undefined =>
      headers.find(
        (op) =>
          Math.abs(op.x - left) < 0.01 && Math.abs(op.y - (laneTop + 6)) < 0.01,
      );
    expect(headerAt(0, 96)).toMatchObject({
      style: styleFor(0, "selected").clipHeader,
      alpha: 1,
    });
    expect(headerAt(250, 96)).toMatchObject({
      style: styleFor(1, "normal").clipHeader,
      alpha: 1,
    });
    expect(
      clipOps
        .filter((op) => op.op === "fillText")
        .map((op) => [op.text, op.style]),
    ).toEqual([
      ["moved-red", styleFor(0, "selected").headerText],
      ["native-orange", styleFor(1, "normal").headerText],
    ]);
    // Lane background is neutral (orange track normal lane) even for red clip.
    expect(styleFor(1, "normal").laneBackground).toBe("#262b30");
  });
});

describe("audio editor track/clip/waveform colors (per-track hue)", () => {
  it("paints each track with its palette hue across selected, normal and muted levels", () => {
    const ops = drawWave(colorEdl());
    const laneBgs = ops.filter(
      (op) => op.op === "fillRect" && op.w === 900 && op.h === 96,
    );
    expect(laneBgs.map((op) => op.style)).toEqual([
      styleFor(0, "selected").laneBackground,
      styleFor(1, "normal").laneBackground,
      styleFor(2, "muted").laneBackground,
    ]);
    expectClipColors(ops, 0, 0, clipColors("selected", 0));
    expectClipColors(ops, 250, 0, clipColors("selected", 0));
    expectClipColors(ops, 0, 96, clipColors("normal", 1));
    expectClipColors(ops, 0, 192, clipColors("muted", 2));
  });

  it("lights every selected clip and moves the highlight without leftovers", () => {
    const multi = drawWave(colorEdl({ selectedClipIds: ["a", "c"] }));
    expectClipColors(multi, 0, 0, clipColors("selected", 0));
    expectClipColors(multi, 250, 0, clipColors("normal", 0));
    expectClipColors(multi, 0, 96, clipColors("selected", 1));
    expectClipColors(multi, 0, 192, clipColors("muted", 2));

    const moved = drawWave(colorEdl({ selectedClipIds: ["b"] }));
    expectClipColors(moved, 0, 0, clipColors("normal", 0));
    expectClipColors(moved, 250, 0, clipColors("selected", 0));
    expectClipColors(moved, 0, 96, clipColors("normal", 1));
  });

  it("dims a selected track that is solo-silenced by another track", () => {
    const soloEdl = colorEdl();
    soloEdl.tracks = soloEdl.tracks.map((track) =>
      track.id === "t2" ? { ...track, solo: true } : track,
    );
    const ops = drawWave(soloEdl);
    const laneBgs = ops.filter(
      (op) => op.op === "fillRect" && op.w === 900 && op.h === 96,
    );
    expect(laneBgs.map((op) => op.style)).toEqual([
      styleFor(0, "muted").laneBackground,
      styleFor(1, "normal").laneBackground,
      styleFor(2, "muted").laneBackground,
    ]);
    expectClipColors(ops, 0, 0, clipColors("muted", 0));
    expectClipColors(ops, 250, 0, clipColors("muted", 0));
    expectClipColors(ops, 0, 96, clipColors("normal", 1));
    expectClipColors(ops, 0, 192, clipColors("muted", 2));
  });

  it("does not paint a separate selected-track frame on the waveform canvas", () => {
    const { ctx, ops } = createRecordingContext();
    drawClipLayer({
      ctx,
      width: 900,
      height: 288,
      edl: colorEdl({ selectedTrackId: "t1", selectedClipIds: [] }),
      view: colorsView,
      trackHeight: 96,
      lanesTop: 0,
      selection: null,
    });
    const laneFocusFrames = ops.filter(
      (op) => op.op === "stroke" && op.style === "#7eb1ff" && op.w > 800,
    );
    expect(laneFocusFrames).toHaveLength(0);
  });

  it("renders the same red hue distinctly at selected, normal and muted levels", () => {
    const red = TRACK_COLOR_PALETTE[0];
    const sameHueEdl: Edl = {
      sampleRate: 48000,
      selectedTrackId: "t1",
      selectedClipIds: [],
      tracks: [
        {
          id: "t1",
          name: "t1",
          volumeDb: 0,
          muted: false,
          solo: false,
          color: red,
        },
        {
          id: "t2",
          name: "t2",
          volumeDb: 0,
          muted: false,
          solo: false,
          color: red,
        },
        {
          id: "t3",
          name: "t3",
          volumeDb: 0,
          muted: true,
          solo: false,
          color: red,
        },
      ],
      clips: [
        {
          id: "a",
          name: "a",
          sourceName: "a.wav",
          trackId: "t1",
          color: red,
          startFrame: 0n,
          durationFrames: 200000n,
          offsetFrames: 0n,
        },
        {
          id: "b",
          name: "b",
          sourceName: "b.wav",
          trackId: "t2",
          color: red,
          startFrame: 0n,
          durationFrames: 200000n,
          offsetFrames: 0n,
        },
        {
          id: "c",
          name: "c",
          sourceName: "c.wav",
          trackId: "t3",
          color: red,
          startFrame: 0n,
          durationFrames: 200000n,
          offsetFrames: 0n,
        },
      ],
    };
    const ops = drawWave(sameHueEdl);
    const redStyles = {
      selected: getTrackLevelStyle(red, "selected"),
      normal: getTrackLevelStyle(red, "normal"),
      muted: getTrackLevelStyle(red, "muted"),
    };
    expectClipColors(ops, 0, 0, {
      background: redStyles.selected.clipBackground,
      waveform: "#000000",
      alpha: 1,
    });
    expectClipColors(ops, 0, 96, {
      background: redStyles.normal.clipBackground,
      waveform: "#000000",
      alpha: 1,
    });
    expectClipColors(ops, 0, 192, {
      background: redStyles.muted.clipBackground,
      waveform: "#000000",
      alpha: 1,
    });
    expect(
      new Set([
        redStyles.selected.clipBackground,
        redStyles.normal.clipBackground,
        redStyles.muted.clipBackground,
      ]).size,
    ).toBe(3);
  });

  it("draws clip headers, borders and labels per clip selection level", () => {
    const { ctx, ops } = createRecordingContext();
    const state = colorEdl({ selectedClipIds: ["a", "c"] });
    drawClipLayer({
      ctx,
      width: 900,
      height: 288,
      edl: state,
      view: colorsView,
      trackHeight: 96,
      lanesTop: 0,
      selection: null,
    });
    const headers = ops.filter(
      (op) => op.op === "fillRect" && Math.abs(op.h - 18) < 0.01,
    );
    const headerAt = (left: number, laneTop: number): DrawOp | undefined =>
      headers.find(
        (op) =>
          Math.abs(op.x - left) < 0.01 && Math.abs(op.y - (laneTop + 6)) < 0.01,
      );
    expect(headerAt(0, 0)).toMatchObject({
      style: styleFor(0, "selected").clipHeader,
      alpha: 1,
    });
    expect(headerAt(250, 0)).toMatchObject({
      style: styleFor(0, "normal").clipHeader,
      alpha: 1,
    });
    expect(headerAt(0, 96)).toMatchObject({
      style: styleFor(1, "selected").clipHeader,
      alpha: 1,
    });
    expect(headerAt(0, 192)).toMatchObject({
      style: styleFor(2, "muted").clipHeader,
      alpha: 1,
    });

    const borders = ops.filter(
      (op) => op.op === "stroke" && Math.abs(op.h - 84) < 0.01 && op.w > 100,
    );
    const borderStyles = borders.map((op) => op.style);
    expect(borderStyles).toContain("#7eb1ff");
    expect(borderStyles).toContain("#33383d");
    const selectedBorder = borders.filter((op) => op.style === "#7eb1ff");
    expect(selectedBorder).toHaveLength(2);
    expect(selectedBorder.every((op) => op.alpha === 1)).toBe(true);

    const labels = ops.filter((op) => op.op === "fillText");
    expect(labels.map((op) => [op.text, op.style])).toEqual([
      ["a", styleFor(0, "selected").headerText],
      ["b", styleFor(0, "normal").headerText],
      ["c", styleFor(1, "selected").headerText],
      ["d", styleFor(2, "muted").headerText],
    ]);
  });
});
