import { describe, expect, it } from "vitest";
import type { Edl } from "../../../audioEditor/edl";
import {
  GRIDLINE_STYLE,
  getTrackLevelStyle,
  type TrackLevelStyle,
  type TrackVisualLevel,
} from "../../../audioEditor/theme";
import { TRACK_COLOR_PALETTE } from "../../../audioEditor/trackColors";
import { frameToPixelInView } from "../../../audioEditor/timeline";
import {
  PLAYHEAD_HANDLE_HEIGHT,
  PLAYHEAD_HANDLE_WIDTH,
  drawClipLayer,
  drawPlayheadHandleLayer,
  drawPlayheadLayer,
  drawWaveformLayer,
  hitTestClipAt,
  hitTestPlayheadHandle,
  playheadHandleGeometry,
  selectionPixelSpan,
} from "./index";

const edl: Edl = {
  sampleRate: 48000,
  selectedTrackId: "t1",
  selectedClipIds: ["a"],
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
      id: "a",
      name: "a",
      sourceName: "a.wav",
      trackId: "t1",
      color: TRACK_COLOR_PALETTE[0],
      startFrame: 0n,
      durationFrames: 10000n,
      offsetFrames: 0n,
    },
    {
      id: "b",
      name: "b",
      sourceName: "b.wav",
      trackId: "t2",
      color: TRACK_COLOR_PALETTE[1],
      startFrame: 0n,
      durationFrames: 10000n,
      offsetFrames: 0n,
    },
  ],
};

const view = { framesPerPixel: 100, viewStartFrame: 0n };

describe("clip hit testing for header, body and handles", () => {
  it("finds trim handles at the top corners and stretch handles at the bottom corners", () => {
    expect(hitTestClipAt(edl, view, 96, 0, 3, 10, ["a"])?.region).toBe(
      "trim-left",
    );
    expect(hitTestClipAt(edl, view, 96, 0, 97, 10, ["a"])?.region).toBe(
      "trim-right",
    );
    // Bottom of clip lane: clipTop=6, clipHeight=84, bottom=90.
    expect(hitTestClipAt(edl, view, 96, 0, 4, 85, ["a"])?.region).toBe(
      "stretch-left",
    );
    expect(hitTestClipAt(edl, view, 96, 0, 94, 85, ["a"])?.region).toBe(
      "stretch-right",
    );
  });

  it("separates clip header from waveform body and only exposes handles when selected", () => {
    expect(hitTestClipAt(edl, view, 96, 0, 50, 12, ["a"])?.region).toBe(
      "header",
    );
    expect(hitTestClipAt(edl, view, 96, 0, 50, 50, ["a"])?.region).toBe("body");
    // Unselected clip: corners are header/body, not handles.
    expect(hitTestClipAt(edl, view, 96, 0, 3, 10, [])?.region).toBe("header");
    expect(hitTestClipAt(edl, view, 96, 0, 4, 85, [])?.region).toBe("body");
  });

  it("hits clips on lower tracks and returns null outside clips/tracks", () => {
    const hit = hitTestClipAt(edl, view, 96, 0, 50, 96 + 50, ["a"]);
    expect(hit?.clip.id).toBe("b");
    expect(hit?.region).toBe("body");
    expect(hitTestClipAt(edl, view, 96, 0, 150, 50, ["a"])).toBeNull();
    expect(hitTestClipAt(edl, view, 96, 0, 50, 500, ["a"])).toBeNull();
  });
});

interface PathPoint {
  cmd: "M" | "L" | "Q" | "Z";
  x: number;
  y: number;
  cx?: number;
  cy?: number;
}

interface DrawOp {
  op: "fill" | "stroke" | "fillRect" | "fillText";
  style: string;
  alpha: number;
  x: number;
  y: number;
  w: number;
  h: number;
  text?: string;
  path?: PathPoint[];
}

