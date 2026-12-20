import type { Clip, Edl } from "../../../audioEditor/edl";
import {
  clipSpeedPercent,
  clipStretch,
  isStretchOutOfQualityRange,
} from "../../../audioEditor/editing";
import {
  frameToPixelInView,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import {
  CLIP_HEADER_HEIGHT,
  CLIP_INSET_Y,
  STRETCH_HANDLE_HEIGHT,
  STRETCH_HANDLE_WIDTH,
  TRIM_HANDLE_HEIGHT,
  TRIM_HANDLE_WIDTH,
  type ClipHit,
  type SelectionPixelSpan,
  type StretchBadgeBounds,
} from "./types";

/** Shared crisp frame->pixel span for the waveform overlay, edges and ruler band. */
export function selectionPixelSpan(
  selection: { startFrame: Frame; endFrame: Frame } | null,
  view: FrameTimelineView,
  width: number,
): SelectionPixelSpan | null {
  if (!selection || selection.endFrame <= selection.startFrame || width <= 0) {
    return null;
  }
  const a = frameToPixelInView(selection.startFrame, view);
  const b = frameToPixelInView(selection.endFrame, view);
  const left = Math.max(0, Math.round(Math.min(a, b)));
  const right = Math.min(Math.round(width), Math.round(Math.max(a, b)));
  if (right <= left) return null;
  return { left, right };
}

/** Pointer hit-test shared by drawing and interaction (canvas coordinates). */
export function hitTestClipAt(
  edl: Edl,
  view: FrameTimelineView,
  trackHeight: number,
  lanesTop: number,
  x: number,
  y: number,
  selectedClipIds: readonly string[],
): ClipHit | null {
  if (trackHeight <= 0) return null;
  const trackIndex = Math.floor((y - lanesTop) / trackHeight);
  if (trackIndex < 0 || trackIndex >= edl.tracks.length) return null;
  const track = edl.tracks[trackIndex];
  if (!track) return null;
  for (const clip of edl.clips) {
    if (clip.trackId !== track.id) continue;
    const geom = clipGeometry(clip, view, trackIndex, trackHeight, lanesTop);
    if (
      y < geom.top ||
      y > geom.bottom ||
      x < geom.left ||
      x > geom.right ||
      geom.right <= geom.left
    ) {
      continue;
    }
    const selected = selectedClipIds.includes(clip.id);
    if (selected) {
      const topTrimBottom = geom.clipTop + TRIM_HANDLE_HEIGHT;
      if (y <= topTrimBottom) {
        if (x <= geom.left + TRIM_HANDLE_WIDTH) {
          return { clip, region: "trim-left" };
        }
        if (x >= geom.right - TRIM_HANDLE_WIDTH) {
          return { clip, region: "trim-right" };
        }
      }
      const bottomStretchTop =
        geom.clipTop + geom.clipHeight - STRETCH_HANDLE_HEIGHT;
      if (y >= bottomStretchTop) {
        if (x <= geom.left + STRETCH_HANDLE_WIDTH) {
          return { clip, region: "stretch-left" };
        }
        if (x >= geom.right - STRETCH_HANDLE_WIDTH) {
          return { clip, region: "stretch-right" };
        }
      }
    }
    if (y >= geom.clipTop && y <= geom.clipTop + CLIP_HEADER_HEIGHT) {
      return { clip, region: "header" };
    }
    return { clip, region: "body" };
  }
  return null;
}

export interface ClipGeometry {
  left: number;
  right: number;
  top: number;
  bottom: number;
  clipTop: number;
  clipHeight: number;
}

export function clipGeometry(
  clip: Clip,
  view: FrameTimelineView,
  trackIndex: number,
  trackHeight: number,
  lanesTop: number,
): ClipGeometry {
  const left = frameToPixelInView(clip.startFrame, view);
  const widthPx = Number(clip.durationFrames) / view.framesPerPixel;
  const right = left + widthPx;
  const laneTop = lanesTop + trackIndex * trackHeight;
  const clipTop = laneTop + CLIP_INSET_Y;
  const clipHeight = Math.max(16, trackHeight - CLIP_INSET_Y * 2);
  return {
    left,
    right,
    top: laneTop,
    bottom: laneTop + trackHeight,
    clipTop,
    clipHeight,
  };
}

const STRETCH_BADGE_HEIGHT = 12;
const STRETCH_BADGE_PADDING_X = 8;
const STRETCH_BADGE_GAP = 4;

function stretchBadgeText(clip: Clip): string {
  const percent = Math.round(clipSpeedPercent(clip));
  const warning = isStretchOutOfQualityRange(clip);
  return `${String(percent)}%${warning ? " !" : ""}`;
}

export function badgeBoundsForGeometry(
  clip: Clip,
  geom: ClipGeometry,
  measureText: (text: string) => number,
): StretchBadgeBounds | null {
  if (Math.abs(clipStretch(clip) - 1) < 1e-9) return null;
  const text = stretchBadgeText(clip);
  const width = measureText(text) + STRETCH_BADGE_PADDING_X;
  return {
    left: geom.right - width - STRETCH_BADGE_GAP,
    top: geom.clipTop + 3,
    width,
    height: STRETCH_BADGE_HEIGHT,
    text,
  };
}

/** Screen-space badge rectangle for click-to-edit hit testing. */
export function stretchBadgeBoundsForClip(
  clip: Clip,
  view: FrameTimelineView,
  trackIndex: number,
  trackHeight: number,
  lanesTop: number,
  measureText: (text: string) => number,
): StretchBadgeBounds | null {
  if (Math.abs(clipStretch(clip) - 1) < 1e-9) return null;
  const geom = clipGeometry(clip, view, trackIndex, trackHeight, lanesTop);
  return badgeBoundsForGeometry(clip, geom, measureText);
}
