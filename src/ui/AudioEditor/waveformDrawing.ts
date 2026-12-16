import type { Clip, Edl } from "../../audioEditor/edl";
import {
  TRACK_LEVEL_STYLES,
  AUDIO_EDITOR_COLORS,
} from "../../audioEditor/theme";
import { getTrackVisualLevel } from "../../audioEditor/theme";
import {
  frameToPixelInView,
  pixelToFrameInView,
  type Frame,
  type FrameTimelineView,
} from "../../audioEditor/timeline";
import {
  bucketsForPixel,
  choosePeakLevel,
  mergePixelBuckets,
  PEAKS_TO_NORMALIZED,
  sampleDotStyle,
  sourceFrameForTimelineFrame,
  type PeakBucketView,
} from "../../audioEditor/waveform";
import type { PeakBucket } from "../../audioEditor/peaks";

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
}

const CLIP_HEADER_HEIGHT = 18;
const CLIP_INSET_Y = 6;
const CLIP_RADIUS = 5;
const COUNT = 96;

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
  const { ctx, width, height, edl, view, trackHeight, lanesTop, sources } =
    input;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = AUDIO_EDITOR_COLORS.waveformBackground;
  ctx.fillRect(0, 0, width, height);
  const anySolo = edl.tracks.some((t) => t.solo);
  edl.tracks.forEach((track, trackIndex) => {
    const laneTop = lanesTop + trackIndex * trackHeight;
    if (laneTop > height || laneTop + trackHeight < 0) return;
    const level = getTrackVisualLevel(
      track,
      anySolo,
      edl.selectedTrackId === track.id,
    );
    const style = TRACK_LEVEL_STYLES[level];
    // Lane background tint matches panel/selected state.
    ctx.fillStyle = style.panelBackground;
    ctx.fillRect(0, laneTop, width, trackHeight);
    // Lane bottom border.
    ctx.fillStyle = AUDIO_EDITOR_COLORS.border;
    ctx.fillRect(0, laneTop + trackHeight - 1, width, 1);
    const clips = edl.clips.filter((c) => c.trackId === track.id);
    for (const clip of clips) {
      const geom = clipGeometry(clip, view, trackIndex, trackHeight, lanesTop);
      if (geom.right < 0 || geom.left > width) continue;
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
      const srcInfo = clip.sourceId ? sources[clip.sourceId] : undefined;
      if (clip.sourceId && srcInfo) {
        drawRealClipWaveform(input, clip, geom, srcInfo, style.waveform);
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
  selection: { startFrame: Frame; endFrame: Frame } | null;
}

export function drawClipLayer(input: ClipLayerInput): void {
  const { ctx, width, height, edl, view, trackHeight, lanesTop, selection } =
    input;
  ctx.clearRect(0, 0, width, height);
  const anySolo = edl.tracks.some((t) => t.solo);
  const selectedTrackIndex = edl.tracks.findIndex(
    (t) => t.id === edl.selectedTrackId,
  );
  edl.tracks.forEach((track, trackIndex) => {
    const laneTop = lanesTop + trackIndex * trackHeight;
    if (trackIndex === selectedTrackIndex) {
      ctx.strokeStyle = AUDIO_EDITOR_COLORS.focusBorder;
      ctx.lineWidth = 1;
      ctx.strokeRect(0.5, laneTop + 0.5, width - 1, trackHeight - 1);
    }
    const level = getTrackVisualLevel(
      track,
      anySolo,
      edl.selectedTrackId === track.id,
    );
    const style = TRACK_LEVEL_STYLES[level];
    const clips = edl.clips.filter((c) => c.trackId === track.id);
    for (const clip of clips) {
      const geom = clipGeometry(clip, view, trackIndex, trackHeight, lanesTop);
      if (geom.right < 0 || geom.left > width) continue;
      const clipSelected = edl.selectedTrackId === track.id;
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
      ctx.fillStyle = AUDIO_EDITOR_COLORS.waveformSelected;
      ctx.font = "600 11px system-ui, sans-serif";
      ctx.textBaseline = "middle";
      ctx.fillText(
        clip.name,
        geom.left + 6,
        geom.clipTop + CLIP_HEADER_HEIGHT / 2 + 0.5,
      );
      ctx.restore();
    }
  });
  if (selection) {
    const a = frameToPixelInView(selection.startFrame, view);
    const b = frameToPixelInView(selection.endFrame, view);
    const x = Math.max(0, Math.min(a, b));
    const x2 = Math.min(width, Math.max(a, b));
    if (x2 > x) {
      ctx.fillStyle = "rgba(126, 177, 255, 0.18)";
      ctx.fillRect(x, 0, x2 - x, height);
      ctx.fillStyle = AUDIO_EDITOR_COLORS.focusBorder;
      ctx.fillRect(x, 0, 1, height);
      ctx.fillRect(x2 - 1, 0, 1, height);
    }
  }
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
  const x = frameToPixelInView(playheadFrame, view);
  if (x < -2 || x > width + 2) return;
  ctx.fillStyle = AUDIO_EDITOR_COLORS.playhead;
  ctx.fillRect(Math.round(x), 0, 2, height);
}
