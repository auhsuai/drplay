import type { Clip, Edl } from "../../../audioEditor/edl";
import {
  AUDIO_EDITOR_COLORS,
  GRIDLINE_STYLE,
  TIME_SELECTION_STYLE,
  getTrackLevelStyle,
  getTrackVisualLevel,
} from "../../../audioEditor/theme";
import {
  frameToPixelInView,
  pixelToFrameInView,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import {
  bucketsForPixel,
  choosePeakLevel,
  mergePixelBuckets,
  PEAKS_TO_NORMALIZED,
  sampleDotStyle,
  sourceFrameForTimelineFrame,
  timelineGridTicks,
  type PeakBucketView,
} from "../../../audioEditor/waveform";
import type { PeakBucket } from "../../../audioEditor/peaks";
import {
  clipSpeedPercent,
  clipStretch,
  isStretchOutOfQualityRange,
} from "../../../audioEditor/editing";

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
const COUNT = 96;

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

function drawClockGlyph(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  color: string,
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, 4, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx, cy - 2.5);
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + 2, cy + 0.5);
  ctx.stroke();
  ctx.restore();
}

function drawSelectedClipHandles(
  ctx: CanvasRenderingContext2D,
  geom: ClipGeometry,
  opacity: number,
): void {
  const colors = AUDIO_EDITOR_COLORS;
  const clipWidth = Math.max(1, geom.right - geom.left);
  const trimWidth = Math.min(TRIM_HANDLE_WIDTH, Math.max(4, clipWidth / 3));
  const stretchWidth = Math.min(
    STRETCH_HANDLE_WIDTH,
    Math.max(8, clipWidth / 2.2),
  );
  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.fillStyle = colors.focusBorder;
  // Top trim handles.
  roundedRectPath(ctx, geom.left, geom.clipTop, trimWidth, 8, CLIP_RADIUS);
  ctx.fill();
  roundedRectPath(
    ctx,
    geom.right - trimWidth,
    geom.clipTop,
    trimWidth,
    8,
    CLIP_RADIUS,
  );
  ctx.fill();
  // Bottom stretch handles with clock glyph.
  const stretchH = Math.min(STRETCH_HANDLE_HEIGHT, geom.clipHeight / 2);
  const stretchY = geom.clipTop + geom.clipHeight - stretchH;
  for (const [x, cx] of [
    [geom.left, geom.left + stretchWidth / 2],
    [geom.right - stretchWidth, geom.right - stretchWidth / 2],
  ] as const) {
    roundedRectPath(ctx, x, stretchY, stretchWidth, stretchH, CLIP_RADIUS);
    ctx.fill();
    drawClockGlyph(ctx, cx, stretchY + stretchH / 2, colors.waveformBackground);
  }
  ctx.restore();
}

export const STRETCH_BADGE_FONT = "600 9px system-ui, sans-serif";
const STRETCH_BADGE_HEIGHT = 12;
const STRETCH_BADGE_PADDING_X = 8;
const STRETCH_BADGE_GAP = 4;

export interface StretchBadgeBounds {
  left: number;
  top: number;
  width: number;
  height: number;
  text: string;
}

function stretchBadgeText(clip: Clip): string {
  const percent = Math.round(clipSpeedPercent(clip));
  const warning = isStretchOutOfQualityRange(clip);
  return `${String(percent)}%${warning ? " !" : ""}`;
}

