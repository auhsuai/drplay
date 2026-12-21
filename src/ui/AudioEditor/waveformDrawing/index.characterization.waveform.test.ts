import { describe, expect, it } from "vitest";
import type { PeakBucket } from "../../../audioEditor/peaks";
import { getTrackLevelStyle } from "../../../audioEditor/theme";
import { TRACK_COLOR_PALETTE } from "../../../audioEditor/trackColors";
import {
  drawWaveformLayer,
  type CachedPeaks,
  type WaveformCaches,
} from "./index";
import { type DrawOp, createRecordingContext, singleTrackEdl } from "./testUtils";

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
