import type { Clip } from "../../../audioEditor/edl";
import {
  frameToPixelInView,
  pixelToFrameInView,
} from "../../../audioEditor/timeline";
import {
  bucketsForPixel,
  choosePeakLevel,
  mergePixelBuckets,
  PEAKS_TO_NORMALIZED,
  sampleDotStyle,
  sourceFrameForTimelineFrame,
  type PeakBucketView,
} from "../../../audioEditor/waveform";
import type { PeakBucket } from "../../../audioEditor/peaks";
import type { ClipGeometry } from "./hitTest";
import {
  CLIP_HEADER_HEIGHT,
  type CachedPcm,
  type SourceRuntimeInfo,
  type WaveformCaches,
  type WaveformDrawInput,
} from "./types";

export const SAMPLE_BAR_COUNT = 96;

export function sampleWaveformHeights(seed: string): number[] {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  const bars: number[] = [];
  for (let i = 0; i < SAMPLE_BAR_COUNT; i++) {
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

export function drawRealClipWaveform(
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