function badgeBoundsForGeometry(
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

function drawStretchBadge(
  ctx: CanvasRenderingContext2D,
  clip: Clip,
  geom: ClipGeometry,
  opacity: number,
): void {
  if (Math.abs(clipStretch(clip) - 1) < 1e-9) return;
  const colors = AUDIO_EDITOR_COLORS;
  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.font = STRETCH_BADGE_FONT;
  const badge = badgeBoundsForGeometry(
    clip,
    geom,
    (text) => ctx.measureText(text).width,
  );
  if (!badge) {
    ctx.restore();
    return;
  }
  const warning = isStretchOutOfQualityRange(clip);
  roundedRectPath(ctx, badge.left, badge.top, badge.width, badge.height, 4);
  ctx.fillStyle = colors.panelBackground;
  ctx.fill();
  ctx.strokeStyle = warning ? colors.snapGuide : colors.focusBorder;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = colors.textPrimary;
  ctx.textBaseline = "middle";
  ctx.fillText(badge.text, badge.left + 4, badge.top + badge.height / 2 + 0.5);
  ctx.restore();
}

function sampleWaveformHeights(seed: string): number[] {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  const bars: number[] = [];
  for (let i = 0; i < COUNT; i++) {
    const wave = Math.sin((i + Math.abs(hash % 17)) * 0.37) * 0.5 + 0.5;
    const noise = ((hash >> (i % 16)) & 0xff) / 255;
    bars.push(
      Math.max(
        6,
        Math.round((0.25 + 0.75 * wave * (0.55 + 0.45 * noise)) * 100),
      ),
    );
  }
  return bars;
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

interface ClipGeometry {
  left: number;
  right: number;
  top: number;
  bottom: number;
  clipTop: number;
  clipHeight: number;
}

function clipGeometry(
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

function lookupPeak(
  caches: WaveformCaches,
  sourceId: string,
  level: number,
  globalBucket: number,
): { bucket: PeakBucket; ready: boolean } | null {
  for (const [key, cached] of caches.peaks) {
    if (!key.startsWith(`${sourceId}:${String(level)}:`)) continue;
    const rel = globalBucket - cached.startBucket;
    if (rel < 0 || rel >= cached.bucketCount) continue;
    const ready = cached.ready[rel] === true;
    if (!ready) return null;
    const parts: PeakBucketView[] = [];
    for (const channel of cached.channels) {
      const b = channel[rel];
      if (b) parts.push(b);
    }
    if (parts.length === 0) return null;
    const merged = mergePixelBuckets(parts);
    return {
      bucket: { min: merged.min, max: merged.max, rms: merged.rms },
      ready: true,
    };
  }
  return null;
}

function findPcm(
  caches: WaveformCaches,
  sourceId: string,
  startFrame: number,
  endFrame: number,
): CachedPcm | null {
  for (const [key, cached] of caches.pcm) {
    if (!key.startsWith(`${sourceId}:`)) continue;
    const cachedStart = cached.startFrame;
    const cachedEnd = cached.startFrame + cached.frames;
    if (cachedStart <= startFrame && cachedEnd >= endFrame) return cached;
  }
  return null;
}

function drawRealClipWaveform(
  input: WaveformDrawInput,
  clip: Clip,
  geom: ClipGeometry,
  srcInfo: SourceRuntimeInfo,
  color: string,
): void {
  const { ctx, view, edl, caches } = input;
  if (!clip.sourceId) return;
  const projectSr = edl.sampleRate;
  const top = geom.clipTop + CLIP_HEADER_HEIGHT;
  const bottom = geom.clipTop + geom.clipHeight - 1;
  const centerY = (top + bottom) / 2;
  const halfH = Math.max(1, (bottom - top) / 2 - 2);
  const stretch = clip.stretch && clip.stretch > 0 ? clip.stretch : 1;
  const framesPerPixelSource =
    (view.framesPerPixel * srcInfo.sampleRate) / projectSr / stretch;
  const level = choosePeakLevel(framesPerPixelSource);
  const xStart = Math.max(0, Math.floor(geom.left));
  const xEnd = Math.min(input.width, Math.ceil(geom.right));
  if (xEnd <= xStart) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(
    Math.max(0, geom.left),
    top,
    Math.min(input.width, geom.right) - Math.max(0, geom.left),
    bottom - top,
  );
  ctx.clip();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1;

  if (level !== null) {
    for (let x = xStart; x < xEnd; x++) {
      const tStart = pixelToFrameInView(x, view);
      const tEnd = pixelToFrameInView(x + 1, view);
      if (
        tEnd <= clip.startFrame ||
        tStart >= clip.startFrame + clip.durationFrames
      ) {
        continue;
      }
      const srcStart = sourceFrameForTimelineFrame(
        clip,
        tStart,
        projectSr,
        srcInfo.sampleRate,
      );
      if (Number(srcStart) >= srcInfo.durationFrames) continue;
      const { start, count } = bucketsForPixel(
        srcStart,
        framesPerPixelSource,
        level,
      );
      let min = 0;
      let max = 0;
      let ready = true;
      for (let i = 0; i < count; i++) {
        const found = lookupPeak(
          caches,
          clip.sourceId,
          level,
          Number(start) + i,
        );
        if (!found) {
          ready = false;
          break;
        }
        const bmin = found.bucket.min * PEAKS_TO_NORMALIZED;
        const bmax = found.bucket.max * PEAKS_TO_NORMALIZED;
        if (bmin < min) min = bmin;
        if (bmax > max) max = bmax;
      }
      if (!ready) continue;
      const y1 = centerY - max * halfH;
      const y2 = centerY - min * halfH;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, y1);
      ctx.lineTo(x + 0.5, Math.max(y1 + 0.5, y2));
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  // Zoomed below 256 frames/pixel: read PCM for this visible window.
  const tStartAll = pixelToFrameInView(xStart, view);
  const tEndAll = pixelToFrameInView(xEnd, view);
  const srcStartAll = sourceFrameForTimelineFrame(
    clip,
    tStartAll,
    projectSr,
    srcInfo.sampleRate,
  );
  const srcEndAll = sourceFrameForTimelineFrame(
    clip,
    tEndAll,
    projectSr,
    srcInfo.sampleRate,
  );
  const pcm = findPcm(
    caches,
    clip.sourceId,
    Number(srcStartAll),
    Number(srcEndAll) + 1,
  );
  if (!pcm || pcm.channels.length === 0) {
    ctx.restore();
    return;
  }
  const channelCount = pcm.channels.length;
  const sampleAt = (srcFrame: number): number => {
    const local = Math.round(srcFrame) - pcm.startFrame;
    if (local < 0 || local >= pcm.frames) return 0;
    let sum = 0;
    for (let ch = 0; ch < channelCount; ch++) {
      sum += pcm.channels[ch]?.[local] ?? 0;
    }
    return sum / channelCount;
  };
  const assetDuration = srcInfo.durationFrames;
  const pixelsPerSample = 1 / Math.max(1e-9, framesPerPixelSource);

  if (framesPerPixelSource <= 1) {
    // Polyline through individual samples; dots from 6 px/sample.
    const firstSample = Math.max(
      0,
      Math.floor(Math.min(Number(srcStartAll), Number(srcEndAll))),
    );
    const lastSample = Math.min(
      Math.ceil(assetDuration) - 1,
      Math.ceil(Math.max(Number(srcStartAll), Number(srcEndAll))) + 1,
    );
    const sampleToX = (src: number): number => {
      const timelineDelta =
        ((src - Number(clip.offsetFrames)) * projectSr * stretch) /
        srcInfo.sampleRate;
      const timelineFrame = clip.startFrame + BigInt(Math.round(timelineDelta));
      return frameToPixelInView(timelineFrame, view);
    };
    ctx.beginPath();
    let started = false;
    for (let s = firstSample; s <= lastSample; s++) {
      if (s < pcm.startFrame || s >= pcm.startFrame + pcm.frames) continue;
      const x = sampleToX(s);
      const y = centerY - sampleAt(s) * halfH;
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
    const dots = sampleDotStyle(pixelsPerSample);
    if (dots.visible) {
      ctx.globalAlpha = dots.alpha;
      for (let s = firstSample; s <= lastSample; s++) {
        if (s < pcm.startFrame || s >= pcm.startFrame + pcm.frames) continue;
        const x = sampleToX(s);
        const y = centerY - sampleAt(s) * halfH;
        ctx.beginPath();
        ctx.arc(x, y, dots.radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }
  } else {
    for (let x = xStart; x < xEnd; x++) {
      const tStart = pixelToFrameInView(x, view);
      const tEnd = pixelToFrameInView(x + 1, view);
      if (
        tEnd <= clip.startFrame ||
        tStart >= clip.startFrame + clip.durationFrames
      ) {
        continue;
      }
      const s0 = Math.max(
        pcm.startFrame,
        Math.floor(
          Number(
            sourceFrameForTimelineFrame(
              clip,
              tStart,
              projectSr,
              srcInfo.sampleRate,
            ),
          ),
        ),
      );
      const s1 = Math.min(
        pcm.startFrame + pcm.frames,
        Math.max(
          s0 + 1,
          Math.ceil(
            Number(
              sourceFrameForTimelineFrame(
                clip,
                tEnd,
                projectSr,
                srcInfo.sampleRate,
              ),
            ),
          ),
        ),
      );
      let min = 0;
      let max = 0;
      for (let s = s0; s < s1; s++) {
        const local = s - pcm.startFrame;
        let sum = 0;
        for (let ch = 0; ch < channelCount; ch++) {
          sum += pcm.channels[ch]?.[local] ?? 0;
        }
        const v = sum / channelCount;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      const y1 = centerY - max * halfH;
      const y2 = centerY - min * halfH;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, y1);
      ctx.lineTo(x + 0.5, Math.max(y1 + 0.5, y2));
      ctx.stroke();
    }
  }
  ctx.restore();
}

export function drawWaveformLayer(input: WaveformDrawInput): void {
  const {
    ctx,
    width,
    height,
    edl,
    view,
    trackHeight,
    lanesTop,
    sources,
    selection = null,
  } = input;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = AUDIO_EDITOR_COLORS.waveformBackground;
  ctx.fillRect(0, 0, width, height);
  const anySolo = edl.tracks.some((t) => t.solo);
  const hasClipSelection = edl.selectedClipIds.length > 0;

  // Pass 1: lane backgrounds + clip body fills; the time selection lightens
  // these before waveform ink is painted on top.
  edl.tracks.forEach((track, trackIndex) => {
    const laneTop = lanesTop + trackIndex * trackHeight;
    if (laneTop > height || laneTop + trackHeight < 0) return;
    const trackStyle = getTrackLevelStyle(
      track.color,
      getTrackVisualLevel(track, anySolo, edl.selectedTrackId === track.id),
    );
    // Lane backdrop stays neutral per level; only clip body carries track hue.
    ctx.fillStyle = trackStyle.laneBackground;
    ctx.fillRect(0, laneTop, width, trackHeight);
    // Lane bottom border.
    ctx.fillStyle = AUDIO_EDITOR_COLORS.border;
    ctx.fillRect(0, laneTop + trackHeight - 1, width, 1);
    const clips = edl.clips.filter((c) => c.trackId === track.id);
    for (const clip of clips) {
      const geom = clipGeometry(clip, view, trackIndex, trackHeight, lanesTop);
      if (geom.right < 0 || geom.left > width) continue;
      const clipSelected = hasClipSelection
        ? edl.selectedClipIds.includes(clip.id)
        : edl.selectedTrackId === track.id;
      const style = getTrackLevelStyle(
        clip.color,
        getTrackVisualLevel(track, anySolo, clipSelected),
      );
      ctx.save();
      ctx.globalAlpha = style.opacity;
      roundedRectPath(
        ctx,
        geom.left,
        geom.clipTop,
        Math.max(1, geom.right - geom.left),
        geom.clipHeight,
        CLIP_RADIUS,
      );
      ctx.fillStyle = style.clipBackground;
      ctx.fill();
      ctx.restore();
    }
  });

  // Selection band per contiguous run of selected tracks so the overlay is
  // continuous over lane separators and independent of selected/normal/muted.
  const selectionSpan = selectionPixelSpan(selection, view, width);
  if (selection && selectionSpan) {
    const trackFilter =
      selection.trackIds && selection.trackIds.length > 0
        ? new Set(selection.trackIds)
        : null;
    ctx.save();
    ctx.globalAlpha = TIME_SELECTION_STYLE.overlayAlpha;
    ctx.fillStyle = TIME_SELECTION_STYLE.overlayColor;
    let runStart = -1;
    const flushRun = (endIndexExclusive: number): void => {
      if (runStart < 0) return;
      const top = Math.max(lanesTop, lanesTop + runStart * trackHeight);
      const bottom = Math.min(
        height,
        lanesTop + endIndexExclusive * trackHeight,
      );
      if (bottom > top) {
        ctx.fillRect(
          selectionSpan.left,
          top,
          selectionSpan.right - selectionSpan.left,
          bottom - top,
        );
      }
      runStart = -1;
    };
    edl.tracks.forEach((track, index) => {
      const selected = !trackFilter || trackFilter.has(track.id);
      if (selected) {
        if (runStart < 0) runStart = index;
      } else {
        flushRun(index);
      }
    });
    flushRun(edl.tracks.length);
    ctx.restore();
  }

  // Adaptive gridlines: major ticks mirror the ruler; minor lines appear only
  // when their spacing stays readable. Drawn before waveform ink so waveforms
  // and selection remain crisp.
  const gridTicks = timelineGridTicks(view, edl.sampleRate, width);
  if (gridTicks.length > 0) {
    ctx.save();
    ctx.fillStyle = GRIDLINE_STYLE.color;
    for (const tick of gridTicks) {
      if (tick.kind !== "minor") continue;
      ctx.globalAlpha = GRIDLINE_STYLE.minorAlpha;
      ctx.fillRect(tick.x, lanesTop, GRIDLINE_STYLE.widthPx, height - lanesTop);
    }
    ctx.globalAlpha = GRIDLINE_STYLE.majorAlpha;
    for (const tick of gridTicks) {
      if (tick.kind !== "major") continue;
      ctx.fillRect(tick.x, lanesTop, GRIDLINE_STYLE.widthPx, height - lanesTop);
    }
    ctx.restore();
  }

  // Pass 2: waveform ink stays on top of the selection overlay and gridlines.
  edl.tracks.forEach((track, trackIndex) => {
    const laneTop = lanesTop + trackIndex * trackHeight;
    if (laneTop > height || laneTop + trackHeight < 0) return;
    const clips = edl.clips.filter((c) => c.trackId === track.id);
    for (const clip of clips) {
      const geom = clipGeometry(clip, view, trackIndex, trackHeight, lanesTop);
      if (geom.right < 0 || geom.left > width) continue;
      const clipSelected = hasClipSelection
        ? edl.selectedClipIds.includes(clip.id)
        : edl.selectedTrackId === track.id;
      const style = getTrackLevelStyle(
        clip.color,
        getTrackVisualLevel(track, anySolo, clipSelected),
      );
      const srcInfo = clip.sourceId ? sources[clip.sourceId] : undefined;
      if (clip.sourceId && srcInfo) {
        ctx.save();
        ctx.globalAlpha = style.opacity;
        drawRealClipWaveform(input, clip, geom, srcInfo, style.waveform);
        ctx.restore();
      } else {
        // Phase-1 sample placeholder bars.
        const bars = sampleWaveformHeights(clip.name);
        const top = geom.clipTop + CLIP_HEADER_HEIGHT;
        const bottom = geom.clipTop + geom.clipHeight - 1;
        const centerY = (top + bottom) / 2;
        const halfH = Math.max(1, (bottom - top) / 2 - 2);
        const clipWidth = Math.max(1, geom.right - geom.left);
        const barWidth = (clipWidth / COUNT) * 0.62;
        ctx.save();
        ctx.globalAlpha = style.opacity;
        ctx.fillStyle = style.waveform;
        for (let i = 0; i < COUNT; i++) {
          const bx = geom.left + (i * clipWidth) / COUNT;
          if (bx > width || bx + barWidth < 0) continue;
          const h = ((bars[i] ?? 10) / 100) * halfH * 2;
          ctx.fillRect(bx, centerY - h / 2, Math.max(1, barWidth), h);
        }
        ctx.restore();
      }
    }
  });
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

export function drawClipLayer(input: ClipLayerInput): void {
  const { ctx, width, height, edl, view, trackHeight, lanesTop, selection } =
    input;
  ctx.clearRect(0, 0, width, height);
  const anySolo = edl.tracks.some((t) => t.solo);
  const selectedClipIds = edl.selectedClipIds;
  const hasClipSelection = selectedClipIds.length > 0;
  edl.tracks.forEach((track, trackIndex) => {
    const clips = edl.clips.filter((c) => c.trackId === track.id);
    for (const clip of clips) {
      const geom = clipGeometry(clip, view, trackIndex, trackHeight, lanesTop);
      if (geom.right < 0 || geom.left > width) continue;
      const clipSelected = hasClipSelection
        ? selectedClipIds.includes(clip.id)
        : edl.selectedTrackId === track.id;
      const style = getTrackLevelStyle(
        clip.color,
        getTrackVisualLevel(track, anySolo, clipSelected),
      );
      const clipWidth = Math.max(1, geom.right - geom.left);
      ctx.save();
      ctx.globalAlpha = style.opacity;
      // Clip header strip.
      roundedRectPath(
        ctx,
        geom.left,
        geom.clipTop,
        clipWidth,
        geom.clipHeight,
        CLIP_RADIUS,
      );
      ctx.save();
      ctx.clip();
      ctx.fillStyle = style.clipHeader;
      ctx.fillRect(geom.left, geom.clipTop, clipWidth, CLIP_HEADER_HEIGHT);
      ctx.restore();
      // Border.
      roundedRectPath(
        ctx,
        geom.left,
        geom.clipTop,
        clipWidth,
        geom.clipHeight,
        CLIP_RADIUS,
      );
      ctx.strokeStyle = clipSelected
        ? AUDIO_EDITOR_COLORS.focusBorder
        : AUDIO_EDITOR_COLORS.border;
      ctx.lineWidth = 1;
      ctx.stroke();
      // Header label.
      ctx.beginPath();
      ctx.rect(
        geom.left + 1,
        geom.clipTop,
        Math.max(0, clipWidth - 2),
        CLIP_HEADER_HEIGHT,
      );
      ctx.clip();
      ctx.fillStyle = style.headerText;
      ctx.font = "600 11px system-ui, sans-serif";
      ctx.textBaseline = "middle";
      ctx.fillText(
        clip.name,
        geom.left + 6,
        geom.clipTop + CLIP_HEADER_HEIGHT / 2 + 0.5,
      );
      ctx.restore();
      drawStretchBadge(ctx, clip, geom, style.panelContentOpacity);
      if (selectedClipIds.includes(clip.id)) {
        drawSelectedClipHandles(ctx, geom, style.panelContentOpacity);
      }
    }
  });
  const selectionSpan = selectionPixelSpan(selection, view, width);
  if (selection && selectionSpan) {
    const trackFilter =
      selection.trackIds && selection.trackIds.length > 0
        ? new Set(selection.trackIds)
        : null;
    const edgeWidth = Math.min(
      TIME_SELECTION_STYLE.edgeWidthPx,
      selectionSpan.right - selectionSpan.left,
    );
    ctx.save();
    ctx.fillStyle = TIME_SELECTION_STYLE.edgeColor;
    edl.tracks.forEach((track, trackIndex) => {
      if (trackFilter && !trackFilter.has(track.id)) return;
      const laneTop = lanesTop + trackIndex * trackHeight;
      const top = Math.max(0, laneTop);
      const bottom = Math.min(height, laneTop + trackHeight);
      if (bottom <= top) return;
      ctx.fillRect(selectionSpan.left, top, edgeWidth, bottom - top);
      ctx.fillRect(
        selectionSpan.right - edgeWidth,
        top,
        edgeWidth,
        bottom - top,
      );
    });
    ctx.restore();
  }
}

export const PLAYHEAD_HANDLE_WIDTH = 14;
export const PLAYHEAD_HANDLE_HEIGHT = 16;
const PLAYHEAD_HANDLE_CORNER_RADIUS = 3;
const PLAYHEAD_HANDLE_TAPER_HEIGHT = 6;
const PLAYHEAD_HANDLE_HIT_PADDING = 4;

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

function playheadLinePixelX(frame: Frame, view: FrameTimelineView): number {
  return Math.round(frameToPixelInView(frame, view));
}

export function playheadHandleGeometry(
  playheadFrame: Frame,
  view: FrameTimelineView,
  rulerHeight: number,
): PlayheadHandleGeometry {
  const lineX = playheadLinePixelX(playheadFrame, view);
  const centerX = lineX + 0.5;
  const bottom = rulerHeight - 0.5;
  return {
    lineX,
    centerX,
    left: centerX - PLAYHEAD_HANDLE_WIDTH / 2,
    right: centerX + PLAYHEAD_HANDLE_WIDTH / 2,
    top: Math.max(0, bottom - PLAYHEAD_HANDLE_HEIGHT),
    bottom,
  };
}

export function hitTestPlayheadHandle(
  x: number,
  y: number,
  playheadFrame: Frame,
  view: FrameTimelineView,
  rulerHeight: number,
): boolean {
  const geometry = playheadHandleGeometry(playheadFrame, view, rulerHeight);
  return (
    x >= geometry.left - PLAYHEAD_HANDLE_HIT_PADDING &&
    x <= geometry.right + PLAYHEAD_HANDLE_HIT_PADDING &&
    y >= geometry.top - PLAYHEAD_HANDLE_HIT_PADDING &&
    y <= rulerHeight
  );
}

/** Auda-style white shield handle on the ruler: rounded top, tapered tip. */
export function drawPlayheadHandleLayer(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  view: FrameTimelineView,
  playheadFrame: Frame,
  selection: TimeSelectionRange | null = null,
): void {
  ctx.clearRect(0, 0, width, height);
  const selectionSpan = selectionPixelSpan(selection, view, width);
  if (selection && selectionSpan) {
    const bandTop = Math.round(height * TIME_SELECTION_STYLE.rulerBandTopRatio);
    ctx.save();
    ctx.globalAlpha = TIME_SELECTION_STYLE.rulerBandAlpha;
    ctx.fillStyle = TIME_SELECTION_STYLE.overlayColor;
    ctx.fillRect(
      selectionSpan.left,
      bandTop,
      selectionSpan.right - selectionSpan.left,
      height - bandTop,
    );
    ctx.restore();
  }
  const geometry = playheadHandleGeometry(playheadFrame, view, height);
  if (geometry.right < 0 || geometry.left > width) return;
  const radius = Math.min(
    PLAYHEAD_HANDLE_CORNER_RADIUS,
    (geometry.right - geometry.left) / 2,
    (geometry.bottom - geometry.top) / 2,
  );
  const shoulderY = Math.max(
    geometry.top + radius,
    geometry.bottom - PLAYHEAD_HANDLE_TAPER_HEIGHT,
  );
  ctx.save();
  ctx.fillStyle = AUDIO_EDITOR_COLORS.playhead;
  ctx.beginPath();
  ctx.moveTo(geometry.left + radius, geometry.top);
  ctx.lineTo(geometry.right - radius, geometry.top);
  ctx.quadraticCurveTo(
    geometry.right,
    geometry.top,
    geometry.right,
    geometry.top + radius,
  );
  ctx.lineTo(geometry.right, shoulderY);
  ctx.lineTo(geometry.centerX, geometry.bottom);
  ctx.lineTo(geometry.left, shoulderY);
  ctx.lineTo(geometry.left, geometry.top + radius);
  ctx.quadraticCurveTo(
    geometry.left,
    geometry.top,
    geometry.left + radius,
    geometry.top,
  );
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function drawPlayheadLayer(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  view: FrameTimelineView,
  playheadFrame: Frame,
  snapFrame: Frame | null = null,
): void {
  ctx.clearRect(0, 0, width, height);
  if (snapFrame !== null) {
    const snapX = frameToPixelInView(snapFrame, view);
    if (snapX >= -1 && snapX <= width + 1) {
      ctx.fillStyle = AUDIO_EDITOR_COLORS.snapGuide;
      ctx.fillRect(Math.round(snapX), 0, 1, height);
    }
  }
  const x = playheadLinePixelX(playheadFrame, view);
  if (x < -2 || x > width + 2) return;
  ctx.fillStyle = AUDIO_EDITOR_COLORS.playhead;
  ctx.fillRect(x, 0, 1, height);
}
