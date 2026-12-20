import type { Clip, Edl } from "../../../audioEditor/edl";
import type { PeakBucket } from "../../../audioEditor/peaks";
import type { Frame, FrameTimelineView } from "../../../audioEditor/timeline";

export interface SourceRuntimeInfo {
  sampleRate: number;
  durationFrames: number;
  channels: number;
}

export interface CachedPeaks {
  levelFrames: number;
  startBucket: number;
  bucketCount: number;
  channels: PeakBucket[][];
  ready: boolean[];
}

export interface CachedPcm {
  startFrame: number;
  frames: number;
  channels: Float32Array[];
}

export interface WaveformCaches {
  peaks: Map<string, CachedPeaks>;
  pcm: Map<string, CachedPcm>;
}

export interface TimeSelectionRange {
  startFrame: Frame;
  endFrame: Frame;
  trackIds?: readonly string[];
}

export interface SelectionPixelSpan {
  left: number;
  right: number;
}

export interface WaveformDrawInput {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  edl: Edl;
  view: FrameTimelineView;
  trackHeight: number;
  lanesTop: number;
  sources: Record<string, SourceRuntimeInfo>;
  caches: WaveformCaches;
  selection?: TimeSelectionRange | null;
}

export const CLIP_HEADER_HEIGHT = 18;
export const CLIP_INSET_Y = 6;
export const CLIP_RADIUS = 5;
export const TRIM_HANDLE_WIDTH = 10;
export const TRIM_HANDLE_HEIGHT = 10;
export const STRETCH_HANDLE_WIDTH = 16;
export const STRETCH_HANDLE_HEIGHT = 12;

export type ClipHitRegion =
  | "trim-left"
  | "trim-right"
  | "stretch-left"
  | "stretch-right"
  | "header"
  | "body";

export interface ClipHit {
  clip: Clip;
  region: ClipHitRegion;
}

export const STRETCH_BADGE_FONT = "600 9px system-ui, sans-serif";

export interface StretchBadgeBounds {
  left: number;
  top: number;
  width: number;
  height: number;
  text: string;
}

export interface ClipLayerInput {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  edl: Edl;
  view: FrameTimelineView;
  trackHeight: number;
  lanesTop: number;
  selection: {
    startFrame: Frame;
    endFrame: Frame;
    trackIds?: readonly string[];
  } | null;
}

export const PLAYHEAD_HANDLE_WIDTH = 14;
export const PLAYHEAD_HANDLE_HEIGHT = 16;

export interface PlayheadHandleGeometry {
  /** Left edge of the 1px playhead line (integer CSS px). */
  lineX: number;
  /** Center of the 1px line; the shield tip points here. */
  centerX: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}
