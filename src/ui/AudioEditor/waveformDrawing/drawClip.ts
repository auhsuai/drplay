import type { Clip } from "../../../audioEditor/edl";
import {
  AUDIO_EDITOR_COLORS,
  GRIDLINE_STYLE,
  TIME_SELECTION_STYLE,
  getTrackLevelStyle,
  getTrackVisualLevel,
} from "../../../audioEditor/theme";
import { timelineGridTicks } from "../../../audioEditor/waveform";
import {
  clipStretch,
  isStretchOutOfQualityRange,
} from "../../../audioEditor/editing";
import {
  badgeBoundsForGeometry,
  clipGeometry,
  selectionPixelSpan,
  type ClipGeometry,
} from "./hitTest";
import {
  CLIP_HEADER_HEIGHT,
  CLIP_RADIUS,
  STRETCH_BADGE_FONT,
  STRETCH_HANDLE_HEIGHT,
  STRETCH_HANDLE_WIDTH,
  TRIM_HANDLE_WIDTH,
  type WaveformDrawInput,
} from "./types";
import {
  drawRealClipWaveform,
  SAMPLE_BAR_COUNT,
  sampleWaveformHeights,
} from "./clipWaveform";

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

export function drawSelectedClipHandles(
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

export function drawStretchBadge(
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

export function roundedRectPath(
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
        const barWidth = (clipWidth / SAMPLE_BAR_COUNT) * 0.62;
        ctx.save();
        ctx.globalAlpha = style.opacity;
        ctx.fillStyle = style.waveform;
        for (let i = 0; i < SAMPLE_BAR_COUNT; i++) {
          const bx = geom.left + (i * clipWidth) / SAMPLE_BAR_COUNT;
          if (bx > width || bx + barWidth < 0) continue;
          const h = ((bars[i] ?? 10) / 100) * halfH * 2;
          ctx.fillRect(bx, centerY - h / 2, Math.max(1, barWidth), h);
        }
        ctx.restore();
      }
    }
  });
}