function createRecordingContext(): {
  ctx: CanvasRenderingContext2D;
  ops: DrawOp[];
} {
  interface State {
    fillStyle: string;
    strokeStyle: string;
    globalAlpha: number;
    lineWidth: number;
    font: string;
    textBaseline: string;
  }
  let state: State = {
    fillStyle: "#000000",
    strokeStyle: "#000000",
    globalAlpha: 1,
    lineWidth: 1,
    font: "",
    textBaseline: "alphabetic",
  };
  const stack: State[] = [];
  const ops: DrawOp[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let path: PathPoint[] = [];
  const addPoint = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  const resetPath = (): void => {
    minX = Infinity;
    minY = Infinity;
    maxX = -Infinity;
    maxY = -Infinity;
    path = [];
  };
  const bounds = (): Pick<DrawOp, "x" | "y" | "w" | "h"> => ({
    x: Number.isFinite(minX) ? minX : 0,
    y: Number.isFinite(minY) ? minY : 0,
    w: Number.isFinite(minX) && Number.isFinite(maxX) ? maxX - minX : 0,
    h: Number.isFinite(minY) && Number.isFinite(maxY) ? maxY - minY : 0,
  });
  const ctx = {
    get fillStyle(): string {
      return state.fillStyle;
    },
    set fillStyle(value: string) {
      state.fillStyle = value;
    },
    get strokeStyle(): string {
      return state.strokeStyle;
    },
    set strokeStyle(value: string) {
      state.strokeStyle = value;
    },
    get globalAlpha(): number {
      return state.globalAlpha;
    },
    set globalAlpha(value: number) {
      state.globalAlpha = value;
    },
    get lineWidth(): number {
      return state.lineWidth;
    },
    set lineWidth(value: number) {
      state.lineWidth = value;
    },
    get font(): string {
      return state.font;
    },
    set font(value: string) {
      state.font = value;
    },
    get textBaseline(): string {
      return state.textBaseline;
    },
    set textBaseline(value: string) {
      state.textBaseline = value;
    },
    save() {
      stack.push({ ...state });
    },
    restore() {
      const previous = stack.pop();
      if (previous) state = previous;
    },
    clearRect() {},
    fillRect(x: number, y: number, w: number, h: number) {
      ops.push({
        op: "fillRect",
        style: state.fillStyle,
        alpha: state.globalAlpha,
        x,
        y,
        w,
        h,
      });
    },
    beginPath() {
      resetPath();
    },
    moveTo(x: number, y: number) {
      addPoint(x, y);
      path.push({ cmd: "M", x, y });
    },
    lineTo(x: number, y: number) {
      addPoint(x, y);
      path.push({ cmd: "L", x, y });
    },
    quadraticCurveTo(cx: number, cy: number, x: number, y: number) {
      addPoint(cx, cy);
      addPoint(x, y);
      path.push({ cmd: "Q", x, y, cx, cy });
    },
    rect(x: number, y: number, w: number, h: number) {
      addPoint(x, y);
      addPoint(x + w, y + h);
    },
    strokeRect(x: number, y: number, w: number, h: number) {
      ops.push({
        op: "stroke",
        style: state.strokeStyle,
        alpha: state.globalAlpha,
        x,
        y,
        w,
        h,
      });
    },
    closePath() {
      const last = path[path.length - 1];
      path.push({ cmd: "Z", x: last?.x ?? 0, y: last?.y ?? 0 });
    },
    clip() {},
    arc(x: number, y: number, r: number) {
      addPoint(x - r, y - r);
      addPoint(x + r, y + r);
    },
    fill() {
      ops.push({
        op: "fill",
        style: state.fillStyle,
        alpha: state.globalAlpha,
        ...bounds(),
        path: path.slice(),
      });
      resetPath();
    },
    stroke() {
      ops.push({
        op: "stroke",
        style: state.strokeStyle,
        alpha: state.globalAlpha,
        ...bounds(),
        path: path.slice(),
      });
      resetPath();
    },
    fillText(text: string, x: number, y: number) {
      ops.push({
        op: "fillText",
        style: state.fillStyle,
        alpha: state.globalAlpha,
        x,
        y,
        w: 0,
        h: 0,
        text,
      });
    },
    measureText(text: string) {
      return { width: text.length * 6 };
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops };
}

const colorsView = { framesPerPixel: 1000, viewStartFrame: 0n };

function colorEdl(overrides: Partial<Edl> = {}): Edl {
  return {
    sampleRate: 48000,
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
      {
        id: "t3",
        name: "t3",
        volumeDb: 0,
        muted: true,
        solo: false,
        color: TRACK_COLOR_PALETTE[2],
      },
    ],
    clips: [
      {
        id: "a",
        name: "a",
        sourceName: "a.wav",
        trackId: "t1",
        color: TRACK_COLOR_PALETTE[0],
        startFrame: 0n,
        durationFrames: 200000n,
        offsetFrames: 0n,
      },
      {
        id: "b",
        name: "b",
        sourceName: "b.wav",
        trackId: "t1",
        color: TRACK_COLOR_PALETTE[0],
        startFrame: 250000n,
        durationFrames: 200000n,
        offsetFrames: 0n,
      },
      {
        id: "c",
        name: "c",
        sourceName: "c.wav",
        trackId: "t2",
        color: TRACK_COLOR_PALETTE[1],
        startFrame: 0n,
        durationFrames: 200000n,
        offsetFrames: 0n,
      },
      {
        id: "d",
        name: "d",
        sourceName: "d.wav",
        trackId: "t3",
        color: TRACK_COLOR_PALETTE[2],
        startFrame: 0n,
        durationFrames: 200000n,
        offsetFrames: 0n,
      },
    ],
    selectedTrackId: "t1",
    selectedClipIds: [],
    ...overrides,
  };
}

function drawWave(edlState: Edl): DrawOp[] {
  const { ctx, ops } = createRecordingContext();
  drawWaveformLayer({
    ctx,
    width: 900,
    height: 288,
    edl: edlState,
    view: colorsView,
    trackHeight: 96,
    lanesTop: 0,
    sources: {},
    caches: { peaks: new Map(), pcm: new Map() },
  });
  return ops;
}

function clipBackgroundOp(
  ops: DrawOp[],
  left: number,
  laneTop: number,
): DrawOp | undefined {
  return ops.find(
    (op) =>
      op.op === "fill" &&
      Math.abs(op.x - left) < 0.01 &&
      Math.abs(op.y - (laneTop + 6)) < 0.01 &&
      Math.abs(op.h - 84) < 0.01,
  );
}

function waveformBars(ops: DrawOp[], left: number, laneTop: number): DrawOp[] {
  const top = laneTop + 24;
  const bottom = laneTop + 90;
  return ops.filter(
    (op) =>
      op.op === "fillRect" &&
      op.x >= left &&
      op.x < left + 200 &&
      op.y >= top &&
      op.y < bottom &&
      op.w < 20,
  );
}

function expectClipColors(
  ops: DrawOp[],
  left: number,
  laneTop: number,
  expected: { background: string; waveform: string; alpha: number },
): void {
  const background = clipBackgroundOp(ops, left, laneTop);
  expect(background).toBeDefined();
  expect(background?.style).toBe(expected.background);
  expect(background?.alpha).toBe(expected.alpha);
  const bars = waveformBars(ops, left, laneTop);
  expect(bars.length).toBeGreaterThan(0);
  for (const bar of bars) {
    expect(bar.style).toBe(expected.waveform);
    expect(bar.alpha).toBe(expected.alpha);
  }
}

const ALL_LEVELS: readonly TrackVisualLevel[] = ["selected", "normal", "muted"];

function styleFor(
  trackIndex: number,
  level: TrackVisualLevel,
): TrackLevelStyle {
  return getTrackLevelStyle(TRACK_COLOR_PALETTE[trackIndex], level);
}

function clipColors(
  level: TrackVisualLevel,
  trackIndex: number,
): { background: string; waveform: string; alpha: number } {
  const style = styleFor(trackIndex, level);
  return {
    background: style.clipBackground,
    waveform: style.waveform,
    alpha: style.opacity,
  };
}

const ALL_CLIP_BACKGROUNDS = new Set(
  TRACK_COLOR_PALETTE.flatMap((color) =>
    ALL_LEVELS.map((level) => getTrackLevelStyle(color, level).clipBackground),
  ),
);
const ALL_WAVEFORM_INKS = new Set(
  TRACK_COLOR_PALETTE.flatMap((color) =>
    ALL_LEVELS.map((level) => getTrackLevelStyle(color, level).waveform),
  ),
);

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

const SELECTION_FILL = "#ffffff";
const SELECTION_ALPHA = 0.35;
const RULER_BAND_ALPHA = 0.4;

function drawWaveformWithSelection(
  selection: {
    startFrame: bigint;
    endFrame: bigint;
    trackIds?: readonly string[];
  } | null,
  view = colorsView,
): DrawOp[] {
  const { ctx, ops } = createRecordingContext();
  drawWaveformLayer({
    ctx,
    width: 900,
    height: 288,
    edl: colorEdl(),
    view,
    trackHeight: 96,
    lanesTop: 0,
    sources: {},
    caches: { peaks: new Map(), pcm: new Map() },
    selection,
  });
  return ops;
}

function isSelectionFill(op: DrawOp, alpha: number): boolean {
  return (
    op.op === "fillRect" &&
    op.style === SELECTION_FILL &&
    Math.abs(op.alpha - alpha) < 1e-9
  );
}

function gridOps(ops: DrawOp[], alpha: number): DrawOp[] {
  return ops.filter(
    (op) =>
      op.op === "fillRect" &&
      op.style === GRIDLINE_STYLE.color &&
      Math.abs(op.alpha - alpha) < 1e-9,
  );
}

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
