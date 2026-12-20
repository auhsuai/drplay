import type { Clip, Edl, Track } from "../../../audioEditor/edl";
import { TRACK_COLOR_PALETTE } from "../../../audioEditor/trackColors";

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
