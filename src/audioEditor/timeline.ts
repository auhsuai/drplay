// Central frame<->pixel conversion for the audio editor timeline. Positions
// are always integer 64-bit sample frames at the project sample rate; pixels
// are only derived for drawing.

export type Frame = bigint;

export const DEFAULT_PROJECT_SAMPLE_RATE = 48000;
export const MIN_PIXELS_PER_SECOND = 20;
export const MAX_PIXELS_PER_SECOND = 800;

export interface TimelineView {
  sampleRate: number;
  pixelsPerSecond: number;
  scrollX: number;
}

export function secondsToFrames(seconds: number, sampleRate: number): Frame {
  return BigInt(Math.round(seconds * sampleRate));
}

export function framesToSeconds(frame: Frame, sampleRate: number): number {
  return Number(frame) / sampleRate;
}

export function clampPixelsPerSecond(pixelsPerSecond: number): number {
  if (!Number.isFinite(pixelsPerSecond)) return MIN_PIXELS_PER_SECOND;
  return Math.min(
    MAX_PIXELS_PER_SECOND,
    Math.max(MIN_PIXELS_PER_SECOND, pixelsPerSecond),
  );
}

export function frameToPixel(frame: Frame, view: TimelineView): number {
  return (
    (Number(frame) / view.sampleRate) * view.pixelsPerSecond - view.scrollX
  );
}

export function pixelToFrame(x: number, view: TimelineView): Frame {
  const absolutePx = x + view.scrollX;
  const frame = Math.round(
    (absolutePx / view.pixelsPerSecond) * view.sampleRate,
  );
  return BigInt(Math.max(0, frame));
}
