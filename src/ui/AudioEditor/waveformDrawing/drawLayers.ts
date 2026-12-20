import {
  AUDIO_EDITOR_COLORS,
  TIME_SELECTION_STYLE,
  getTrackLevelStyle,
  getTrackVisualLevel,
} from "../../../audioEditor/theme";
import {
  frameToPixelInView,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import {
  drawSelectedClipHandles,
  drawStretchBadge,
  roundedRectPath,
} from "./drawClip";
import { clipGeometry, selectionPixelSpan } from "./hitTest";
import {
  CLIP_HEADER_HEIGHT,
  CLIP_RADIUS,
  PLAYHEAD_HANDLE_HEIGHT,
  PLAYHEAD_HANDLE_WIDTH,
  type ClipLayerInput,
  type PlayheadHandleGeometry,
  type TimeSelectionRange,
} from "./types";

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

const PLAYHEAD_HANDLE_CORNER_RADIUS = 3;
const PLAYHEAD_HANDLE_TAPER_HEIGHT = 6;
const PLAYHEAD_HANDLE_HIT_PADDING = 4;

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
