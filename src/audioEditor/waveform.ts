// Pure waveform/ruler helpers shared by the canvas layers.

import {
  frameToPixelInView,
  framesPerPixelToPixelsPerSecond,
  secondsToFrames,
  type Frame,
  type FrameTimelineView,
} from "./timeline";

export const PEAK_LEVELS = [256, 1024, 4096, 16384, 65536] as const;
export type PeakLevel = (typeof PEAK_LEVELS)[number];
export const MAX_BUCKETS_PER_PIXEL = 4;
export const MIN_RULER_STEP_SECONDS = 0.0001;
export const MIN_DOT_PX_PER_SAMPLE = 6;
export const FULL_DOT_PX_PER_SAMPLE = 12;
export const MIN_GRID_SPACING_PX = 12;
export const GRID_MINOR_SUBDIVISIONS = 10;
const TARGET_RULER_LABEL_PX = 72;

/** Rawest peak level whose samples-per-bucket <= frames-per-pixel. */
export function choosePeakLevel(framesPerPixel: number): PeakLevel | null {
  for (let i = PEAK_LEVELS.length - 1; i >= 0; i--) {
    const level = PEAK_LEVELS[i];
    if (level !== undefined && level <= framesPerPixel) return level;
  }
  return null; // < 256 frames/pixel: draw min/max from decoded PCM
}

/** Buckets contributing to one pixel, capped at four columns. */
export function bucketsForPixel(
  sourceStartFrame: bigint,
  framesPerPixelSource: number,
  levelFrames: number,
): { start: bigint; count: number } {
  const level = BigInt(levelFrames);
  const start = sourceStartFrame / level;
  const rawCount = Math.max(
    1,
    Math.ceil(Math.max(0, framesPerPixelSource) / levelFrames),
  );
  return { start, count: Math.min(MAX_BUCKETS_PER_PIXEL, rawCount) };
}

export function rulerStepSeconds(pixelsPerSecond: number): number {
  if (!Number.isFinite(pixelsPerSecond) || pixelsPerSecond <= 0) {
    return 1;
  }
  for (let exp = -4; exp <= 6; exp++) {
    const base = 10 ** exp;
    for (const mult of [1, 2, 5]) {
      const step = mult * base;
      if (step * pixelsPerSecond >= TARGET_RULER_LABEL_PX) {
        return Math.max(MIN_RULER_STEP_SECONDS, step);
      }
    }
  }
  return 100000;
}

export function rulerStepDecimals(stepSeconds: number): number {
  if (stepSeconds >= 1) return 0;
  const decimals = Math.ceil(-Math.log10(stepSeconds) - 1e-9);
  return Math.min(6, Math.max(1, decimals));
}

export function formatRulerLabel(seconds: number, stepSeconds: number): string {
  const decimals = rulerStepDecimals(stepSeconds);
  return `${seconds.toFixed(decimals)}s`;
}

export interface RulerTick {
  seconds: number;
  frame: Frame;
  x: number;
  rawX: number;
}

export interface GridTick {
  frame: Frame;
  x: number;
  kind: "major" | "minor";
}

/**
 * Shared ruler/grid tick source: frames plus one rounded CSS pixel x from the
 * timeline frame->pixel helper, used by both ruler labels and gridlines.
 */
export function rulerTickFrames(
  view: FrameTimelineView,
  sampleRate: number,
  stepSeconds: number,
  minPx: number,
  maxPx: number,
  maxTicks = 400,
): RulerTick[] {
  if (sampleRate <= 0 || stepSeconds <= 0 || view.framesPerPixel <= 0) {
    return [];
  }
  const startSeconds = Number(view.viewStartFrame) / sampleRate;
  const endSeconds =
    (Number(view.viewStartFrame) + maxPx * view.framesPerPixel) / sampleRate;
  const firstTick = Math.floor(startSeconds / stepSeconds) * stepSeconds;
  const count = Math.min(
    maxTicks,
    Math.ceil((endSeconds - firstTick) / stepSeconds) + 2,
  );
  const ticks: RulerTick[] = [];
  for (let i = 0; i < count; i++) {
    const seconds = firstTick + i * stepSeconds;
    if (seconds < 0) continue;
    const frame = secondsToFrames(seconds, sampleRate);
    const rawX = frameToPixelInView(frame, view);
    if (rawX > minPx && rawX < maxPx) {
      ticks.push({ seconds, frame, rawX, x: Math.round(rawX) });
    }
  }
  return ticks;
}

/**
 * Adaptive gridlines for the visible waveform width. Major lines reuse the
 * ruler tick frames/pixels; minor lines subdivide majors by 10 and are
 * dropped when their spacing falls under MIN_GRID_SPACING_PX.
 */
