import type { Edl } from "./edl";
import type { Frame } from "./timeline";

export const SNAP_THRESHOLD_PX = 8;

export interface SnapSelectionRange {
  startFrame: Frame;
  endFrame: Frame;
  trackIds?: readonly string[];
}

/**
 * Snap candidates are exact integer frames: every clip edge on every track,
 * the playhead, and the time-selection bounds. Never rounded seconds.
 */
export function collectSnapCandidates(
  edl: Edl,
  playheadFrame: Frame,
  selection: SnapSelectionRange | null,
): Frame[] {
  const seen = new Set<string>();
  const frames: Frame[] = [];
  const add = (frame: Frame) => {
    const key = String(frame);
    if (seen.has(key)) return;
    seen.add(key);
    frames.push(frame);
  };
  for (const clip of edl.clips) {
    add(clip.startFrame);
    add(clip.startFrame + clip.durationFrames);
  }
  add(playheadFrame);
  if (selection && selection.endFrame > selection.startFrame) {
    add(selection.startFrame);
    add(selection.endFrame);
  }
  return frames;
}

export function findSnapFrame(
  targetFrame: Frame,
  candidates: readonly Frame[],
  thresholdFrames: number,
): Frame | null {
  if (!(thresholdFrames > 0) || candidates.length === 0) return null;
  const target = Number(targetFrame);
  let best: Frame | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const distance = Math.abs(Number(candidate) - target);
    if (distance > thresholdFrames) continue;
    if (
      distance < bestDistance ||
      (distance === bestDistance && best !== null && candidate < best)
    ) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** Snap threshold is 8 CSS px converted to frames at the current zoom. */
export function snapFrameInView(
  targetFrame: Frame,
  candidates: readonly Frame[],
  framesPerPixel: number,
): Frame | null {
  if (!(framesPerPixel > 0)) return null;
  return findSnapFrame(
    targetFrame,
    candidates,
    SNAP_THRESHOLD_PX * framesPerPixel,
  );
}
