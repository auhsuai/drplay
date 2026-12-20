import type { Clip, Edl } from "../../../audioEditor/edl";
import {
  pixelToFrameInView,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import { sourceFrameForTimelineFrame } from "../../../audioEditor/waveform";
import {
  stretchBadgeBoundsForClip,
  type StretchBadgeBounds,
} from "../waveformDrawing";

export interface WaveformSelection {
  startFrame: Frame;
  endFrame: Frame;
  trackIds: string[];
}

export function isFrameInsideSelection(
  selection: WaveformSelection | null,
  frame: Frame,
  trackId: string | undefined,
): boolean {
  if (!selection || selection.endFrame <= selection.startFrame) return false;
  if (frame < selection.startFrame || frame > selection.endFrame) return false;
  if (
    selection.trackIds.length > 0 &&
    (!trackId || !selection.trackIds.includes(trackId))
  ) {
    return false;
  }
  return true;
}

interface StretchBadgeHit {
  clip: Clip;
  bounds: StretchBadgeBounds;
}

export function stretchBadgeHitAt(
  edl: Edl,
  view: FrameTimelineView,
  trackHeight: number,
  lanesTop: number,
  x: number,
  y: number,
  measureText: (text: string) => number,
): StretchBadgeHit | null {
  if (trackHeight <= 0) return null;
  const trackIndex = Math.floor((y - lanesTop) / trackHeight);
  if (trackIndex < 0 || trackIndex >= edl.tracks.length) return null;
  const track = edl.tracks[trackIndex];
  if (!track) return null;
  for (const clip of edl.clips) {
    if (clip.trackId !== track.id) continue;
    const bounds = stretchBadgeBoundsForClip(
      clip,
      view,
      trackIndex,
      trackHeight,
      lanesTop,
      measureText,
    );
    if (!bounds) continue;
    if (
      x >= bounds.left - 2 &&
      x <= bounds.left + bounds.width + 2 &&
      y >= bounds.top - 2 &&
      y <= bounds.top + bounds.height + 2
    ) {
      return { clip, bounds };
    }
  }
  return null;
}

export function visibleClipSourceRange(
  clip: Clip,
  view: FrameTimelineView,
  edl: Edl,
  source: { sampleRate: number; durationFrames: number },
  width: number,
  padPx: number,
): { start: number; end: number } | null {
  if (!clip.sourceId) return null;
  const clipRight = clip.startFrame + clip.durationFrames;
  const startFrame =
    clip.startFrame > view.viewStartFrame
      ? clip.startFrame
      : pixelToFrameInView(-padPx, view);
  const endFrame =
    clipRight < pixelToFrameInView(width + padPx, view)
      ? clipRight
      : pixelToFrameInView(width + padPx, view);
  if (endFrame <= startFrame) return null;
  const srcStart = Number(
    sourceFrameForTimelineFrame(
      clip,
      startFrame,
      edl.sampleRate,
      source.sampleRate,
    ),
  );
  const srcEnd = Number(
    sourceFrameForTimelineFrame(
      clip,
      endFrame,
      edl.sampleRate,
      source.sampleRate,
    ),
  );
  if (srcEnd <= 0 || srcStart >= source.durationFrames) return null;
  return {
    start: Math.max(0, Math.floor(srcStart)),
    end: Math.min(source.durationFrames, Math.ceil(srcEnd)),
  };
}
