import { describe, expect, it } from "vitest";
import type { Clip, Edl, Track } from "../../../audioEditor/edl";
import type { PeakBucket } from "../../../audioEditor/peaks";
import {
  AUDIO_EDITOR_COLORS,
  getTrackLevelStyle,
} from "../../../audioEditor/theme";
import { TRACK_COLOR_PALETTE } from "../../../audioEditor/trackColors";
import {
  drawClipLayer,
  drawPlayheadHandleLayer,
  drawPlayheadLayer,
  drawWaveformLayer,
  hitTestClipAt,
  STRETCH_BADGE_FONT,
  stretchBadgeBoundsForClip,
  type CachedPeaks,
  type WaveformCaches,
} from "./index";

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
  font?: string;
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

function makeTrack(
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

function makeClip(overrides: Partial<Clip> = {}): Clip {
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

function singleTrackEdl(clipOverrides: Partial<Clip> = {}): Edl {
  return {
    sampleRate: 48000,
    selectedTrackId: "t1",
    selectedClipIds: [],
    tracks: [makeTrack("t1", 0)],
    clips: [makeClip(clipOverrides)],
  };
}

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

describe("real waveform peaks branch (characterization)", () => {
  const view = { framesPerPixel: 1000, viewStartFrame: 0n };
  const style = getTrackLevelStyle(TRACK_COLOR_PALETTE[0], "selected");

  function peakCache(
    buckets: PeakBucket[],
    ready: boolean[],
    key = "s1:256:cache",
  ): WaveformCaches {
    const cached: CachedPeaks = {
      levelFrames: 256,
      startBucket: 0,
      bucketCount: buckets.length,
      channels: [buckets],
      ready,
    };
    return { peaks: new Map([[key, cached]]), pcm: new Map() };
  }

  it("strokes normalized min/max columns for every visible pixel from ready peak buckets", () => {
    const bucket = { min: -16384, max: 16384, rms: 0 };
    const buckets = Array.from({ length: 64 }, () => bucket);
    const ready = Array.from({ length: 64 }, () => true);
    const { ctx, ops } = createRecordingContext();
    drawWaveformLayer({
      ctx,
      width: 40,
      height: 96,
      edl: singleTrackEdl({ sourceId: "s1" }),
      view,
      trackHeight: 96,
      lanesTop: 0,
      sources: {
        s1: { sampleRate: 48000, durationFrames: 48000, channels: 1 },
      },
      caches: peakCache(buckets, ready),
    });
    const strokes = ops.filter(
      (op) => op.op === "stroke" && op.style === style.waveform,
    );
    expect(strokes).toHaveLength(10);
    const normalized = 16384 / 32767;
    const y1 = 56.5 - normalized * 30.5;
    const y2 = 56.5 + normalized * 30.5;
    for (const [x, stroke] of strokes.entries()) {
      expect(stroke.alpha).toBe(1);
      expect(stroke.path).toEqual([
        { cmd: "M", x: x + 0.5, y: y1 },
        { cmd: "L", x: x + 0.5, y: y2 },
      ]);
    }
  });

  it("skips columns with unready buckets and renders nothing for unrelated cache keys", () => {
    const bucket = { min: -16384, max: 16384, rms: 0 };
    const buckets = Array.from({ length: 64 }, () => bucket);
    const ready = Array.from({ length: 64 }, (_, index) => index !== 0);
    const first = createRecordingContext();
    drawWaveformLayer({
      ctx: first.ctx,
      width: 40,
      height: 96,
      edl: singleTrackEdl({ sourceId: "s1" }),
      view,
      trackHeight: 96,
      lanesTop: 0,
      sources: {
        s1: { sampleRate: 48000, durationFrames: 48000, channels: 1 },
      },
      caches: peakCache(buckets, ready),
    });
    const strokes = first.ops.filter(
      (op) => op.op === "stroke" && op.style === style.waveform,
    );
    expect(strokes).toHaveLength(9);
    expect(strokes.some((op) => op.path?.[0]?.x === 0.5)).toBe(false);

    const second = createRecordingContext();
    drawWaveformLayer({
      ctx: second.ctx,
      width: 40,
      height: 96,
      edl: singleTrackEdl({ sourceId: "s1" }),
      view,
      trackHeight: 96,
      lanesTop: 0,
      sources: {
        s1: { sampleRate: 48000, durationFrames: 48000, channels: 1 },
      },
      caches: peakCache(buckets, ready, "other:256:cache"),
    });
    expect(
      second.ops.filter(
        (op) => op.op === "stroke" && op.style === style.waveform,
      ),
    ).toHaveLength(0);
  });
});

describe("zoomed PCM waveform branch (characterization)", () => {
  const style = getTrackLevelStyle(TRACK_COLOR_PALETTE[0], "selected");

  it("draws a sample polyline when framesPerPixelSource <= 1 and hides dots below 6 px/sample", () => {
    const samples = new Float32Array(300);
    samples[0] = 1;
    samples[50] = -1;
    const { ctx, ops } = createRecordingContext();
    drawWaveformLayer({
      ctx,
      width: 200,
      height: 96,
      edl: singleTrackEdl({ sourceId: "s1", durationFrames: 100n }),
      view: { framesPerPixel: 0.5, viewStartFrame: 0n },
      trackHeight: 96,
      lanesTop: 0,
      sources: {
        s1: { sampleRate: 48000, durationFrames: 200, channels: 1 },
      },
      caches: {
        peaks: new Map(),
        pcm: new Map([
          ["s1:pcm", { startFrame: 0, frames: 300, channels: [samples] }],
        ]),
      },
    });
    const strokes = ops.filter(
      (op) => op.op === "stroke" && op.style === style.waveform,
    );
    expect(strokes).toHaveLength(1);
    const path = strokes[0]?.path ?? [];
    expect(path).toHaveLength(102);
    expect(path[0]).toEqual({ cmd: "M", x: 0, y: 26 });
    expect(path[50]).toEqual({ cmd: "L", x: 100, y: 87 });
    expect(path[101]).toEqual({ cmd: "L", x: 202, y: 56.5 });
    expect(
      ops.filter((op) => op.op === "fill" && op.style === style.waveform),
    ).toHaveLength(0);
  });

  it("draws sample dots with the shared dot style when pixelsPerSample >= 6", () => {
    const samples = new Float32Array(30);
    const { ctx, ops } = createRecordingContext();
    drawWaveformLayer({
      ctx,
      width: 100,
      height: 96,
      edl: singleTrackEdl({ sourceId: "s1", durationFrames: 10n }),
      view: { framesPerPixel: 0.1, viewStartFrame: 0n },
      trackHeight: 96,
      lanesTop: 0,
      sources: {
        s1: { sampleRate: 48000, durationFrames: 20, channels: 1 },
      },
      caches: {
        peaks: new Map(),
        pcm: new Map([
          ["s1:pcm", { startFrame: 0, frames: 30, channels: [samples] }],
        ]),
      },
    });
    const strokes = ops.filter(
      (op) => op.op === "stroke" && op.style === style.waveform,
    );
    expect(strokes).toHaveLength(1);
    expect(strokes[0]?.path).toHaveLength(12);
    const dots = ops.filter(
      (op) => op.op === "fill" && op.style === style.waveform,
    );
    expect(dots).toHaveLength(12);
    for (const dot of dots) {
      expect(dot.alpha).toBeCloseTo(0.85);
      expect(dot.w).toBeCloseTo(10 / 3);
      expect(dot.h).toBeCloseTo(10 / 3);
    }
    expect(dots[0]?.x).toBeCloseTo(-5 / 3);
    expect(dots[0]?.y).toBeCloseTo(56.5 - 5 / 3);
  });

  it("aggregates PCM samples per pixel column when framesPerPixelSource is between 1 and 256", () => {
    const samples = new Float32Array(200);
    samples[15] = 0.5;
    const { ctx, ops } = createRecordingContext();
    drawWaveformLayer({
      ctx,
      width: 20,
      height: 96,
      edl: singleTrackEdl({ sourceId: "s1", durationFrames: 100n }),
      view: { framesPerPixel: 10, viewStartFrame: 0n },
      trackHeight: 96,
      lanesTop: 0,
      sources: {
        s1: { sampleRate: 48000, durationFrames: 1000, channels: 1 },
      },
      caches: {
        peaks: new Map(),
        pcm: new Map([
          ["s1:pcm", { startFrame: 0, frames: 200, channels: [samples] }],
        ]),
      },
    });
    const strokes = ops.filter(
      (op) => op.op === "stroke" && op.style === style.waveform,
    );
    expect(strokes).toHaveLength(10);
    expect(strokes[0]?.path).toEqual([
      { cmd: "M", x: 0.5, y: 56.5 },
      { cmd: "L", x: 0.5, y: 57 },
    ]);
    expect(strokes[1]?.path).toEqual([
      { cmd: "M", x: 1.5, y: 41.25 },
      { cmd: "L", x: 1.5, y: 56.5 },
    ]);
    expect(
      ops.filter((op) => op.op === "fill" && op.style === style.waveform),
    ).toHaveLength(0);
  });

  it("draws no waveform ink when PCM cache is missing or empty", () => {
    const draw = (pcm: WaveformCaches["pcm"]): DrawOp[] => {
      const { ctx, ops } = createRecordingContext();
      drawWaveformLayer({
        ctx,
        width: 20,
        height: 96,
        edl: singleTrackEdl({ sourceId: "s1", durationFrames: 100n }),
        view: { framesPerPixel: 10, viewStartFrame: 0n },
        trackHeight: 96,
        lanesTop: 0,
        sources: {
          s1: { sampleRate: 48000, durationFrames: 1000, channels: 1 },
        },
        caches: { peaks: new Map(), pcm },
      });
      return ops;
    };
    const missing = draw(new Map());
    const empty = draw(
      new Map([["s1:pcm", { startFrame: 0, frames: 200, channels: [] }]]),
    );
    for (const ops of [missing, empty]) {
      expect(
        ops.filter((op) => op.op === "stroke" && op.style === style.waveform),
      ).toHaveLength(0);
    }
  });
});

describe("selection and hit-test boundary branches (characterization)", () => {
  const threeTrackEdl = (): Edl => ({
    sampleRate: 48000,
    selectedTrackId: "t1",
    selectedClipIds: [],
    tracks: [
      makeTrack("t1", 0),
      makeTrack("t2", 1),
      makeTrack("t3", 2, { muted: true }),
    ],
    clips: [
      makeClip({ id: "a", name: "a", trackId: "t1", durationFrames: 200000n }),
      makeClip({
        id: "b",
        name: "b",
        trackId: "t1",
        startFrame: 250000n,
        durationFrames: 200000n,
      }),
      makeClip({ id: "c", name: "c", trackId: "t2", durationFrames: 200000n }),
      makeClip({ id: "d", name: "d", trackId: "t3", durationFrames: 200000n }),
    ],
  });

  function drawWaveWithSelection(
    selection: {
      startFrame: bigint;
      endFrame: bigint;
      trackIds?: readonly string[];
    } | null,
  ): DrawOp[] {
    const { ctx, ops } = createRecordingContext();
    drawWaveformLayer({
      ctx,
      width: 900,
      height: 288,
      edl: threeTrackEdl(),
      view: { framesPerPixel: 1000, viewStartFrame: 0n },
      trackHeight: 96,
      lanesTop: 0,
      sources: {},
      caches: { peaks: new Map(), pcm: new Map() },
      selection,
    });
    return ops;
  }

  it("treats missing or empty trackIds as all tracks and unknown trackIds as none", () => {
    for (const trackIds of [undefined, [] as const]) {
      const ops = drawWaveWithSelection({
        startFrame: 50000n,
        endFrame: 150000n,
        ...(trackIds === undefined ? {} : { trackIds }),
      });
      const overlays = ops.filter(
        (op) =>
          op.op === "fillRect" &&
          op.style === "#ffffff" &&
          Math.abs(op.alpha - 0.35) < 1e-9,
      );
      expect(overlays).toHaveLength(1);
      expect(overlays[0]).toMatchObject({ x: 50, y: 0, w: 100, h: 288 });
    }
    const none = drawWaveWithSelection({
      startFrame: 50000n,
      endFrame: 150000n,
      trackIds: ["missing"],
    });
    expect(
      none.some(
        (op) =>
          op.op === "fillRect" &&
          op.style === "#ffffff" &&
          Math.abs(op.alpha - 0.35) < 1e-9,
      ),
    ).toBe(false);
  });

  it("draws selection edges for every track when trackIds is omitted", () => {
    const { ctx, ops } = createRecordingContext();
    drawClipLayer({
      ctx,
      width: 900,
      height: 288,
      edl: threeTrackEdl(),
      view: { framesPerPixel: 1000, viewStartFrame: 0n },
      trackHeight: 96,
      lanesTop: 0,
      selection: { startFrame: 50000n, endFrame: 150000n },
    });
    const edges = ops.filter(
      (op) =>
        op.op === "fillRect" &&
        op.style === "#ffffff" &&
        op.alpha === 1 &&
        op.w === 1,
    );
    expect(edges.map((op) => [op.x, op.y, op.h])).toEqual([
      [50, 0, 96],
      [149, 0, 96],
      [50, 96, 96],
      [149, 96, 96],
      [50, 192, 96],
      [149, 192, 96],
    ]);
  });

  it("returns null for non-positive track height, out-of-range lanes and zero-width clips", () => {
    const edl: Edl = {
      sampleRate: 48000,
      selectedTrackId: "t1",
      selectedClipIds: ["a"],
      tracks: [makeTrack("t1", 0)],
      clips: [makeClip({ durationFrames: 0n })],
    };
    const view = { framesPerPixel: 100, viewStartFrame: 0n };
    expect(hitTestClipAt(edl, view, 0, 0, 1, 1, ["a"])).toBeNull();
    expect(hitTestClipAt(edl, view, 96, 0, 1, -1, ["a"])).toBeNull();
    expect(hitTestClipAt(edl, view, 96, 0, 1, 96, ["a"])).toBeNull();
    expect(hitTestClipAt(edl, view, 96, 0, 1, 50, ["a"])).toBeNull();
  });

  it("skips out-of-viewport playhead handles and out-of-bounds snap lines", () => {
    const handle = createRecordingContext();
    const phView = { framesPerPixel: 600, viewStartFrame: 0n };
    drawPlayheadHandleLayer(handle.ctx, 100, 28, phView, 86400n);
    expect(handle.ops).toHaveLength(0);

    const playhead = createRecordingContext();
    drawPlayheadLayer(playhead.ctx, 100, 300, phView, 6000n, 120000n);
    expect(
      playhead.ops.filter((op) => op.op === "fillRect").map((op) => op.style),
    ).toEqual(["#ffffff"]);

    const offscreen = createRecordingContext();
    drawPlayheadLayer(offscreen.ctx, 100, 300, phView, 6000n, 120000n);
    expect(offscreen.ops.find((op) => op.style === "#fff200")).toBeUndefined();

    const noLine = createRecordingContext();
    drawPlayheadLayer(
      noLine.ctx,
      100,
      300,
      { framesPerPixel: 600, viewStartFrame: 60000n },
      6000n,
    );
    expect(noLine.ops).toHaveLength(0);
  });
});

describe("placeholder bar branch (characterization)", () => {
  it("draws 96 deterministic placeholder bars using the clip name seed", () => {
    const { ctx, ops } = createRecordingContext();
    drawWaveformLayer({
      ctx,
      width: 300,
      height: 96,
      edl: singleTrackEdl({ name: "a", durationFrames: 200000n }),
      view: { framesPerPixel: 1000, viewStartFrame: 0n },
      trackHeight: 96,
      lanesTop: 0,
      sources: {},
      caches: { peaks: new Map(), pcm: new Map() },
    });
    const style = getTrackLevelStyle(TRACK_COLOR_PALETTE[0], "selected");
    const bars = ops.filter(
      (op) =>
        op.op === "fillRect" &&
        op.style === style.waveform &&
        op.alpha === style.opacity,
    );
    expect(bars).toHaveLength(96);
    expect(bars[0]).toMatchObject({ x: 0, alpha: 1 });
    expect(bars[0]?.y).toBeCloseTo(56.5 - (26 / 100) * 30.5);
    expect(bars[0]?.w).toBeCloseTo((200 / 96) * 0.62);
    expect(bars[0]?.h).toBeCloseTo((26 / 100) * 30.5 * 2);
    expect(bars[95]?.x).toBeCloseTo((95 * 200) / 96);
  });
});