export function timelineGridTicks(
  view: FrameTimelineView,
  sampleRate: number,
  width: number,
): GridTick[] {
  if (width <= 0 || sampleRate <= 0 || view.framesPerPixel <= 0) return [];
  const pixelsPerSecond = framesPerPixelToPixelsPerSecond(
    view.framesPerPixel,
    sampleRate,
  );
  const majorStep = rulerStepSeconds(pixelsPerSecond);
  const majorTicks = rulerTickFrames(
    view,
    sampleRate,
    majorStep,
    -1,
    width + 1,
  ).filter((tick) => tick.x >= 0 && tick.x < width);
  const majorFrames = new Set(majorTicks.map((tick) => String(tick.frame)));
  const ticks: GridTick[] = majorTicks.map((tick) => ({
    frame: tick.frame,
    x: tick.x,
    kind: "major" as const,
  }));
  const minorStep = majorStep / GRID_MINOR_SUBDIVISIONS;
  if (minorStep * pixelsPerSecond >= MIN_GRID_SPACING_PX) {
    const startSeconds = Number(view.viewStartFrame) / sampleRate;
    const endSeconds =
      (Number(view.viewStartFrame) + width * view.framesPerPixel) / sampleRate;
    const firstIndex = Math.ceil(startSeconds / minorStep - 1e-9);
    const lastIndex = Math.floor(endSeconds / minorStep + 1e-9);
    for (let i = firstIndex; i <= lastIndex; i++) {
      if (i % GRID_MINOR_SUBDIVISIONS === 0) continue;
      const seconds = i * minorStep;
      if (seconds < 0) continue;
      const frame = secondsToFrames(seconds, sampleRate);
      if (majorFrames.has(String(frame))) continue;
      const rawX = frameToPixelInView(frame, view);
      const x = Math.round(rawX);
      if (x >= 0 && x < width && rawX > -0.5 && rawX < width + 0.5) {
        ticks.push({ frame, x, kind: "minor" });
      }
    }
  }
  ticks.sort(
    (a, b) =>
      a.x - b.x || (a.kind === b.kind ? 0 : a.kind === "major" ? -1 : 1),
  );
  return ticks;
}

/**
 * Timeline project frame -> source frame for a clip. Phase 2 clips use
 * stretch = 1; the mapping already honors stretch so stretched waveforms need
 * no peaks recomputation later.
 */
export function sourceFrameForTimelineFrame(
  clip: { startFrame: bigint; offsetFrames: bigint; stretch?: number },
  timelineFrame: bigint,
  projectSampleRate: number,
  sourceSampleRate: number,
): bigint {
  const stretch = clip.stretch && clip.stretch > 0 ? clip.stretch : 1;
  const delta = timelineFrame - clip.startFrame;
  const srcDelta = Math.round(
    (Number(delta) * sourceSampleRate) / projectSampleRate / stretch,
  );
  const frame = Number(clip.offsetFrames) + srcDelta;
  return BigInt(Math.max(0, frame));
}

/**
 * Inverse mapping helper: timeline duration (project frames) covered by a
 * source span (source frames) for a clip with the given stretch.
 */
export function timelineFramesForSourceSpan(
  sourceSpanFrames: number,
  stretch: number,
  projectSampleRate: number,
  sourceSampleRate: number,
): number {
  if (sourceSampleRate <= 0 || projectSampleRate <= 0) return 0;
  const safeStretch = stretch > 0 && Number.isFinite(stretch) ? stretch : 1;
  return (
    (sourceSpanFrames * projectSampleRate * safeStretch) / sourceSampleRate
  );
}

export function sampleDotStyle(pixelsPerSample: number): {
  visible: boolean;
  radius: number;
  alpha: number;
} {
  if (pixelsPerSample < MIN_DOT_PX_PER_SAMPLE) {
    return { visible: false, radius: 0, alpha: 0 };
  }
  const t = Math.min(
    1,
    (pixelsPerSample - MIN_DOT_PX_PER_SAMPLE) /
      (FULL_DOT_PX_PER_SAMPLE - MIN_DOT_PX_PER_SAMPLE),
  );
  return {
    visible: true,
    radius: 1 + 1 * t,
    alpha: 0.55 + 0.45 * t,
  };
}

export interface PeakBucketView {
  min: number;
  max: number;
  rms: number;
}

/** Merge at most four decoded peak buckets for one pixel column. */
export function mergePixelBuckets(buckets: readonly PeakBucketView[]): {
  min: number;
  max: number;
  rms: number;
} {
  let min = 0;
  let max = 0;
  let sumSq = 0;
  for (const b of buckets) {
    if (b.min < min) min = b.min;
    if (b.max > max) max = b.max;
    sumSq += b.rms * b.rms;
  }
  return {
    min,
    max,
    rms: buckets.length > 0 ? Math.sqrt(sumSq / buckets.length) : 0,
  };
}

export const PEAKS_TO_NORMALIZED = 1 / 32767;
