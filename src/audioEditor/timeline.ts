// Central frame<->pixel conversion for the audio editor timeline. Positions
// are always integer 64-bit sample frames at the project sample rate; pixels
// are only derived for drawing.

export type Frame = bigint;

export const DEFAULT_PROJECT_SAMPLE_RATE = 48000;
export const MIN_PIXELS_PER_SECOND = 20;
// Enough zoom to show >= 12 CSS px per source sample at up to 192 kHz.
export const MAX_PIXELS_PER_SECOND = 12 * 192000;
const MAX_SAMPLES_PER_PIXEL_PEN = 12;

export interface FrameTimelineView {
  /** Project sample frames represented by one CSS pixel (> 0). */
  framesPerPixel: number;
  /** Frame at the left edge of the viewport (CSS px 0). */
  viewStartFrame: Frame;
}

export function secondsToFrames(seconds: number, sampleRate: number): Frame {
  return BigInt(Math.round(seconds * sampleRate));
}

export function framesToSeconds(frame: Frame, sampleRate: number): number {
  return Number(frame) / sampleRate;
}

/** Shared pixel -> frame: view_start_frame + round(px * frames_per_pixel). */
export function pixelToFrameInView(px: number, view: FrameTimelineView): Frame {
  const frame =
    Number(view.viewStartFrame) + Math.round(px * view.framesPerPixel);
  return BigInt(Math.max(0, frame));
}

/** Shared frame -> pixel inverse. */
export function frameToPixelInView(
  frame: Frame,
  view: FrameTimelineView,
): number {
  if (view.framesPerPixel <= 0) return 0;
  return Number(frame - view.viewStartFrame) / view.framesPerPixel;
}

export function clampFramesPerPixel(
  framesPerPixel: number,
  sampleRate: number,
): number {
  if (!Number.isFinite(framesPerPixel) || framesPerPixel <= 0) {
    return sampleRate / MIN_PIXELS_PER_SECOND;
  }
  const maxFramesPerPixel = sampleRate / MIN_PIXELS_PER_SECOND;
  const minFramesPerPixel = 1 / MAX_SAMPLES_PER_PIXEL_PEN;
  return Math.min(
    maxFramesPerPixel,
    Math.max(minFramesPerPixel, framesPerPixel),
  );
}

export function framesPerPixelToPixelsPerSecond(
  framesPerPixel: number,
  sampleRate: number,
): number {
  return framesPerPixel > 0 ? sampleRate / framesPerPixel : 0;
}

export function pixelsPerSecondToFramesPerPixel(
  pixelsPerSecond: number,
  sampleRate: number,
): number {
  return sampleRate / pixelsPerSecond;
}

export function clampPixelsPerSecond(pixelsPerSecond: number): number {
  if (!Number.isFinite(pixelsPerSecond)) return MIN_PIXELS_PER_SECOND;
  return Math.min(
    MAX_PIXELS_PER_SECOND,
    Math.max(MIN_PIXELS_PER_SECOND, pixelsPerSecond),
  );
}

/** Zoom anchored at a cursor pixel: the frame under anchorPx stays fixed. */
export function zoomFramesPerPixelByFactor(
  view: FrameTimelineView,
  sampleRate: number,
  factor: number,
  anchorPx: number,
): FrameTimelineView {
  const anchorFrame = pixelToFrameInView(anchorPx, view);
  const nextFramesPerPixel = clampFramesPerPixel(
    view.framesPerPixel / factor,
    sampleRate,
  );
  const nextStart =
    Number(anchorFrame) - Math.round(anchorPx * nextFramesPerPixel);
  return {
    framesPerPixel: nextFramesPerPixel,
    viewStartFrame: BigInt(Math.max(0, nextStart)),
  };
}

// Legacy seconds/pixels view used by phase 1 helpers/tests. New state is
// frame-based and shares the same conversion core above.
export interface TimelineView {
  sampleRate: number;
  pixelsPerSecond: number;
  scrollX: number;
}

function legacyToFrameView(view: TimelineView): FrameTimelineView {
  const framesPerPixel = view.sampleRate / view.pixelsPerSecond;
  return {
    framesPerPixel,
    viewStartFrame: BigInt(Math.round(view.scrollX * framesPerPixel)),
  };
}

export function frameToPixel(frame: Frame, view: TimelineView): number {
  return frameToPixelInView(frame, legacyToFrameView(view));
}

export function pixelToFrame(px: number, view: TimelineView): Frame {
  return pixelToFrameInView(px, legacyToFrameView(view));
}
