import { expect } from "vitest";
import type { Clip, Edl, Track } from "../../../audioEditor/edl";
import { GRIDLINE_STYLE, getTrackLevelStyle } from "../../../audioEditor/theme";
import type { TrackLevelStyle, TrackVisualLevel } from "../../../audioEditor/theme";
import { TRACK_COLOR_PALETTE } from "../../../audioEditor/trackColors";
import { drawWaveformLayer } from "./index";

export interface PathPoint {
  cmd: "M" | "L" | "Q" | "Z";
  x: number;
  y: number;
  cx?: number;
  cy?: number;
}

export interface DrawOp {
  op: "fill" | "stroke" | "fillRect" | "fillText";
  style: string;
  alpha: number;
  x: number;
  y: number;
  w: number;
  h: number;
  text?: string;
  font?: string;
  path?: PathPoint[];
}

export function createRecordingContext(): {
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
    },
    stroke() {
      ops.push({
        op: "stroke",
        style: state.strokeStyle,
        alpha: state.globalAlpha,
        ...bounds(),
        path: path.slice(),
      });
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
        font: state.font,
      });
    },
    measureText(text: string) {
      return { width: text.length * 6 };
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops };
}

export function makeTrack(
  id: string,
  colorIndex: number,
  overrides: Partial<Track> = {},
): Track {
  return {
    id,
    name: id,
    volumeDb: 0,
    muted: false,
    solo: false,
    color: TRACK_COLOR_PALETTE[colorIndex] ?? TRACK_COLOR_PALETTE[0],
    ...overrides,
  };
}

export function makeClip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: "a",
    name: "a",
    sourceName: "a.wav",
    trackId: "t1",
    color: TRACK_COLOR_PALETTE[0],
    startFrame: 0n,
    durationFrames: 10000n,
    offsetFrames: 0n,
    ...overrides,
  };
}

export function singleTrackEdl(clipOverrides: Partial<Clip> = {}): Edl {
  return {
    sampleRate: 48000,
    selectedTrackId: "t1",
    selectedClipIds: [],
    tracks: [makeTrack("t1", 0)],
    clips: [makeClip(clipOverrides)],
  };
}

export const edl: Edl = {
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

export const view = { framesPerPixel: 100, viewStartFrame: 0n };

export const colorsView = { framesPerPixel: 1000, viewStartFrame: 0n };

export function colorEdl(overrides: Partial<Edl> = {}): Edl {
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

export function drawWave(edlState: Edl): DrawOp[] {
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

export function clipBackgroundOp(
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

export function waveformBars(ops: DrawOp[], left: number, laneTop: number): DrawOp[] {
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

export function expectClipColors(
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

export const ALL_LEVELS: readonly TrackVisualLevel[] = ["selected", "normal", "muted"];

export function styleFor(
  trackIndex: number,
  level: TrackVisualLevel,
): TrackLevelStyle {
  return getTrackLevelStyle(TRACK_COLOR_PALETTE[trackIndex], level);
}

export function clipColors(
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

export const ALL_CLIP_BACKGROUNDS = new Set(
  TRACK_COLOR_PALETTE.flatMap((color) =>
    ALL_LEVELS.map((level) => getTrackLevelStyle(color, level).clipBackground),
  ),
);
export const ALL_WAVEFORM_INKS = new Set(
  TRACK_COLOR_PALETTE.flatMap((color) =>
    ALL_LEVELS.map((level) => getTrackLevelStyle(color, level).waveform),
  ),
);

export const SELECTION_FILL = "#ffffff";
export const SELECTION_ALPHA = 0.35;
export const RULER_BAND_ALPHA = 0.4;

export function drawWaveformWithSelection(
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

export function isSelectionFill(op: DrawOp, alpha: number): boolean {
  return (
    op.op === "fillRect" &&
    op.style === SELECTION_FILL &&
    Math.abs(op.alpha - alpha) < 1e-9
  );
}

export function gridOps(ops: DrawOp[], alpha: number): DrawOp[] {
  return ops.filter(
    (op) =>
      op.op === "fillRect" &&
      op.style === GRIDLINE_STYLE.color &&
      Math.abs(op.alpha - alpha) < 1e-9,
  );
}
